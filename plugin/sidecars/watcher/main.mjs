import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarApp } from 'sidecar_sdk';
import {
  DEFAULT_SETTINGS,
  appendHistory,
  clampPct,
  clampPositiveInt,
  getBallBridgePath,
  getBallPosPath,
  getStatePath,
  loadState,
  saveQuotaCache,
  saveState,
  upsertTask,
  writeJsonAtomic,
} from '../../lib/store.mjs';
import { getConversation, listConversations } from '../../lib/ls_client.mjs';
import { evaluateTaskQuota, fetchNormalizedQuota, formatBeijingTime } from '../../lib/quota.mjs';
import { buildResumeMessage, wakeConversation } from '../../lib/resumer.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = new SidecarApp();

const STARTED_AT = new Date().toISOString();
const BRIDGE_TOKEN = randomBytes(24).toString('hex');
let bridgePort = 0;
let lastQuotaSnapshot = null;
let lastQuotaError = null;
let pollInFlight = false;
let pollTimer = null;

function isNearExpectedReset(tasks, nowMs = Date.now()) {
  for (const t of Object.values(tasks || {})) {
    if (t.status !== 'waiting_quota' || !t.expectedResetAt) continue;
    const resetMs = Date.parse(t.expectedResetAt);
    if (!Number.isFinite(resetMs)) continue;
    const delta = resetMs - nowMs;
    if (delta <= 120000 && delta >= -300000) {
      return true;
    }
  }
  return false;
}

function commitTaskMutation(cid, mutator, historyEntry = null) {
  const fresh = loadState();
  const t = fresh.tasks[cid];
  if (!t) return null;
  mutator(t, fresh);
  if (historyEntry) {
    appendHistory(fresh, historyEntry.event, cid, historyEntry.detail);
  }
  saveState(fresh);
  return t;
}

