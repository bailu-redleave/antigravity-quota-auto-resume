import { fetchQuotaSummary, fetchUserStatus } from './ls_client.mjs';

export const QUOTA_ERROR_RE =
  /RESOURCE_EXHAUSTED|quota|\b429\b|exhausted your capacity|rate.?limit|limit.?reached|too many requests|配额|额度/i;

function roundPct(fraction) {
  const f = typeof fraction === 'number' && Number.isFinite(fraction) ? Math.max(0, Math.min(1, fraction)) : 0;
  return Math.round(f * 10000) / 100;
}

function normalizeBucket(raw, windowName) {
  if (!raw) {
    return {
      present: false,
      bucketId: null,
      window: windowName,
      remainingFraction: 1,
      remainingPct: 100,
      resetTime: null,
      description: '',
    };
  }
  // In proto3 JSON, remainingFraction === 0.0 may be omitted when the bucket exists.
  const frac = typeof raw.remainingFraction === 'number' && Number.isFinite(raw.remainingFraction)
    ? Math.max(0, Math.min(1, raw.remainingFraction))
    : 0;
  return {
    present: true,
    bucketId: raw.bucketId || null,
    window: raw.window || windowName,
    remainingFraction: frac,
    remainingPct: roundPct(frac),
    resetTime: raw.resetTime || null,
    description: raw.description || '',
  };
}

function buildFallbackGroupsFromConfigs(configs, nowMs = Date.now()) {
  const poolsMap = new Map();
  for (const m of configs || []) {
    if (!m?.quotaInfo) continue;
    const label = String(m.label || m.modelOrAlias?.model || 'Unknown');
    const frac =
      typeof m.quotaInfo.remainingFraction === 'number' && Number.isFinite(m.quotaInfo.remainingFraction)
        ? Math.max(0, Math.min(1, m.quotaInfo.remainingFraction))
        : 0;
    const resetTime = m.quotaInfo.resetTime || null;

    let displayName = 'Gemini Models';
    let description = 'Gemini Models';
    if (/Claude|GPT/i.test(label)) {
      displayName = 'Claude and GPT models';
      description = 'Models within this group: Claude / GPT';
    } else if (/Argon/i.test(label)) {
      displayName = 'Gemini 4 Argon';
      description = 'Models within this group: Gemini 4 Argon';
    }

    const diffHrs = resetTime ? (Date.parse(resetTime) - nowMs) / 3600000 : 0;
    const win = diffHrs > 24 ? 'weekly' : '5h';

    if (!poolsMap.has(displayName)) {
      poolsMap.set(displayName, {
        displayName,
        description,
        buckets: [
          {
            bucketId: `${displayName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${win}`,
            window: win,
            remainingFraction: frac,
            resetTime,
          },
        ],
      });
    } else {
      const grp = poolsMap.get(displayName);
      const existing = grp.buckets.find((b) => b.window === win);
      if (!existing) {
        grp.buckets.push({
          bucketId: `${displayName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${win}`,
          window: win,
          remainingFraction: frac,
          resetTime,
        });
      } else if (frac < existing.remainingFraction) {
        existing.remainingFraction = frac;
        existing.resetTime = resetTime;
      }
    }
  }
  return Array.from(poolsMap.values());
}

export function normalizeQuotaSnapshot(quotaSummaryData, userStatusData, fetchedAtMs = Date.now()) {
  const userStatus = userStatusData?.userStatus || null;
  const configs = userStatus?.cascadeModelConfigData?.clientModelConfigs || [];

  // Map model IDs (e.g. MODEL_PLACEHOLDER_M535) and labels to clean labels
  const modelCatalog = {};
  for (const m of configs) {
    const label = m?.label || '';
    const id = m?.modelOrAlias?.model || m?.modelOrAlias?.alias || '';
    if (id) modelCatalog[id] = label || id;
    if (label) modelCatalog[label] = label;
  }

  let rawGroups = quotaSummaryData?.response?.groups || [];
  let source = 'RetrieveUserQuotaSummary';
  if (!Array.isArray(rawGroups) || rawGroups.length === 0) {
    rawGroups = buildFallbackGroupsFromConfigs(configs, fetchedAtMs);
    source = 'GetUserStatusFallback';
  }

  const groups = rawGroups.map((g) => {
    const buckets = Array.isArray(g.buckets) ? g.buckets : [];
    const raw5h = buckets.find((b) => String(b?.window || '').toLowerCase() === '5h') || null;
    const rawWeekly = buckets.find((b) => String(b?.window || '').toLowerCase() === 'weekly') || null;
    return {
      displayName: g.displayName || 'Unknown Group',
      description: g.description || '',
      bucket5h: normalizeBucket(raw5h, '5h'),
      bucketWeekly: normalizeBucket(rawWeekly, 'weekly'),
      rawBuckets: buckets,
    };
  });

  return {
    fetchedAt: new Date(fetchedAtMs).toISOString(),
    fetchedAtMs,
    source,
    tier: userStatus?.userTier?.name || userStatus?.planStatus?.planInfo?.planName || '',
    email: userStatus?.email || '',
    groups,
    modelCatalog,
  };
}

