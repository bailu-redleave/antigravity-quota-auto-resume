import {
  appendHistory,
  clampPct,
  clampPositiveInt,
  getStatePath,
  loadState,
  saveQuotaCache,
  saveState,
  upsertTask,
} from '../lib/store.mjs';
import { getConversation } from '../lib/ls_client.mjs';
import { evaluateTaskQuota, fetchNormalizedQuota, formatBeijingTime } from '../lib/quota.mjs';

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq !== -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = 'true';
        }
      }
    } else {
      positional.push(token);
    }
  }
  return { command: positional[0] || 'status', positional: positional.slice(1), flags };
}

function resolveConversationId(flags, positional) {
  return flags.conversation || flags.cid || positional[0] || process.env.ANTIGRAVITY_CONVERSATION_ID || '';
}

function parseBool(v, fallback) {
  if (v === undefined) return fallback;
  if (v === true || v === 'true' || v === '1' || v === 'yes') return true;
  if (v === false || v === 'false' || v === '0' || v === 'no') return false;
  return fallback;
}

async function enrichConversationTitle(cid) {
  if (!cid) return { title: '', projectId: '' };
  const res = await getConversation(cid, { timeoutMs: 3000 });
  if (!res.ok || !res.data) return { title: '', projectId: '' };
  const c = res.data;
  return {
    title: c.annotations?.title || c.state?.summary || '',
    projectId: c.metadata?.projectId || '',
    runState: c.state?.runState || '',
  };
}