async function attemptResumeTask(taskSnapshot, quotaSnapshot, options = {}) {
  const cid = taskSnapshot.conversationId;
  const manual = Boolean(options.manual);
  const bypassQuotaCheck = Boolean(options.bypassQuotaCheck);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const convRes = await getConversation(cid, { timeoutMs: 4000 });
  if (!convRes.ok) {
    if (convRes.status === 404 || /not found/i.test(String(convRes.error || ''))) {
      const errMsg = '目标会话不存在或已被删除';
      commitTaskMutation(
        cid,
        (t) => {
          t.status = 'failed';
          t.lastError = errMsg;
          t.blockedReason = errMsg;
          t.updatedAt = nowIso;
        },
        { event: 'error', detail: errMsg }
      );
      return { ok: false, error: errMsg };
    }
    const errMsg = `查询会话状态失败: ${convRes.error}`;
    commitTaskMutation(cid, (t) => {
      t.lastError = errMsg;
      t.updatedAt = nowIso;
    });
    return { ok: false, error: errMsg };
  }

  const conv = convRes.data || {};
  const runState = conv.state?.runState || '';
  const archived = Boolean(conv.annotations?.archived);
  const liveTitle = conv.annotations?.title || conv.state?.summary || '';
  const liveProjectId = conv.metadata?.projectId || '';

  commitTaskMutation(cid, (t) => {
    t.lastObservedRunState = runState;
    if (liveTitle) t.title = liveTitle;
    if (liveProjectId) t.projectId = liveProjectId;
  });

  if (archived && !manual) {
    const msg = '目标会话已归档，停止自动续跑';
    commitTaskMutation(
      cid,
      (t) => {
        t.status = 'paused';
        t.blockedReason = msg;
        t.updatedAt = nowIso;
      },
      { event: 'paused-archived', detail: msg }
    );
    return { ok: false, error: msg };
  }

  if (runState === 'RUN_STATE_RUNNING' || runState === 'RUN_STATE_CANCELLING') {
    commitTaskMutation(
      cid,
      (t) => {
        if (t.status === 'waiting_quota') {
          t.status = 'armed';
          t.blockedReason = null;
          t.lastActiveAt = nowIso;
          t.updatedAt = nowIso;
        }
      },
      taskSnapshot.status === 'waiting_quota'
        ? { event: 'already-running', detail: '检测到会话正在运行中，保持长期监控' }
        : null
    );
    return { ok: false, skipped: true, reason: `会话当前正在运行 (${runState})` };
  }

  const freshState = loadState();
  const task = freshState.tasks[cid];
  if (!task) return { ok: false, skipped: true, reason: '任务已被移除' };
  if (!manual && task.status !== 'waiting_quota') {
    return { ok: false, skipped: true, reason: `任务状态已变为 ${task.status}` };
  }

  if (!manual) {
    if ((task.resumeCount || 0) >= (task.maxResumes || DEFAULT_SETTINGS.defaultMaxResumes)) {
      const msg = `已达到最大自动续跑次数上限 (${task.maxResumes})`;
      commitTaskMutation(
        cid,
        (t) => {
          t.status = 'paused';
          t.blockedReason = msg;
          t.updatedAt = nowIso;
        },
        { event: 'paused-limit', detail: msg }
      );
      return { ok: false, error: msg };
    }
    if (task.lastResumedAt) {
      const elapsedSec = (nowMs - Date.parse(task.lastResumedAt)) / 1000;
      const cd = task.cooldownSec || DEFAULT_SETTINGS.defaultCooldownSec;
      if (Number.isFinite(elapsedSec) && elapsedSec < cd) {
        const remain = Math.ceil(cd - elapsedSec);
        const msg = `冷却保护中，剩余 ${remain} 秒后可再次续跑`;
        commitTaskMutation(cid, (t) => {
          t.blockedReason = msg;
        });
        return { ok: false, skipped: true, reason: msg };
      }
    }
  }

  const evalRes = quotaSnapshot ? evaluateTaskQuota(quotaSnapshot, task) : null;
  if (!bypassQuotaCheck) {
    if (!evalRes || !evalRes.ok || !evalRes.ready) {
      const msg = evalRes?.blockedReason || '双窗口配额尚未达标';
      commitTaskMutation(cid, (t) => {
        t.blockedReason = msg;
        t.expectedResetAt = evalRes?.expectedResetAt || t.expectedResetAt;
      });
      return { ok: false, skipped: true, reason: msg };
    }
  }

  const msg = buildResumeMessage(task, evalRes);
  const resumeMode = options.resumeMode || freshState.settings?.resumeMode || 'auto';
  const wakeRes = await wakeConversation(cid, msg, {
    resumeMode,
    resumeModel: task.resumeModel || '',
  });

  if (!wakeRes.ok) {
    const errText = `唤醒失败: ${wakeRes.error}`;
    commitTaskMutation(
      cid,
      (t) => {
        t.lastError = wakeRes.error;
        t.blockedReason = errText;
        t.updatedAt = new Date().toISOString();
      },
      { event: 'resume-failed', detail: errText }
    );
    return { ok: false, error: wakeRes.error, method: wakeRes.method };
  }

  const doneIso = new Date().toISOString();
  const nextCount = (task.resumeCount || 0) + 1;
  const fallbackNote = wakeRes.fallbackFrom ? `（由 --as-user 回退：${wakeRes.fallbackFrom}）` : '';
  commitTaskMutation(
    cid,
    (t) => {
      t.resumeCount = (t.resumeCount || 0) + 1;
      t.lastResumedAt = doneIso;
      t.lastActiveAt = doneIso;
      t.lastResumeMethod = wakeRes.method;
      t.lastError = null;
      t.blockedReason = null;
      t.expectedResetAt = null;
      t.status = 'armed';
      t.updatedAt = doneIso;
    },
    {
      event: manual ? 'resumed-manual-now' : 'resumed',
      detail: `成功唤醒对话继续执行（第 ${nextCount}/${task.maxResumes} 次，方式=${wakeRes.method}${fallbackNote}，5h=${evalRes?.pct5h ?? 'N/A'}%，weekly=${evalRes?.pctWeekly ?? 'N/A'}%）`,
    }
  );
  return {
    ok: true,
    method: wakeRes.method,
    fallbackFrom: wakeRes.fallbackFrom || null,
    resumeCount: nextCount,
  };
}

