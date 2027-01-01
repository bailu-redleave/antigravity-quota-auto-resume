import { readFileSync } from 'node:fs';
import {
  appendHistory,
  loadQuotaCache,
  loadState,
  saveQuotaCache,
  saveState,
} from '../lib/store.mjs';
import {
  QUOTA_ERROR_RE,
  evaluateTaskQuota,
  fetchNormalizedQuota,
  formatBeijingTime,
} from '../lib/quota.mjs';

const CACHE_TTL_MS = 25000;
const DISARM_HINT_RE = /(?:关闭|取消|停止|移除).*(?:续跑|托管|auto.?resume)|disarm|stop auto.?resume/i;

function readStdinJson() {
  try {
    const raw = readFileSync(0, 'utf8');
    if (!raw || !raw.trim()) return {};
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj));
}

async function getFreshQuotaSnapshot(forceLive = false) {
  if (!forceLive) {
    const cached = loadQuotaCache();
    if (cached && cached.fetchedAtMs && Date.now() - cached.fetchedAtMs < CACHE_TTL_MS) {
      return cached;
    }
  }
  const res = await fetchNormalizedQuota({ timeoutMs: 2500 });
  if (res.ok && res.snapshot) {
    try {
      saveQuotaCache(res.snapshot);
    } catch {}
    return res.snapshot;
  }
  return loadQuotaCache();
}

async function handlePreInvocation(payload) {
  const cid = payload.conversationId;
  if (!cid) return {};

  const state = loadState();
  const task = state.tasks[cid];
  if (!task || (task.status !== 'armed' && task.status !== 'waiting_quota')) {
    return {};
  }

  const nowIso = new Date().toISOString();
  task.lastActiveAt = nowIso;
  task.updatedAt = nowIso;
  if (payload.modelName && payload.modelName !== 'auto') {
    task.modelName = payload.modelName;
  }

  const lastUserInput = String(payload.lastUserInput || '');
  const isDisarmRequest = payload.invocationNum === 0 && DISARM_HINT_RE.test(lastUserInput);

  const snapshot = await getFreshQuotaSnapshot(false);
  if (!snapshot) {
    saveState(state);
    return {};
  }

  const evalRes = evaluateTaskQuota(snapshot, task);
  task.lastQuotaSnapshot = {
    time: snapshot.fetchedAt,
    groupName: evalRes.groupName,
    pct5h: evalRes.pct5h,
    pctWeekly: evalRes.pctWeekly,
    reset5h: evalRes.reset5h,
    resetWeekly: evalRes.resetWeekly,
  };

  if (isDisarmRequest) {
    saveState(state);
    return {};
  }

  if (task.status === 'waiting_quota' && evalRes.ready) {
    task.status = 'armed';
    task.blockedReason = null;
    task.expectedResetAt = null;
    appendHistory(state, 'resumed-manual', cid, '用户手动触发且双窗口配额已达标，恢复为托管监控状态');
    saveState(state);
    return {};
  }

  if (task.proactivePause && evalRes.exhausted) {
    const wasWaiting = task.status === 'waiting_quota';
    task.status = 'waiting_quota';
    task.lastInterruptedAt = nowIso;
    task.lastInterruptReason = evalRes.pauseReason || '配额触底（PreInvocation 主动暂停）';
    task.blockedReason = evalRes.blockedReason || evalRes.pauseReason;
    task.expectedResetAt = evalRes.expectedResetAt;
    if (!wasWaiting) {
      appendHistory(
        state,
        'paused-quota',
        cid,
        `PreInvocation 主动暂停：${task.lastInterruptReason}，预计重置 ${formatBeijingTime(evalRes.expectedResetAt)}`
      );
    }
    saveState(state);

    const p5 = evalRes.pct5h !== null ? `${evalRes.pct5h}%` : 'N/A';
    const pw = evalRes.pctWeekly !== null ? `${evalRes.pctWeekly}%` : 'N/A';
    const resetText = formatBeijingTime(evalRes.expectedResetAt);
    return {
      injectSteps: [
        {
          errorMessage: {
            userMessage:
              `⏸️ [Quota Auto-Resume] 已检测到配额触底并自动挂起本次长任务：\n` +
              `- 模型分组：${evalRes.groupName || task.modelGroup}\n` +
              `- 当前剩余：5h = ${p5}（恢复阈值 ${task.min5hPct}%） | Weekly = ${pw}（恢复阈值 ${task.minWeeklyPct}%）\n` +
              `- 预计最早恢复时间：${resetText}\n` +
              `后台 Sidecar 正在零消耗监控双窗口额度，恢复达标后将自动向本对话发送续跑指令（如需取消可在侧边栏面板暂停或发送“关闭自动续跑”）。`,
          },
        },
      ],
      terminationBehavior: 'terminate',
    };
  }

  saveState(state);
  return {};
}

