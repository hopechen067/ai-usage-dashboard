import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { MODEL_PRICING } from './pricing.mjs';

const DAY_MS = 86_400_000;
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
const UNKNOWN = 'unknown';
const MODEL_IDS = new Set([
  ...Object.keys(MODEL_PRICING).filter(model => MODEL_PRICING[model].provider === 'OpenAI'),
  'gpt-5-codex', 'gpt-5-codex-mini', 'gpt-5.1', 'gpt-5.1-codex',
  'gpt-5.1-codex-max', 'gpt-5.1-codex-mini', 'gpt-5.2', 'gpt-5.2-codex',
  'gpt-5.3-codex', 'gpt-5.3-codex-spark', 'gpt-5.4', 'gpt-5.4-mini'
]);
const PLAN_IDS = new Set([
  'free', 'go', 'plus', 'prolite', 'pro', 'promax', 'team', 'business', 'business_premium',
  'self_serve_business_usage_based', 'ent26', 'enterprise_cbp_automation',
  'enterprise_cbp_usage_based', 'enterprise', 'edu', 'edu_plus', 'edu_pro', 'sci', 'sci_plus'
]);
const PLAN_ALIASES = new Map([
  ['self_serve_business_prolite', 'business_premium'],
  ['self_serve_business', 'team'], ['business_standard', 'team'], ['chatgptteamplan', 'team'],
  ['pro_lite', 'prolite'], ['pro-lite', 'prolite'], ['pro100', 'prolite'], ['pro_100', 'prolite'],
  ['chatgptproplan', 'pro'], ['chatgptplusplan', 'plus'], ['chatgptfreeplan', 'free'],
  ['education', 'edu']
]);
const SPEED_TIERS = new Map([
  ['default', 'standard'], ['standard', 'standard'],
  ['priority', 'fast'], ['fast', 'fast'],
  ['ultrafast', 'ultrafast'], ['ultra_fast', 'ultrafast'],
  ['flex', 'batch'], ['batch', 'batch']
]);
const QUOTA_POOLS = new Set(['codex', 'premium', 'codex_other', 'codex_bengalfox']);
const WINDOW_POLICIES = new Set(['fixed', 'rolling']);
const TOKEN_FIELDS = ['totalTokens', 'inputTokens', 'cachedInputTokens', 'outputTokens', 'reasoningOutputTokens'];
const UNKNOWN_CONTEXT = { model: UNKNOWN, speedTier: UNKNOWN, plan: UNKNOWN };
const IMPORT_MARKER = '<EXTERNAL SESSION IMPORTED>';