async function pollOnce() {
  if (pollInFlight) return { skipped: true };
  pollInFlight = true;
  try {
    const qRes = await fetchNormalizedQuota({ timeoutMs: 4500 });
    const nowIso = new Date().toISOString();

    const metaState = loadState();
    metaState.watcherMeta = {
      pid: process.pid,
      startedAt: STARTED_AT,
      lastPollAt: nowIso,
      lastError: qRes.ok ? null : qRes.error,
      bridgePort,
    };
    saveState(metaState);

    if (!qRes.ok || !qRes.snapshot) {
      lastQuotaError = qRes.error;
      return { ok: false, error: qRes.error };
    }

    lastQuotaSnapshot = qRes.snapshot;
    lastQuotaError = null;
    saveQuotaCache(qRes.snapshot);

    const activeTasks = Object.values(metaState.tasks).filter(
      (t) => t.status === 'armed' || t.status === 'waiting_quota'
    );

    for (const taskSnap of activeTasks) {
      const cid = taskSnap.conversationId;
      const evalRes = evaluateTaskQuota(qRes.snapshot, taskSnap);
      const qSnapObj = {
        time: qRes.snapshot.fetchedAt,
        groupName: evalRes.groupName,
        pct5h: evalRes.pct5h,
        pctWeekly: evalRes.pctWeekly,
        reset5h: evalRes.reset5h,
        resetWeekly: evalRes.resetWeekly,
      };

      const convRes = await getConversation(cid, { timeoutMs: 3500 });
      let currentStatus = taskSnap.status;

      if (convRes.ok && convRes.data) {
        const c = convRes.data;
        const runState = c.state?.runState || '';
        const liveTitle = c.annotations?.title || c.state?.summary || '';
        const liveProjectId = c.metadata?.projectId || '';

        if (runState === 'RUN_STATE_RUNNING') {
          commitTaskMutation(
            cid,
            (t) => {
              t.lastQuotaSnapshot = qSnapObj;
              t.lastObservedRunState = runState;
              if (liveTitle) t.title = liveTitle;
              if (liveProjectId) t.projectId = liveProjectId;
              t.lastActiveAt = nowIso;
              if (t.status === 'waiting_quota') {
                t.status = 'armed';
                t.blockedReason = null;
              }
            },
            taskSnap.status === 'waiting_quota'
              ? { event: 'active-detected', detail: '检测到会话已重新运行，保持长期监控' }
              : null
          );
          continue;
        }

        if (taskSnap.status === 'armed' && runState === 'RUN_STATE_IDLE' && evalRes.ok && evalRes.exhausted) {
          const reason = `Sidecar 兜底捕获：会话空闲且${evalRes.pauseReason || '双窗口配额触底'}`;
          commitTaskMutation(
            cid,
            (t) => {
              t.lastQuotaSnapshot = qSnapObj;
              t.lastObservedRunState = runState;
              if (liveTitle) t.title = liveTitle;
              if (liveProjectId) t.projectId = liveProjectId;
              if (t.status === 'armed') {
                t.status = 'waiting_quota';
                t.lastInterruptedAt = nowIso;
                t.lastInterruptReason = reason;
                t.blockedReason = evalRes.blockedReason || evalRes.pauseReason;
                t.expectedResetAt = evalRes.expectedResetAt;
                t.updatedAt = nowIso;
              }
            },
            {
              event: 'interrupted-fallback',
              detail: `${reason}，预计重置 ${formatBeijingTime(evalRes.expectedResetAt)}`,
            }
          );
          continue;
        }

        const updated = commitTaskMutation(cid, (t) => {
          t.lastQuotaSnapshot = qSnapObj;
          t.lastObservedRunState = runState;
          if (liveTitle) t.title = liveTitle;
          if (liveProjectId) t.projectId = liveProjectId;
        });
        if (!updated) continue;
        currentStatus = updated.status;
      } else {
        const updated = commitTaskMutation(cid, (t) => {
          t.lastQuotaSnapshot = qSnapObj;
        });
        if (!updated) continue;
        currentStatus = updated.status;
      }

      if (currentStatus === 'waiting_quota') {
        if (!evalRes.ok || !evalRes.ready) {
          commitTaskMutation(cid, (t) => {
            t.blockedReason = evalRes.blockedReason || '等待双窗口配额恢复';
            t.expectedResetAt = evalRes.expectedResetAt;
          });
          continue;
        }
        await attemptResumeTask(taskSnap, qRes.snapshot, { manual: false });
      }
    }

    return { ok: true, polledAt: nowIso, activeCount: activeTasks.length };
  } catch (err) {
    console.error('[quota-auto-resume] pollOnce error:', err);
    return { ok: false, error: err?.message || String(err) };
  } finally {
    pollInFlight = false;
    scheduleNextPoll();
  }
}