export async function fetchNormalizedQuota(options = {}) {
  const [summaryRes, statusRes] = await Promise.all([
    fetchQuotaSummary(options),
    fetchUserStatus(options),
  ]);
  if (!summaryRes.ok && !statusRes.ok) {
    return {
      ok: false,
      error: summaryRes.error || statusRes.error || 'Failed to query local Language Server quota',
      snapshot: null,
    };
  }
  const snapshot = normalizeQuotaSnapshot(
    summaryRes.ok ? summaryRes.data : null,
    statusRes.ok ? statusRes.data : null,
    Date.now()
  );
  return { ok: true, error: null, snapshot };
}

function classifyModelFamily(labelOrName) {
  const s = String(labelOrName || '').trim();
  if (!s || /^auto$/i.test(s)) return 'unknown';
  if (/claude|opus|sonnet|haiku|gpt|openai|o1|o3|3p/i.test(s)) return '3p';
  if (/argon/i.test(s)) return 'argon';
  if (/gemini|neon|carbon|helium|hydrogen|orchestrator|flash|pro/i.test(s)) return 'gemini';
  return 'unknown';
}

export function resolveQuotaGroup(snapshot, { modelGroup = 'auto', modelName = '' } = {}) {
  const groups = snapshot?.groups || [];
  if (groups.length === 0) return { mode: 'none', group: null, groups: [], matchedBy: 'empty' };

  const explicit = String(modelGroup || 'auto').trim();
  if (explicit.toLowerCase() === 'all') {
    return { mode: 'all', group: null, groups, matchedBy: 'explicit:all' };
  }

  if (explicit && explicit.toLowerCase() !== 'auto') {
    const exact = groups.find((g) => g.displayName.toLowerCase() === explicit.toLowerCase());
    if (exact) return { mode: 'single', group: exact, groups: [exact], matchedBy: 'explicit:exact' };
    const partial = groups.find((g) => g.displayName.toLowerCase().includes(explicit.toLowerCase()));
    if (partial) return { mode: 'single', group: partial, groups: [partial], matchedBy: 'explicit:partial' };
  }

  const catalog = snapshot?.modelCatalog || {};
  const resolvedLabel = catalog[modelName] || modelName || '';
  const family = classifyModelFamily(resolvedLabel);

  // Direct substring match against group description (e.g. "Gemini Neon" inside description)
  if (resolvedLabel) {
    const baseToken = resolvedLabel.replace(/\s*\([^)]*\)\s*/g, '').trim();
    if (baseToken.length >= 4) {
      const descHit = groups.find((g) =>
        `${g.displayName} ${g.description}`.toLowerCase().includes(baseToken.toLowerCase())
      );
      if (descHit) {
        return { mode: 'single', group: descHit, groups: [descHit], matchedBy: `description:${baseToken}` };
      }
    }
  }

  if (family === '3p') {
    const g3p = groups.find(
      (g) => /claude|gpt/i.test(g.displayName) || String(g.bucket5h?.bucketId || '').startsWith('3p')
    );
    if (g3p) return { mode: 'single', group: g3p, groups: [g3p], matchedBy: 'family:3p' };
  }

  if (family === 'argon') {
    const gArgon = groups.find((g) => /argon/i.test(g.displayName));
    if (gArgon) return { mode: 'single', group: gArgon, groups: [gArgon], matchedBy: 'family:argon' };
  }

  if (family === 'gemini') {
    const gGem = groups.find(
      (g) => /gemini/i.test(g.displayName) && !/argon/i.test(g.displayName)
    );
    if (gGem) return { mode: 'single', group: gGem, groups: [gGem], matchedBy: 'family:gemini' };
  }

  // Fallback: prefer Gemini Models if present, else first group
  const defaultGroup = groups.find((g) => /gemini/i.test(g.displayName)) || groups[0];
  return { mode: 'single', group: defaultGroup, groups: [defaultGroup], matchedBy: 'default' };
}

function laterIso(a, b) {
  if (!a) return b || null;
  if (!b) return a || null;
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (!Number.isFinite(ta)) return b;
  if (!Number.isFinite(tb)) return a;
  return ta >= tb ? a : b;
}

