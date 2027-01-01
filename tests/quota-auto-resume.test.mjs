import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(__dirname, '..', 'plugin');

const quotaMod = await import(pathToFileURL(join(PLUGIN_ROOT, 'lib', 'quota.mjs')).href);
const storeMod = await import(pathToFileURL(join(PLUGIN_ROOT, 'lib', 'store.mjs')).href);
const { normalizeQuotaSnapshot, evaluateTaskQuota, resolveQuotaGroup } = quotaMod;

function makeMockSnapshot({ g5h = 0.5, gw = 0.6, c5h = 1.0, cw = 0.3, omitZero = false } = {}) {
  const b5 = { bucketId: 'gemini-5h', window: '5h', resetTime: '2027-01-01T16:00:00Z' };
  if (!(omitZero && g5h === 0)) b5.remainingFraction = g5h;

  const bw = { bucketId: 'gemini-weekly', window: 'weekly', resetTime: '2027-01-03T12:00:00Z' };
  if (!(omitZero && gw === 0)) bw.remainingFraction = gw;

  const summary = {
    response: {
      groups: [
        {
          displayName: 'Gemini Models',
          description: 'Models within this group: Gemini Neon, Gemini Carbon, Gemini Hydrogen, Orchestrator (Neon)',
          buckets: [bw, b5],
        },
        {
          displayName: 'Claude and GPT models',
          description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
          buckets: [
            { bucketId: '3p-weekly', window: 'weekly', remainingFraction: cw, resetTime: '2027-01-04T08:00:00Z' },
            { bucketId: '3p-5h', window: '5h', remainingFraction: c5h, ...(c5h < 1 ? { resetTime: '2027-01-01T18:00:00Z' } : {}) },
          ],
        },
      ],
    },
  };
  const status = {
    userStatus: {
      userTier: { name: 'Pro' },
      cascadeModelConfigData: {
        clientModelConfigs: [
          { label: 'Gemini Neon (XHigh)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M535' } },
          { label: 'Claude Opus 5.5 (High)', modelOrAlias: { model: 'MODEL_PLACEHOLDER_M402' } },
        ],
      },
    },
  };
  return normalizeQuotaSnapshot(summary, status, Date.now());
}

// 1. Model-to-group resolution
{
  const snap = makeMockSnapshot();
  assert.equal(resolveQuotaGroup(snap, { modelName: 'MODEL_PLACEHOLDER_M535' }).group.displayName, 'Gemini Models');
  assert.equal(resolveQuotaGroup(snap, { modelName: 'MODEL_PLACEHOLDER_M402' }).group.displayName, 'Claude and GPT models');
  assert.equal(resolveQuotaGroup(snap, { modelName: 'Gemini Neon (XHigh)' }).group.displayName, 'Gemini Models');
  assert.equal(resolveQuotaGroup(snap, { modelName: 'Claude Sonnet 5.5 (High)' }).group.displayName, 'Claude and GPT models');
  assert.equal(resolveQuotaGroup(snap, { modelGroup: 'all' }).groups.length, 2);
  console.log('[PASS] Model-to-group resolution');
}

// 2. Dual-window (5h + weekly) evaluation
{
  let snap = makeMockSnapshot({ g5h: 0.4, gw: 0.5 });
  let ev = evaluateTaskQuota(snap, { modelGroup: 'Gemini Models', min5hPct: 20, minWeeklyPct: 5, pause5hPct: 2, pauseWeeklyPct: 1 });
  assert.equal(ev.ready, true);
  assert.equal(ev.exhausted, false);

  // 5h low, weekly OK -> wait for 5h resetTime
  snap = makeMockSnapshot({ g5h: 0.05, gw: 0.5 });
  ev = evaluateTaskQuota(snap, { modelGroup: 'Gemini Models', min5hPct: 20, minWeeklyPct: 5, pause5hPct: 2, pauseWeeklyPct: 1 });
  assert.equal(ev.ready, false);
  assert.equal(ev.expectedResetAt, '2027-01-01T16:00:00Z');

  // 5h FULL (100%), weekly LOW (3% < 5%) -> blocked on weekly resetTime!
  snap = makeMockSnapshot({ g5h: 1.0, gw: 0.03 });
  ev = evaluateTaskQuota(snap, { modelGroup: 'Gemini Models', min5hPct: 20, minWeeklyPct: 5, pause5hPct: 2, pauseWeeklyPct: 1 });
  assert.equal(ev.ready, false);
  assert.equal(ev.expectedResetAt, '2027-01-03T12:00:00Z');
  assert.match(ev.blockedReason, /weekly/i);

  // Proto3 omitted 0.0 on both 5h and weekly -> picks LATER resetTime
  snap = makeMockSnapshot({ g5h: 0.0, gw: 0.0, omitZero: true });
  ev = evaluateTaskQuota(snap, { modelGroup: 'Gemini Models', min5hPct: 20, minWeeklyPct: 5, pause5hPct: 2, pauseWeeklyPct: 1 });
  assert.equal(ev.ready, false);
  assert.equal(ev.exhausted, true);
  assert.equal(ev.pct5h, 0);
  assert.equal(ev.pctWeekly, 0);
  assert.equal(ev.expectedResetAt, '2027-01-03T12:00:00Z');

  // ALL mode blocks when 3p weekly is low
  snap = makeMockSnapshot({ g5h: 1.0, gw: 1.0, c5h: 1.0, cw: 0.02 });
  ev = evaluateTaskQuota(snap, { modelGroup: 'all', min5hPct: 20, minWeeklyPct: 5 });
  assert.equal(ev.ready, false);
  assert.equal(ev.expectedResetAt, '2027-01-04T08:00:00Z');
  console.log('[PASS] Dual-window (5h + weekly) evaluation');
}