function scheduleNextPoll() {
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  const state = loadState();
  const baseSec = clampPositiveInt(state.settings?.pollIntervalSec, DEFAULT_SETTINGS.pollIntervalSec, 10, 600);
  const fastSec = clampPositiveInt(state.settings?.fastPollIntervalSec, DEFAULT_SETTINGS.fastPollIntervalSec, 5, 60);
  const delaySec = isNearExpectedReset(state.tasks) ? Math.min(baseSec, fastSec) : baseSec;
  pollTimer = setTimeout(() => {
    pollOnce();
  }, delaySec * 1000);
}

// ============================================================================
// Shared Business Handlers (used by both Aux Pane SidecarApp & Floating Ball)
// ============================================================================

async function handleDashboard(data = {}) {
  const qRes = await fetchNormalizedQuota({ timeoutMs: 4000 });
  if (qRes.ok && qRes.snapshot) {
    lastQuotaSnapshot = qRes.snapshot;
    lastQuotaError = null;
    saveQuotaCache(qRes.snapshot);
  } else if (!lastQuotaSnapshot) {
    lastQuotaError = qRes.error;
  }

  const convListRes = await listConversations({ pageSize: 40, includeArchived: false }, { timeoutMs: 4000 });
  const state = loadState();
  const currentConversationId = data?.conversationId || app.config?.conversationId || '';

  const tasks = Object.values(state.tasks)
    .map((t) => ({
      ...t,
      liveEvaluation: lastQuotaSnapshot ? evaluateTaskQuota(lastQuotaSnapshot, t) : null,
    }))
    .sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0));

  const conversations = (convListRes.ok ? convListRes.data?.conversations || [] : []).map((c) => ({
    id: c.id,
    title: c.annotations?.title || c.state?.summary || '(无标题对话)',
    projectId: c.metadata?.projectId || '',
    runState: c.state?.runState || 'RUN_STATE_IDLE',
    updateTime: c.state?.updateTime || c.metadata?.createTime || '',
    managedStatus: state.tasks[c.id]?.status || null,
  }));

  return {
    ok: true,
    platform: process.platform,
    timestamp: Date.now(),
    currentConversationId,
    statePath: getStatePath(),
    watcherMeta: { ...state.watcherMeta, bridgePort },
    settings: state.settings,
    quota: lastQuotaSnapshot,
    quotaError: lastQuotaError,
    tasks,
    conversations,
    history: state.history.slice(0, 40),
  };
}