export function evaluateGroupDualWindow(group, thresholds = {}) {
  const min5hPct = thresholds.min5hPct ?? 20;
  const minWeeklyPct = thresholds.minWeeklyPct ?? 5;
  const pause5hPct = thresholds.pause5hPct ?? 2;
  const pauseWeeklyPct = thresholds.pauseWeeklyPct ?? 1;

  const b5 = group.bucket5h || { present: false, remainingPct: 100, resetTime: null };
  const bw = group.bucketWeekly || { present: false, remainingPct: 100, resetTime: null };

  const ok5h = !b5.present || b5.remainingPct >= min5hPct;
  const okWeekly = !bw.present || bw.remainingPct >= minWeeklyPct;
  const ready = ok5h && okWeekly;

  const low5h = b5.present && b5.remainingPct <= pause5hPct;
  const lowWeekly = bw.present && bw.remainingPct <= pauseWeeklyPct;
  const exhausted = low5h || lowWeekly;

  let expectedResetAt = null;
  let blockedReason = null;

  if (!ok5h && !okWeekly) {
    expectedResetAt = laterIso(b5.resetTime, bw.resetTime);
    blockedReason = `${group.displayName}: 5h (${b5.remainingPct}% < ${min5hPct}%) 与 weekly (${bw.remainingPct}% < ${minWeeklyPct}%) 均未达标`;
  } else if (!ok5h) {
    expectedResetAt = b5.resetTime || null;
    blockedReason = `${group.displayName}: 等待 5h 恢复 (${b5.remainingPct}% < ${min5hPct}%)`;
  } else if (!okWeekly) {
    expectedResetAt = bw.resetTime || null;
    blockedReason = `${group.displayName}: 5h 已达标 (${b5.remainingPct}%)，但 weekly 周额度不足 (${bw.remainingPct}% < ${minWeeklyPct}%)`;
  }

  let pauseReason = null;
  if (low5h && lowWeekly) {
    pauseReason = `${group.displayName}: 5h (${b5.remainingPct}%) 与 weekly (${bw.remainingPct}%) 均已触底`;
  } else if (low5h) {
    pauseReason = `${group.displayName}: 5h 窗口已触底 (${b5.remainingPct}% <= ${pause5hPct}%)`;
  } else if (lowWeekly) {
    pauseReason = `${group.displayName}: weekly 周额度已触底 (${bw.remainingPct}% <= ${pauseWeeklyPct}%)`;
  }

  return {
    groupName: group.displayName,
    ready,
    exhausted,
    ok5h,
    okWeekly,
    low5h,
    lowWeekly,
    pct5h: b5.present ? b5.remainingPct : null,
    pctWeekly: bw.present ? bw.remainingPct : null,
    reset5h: b5.resetTime || null,
    resetWeekly: bw.resetTime || null,
    expectedResetAt,
    blockedReason,
    pauseReason,
  };
}

export function evaluateTaskQuota(snapshot, task) {
  const resolved = resolveQuotaGroup(snapshot, {
    modelGroup: task?.modelGroup || 'auto',
    modelName: task?.modelName || '',
  });
  if (!resolved.groups || resolved.groups.length === 0) {
    return {
      ok: false,
      ready: false,
      exhausted: false,
      matchedBy: resolved.matchedBy,
      groupName: null,
      expectedResetAt: null,
      blockedReason: '未获取到任何模型池配额信息',
      pauseReason: null,
      details: [],
    };
  }

  const thresholds = {
    min5hPct: task?.min5hPct ?? 20,
    minWeeklyPct: task?.minWeeklyPct ?? 5,
    pause5hPct: task?.pause5hPct ?? 2,
    pauseWeeklyPct: task?.pauseWeeklyPct ?? 1,
  };

  const details = resolved.groups.map((g) => evaluateGroupDualWindow(g, thresholds));
  const ready = details.every((d) => d.ready);
  const exhausted = details.some((d) => d.exhausted);
  const blockedDetails = details.filter((d) => !d.ready);
  const pausedDetails = details.filter((d) => d.exhausted);

  let expectedResetAt = null;
  for (const d of blockedDetails) {
    expectedResetAt = laterIso(expectedResetAt, d.expectedResetAt);
  }
  if (!expectedResetAt && exhausted) {
    for (const d of pausedDetails) {
      expectedResetAt = laterIso(expectedResetAt, d.low5h ? d.reset5h : d.resetWeekly);
      if (d.low5h && d.lowWeekly) {
        expectedResetAt = laterIso(expectedResetAt, laterIso(d.reset5h, d.resetWeekly));
      }
    }
  }

  const primary = details[0];
  return {
    ok: true,
    ready,
    exhausted,
    matchedBy: resolved.matchedBy,
    groupName: resolved.mode === 'all' ? 'ALL' : primary.groupName,
    pct5h: primary.pct5h,
    pctWeekly: primary.pctWeekly,
    reset5h: primary.reset5h,
    resetWeekly: primary.resetWeekly,
    expectedResetAt,
    blockedReason: blockedDetails.map((d) => d.blockedReason).join('；') || null,
    pauseReason: pausedDetails.map((d) => d.pauseReason).join('；') || null,
    details,
  };
}

export function formatBeijingTime(iso) {
  if (!iso) return '未知';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return String(iso);
  const d = new Date(ms + 8 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} (UTC+8)`;
}