// 3. Subprocess Hook & CLI tests (isolated temp state dir, no LS required)
const tempDir = mkdtempSync(join(tmpdir(), 'qar-ci-'));
try {
  process.env.QUOTA_AUTO_RESUME_DATA_DIR = tempDir;
  const runHook = (payload) => {
    const out = execFileSync(process.execPath, [join(PLUGIN_ROOT, 'hooks', 'quota-hook.mjs')], {
      input: JSON.stringify(payload),
      encoding: 'utf8',
      env: { ...process.env, QUOTA_AUTO_RESUME_DATA_DIR: tempDir, ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1' },
    });
    return JSON.parse(out);
  };

  assert.deepEqual(runHook({ hookEventName: 'PreInvocation', conversationId: 'unmanaged', invocationNum: 0 }), {});

  let state = storeMod.loadState();
  storeMod.upsertTask(state, 'conv-1', { status: 'armed', modelGroup: 'Gemini Models', min5hPct: 20, minWeeklyPct: 5, pause5hPct: 2, pauseWeeklyPct: 1, proactivePause: true });
  storeMod.saveState(state);
  storeMod.saveQuotaCache(makeMockSnapshot({ g5h: 0.01, gw: 0.5 }));

  // Disarm hint on invocationNum=0 passes through
  assert.deepEqual(runHook({ hookEventName: 'PreInvocation', conversationId: 'conv-1', invocationNum: 0, lastUserInput: '请关闭自动续跑' }), {});

  // Low 5h pauses gracefully
  const pauseRes = runHook({ hookEventName: 'PreInvocation', conversationId: 'conv-1', invocationNum: 1, modelName: 'MODEL_PLACEHOLDER_M535' });
  assert.equal(pauseRes.terminationBehavior, 'terminate');
  assert.equal(storeMod.loadState().tasks['conv-1'].status, 'waiting_quota');

  // Stop after PreInvocation termination preserves waiting_quota
  assert.deepEqual(runHook({ hookEventName: 'Stop', conversationId: 'conv-1', terminationReason: 'TERMINAL_CUSTOM_HOOK' }), {});
  assert.equal(storeMod.loadState().tasks['conv-1'].status, 'waiting_quota');

  // Weekly exhaustion pauses proactively even if 5h is 100%
  state = storeMod.loadState();
  storeMod.upsertTask(state, 'conv-2', { status: 'armed', modelGroup: 'Gemini Models', pause5hPct: 2, pauseWeeklyPct: 1, proactivePause: true });
  storeMod.saveState(state);
  storeMod.saveQuotaCache(makeMockSnapshot({ g5h: 1.0, gw: 0.005 }));
  assert.equal(runHook({ hookEventName: 'PreInvocation', conversationId: 'conv-2', invocationNum: 1 }).terminationBehavior, 'terminate');

  // USER_CANCELED pauses monitoring
  state = storeMod.loadState();
  state.tasks['conv-2'].status = 'armed';
  storeMod.saveState(state);
  runHook({ hookEventName: 'Stop', conversationId: 'conv-2', terminationReason: 'USER_CANCELED' });
  assert.equal(storeMod.loadState().tasks['conv-2'].status, 'paused');

  // 429 ERROR queues waiting_quota
  state = storeMod.loadState();
  state.tasks['conv-2'].status = 'armed';
  storeMod.saveState(state);
  storeMod.saveQuotaCache(makeMockSnapshot({ g5h: 0.5, gw: 0.5 }));
  runHook({ hookEventName: 'Stop', conversationId: 'conv-2', terminationReason: 'ERROR', error: '429 RESOURCE_EXHAUSTED' });
  assert.equal(storeMod.loadState().tasks['conv-2'].status, 'waiting_quota');

  // CLI arm/remove test
  const cliOut = execFileSync(
    process.execPath,
    [join(PLUGIN_ROOT, 'scripts', 'manage.mjs'), 'arm', '--conversation', 'conv-cli', '--min-5h', '25', '--min-weekly', '10'],
    { encoding: 'utf8', env: { ...process.env, QUOTA_AUTO_RESUME_DATA_DIR: tempDir, ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1' } }
  );
  const cliJson = JSON.parse(cliOut);
  assert.equal(cliJson.ok, true);
  assert.equal(cliJson.task.min5hPct, 25);
  assert.equal(cliJson.task.minWeeklyPct, 10);

  console.log('[PASS] Hooks (PreInvocation / Stop) & CLI');
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}

console.log('ALL TESTS PASSED!');