async function handleTaskUpsert(data = {}) {
  const cid = String(data?.conversationId || app.config?.conversationId || '').trim();
  if (!cid) return { ok: false, error: '请选择一个对话' };

  const state = loadState();
  const mode = data?.mode === 'wait' || data?.startWaiting ? 'waiting_quota' : data?.status || 'armed';
  const convRes = await getConversation(cid, { timeoutMs: 3000 });
  const conv = convRes.ok ? convRes.data : null;

  const patch = {
    status: mode,
    title: data?.title || conv?.annotations?.title || conv?.state?.summary || state.tasks[cid]?.title || '',
    projectId: conv?.metadata?.projectId || state.tasks[cid]?.projectId || '',
    lastObservedRunState: conv?.state?.runState || state.tasks[cid]?.lastObservedRunState || null,
    lastError: null,
  };
  if (data?.modelGroup !== undefined) patch.modelGroup = String(data.modelGroup || 'auto');
  if (data?.modelName !== undefined) patch.modelName = String(data.modelName || '');
  if (data?.resumeModel !== undefined) patch.resumeModel = String(data.resumeModel || '');
  if (data?.min5hPct !== undefined) patch.min5hPct = clampPct(data.min5hPct, state.settings.defaultMin5hPct);
  if (data?.minWeeklyPct !== undefined) {
    patch.minWeeklyPct = clampPct(data.minWeeklyPct, state.settings.defaultMinWeeklyPct);
  }
  if (data?.pause5hPct !== undefined) {
    patch.pause5hPct = clampPct(data.pause5hPct, state.settings.defaultPause5hPct);
  }
  if (data?.pauseWeeklyPct !== undefined) {
    patch.pauseWeeklyPct = clampPct(data.pauseWeeklyPct, state.settings.defaultPauseWeeklyPct);
  }
  if (data?.proactivePause !== undefined) patch.proactivePause = Boolean(data.proactivePause);
  if (data?.maxResumes !== undefined) {
    patch.maxResumes = clampPositiveInt(data.maxResumes, state.settings.defaultMaxResumes, 1, 500);
  }
  if (data?.cooldownSec !== undefined) {
    patch.cooldownSec = clampPositiveInt(data.cooldownSec, state.settings.defaultCooldownSec, 15, 86400);
  }
  if (data?.resumePrompt !== undefined && String(data.resumePrompt).trim()) {
    patch.resumePrompt = String(data.resumePrompt).trim();
  }
  if (mode === 'waiting_quota') {
    patch.lastInterruptedAt = new Date().toISOString();
    patch.lastInterruptReason = data?.reason || '已加入等待双窗口恢复队列';
  }

  const task = upsertTask(state, cid, patch);
  if (lastQuotaSnapshot) {
    const ev = evaluateTaskQuota(lastQuotaSnapshot, task);
    task.expectedResetAt = ev.expectedResetAt;
    task.blockedReason = ev.blockedReason;
  }

  appendHistory(
    state,
    mode === 'waiting_quota' ? 'queued-wait' : 'armed',
    cid,
    `已添加/更新长期监控「${task.title || cid}」(状态=${mode}, 5h>=${task.min5hPct}%, weekly>=${task.minWeeklyPct}%)`
  );
  saveState(state);
  scheduleNextPoll();
  return { ok: true, task };
}

async function handleTaskAction(data = {}) {
  const cid = String(data?.conversationId || '').trim();
  const action = String(data?.action || '').trim();
  if (!cid || !action) return { ok: false, error: '缺少 conversationId 或 action' };

  const state = loadState();
  const task = state.tasks[cid];
  if (!task) return { ok: false, error: '未找到该监控任务' };

  if (action === 'remove') {
    delete state.tasks[cid];
    appendHistory(state, 'removed', cid, `已移出监控列表「${task.title || cid}」`);
    saveState(state);
    return { ok: true };
  }
  if (action === 'pause') {
    task.status = 'paused';
    task.updatedAt = new Date().toISOString();
    appendHistory(state, 'paused', cid, `已暂停监控「${task.title || cid}」`);
    saveState(state);
    return { ok: true, task };
  }
  if (action === 'complete') {
    task.status = 'completed';
    task.blockedReason = null;
    task.updatedAt = new Date().toISOString();
    appendHistory(state, 'completed', cid, `已标记完成「${task.title || cid}」`);
    saveState(state);
    return { ok: true, task };
  }
  if (action === 'arm') {
    task.status = 'armed';
    task.lastError = null;
    task.blockedReason = null;
    task.updatedAt = new Date().toISOString();
    appendHistory(state, 'armed', cid, `已恢复长期监控「${task.title || cid}」`);
    saveState(state);
    return { ok: true, task };
  }
  if (action === 'wait') {
    task.status = 'waiting_quota';
    task.lastInterruptedAt = new Date().toISOString();
    task.lastInterruptReason = '手动切入等待双窗口恢复队列';
    task.updatedAt = new Date().toISOString();
    appendHistory(state, 'queued-wait', cid, `切入等待双窗口恢复「${task.title || cid}」`);
    saveState(state);
    scheduleNextPoll();
    return { ok: true, task };
  }
  if (action === 'resume-now') {
    const qRes = await fetchNormalizedQuota({ timeoutMs: 4000 });
    const snap = qRes.ok ? qRes.snapshot : lastQuotaSnapshot;
    const res = await attemptResumeTask(task, snap, {
      manual: true,
      bypassQuotaCheck: Boolean(data?.bypassQuotaCheck),
      resumeMode: data?.resumeMode,
    });
    const updated = loadState().tasks[cid] || null;
    return { ...res, task: updated };
  }

  return { ok: false, error: `未知 action: ${action}` };
}

