import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

export const DEFAULT_SETTINGS = {
  pollIntervalSec: 30,
  fastPollIntervalSec: 10,
  defaultMin5hPct: 20,
  defaultMinWeeklyPct: 5,
  defaultPause5hPct: 2,
  defaultPauseWeeklyPct: 1,
  defaultProactivePause: true,
  defaultMaxResumes: 10,
  defaultCooldownSec: 180,
  defaultResumePrompt:
    '配额已恢复充足（5 小时与每周双窗口均已达标）。请检查当前任务进度，从中断处继续完成剩余工作；全部完成后请提醒或关闭本会话的自动续跑托管。',
  resumeMode: 'auto', // 'auto' (prefer --as-user, fallback agent-message) | 'as-user-only' | 'agent-message'
  floatingBallEnabled: true,
};

export const MAX_HISTORY = 120;

export function resolveAppDataDir() {
  if (process.env.ANTIGRAVITY_APP_DATA_DIR) {
    return process.env.ANTIGRAVITY_APP_DATA_DIR;
  }
  if (process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR) {
    return process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR;
  }
  const execDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (execDataDir) {
    for (let d = execDataDir; d !== dirname(d); d = dirname(d)) {
      if (basename(d) === 'sidecar_data') {
        return dirname(d);
      }
    }
  }
  return join(homedir(), '.gemini', 'antigravity');
}

export function getStateDir() {
  if (process.env.QUOTA_AUTO_RESUME_DATA_DIR) {
    return process.env.QUOTA_AUTO_RESUME_DATA_DIR;
  }
  return join(resolveAppDataDir(), 'plugin_data', 'quota-auto-resume');
}

export function getStatePath() {
  return join(getStateDir(), 'state.json');
}

export function getQuotaCachePath() {
  return join(getStateDir(), 'quota_cache.json');
}

export function getBallBridgePath() {
  return join(getStateDir(), 'ball_bridge.json');
}

export function getBallPosPath() {
  return join(getStateDir(), 'ball_pos.json');
}

function ensureDir(dir) {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!existsSync(filePath)) return fallback;
    const raw = readFileSync(filePath, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(filePath, data) {
  ensureDir(dirname(filePath));
  const payload = JSON.stringify(data, null, 2);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  writeFileSync(tmpPath, payload, 'utf8');
  let lastErr = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      renameSync(tmpPath, filePath);
      return;
    } catch (err) {
      lastErr = err;
      // Brief busy-wait retry for transient Windows file handle contention
      const end = Date.now() + 25 * (attempt + 1);
      while (Date.now() < end) {}
    }
  }
  try {
    writeFileSync(filePath, payload, 'utf8');
  } finally {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {}
  }
  if (lastErr && !existsSync(filePath)) {
    throw lastErr;
  }
}

export function createEmptyState() {
  return {
    version: 1,
    settings: { ...DEFAULT_SETTINGS },
    tasks: {},
    history: [],
    watcherMeta: {
      pid: null,
      startedAt: null,
      lastPollAt: null,
      lastError: null,
    },
  };
}

export function loadState() {
  const raw = readJsonSafe(getStatePath(), null);
  if (!raw || typeof raw !== 'object') {
    return createEmptyState();
  }
  return {
    version: 1,
    settings: { ...DEFAULT_SETTINGS, ...(raw.settings || {}) },
    tasks: raw.tasks && typeof raw.tasks === 'object' ? raw.tasks : {},
    history: Array.isArray(raw.history) ? raw.history.slice(0, MAX_HISTORY) : [],
    watcherMeta: {
      pid: null,
      startedAt: null,
      lastPollAt: null,
      lastError: null,
      ...(raw.watcherMeta || {}),
    },
  };
}

export function saveState(state) {
  const normalized = {
    version: 1,
    settings: { ...DEFAULT_SETTINGS, ...(state.settings || {}) },
    tasks: state.tasks && typeof state.tasks === 'object' ? state.tasks : {},
    history: Array.isArray(state.history) ? state.history.slice(0, MAX_HISTORY) : [],
    watcherMeta: state.watcherMeta || {},
  };
  writeJsonAtomic(getStatePath(), normalized);
  return normalized;
}

export function appendHistory(state, event, conversationId, detail) {
  if (!Array.isArray(state.history)) state.history = [];
  state.history.unshift({
    time: new Date().toISOString(),
    event,
    conversationId: conversationId || '',
    detail: String(detail || ''),
  });
  if (state.history.length > MAX_HISTORY) {
    state.history.length = MAX_HISTORY;
  }
}

export function clampPct(val, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(100, Math.round(n * 100) / 100));
}

export function clampPositiveInt(val, fallback, min = 1, max = 100000) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

export function upsertTask(state, conversationId, patch = {}) {
  if (!conversationId || typeof conversationId !== 'string') {
    throw new Error('conversationId is required');
  }
  const now = new Date().toISOString();
  const s = state.settings || DEFAULT_SETTINGS;
  const prev = state.tasks[conversationId];
  const base = prev || {
    conversationId,
    title: '',
    projectId: '',
    status: 'armed',
    modelName: '',
    modelGroup: 'auto',
    min5hPct: s.defaultMin5hPct,
    minWeeklyPct: s.defaultMinWeeklyPct,
    pause5hPct: s.defaultPause5hPct,
    pauseWeeklyPct: s.defaultPauseWeeklyPct,
    proactivePause: s.defaultProactivePause,
    resumePrompt: s.defaultResumePrompt,
    resumeModel: '',
    maxResumes: s.defaultMaxResumes,
    resumeCount: 0,
    cooldownSec: s.defaultCooldownSec,
    createdAt: now,
    updatedAt: now,
    lastActiveAt: now,
    lastInterruptedAt: null,
    lastInterruptReason: null,
    lastResumedAt: null,
    lastResumeMethod: null,
    lastError: null,
    expectedResetAt: null,
    blockedReason: null,
    lastObservedRunState: null,
    lastQuotaSnapshot: null,
  };

  const next = {
    ...base,
    ...patch,
    conversationId,
    updatedAt: now,
  };

  next.min5hPct = clampPct(next.min5hPct, s.defaultMin5hPct);
  next.minWeeklyPct = clampPct(next.minWeeklyPct, s.defaultMinWeeklyPct);
  next.pause5hPct = clampPct(next.pause5hPct, s.defaultPause5hPct);
  next.pauseWeeklyPct = clampPct(next.pauseWeeklyPct, s.defaultPauseWeeklyPct);
  next.maxResumes = clampPositiveInt(next.maxResumes, s.defaultMaxResumes, 1, 500);
  next.cooldownSec = clampPositiveInt(next.cooldownSec, s.defaultCooldownSec, 15, 86400);
  next.proactivePause = next.proactivePause !== false;
  if (typeof next.resumePrompt !== 'string' || !next.resumePrompt.trim()) {
    next.resumePrompt = s.defaultResumePrompt;
  }

  state.tasks[conversationId] = next;
  return next;
}

export function loadQuotaCache() {
  return readJsonSafe(getQuotaCachePath(), null);
}

export function saveQuotaCache(snapshot) {
  writeJsonAtomic(getQuotaCachePath(), snapshot);
}