async function handleStop(payload) {
  const cid = payload.conversationId;
  if (!cid) return {};

  const state = loadState();
  const task = state.tasks[cid];
  if (!task || (task.status !== 'armed' && task.status !== 'waiting_quota')) {
    return {};
  }

  const nowIso = new Date().toISOString();
  const reason = String(payload.terminationReason || '');
  const errStr = String(payload.error || '');

  if (payload.modelName && payload.modelName !== 'auto') {
    task.modelName = payload.modelName;
  }
  task.updatedAt = nowIso;

  // If PreInvocation just intentionally terminated this turn to park it for quota recovery, keep waiting_quota.
  if (reason === 'TERMINAL_CUSTOM_HOOK' && task.status === 'waiting_quota') {
    saveState(state);
    return {};
  }

  // Respect explicit user cancellation: pause monitoring so we do not resume a task the user cancelled.
  if (reason === 'USER_CANCELED') {
    task.status = 'paused';
    task.lastInterruptReason = '用户手动停止 (USER_CANCELED)';
    task.blockedReason = null;
    appendHistory(state, 'paused-user', cid, '检测到用户手动取消，已暂停自动续跑');
    saveState(state);
    return {};
  }

  const isErrorStop = reason === 'ERROR' || Boolean(errStr);
  const looksLikeQuotaErr = QUOTA_ERROR_RE.test(errStr);

  // Force live refresh on ERROR stop so we see the exact post-error quota immediately
  const snapshot = await getFreshQuotaSnapshot(isErrorStop);
  const evalRes = snapshot ? evaluateTaskQuota(snapshot, task) : null;

  if (evalRes && evalRes.ok) {
    task.lastQuotaSnapshot = {
      time: snapshot.fetchedAt,
      groupName: evalRes.groupName,
      pct5h: evalRes.pct5h,
      pctWeekly: evalRes.pctWeekly,
      reset5h: evalRes.reset5h,
      resetWeekly: evalRes.resetWeekly,
    };
  }

  const quotaBlocked = Boolean(evalRes && evalRes.ok && (evalRes.exhausted || (isErrorStop && !evalRes.ready)));

  if (looksLikeQuotaErr || quotaBlocked) {
    task.status = 'waiting_quota';
    task.lastInterruptedAt = nowIso;
    task.lastInterruptReason = looksLikeQuotaErr
      ? `执行因配额报错中断 (${reason}): ${errStr.slice(0, 180)}`
      : `执行结束时双窗口配额不足 (${reason}): ${evalRes?.blockedReason || evalRes?.pauseReason || ''}`;
    task.blockedReason = evalRes?.blockedReason || evalRes?.pauseReason || '配额耗尽';
    task.expectedResetAt = evalRes?.expectedResetAt || task.expectedResetAt;
    appendHistory(
      state,
      'interrupted',
      cid,
      `Stop Hook 捕获配额中断：${task.lastInterruptReason}，预计重置 ${formatBeijingTime(task.expectedResetAt)}`
    );
    saveState(state);
    return {};
  }

  // Normal stop while quota is still plenty: stay armed (or user/agent will call complete when finished)
  saveState(state);
  return {};
}

async function main() {
  const payload = readStdinJson();
  const eventName = String(payload.hookEventName || '');
  let result = {};
  if (eventName === 'PreInvocation') {
    result = await handlePreInvocation(payload);
  } else if (eventName === 'Stop') {
    result = await handleStop(payload);
  }
  emit(result);
}

main().catch(() => {
  emit({});
  process.exit(0);
});