function handleSettingsUpdate(data = {}) {
  const state = loadState();
  const s = state.settings;
  if (data?.pollIntervalSec !== undefined) {
    s.pollIntervalSec = clampPositiveInt(data.pollIntervalSec, s.pollIntervalSec, 10, 600);
  }
  if (data?.defaultMin5hPct !== undefined) s.defaultMin5hPct = clampPct(data.defaultMin5hPct, s.defaultMin5hPct);
  if (data?.defaultMinWeeklyPct !== undefined) {
    s.defaultMinWeeklyPct = clampPct(data.defaultMinWeeklyPct, s.defaultMinWeeklyPct);
  }
  if (data?.defaultPause5hPct !== undefined) {
    s.defaultPause5hPct = clampPct(data.defaultPause5hPct, s.defaultPause5hPct);
  }
  if (data?.defaultPauseWeeklyPct !== undefined) {
    s.defaultPauseWeeklyPct = clampPct(data.defaultPauseWeeklyPct, s.defaultPauseWeeklyPct);
  }
  if (data?.defaultProactivePause !== undefined) {
    s.defaultProactivePause = Boolean(data.defaultProactivePause);
  }
  if (data?.defaultMaxResumes !== undefined) {
    s.defaultMaxResumes = clampPositiveInt(data.defaultMaxResumes, s.defaultMaxResumes, 1, 500);
  }
  if (data?.defaultCooldownSec !== undefined) {
    s.defaultCooldownSec = clampPositiveInt(data.defaultCooldownSec, s.defaultCooldownSec, 15, 86400);
  }
  if (data?.defaultResumePrompt !== undefined && String(data.defaultResumePrompt).trim()) {
    s.defaultResumePrompt = String(data.defaultResumePrompt).trim();
  }
  if (data?.resumeMode && ['auto', 'as-user-only', 'agent-message'].includes(data.resumeMode)) {
    s.resumeMode = data.resumeMode;
  }
  if (data?.floatingBallEnabled !== undefined) {
    s.floatingBallEnabled = Boolean(data.floatingBallEnabled);
  }
  appendHistory(state, 'settings-updated', '', '更新了默认双窗口与悬浮球设置');
  saveState(state);
  scheduleNextPoll();
  return { ok: true, settings: s };
}

// ============================================================================
// Desktop Floating Ball Launcher & Loopback Bridge (Windows WPF)
// ============================================================================

let ballChild = null;