async function main() {
  const { command, positional, flags } = parseArgs(process.argv.slice(2));
  const state = loadState();

  if (command === 'quota') {
    const qRes = await fetchNormalizedQuota();
    if (!qRes.ok) {
      console.log(JSON.stringify({ ok: false, error: qRes.error }, null, 2));
      process.exit(1);
    }
    saveQuotaCache(qRes.snapshot);
    const out = {
      ok: true,
      fetchedAt: qRes.snapshot.fetchedAt,
      source: qRes.snapshot.source,
      tier: qRes.snapshot.tier,
      groups: qRes.snapshot.groups.map((g) => ({
        displayName: g.displayName,
        description: g.description,
        window5h: g.bucket5h.present
          ? {
              remainingPct: g.bucket5h.remainingPct,
              resetTime: g.bucket5h.resetTime,
              resetTimeBeijing: formatBeijingTime(g.bucket5h.resetTime),
            }
          : null,
        windowWeekly: g.bucketWeekly.present
          ? {
              remainingPct: g.bucketWeekly.remainingPct,
              resetTime: g.bucketWeekly.resetTime,
              resetTimeBeijing: formatBeijingTime(g.bucketWeekly.resetTime),
            }
          : null,
      })),
    };
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  if (command === 'arm' || command === 'wait') {
    const cid = resolveConversationId(flags, positional);
    if (!cid) {
      console.error('Error: missing conversationId (pass --conversation=<id> or run inside a conversation)');
      process.exit(1);
    }
    const convInfo = await enrichConversationTitle(cid);
    const targetStatus = command === 'wait' ? 'waiting_quota' : 'armed';
    const patch = {
      status: targetStatus,
      title: flags.title || convInfo.title || state.tasks[cid]?.title || '',
      projectId: convInfo.projectId || state.tasks[cid]?.projectId || '',
      lastObservedRunState: convInfo.runState || state.tasks[cid]?.lastObservedRunState || null,
      lastError: null,
    };
    if (flags.group !== undefined) patch.modelGroup = flags.group;
    if (flags.model !== undefined) patch.modelName = flags.model;
    if (flags['resume-model'] !== undefined) patch.resumeModel = flags['resume-model'];
    if (flags['min-5h'] !== undefined) patch.min5hPct = clampPct(flags['min-5h'], state.settings.defaultMin5hPct);
    if (flags['min-weekly'] !== undefined) {
      patch.minWeeklyPct = clampPct(flags['min-weekly'], state.settings.defaultMinWeeklyPct);
    }
    if (flags['pause-5h'] !== undefined) {
      patch.pause5hPct = clampPct(flags['pause-5h'], state.settings.defaultPause5hPct);
    }
    if (flags['pause-weekly'] !== undefined) {
      patch.pauseWeeklyPct = clampPct(flags['pause-weekly'], state.settings.defaultPauseWeeklyPct);
    }
    if (flags['proactive-pause'] !== undefined) {
      patch.proactivePause = parseBool(flags['proactive-pause'], true);
    }
    if (flags['max-resumes'] !== undefined) {
      patch.maxResumes = clampPositiveInt(flags['max-resumes'], state.settings.defaultMaxResumes, 1, 500);
    }
    if (flags.cooldown !== undefined) {
      patch.cooldownSec = clampPositiveInt(flags.cooldown, state.settings.defaultCooldownSec, 15, 86400);
    }
    if (flags.prompt !== undefined) patch.resumePrompt = flags.prompt;
    if (command === 'wait') {
      patch.lastInterruptedAt = new Date().toISOString();
      patch.lastInterruptReason = flags.reason || '手动加入等待配额恢复队列';
    }

    const task = upsertTask(state, cid, patch);
    const qRes = await fetchNormalizedQuota({ timeoutMs: 3000 });
    let evalRes = null;
    if (qRes.ok && qRes.snapshot) {
      saveQuotaCache(qRes.snapshot);
      evalRes = evaluateTaskQuota(qRes.snapshot, task);
      task.expectedResetAt = evalRes.expectedResetAt;
      task.blockedReason = evalRes.blockedReason;
      task.lastQuotaSnapshot = {
        time: qRes.snapshot.fetchedAt,
        groupName: evalRes.groupName,
        pct5h: evalRes.pct5h,
        pctWeekly: evalRes.pctWeekly,
        reset5h: evalRes.reset5h,
        resetWeekly: evalRes.resetWeekly,
      };
    }

    appendHistory(
      state,
      command === 'wait' ? 'queued-wait' : 'armed',
      cid,
      `${command === 'wait' ? '加入等待队列' : '开启托管监控'} (group=${task.modelGroup}, 5h>=${task.min5hPct}%, weekly>=${task.minWeeklyPct}%)`
    );
    saveState(state);
    console.log(
      JSON.stringify(
        {
          ok: true,
          action: command,
          statePath: getStatePath(),
          task,
          quotaEvaluation: evalRes,
        },
        null,
        2
      )
    );
    return;
  }

  if (command === 'complete' || command === 'pause' || command === 'remove') {
    const cid = resolveConversationId(flags, positional);
    if (!cid) {
      console.error('Error: missing conversationId');
      process.exit(1);
    }
    const existing = state.tasks[cid];
    if (!existing) {
      console.log(JSON.stringify({ ok: true, action: command, message: 'Task not found (already removed)', conversationId: cid }, null, 2));
      return;
    }
    if (command === 'remove') {
      delete state.tasks[cid];
      appendHistory(state, 'removed', cid, '已移除自动续跑托管任务');
    } else if (command === 'complete') {
      existing.status = 'completed';
      existing.blockedReason = null;
      existing.updatedAt = new Date().toISOString();
      appendHistory(state, 'completed', cid, '任务已标记完成，停止自动续跑');
    } else if (command === 'pause') {
      existing.status = 'paused';
      existing.updatedAt = new Date().toISOString();
      appendHistory(state, 'paused', cid, '已暂停自动续跑托管');
    }
    saveState(state);
    console.log(JSON.stringify({ ok: true, action: command, conversationId: cid, task: state.tasks[cid] || null }, null, 2));
    return;
  }

  if (command === 'status' || command === 'list') {
    const qRes = await fetchNormalizedQuota({ timeoutMs: 3000 });
    if (qRes.ok && qRes.snapshot) {
      saveQuotaCache(qRes.snapshot);
    }
    const tasks = Object.values(state.tasks).map((t) => ({
      ...t,
      liveEvaluation: qRes.ok && qRes.snapshot ? evaluateTaskQuota(qRes.snapshot, t) : null,
    }));
    console.log(
      JSON.stringify(
        {
          ok: true,
          statePath: getStatePath(),
          watcherMeta: state.watcherMeta,
          settings: state.settings,
          quota: qRes.ok ? qRes.snapshot : { error: qRes.error },
          tasks,
          recentHistory: state.history.slice(0, 15),
        },
        null,
        2
      )
    );
    return;
  }

  console.error(
    `Unknown command: ${command}\nUsage: node manage.mjs <arm|wait|status|quota|complete|pause|remove> [--conversation=<id>] [--group=<auto|Gemini Models|Claude and GPT models|all>] [--min-5h=20] [--min-weekly=5] [--pause-5h=2] [--pause-weekly=1] [--max-resumes=10] [--cooldown=180] [--prompt="..."]`
  );
  process.exit(1);
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exit(1);
});