function normalized(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function known(value, allowed) {
  const key = normalized(value);
  return allowed.has(key) ? key : UNKNOWN;
}

function planId(value) {
  const key = normalized(value);
  return PLAN_ALIASES.get(key) ?? known(key, PLAN_IDS);
}

function previousWeek(now) {
  const local = new Date(now.getTime() + BEIJING_OFFSET_MS);
  const localMidnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  const monday = localMidnight - ((local.getUTCDay() + 6) % 7) * DAY_MS;
  const startDate = new Date(monday - 7 * DAY_MS).toISOString().slice(0, 10);
  const endDate = new Date(monday).toISOString().slice(0, 10);
  return {
    timeZone: 'Asia/Shanghai',
    startDate,
    endDate,
    startInclusive: `${startDate}T00:00:00+08:00`,
    endExclusive: `${endDate}T00:00:00+08:00`
  };
}

function eventTime(timestamp) {
  if (typeof timestamp !== 'string') return null;
  const match = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.(\d{1,9}))?(?:Z|[+-]\d{2}:\d{2})$/i.exec(timestamp);
  if (!match) return null;
  const ms = Date.parse(timestamp);
  if (!Number.isFinite(ms)) return null;
  const date = new Date(`${match[1]}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || !date.toISOString().startsWith(match[1])) return null;
  const subMs = (match[2] || '').padEnd(9, '0').slice(3).replace(/0+$/, '');
  return { ms, iso: new Date(ms).toISOString().replace(/Z$/, subMs + 'Z'), subMs: Number(subMs.padEnd(6, '0')) };
}

function compareTime(a, b) {
  return a.ms - b.ms || a.subMs - b.subMs;
}

function uint(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function tokenUsage(raw, excludesReasoning) {
  const totalTokens = uint(raw?.total_tokens);
  if (totalTokens === null) return null;
  let inputTokens = uint(raw.input_tokens);
  let outputTokens = uint(raw.output_tokens);
  let cachedInputTokens = uint(raw.cached_input_tokens);
  let reasoningOutputTokens = uint(raw.reasoning_output_tokens);
  const invalidSplit = inputTokens !== null && outputTokens !== null &&
    !excludesReasoning && inputTokens + outputTokens !== totalTokens;

  if (invalidSplit || inputTokens > totalTokens) inputTokens = null;
  if (invalidSplit || outputTokens > totalTokens) outputTokens = null;
  if (excludesReasoning) {
    const verified = inputTokens !== null && outputTokens !== null && reasoningOutputTokens !== null &&
      inputTokens + outputTokens + reasoningOutputTokens === totalTokens;
    outputTokens = verified ? outputTokens + reasoningOutputTokens : null;
  }
  if (invalidSplit || cachedInputTokens > (inputTokens ?? totalTokens)) cachedInputTokens = null;
  if (invalidSplit || reasoningOutputTokens > (outputTokens ?? totalTokens)) reasoningOutputTokens = null;
  return { totalTokens, inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens };
}

function combineTokens(left, right, factor = 1) {
  const combined = Object.fromEntries(TOKEN_FIELDS.map(field => [
    field,
    left[field] === null || right[field] === null ? null : uint(left[field] + factor * right[field])
  ]));
  if (combined.cachedInputTokens > (combined.inputTokens ?? combined.totalTokens)) combined.cachedInputTokens = null;
  if (combined.reasoningOutputTokens > (combined.outputTokens ?? combined.totalTokens)) combined.reasoningOutputTokens = null;
  return combined;
}

function countersRegressed(previous, current) {
  return TOKEN_FIELDS.some(field =>
    current[field] !== null && previous[field] !== null && current[field] < previous[field]
  );
}

function updateContext(state, settings) {
  const { context } = state;
  const next = { ...context };
  if (Object.hasOwn(settings, 'model')) next.model = known(settings.model, MODEL_IDS);
  if (Object.hasOwn(settings, 'service_tier')) next.speedTier = SPEED_TIERS.get(normalized(settings.service_tier)) ?? UNKNOWN;
  if (Object.hasOwn(settings, 'plan_type') && settings.plan_type != null) next.plan = planId(settings.plan_type);
  state.context = next;
  if (state.baseline) {
    for (const key of Object.keys(context)) {
      if (next[key] !== context[key]) state.baseline.context[key] = UNKNOWN;
    }
    state.baseline.plans.add(next.plan);
  }
}

function breakContinuity(state, reason) {
  state.baseline = null;
  state.credited = null;
  state.gap = reason;
}

function classifyUsage(state, time, last, total, start) {
  const context = state.context;
  const baseline = state.baseline;
  const credited = state.credited;
  const gap = state.gap;
  if (!time || (!last && !total)) {
    const reason = time ? 'missingTotal' : 'invalidTimestamp';
    breakContinuity(state, 'readGap');
    return { reason };
  }
  if (state.lastTime && compareTime(time, state.lastTime) < 0) {
    breakContinuity(state, 'outOfOrder');
    return { reason: 'outOfOrder' };
  }
  state.lastTime = time;

  if (!total) {
    if (baseline) state.credited = credited ? combineTokens(credited, last) : last;
    return { source: 'lastUsage', tokens: last, context };
  }

  state.baseline = { time, total, context: { ...context }, plans: new Set([context.plan]) };
  state.credited = null;
  state.gap = null;
  if (!baseline) {
    if (!gap && last && total.totalTokens === last.totalTokens) {
      return { source: 'lastUsage', tokens: last, context };
    }
    return { reason: gap ?? 'missingBaseline' };
  }
  if (countersRegressed(baseline.total, total)) return { reason: 'counterReset', verified: true };
  const delta = combineTokens(total, baseline.total, -1);
  const advance = delta.totalTokens;
  if (advance === 0 && (last?.totalTokens > 0 || credited?.totalTokens > 0)) {
    // A rate-limit refresh can replay the previous last_token_usage even at a new timestamp.
    if (credited) {
      state.credited = credited;
      state.baseline = baseline;
    }
    return { verified: true };
  }
  const remainder = credited ? combineTokens(delta, credited, -1) : delta;
  if (remainder.totalTokens === null) {
    // The cumulative stream has not yet caught up with already counted last-only events.
    state.credited = credited;
    state.baseline = baseline;
    return { reason: 'counterMismatch', verified: true };
  }
  if (last?.totalTokens > remainder.totalTokens) {
    return { reason: 'counterMismatch', verified: true };
  }
  if (last && remainder.totalTokens === last.totalTokens) {
    const tokens = Object.fromEntries(TOKEN_FIELDS.map(field => [
      field, remainder[field] === null || remainder[field] === last[field] ? last[field] : null
    ]));
    return { source: 'lastUsage', tokens, context, verified: true };
  }
  if (remainder.totalTokens === 0 && credited) return { verified: true };
  if (baseline.time.ms < start) {
    if (advance === 0) return { verified: true };
    return {
      ...(last ? { source: 'lastUsage', tokens: last, context } : {}),
      reason: 'crossWeek',
      verified: true
    };
  }
  return {
    source: 'cumulativeDelta', tokens: remainder, context: baseline.context,
    plans: baseline.plans, verified: true
  };
}

function quotaReset(value) {
  if (!Number.isSafeInteger(value) || value <= 0) return null;
  const time = new Date(value * 1000);
  return Number.isFinite(time.getTime()) ? time.toISOString() : null;
}

function addQuotaObservations(quotas, time, limits, plan) {
  const pool = limits.limit_id == null ? 'codex' : known(normalized(limits.limit_id).replaceAll('-', '_'), QUOTA_POOLS);
  if (pool === UNKNOWN) return false;
  for (const slot of ['primary', 'secondary']) {
    const data = limits[slot];
    if (!Number.isFinite(data?.used_percent) || data.used_percent < 0 || data.used_percent > 100) continue;
    const duration = uint(data.window_minutes ?? data.limit_window_minutes ?? data.window_duration_mins);
    const minutes = duration > 0 ? duration : null;
    const key = JSON.stringify([pool, plan, minutes ?? slot]);
    const policy = known(data.window_policy ?? data.policy, WINDOW_POLICIES);
    const snapshot = {
      pool,
      plan,
      window: { minutes, slot, policy },
      observedAt: time.iso,
      resetsAt: quotaReset(data.resets_at),
      usedPercent: data.used_percent
    };
    if (!quotas.has(key) || compareTime(time, quotas.get(key).time) >= 0) {
      quotas.set(key, { time, snapshot });
    }
  }
  return true;
}

async function* rolloutFiles(dir, reads, optional = false) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (!optional || error.code !== 'ENOENT') reads.directoryErrors += 1;
    return;
  }
  entries.sort((a, b) => compareKeys(a.name, b.name));
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* rolloutFiles(file, reads);
    if (entry.isFile() && entry.name.endsWith('.jsonl')) yield file;
  }
}

async function scanRollout(file, start, end) {
  const state = { context: UNKNOWN_CONTEXT, baseline: null, credited: null, gap: null, lastTime: null };
  const hash = createHash('sha256');
  const usage = new Map();
  const earlierEvents = new Set();
  const observations = [];
  const quotas = new Map();
  const unknownPools = new Set();
  let session = /([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})\.jsonl$/i.exec(file)?.[1] ?? file;
  let malformedLines = 0;
  let fileError = false;
  let continuous = true;
  let priorWasImportMarker = false;
  const input = createReadStream(file, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  lines.on('error', () => {
    fileError = true;
    lines.close();
  });
  try {
    for await (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      hash.update(line).update('\n');
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        malformedLines += 1;
        continuous = false;
        priorWasImportMarker = false;
        state.context = UNKNOWN_CONTEXT;
        breakContinuity(state, 'readGap');
        continue;
      }

      const data = event?.payload;
      if (!data || typeof data !== 'object') continue;
      if (event.type === 'session_meta' && typeof data.id === 'string' && data.id) session = data.id;
      const settings = event.type === 'event_msg' && data.type === 'thread_settings_applied'
        ? data.thread_settings : ['session_meta', 'turn_context'].includes(event.type) ? data : null;
      const message = event.type === 'event_msg';
      const info = message && data.type === 'token_count' ? data.info : null;
      const limits = message && typeof data.rate_limits === 'object' ? data.rate_limits : null;
      const importedEstimate = priorWasImportMarker && info;
      priorWasImportMarker = message && data.type === 'agent_message' && data.message === IMPORT_MARKER;
      if (!settings && !info && !limits) continue;

      const time = eventTime(event.timestamp);
      if (time?.ms >= end) {
        if (info) {
          if (!state.lastTime || compareTime(time, state.lastTime) > 0) state.lastTime = time;
          breakContinuity(state, 'outOfOrder');
        }
        continue;
      }
      if (settings && typeof settings === 'object') updateContext(state, settings);
      const inWeek = time && time.ms >= start;
      if (limits) {
        updateContext(state, limits);
        if (inWeek && !addQuotaObservations(quotas, time, limits, state.context.plan)) {
          unknownPools.add(time.iso);
        }
      }
      if (!info) continue;
      if (info.last_token_usage == null && info.total_token_usage == null) continue;
      const last = tokenUsage(info.last_token_usage, info.last_usage_includes_reasoning === false);
      const rawTotal = info.total_token_usage;
      // Cumulative output can already include reasoning even when the last usage excludes it.
      const cumulativeExcludesReasoning = info.last_usage_includes_reasoning === false &&
        uint(rawTotal?.input_tokens) !== null && uint(rawTotal?.output_tokens) !== null &&
        uint(rawTotal?.reasoning_output_tokens) > 0 &&
        rawTotal.input_tokens + rawTotal.output_tokens + rawTotal.reasoning_output_tokens === rawTotal.total_tokens;
      const total = tokenUsage(rawTotal, cumulativeExcludesReasoning);
      const key = time && (last || total)
        ? JSON.stringify([time.iso, last, total])
        : createHash('sha256').update(line).digest('hex');
      if (usage.has(key) || earlierEvents.has(key)) continue;
      if (importedEstimate) breakContinuity(state, 'readGap');
      const result = importedEstimate
        ? { reason: 'estimatedUsage', verified: true }
        : classifyUsage(state, time, last, total, start);
      observations.push(key);
      if (result.reason && result.reason !== 'missingBaseline' && result.reason !== 'crossWeek') {
        continuous = false;
      }
      if (inWeek || !time) usage.set(key, result);
      else earlierEvents.add(key);
    }
  } catch (error) {
    if (!fileError) throw error;
  } finally {
    lines.close();
    input.destroy();
  }
  return { session, digest: hash.digest('hex'), usage, quotas, unknownPools, malformedLines, fileError,
    observations, continuous: continuous && !fileError };
}

function compareKeys(a, b) {
  return a < b ? -1 : Number(a > b);
}

function mergeRollout(reportData, file, coverage) {
  const { sessions, quotas } = reportData;
  const session = sessions.get(file.session) ?? { rollouts: [], unknownPools: new Set() };
  session.rollouts.push({ usage: file.usage, observations: file.observations, continuous: file.continuous });
  for (const observedAt of file.unknownPools) session.unknownPools.add(observedAt);
  sessions.set(file.session, session);
  for (const [key, observation] of file.quotas) {
    if (!quotas.has(key) || compareTime(observation.time, quotas.get(key).time) >= 0) {
      quotas.set(key, observation);
    }
  }
  coverage.read.malformedLines += file.malformedLines;
}

function mergeSessionUsage(rollouts) {
  if (rollouts.length === 1) return rollouts[0].usage;
  const continuousCopies = rollouts.filter(rollout => rollout.continuous).map(rollout => ({
    rollout,
    positions: new Map(rollout.observations.map((key, index) => [key, index]))
  }));

  const usage = new Map();
  for (const rollout of rollouts) {
    const refined = new Set();
    for (const { rollout: copy, positions } of continuousCopies) {
      if (copy === rollout) continue;
      let previousIndex = -1;
      for (const [index, key] of rollout.observations.entries()) {
        const copyIndex = positions.get(key);
        if (copyIndex === undefined || copyIndex <= previousIndex) break;
        // A copy that includes this entire prefix can reconcile gaps in its cumulative deltas.
        if (copyIndex > index) refined.add(key);
        previousIndex = copyIndex;
      }
    }
    for (const [key, event] of rollout.usage) {
      if (refined.has(key)) continue;
      const previous = usage.get(key);
      if (previous?.reason === 'estimatedUsage') continue;
      if (!previous || event.reason === 'estimatedUsage' || (event.verified && !previous.verified) ||
          (event.source && !previous.source && (!previous.verified || event.verified))) {
        usage.set(key, event);
      }
    }
  }
  return usage;
}

function summarizeUsage(sessions, coverage) {
  let totals = null;
  const groups = new Map();
  const plans = new Set();
  for (const { rollouts, unknownPools } of sessions.values()) {
    coverage.unknownQuotaPools += unknownPools.size;
    for (const event of mergeSessionUsage(rollouts).values()) {
      if (event.reason) {
        coverage.events.unattributed += 1;
        coverage.reasons[event.reason] += 1;
      }
      if (!event.source) continue;
      coverage.events[event.source] += 1;
      totals = totals ? combineTokens(totals, event.tokens) : event.tokens;
      const { model, speedTier, plan } = event.context;
      plans.add(plan);
      for (const knownPlan of event.plans ?? []) plans.add(knownPlan);
      const key = JSON.stringify([model, speedTier]);
      const group = groups.get(key);
      groups.set(key, {
        model,
        speedTier,
        tokens: group ? combineTokens(group.tokens, event.tokens) : event.tokens
      });
    }
  }
  const knownPlans = [...plans].filter(id => id !== UNKNOWN);
  const reason = plans.size === 0 ? 'noUsage'
    : knownPlans.length > 1 ? 'inconsistentEvidence'
    : plans.has(UNKNOWN) ? 'missingEvidence' : null;
  return {
    plan: { id: reason ? UNKNOWN : knownPlans[0], reason },
    totals: totals ?? Object.fromEntries(TOKEN_FIELDS.map(field => [field, null])),
    byModelAndSpeed: [...groups.keys()].sort(compareKeys).map(key => groups.get(key))
  };
}

export async function buildWeeklyReport({
  codexRoot = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex'),
  now = new Date()
} = {}) {
  const period = previousWeek(now);
  const start = Date.parse(period.startInclusive);
  const end = Date.parse(period.endExclusive);
  const coverage = {
    scope: 'local_codex_jsonl',
    status: 'empty',
    events: { lastUsage: 0, cumulativeDelta: 0, unattributed: 0 },
    reasons: { missingBaseline: 0, crossWeek: 0, counterReset: 0, readGap: 0, missingTotal: 0,
      invalidTimestamp: 0, outOfOrder: 0, counterMismatch: 0, estimatedUsage: 0 },
    read: { filesRead: 0, duplicateFiles: 0, malformedLines: 0, fileErrors: 0, directoryErrors: 0 },
    unknownQuotaPools: 0
  };
  const reportData = { sessions: new Map(), quotas: new Map() };
  const digests = new Set();
  for (const dir of ['sessions', 'archived_sessions']) {
    for await (const file of rolloutFiles(path.join(codexRoot, dir), coverage.read, true)) {
      const roll = await scanRollout(file, start, end);
      if (roll.fileError) coverage.read.fileErrors += 1;
      else if (digests.has(roll.digest)) {
        coverage.read.duplicateFiles += 1;
        continue;
      } else {
        digests.add(roll.digest);
        coverage.read.filesRead += 1;
      }
      mergeRollout(reportData, roll, coverage);
    }
  }

  const summary = summarizeUsage(reportData.sessions, coverage);
  const quotaSnapshots = [...reportData.quotas.values()].map(({ snapshot }) => snapshot).sort((a, b) =>
    compareKeys(a.pool, b.pool) || compareKeys(a.plan, b.plan) ||
    (a.window.minutes ?? Infinity) - (b.window.minutes ?? Infinity) ||
    compareKeys(a.window.slot, b.window.slot)
  );
  const { malformedLines, fileErrors, directoryErrors } = coverage.read;
  const observed = coverage.events.lastUsage + coverage.events.cumulativeDelta > 0 || quotaSnapshots.length > 0;
  const readProblem = malformedLines + fileErrors + directoryErrors > 0;
  if (observed) coverage.status = readProblem || coverage.events.unattributed ? 'partial' : 'observed';
  else if (readProblem) coverage.status = 'unavailable';
  else if (coverage.events.unattributed) coverage.status = 'partial';

  return { schemaVersion: 1, platform: 'codex', methodology: 'codex-rollout-v1', period,
    ...summary, quotaSnapshots, coverage };
}

export function weeklyReportFilename(report) {
  return `codex-weekly-${report.period.startDate}.json`;
}