function launchFloatingBall(force = false) {
  if (process.platform !== 'win32') {
    return { ok: false, error: '当前桌面悬浮球仅支持 Windows 系统' };
  }
  const scriptPath = join(__dirname, 'floating-ball.ps1');
  if (!existsSync(scriptPath)) {
    return { ok: false, error: '未找到 floating-ball.ps1' };
  }
  const state = loadState();
  if (!force && state.settings?.floatingBallEnabled === false) {
    return { ok: true, skipped: true, reason: 'floatingBallEnabled=false' };
  }
  if (ballChild && !ballChild.killed && ballChild.exitCode === null) {
    return { ok: true, alreadyRunning: true, pid: ballChild.pid };
  }
  try {
    const child = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-WindowStyle',
        'Hidden',
        '-STA',
        '-File',
        scriptPath,
        '-BridgeFile',
        getBallBridgePath(),
        '-PosFile',
        getBallPosPath(),
      ],
      {
        detached: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      }
    );
    ballChild = child;
    child.stderr?.on('data', (chunk) => {
      const text = String(chunk || '').trim();
      if (text) console.error('[floating-ball stderr]', text);
    });
    child.on('exit', (code, signal) => {
      console.log(`[quota-auto-resume] floating ball exited (pid=${child.pid}, code=${code}, signal=${signal})`);
      if (ballChild === child) ballChild = null;
    });
    console.log(`[quota-auto-resume] launched desktop floating ball (pid=${child.pid})`);
    return { ok: true, pid: child.pid };
  } catch (err) {
    console.error('[quota-auto-resume] failed to launch floating ball:', err);
    return { ok: false, error: err?.message || String(err) };
  }
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 1024) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

function startLocalBallBridge() {
  const server = http.createServer(async (req, res) => {
    const respond = (status, obj) => {
      const body = JSON.stringify(obj);
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(body);
    };

    const token = req.headers['x-ball-token'];
    if (token !== BRIDGE_TOKEN) {
      return respond(403, { ok: false, error: 'forbidden' });
    }

    const urlPath = (req.url || '/').split('?')[0];
    try {
      if (req.method === 'GET' && urlPath === '/ball/state') {
        return respond(200, await handleDashboard({}));
      }
      if (req.method === 'POST' && urlPath === '/ball/add') {
        const body = await readJsonBody(req);
        return respond(200, await handleTaskUpsert(body));
      }
      if (req.method === 'POST' && urlPath === '/ball/action') {
        const body = await readJsonBody(req);
        return respond(200, await handleTaskAction(body));
      }
      if (req.method === 'POST' && urlPath === '/ball/settings') {
        const body = await readJsonBody(req);
        return respond(200, handleSettingsUpdate(body));
      }
      if (req.method === 'POST' && urlPath === '/ball/poll') {
        return respond(200, await pollOnce());
      }
      return respond(404, { ok: false, error: 'not found' });
    } catch (err) {
      return respond(500, { ok: false, error: err?.message || String(err) });
    }
  });

  server.listen(0, '127.0.0.1', () => {
    const addr = server.address();
    bridgePort = typeof addr === 'object' && addr ? addr.port : 0;
    writeJsonAtomic(getBallBridgePath(), {
      port: bridgePort,
      token: BRIDGE_TOKEN,
      sidecarPid: process.pid,
      startedAt: STARTED_AT,
    });
    console.log(`[quota-auto-resume] local ball bridge listening on 127.0.0.1:${bridgePort}`);
    // Auto-launch the floating ball on Windows (single-instance mutex ensures no duplicates)
    setTimeout(() => launchFloatingBall(false), 800);
  });
}

// ============================================================================
// Aux Pane Web UI & REST APIs (SidecarApp)
// ============================================================================

app.page('/', () => readFileSync(join(__dirname, 'index.html'), 'utf8'));

app.api('/api/dashboard', (data) => handleDashboard(data), 'GET');
app.api('/api/tasks/upsert', (data) => handleTaskUpsert(data), 'POST');
app.api('/api/tasks/action', (data) => handleTaskAction(data), 'POST');
app.api('/api/settings', (data) => handleSettingsUpdate(data), 'POST');
app.api('/api/poll-now', () => pollOnce(), 'POST');
app.api('/api/ball/open', () => launchFloatingBall(true), 'POST');

console.log(`[quota-auto-resume] watcher starting (pid=${process.pid}, state=${getStatePath()})`);
startLocalBallBridge();
pollOnce();
app.run();
