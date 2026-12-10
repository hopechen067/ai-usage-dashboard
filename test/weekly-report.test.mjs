import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildWeeklyReport, weeklyReportFilename } from '../src/weekly-report.mjs';
import {
  EXAMPLE_NOW, PRIVATE_MARKERS, WEEK_START,
  event, token, usage, writeExampleRollouts, writeRollout,
} from './fixtures/weekly-report.mjs';

const ROLLOUT = 'sessions/rollout-test.jsonl';
const PRO = { plan_type: 'pro', limit_id: 'codex' };
const WEEK_HOURS = [
  '2026-11-23T01:00:00.000Z', '2026-11-23T02:00:00.000Z',
  '2026-11-23T03:00:00.000Z', '2026-11-23T04:00:00.000Z',
  '2026-11-23T05:00:00.000Z', '2026-11-23T06:00:00.000Z',
  '2026-11-23T07:00:00.000Z', '2026-11-23T08:00:00.000Z',
];

async function isolatedCodexRoot(t) {
  const tempDirectory = path.resolve(os.tmpdir());
  const codexRoot = await mkdtemp(path.join(tempDirectory, 'codex-weekly-report-'));
  assert.equal(path.dirname(codexRoot), tempDirectory);
  t.after(() => rm(codexRoot, { recursive: true, force: true }));
  return codexRoot;
}

function reportFor(codexRoot, now = EXAMPLE_NOW) {
  return buildWeeklyReport({ codexRoot, now: new Date(now) });
}

function counts(totalTokens, inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens) {
  return { totalTokens, inputTokens, cachedInputTokens, outputTokens, reasoningOutputTokens };
}

function last(timestamp, value, rateLimits) {
  return token(timestamp, { last_token_usage: usage(value, value, 0, 0, 0) }, rateLimits);
}

function cumulative(timestamp, value, rateLimits) {
  return token(timestamp, { total_token_usage: usage(value, value, 0, 0, 0) }, rateLimits);
}

function assertNoPrivateData(report) {
  const json = JSON.stringify(report);
  for (const marker of Object.values(PRIVATE_MARKERS)) {
    assert.equal(json.includes(marker), false, `Report contains ${marker}`);
  }
}

test('an archived rollout replaces a coarser delta while preserving newer live events', async (t) => {
  const codexRoot = await isolatedCodexRoot(t);
  const meta = event(WEEK_HOURS[0], 'session_meta', { id: 'overlapping' });
  const start = cumulative(WEEK_HOURS[0], 100, PRO);
  const middle = cumulative(WEEK_HOURS[1], 120, PRO);
  const end = cumulative(WEEK_HOURS[2], 140, PRO);
  const newest = cumulative(WEEK_HOURS[3], 155, PRO);
  await writeRollout(codexRoot, ROLLOUT, [meta, start, end, newest]);
  await writeRollout(codexRoot, 'archived_sessions/rollout-overlap.jsonl', [meta, start, middle, end]);

  const report = await reportFor(codexRoot);
  assert.deepEqual(report.totals, counts(55, 55, 0, 0, 0));
  assert.equal(report.coverage.events.cumulativeDelta, 3);
});

test('a cumulative observation catching up to credited usage does not indicate missing cross-week usage', async (t) => {
  const codexRoot = await isolatedCodexRoot(t);
  await writeRollout(codexRoot, ROLLOUT, [
    cumulative('2026-11-22T15:00:00.000Z', 100, PRO),
    last(WEEK_HOURS[0], 20, PRO),
    cumulative(WEEK_HOURS[1], 120, PRO)
  ]);

  const report = await reportFor(codexRoot);
  assert.deepEqual(report.totals, counts(20, 20, 0, 0, 0));
  assert.equal(report.coverage.status, 'observed');
  assert.equal(report.coverage.reasons.crossWeek, 0);
});

test('synthetic example reconciles totals, historical groups, coverage and quota observations', async (t) => {
  const codexRoot = await isolatedCodexRoot(t);
  await writeExampleRollouts(codexRoot);
  const report = await reportFor(codexRoot);

  assert.deepEqual(Object.keys(report).sort(), [
    'byModelAndSpeed', 'coverage', 'methodology', 'period', 'plan', 'platform',
    'quotaSnapshots', 'schemaVersion', 'totals',
  ]);
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.platform, 'codex');
  assert.equal(report.methodology, 'codex-rollout-v1');
  assert.deepEqual(report.period, {
    timeZone: 'Asia/Shanghai',
    startDate: '2026-11-23',
    endDate: '2026-11-30',
    startInclusive: '2026-11-23T00:00:00+08:00',
    endExclusive: '2026-11-30T00:00:00+08:00',
  });
  assert.equal(weeklyReportFilename(report), 'codex-weekly-2026-11-23.json');
  assert.deepEqual(report.plan, { id: 'pro', reason: null });
  assert.deepEqual(report.totals, counts(111, 77, null, 34, null));
  assert.deepEqual(Object.fromEntries(report.byModelAndSpeed.map(row => [
    `${row.model}/${row.speedTier}`, row,
  ])), {
    'gpt-5.4/standard': { model: 'gpt-5.4', speedTier: 'standard', tokens: counts(80, 56, 19, 24, 7) },
    'gpt-5.4/fast': { model: 'gpt-5.4', speedTier: 'fast', tokens: counts(20, 14, 0, 6, 2) },
    'unknown/unknown': { model: 'unknown', speedTier: 'unknown', tokens: counts(11, 7, null, 4, null) },
  });
  assert.deepEqual(Object.fromEntries(report.quotaSnapshots.map(row => [
    `${row.pool}/${row.window.minutes}`, row,
  ])), {
    'codex/300': {
      pool: 'codex', plan: 'pro',
      window: { minutes: 300, slot: 'primary', policy: 'unknown' },
      observedAt: '2026-11-25T08:00:00.000Z',
      resetsAt: '2026-11-25T13:00:00.000Z',
      usedPercent: 3.25,
    },
    'codex/10080': {
      pool: 'codex', plan: 'pro',
      window: { minutes: 10080, slot: 'secondary', policy: 'unknown' },
      observedAt: '2026-11-22T16:00:00.000Z',
      resetsAt: '2026-11-30T00:00:00.000Z',
      usedPercent: 62.5,
    },
    'premium/300': {
      pool: 'premium', plan: 'pro',
      window: { minutes: 300, slot: 'primary', policy: 'fixed' },
      observedAt: '2026-11-26T08:00:00.000Z',
      resetsAt: '2026-11-26T13:00:00.000Z',
      usedPercent: 18.5,
    },
  });
  assert.equal(report.coverage.scope, 'local_codex_jsonl');
  assert.equal(report.coverage.status, 'partial');
  assert.deepEqual(report.coverage.events, { lastUsage: 3, cumulativeDelta: 1, unattributed: 1 });
  assert.deepEqual(report.coverage.reasons, {
    missingBaseline: 0, crossWeek: 1, counterReset: 0, readGap: 0, missingTotal: 0,
    invalidTimestamp: 0, outOfOrder: 0, counterMismatch: 0, estimatedUsage: 0,
  });
  assert.equal(report.coverage.read.duplicateFiles, 1);
  assert.equal(report.coverage.unknownQuotaPools, 1);
  assertNoPrivateData(report);
});

test('Beijing Monday switches the half-open report period, including across a year boundary', async (t) => {
  const codexRoot = await isolatedCodexRoot(t);
  await writeRollout(codexRoot, ROLLOUT, [
    last('2025-12-28T15:59:59.999Z', 100, PRO),
    last('2025-12-28T16:00:00.000Z', 10, PRO),
    last('2026-01-04T15:59:59.999Z', 20, PRO),
    last('2026-01-04T16:00:00.000Z', 200, PRO),
    last('2026-01-11T16:00:00.000Z', 400, PRO),
  ]);

  const previousWeek = await reportFor(codexRoot, '2026-01-04T15:59:59.999Z');
  assert.equal(weeklyReportFilename(previousWeek), 'codex-weekly-2025-12-22.json');
  assert.equal(previousWeek.totals.totalTokens, 100);

  const report = await reportFor(codexRoot, '2026-01-04T16:00:00.000Z');
  assert.equal(weeklyReportFilename(report), 'codex-weekly-2025-12-29.json');
  assert.equal(report.period.endDate, '2026-01-05');
  assert.equal(report.totals.totalTokens, 30);
  assert.equal(report.coverage.events.lastUsage, 2);
});

test('a cross-week cumulative jump does not invalidate an independently observed single usage', async (t) => {
  const codexRoot = await isolatedCodexRoot(t);
  await writeRollout(codexRoot, ROLLOUT, [
    cumulative('2026-11-22T15:00:00.000Z', 50, PRO),
    token(WEEK_START, {
      total_token_usage: usage(100, 100, 0, 0, 0),
      last_token_usage: usage(9, 9, 0, 0, 0),
    }, PRO),
    cumulative(WEEK_HOURS[0], 106, PRO),
  ]);

  const report = await reportFor(codexRoot);
  assert.deepEqual(report.totals, counts(15, 15, 0, 0, 0));
  assert.deepEqual(report.coverage.events, { lastUsage: 1, cumulativeDelta: 1, unattributed: 1 });
  assert.equal(report.coverage.reasons.crossWeek, 1);
});

test('cumulative observations restart after a damaged line or a counter reset', async (t) => {
  const codexRoot = await isolatedCodexRoot(t);
  await writeRollout(codexRoot, ROLLOUT, [
    cumulative(WEEK_HOURS[0], 100, PRO),
    cumulative(WEEK_HOURS[1], 150, PRO),
    '{"timestamp":',
    cumulative(WEEK_HOURS[2], 200, PRO),
    cumulative(WEEK_HOURS[3], 220, PRO),
    cumulative(WEEK_HOURS[4], 15, PRO),
    cumulative(WEEK_HOURS[5], 18, PRO),
  ]);

  const report = await reportFor(codexRoot);
  assert.deepEqual(report.totals, counts(73, 73, 0, 0, 0));
  assert.equal(report.coverage.status, 'partial');
  assert.deepEqual(report.coverage.events, { lastUsage: 0, cumulativeDelta: 3, unattributed: 3 });
  assert.equal(report.coverage.reasons.missingBaseline, 1);
  assert.equal(report.coverage.reasons.readGap, 1);
  assert.equal(report.coverage.reasons.counterReset, 1);
  assert.deepEqual(report.coverage.read, {
    filesRead: 1, duplicateFiles: 0, malformedLines: 1, fileErrors: 0, directoryErrors: 0,
  });
});

test('invalid timestamps and backward time jumps cannot bridge cumulative observations', async (t) => {
  const codexRoot = await isolatedCodexRoot(t);
  await writeRollout(codexRoot, ROLLOUT, [
    cumulative(WEEK_HOURS[0], 100, PRO),
    cumulative(WEEK_HOURS[1], 120, PRO),
    cumulative('not-a-timestamp', 180, PRO),
    cumulative(WEEK_HOURS[2], 190, PRO),
    cumulative(WEEK_HOURS[3], 210, PRO),
    cumulative(WEEK_HOURS[2], 200, PRO),
  ]);

  const report = await reportFor(codexRoot);
  assert.deepEqual(report.totals, counts(40, 40, 0, 0, 0));
  assert.equal(report.coverage.reasons.invalidTimestamp, 1);
  assert.equal(report.coverage.reasons.readGap, 1);
  assert.equal(report.coverage.reasons.outOfOrder, 1);
});

test('same-counter replays are removed without merging valid equal-sized increments or separate sessions', async (t) => {
  const codexRoot = await isolatedCodexRoot(t);
  const first = token(WEEK_HOURS[0], {
    total_token_usage: usage(10, 10, 0, 0, 0),
    last_token_usage: usage(10, 10, 0, 0, 0),
  }, PRO);
  await writeRollout(codexRoot, ROLLOUT, [
    event(WEEK_START, 'session_meta', { id: 'first-session' }),
    first,
    first,
    { ...first, timestamp: WEEK_HOURS[1] },
    last(WEEK_HOURS[2], 10, PRO),
    last(WEEK_HOURS[3], 10, PRO),
  ]);
  await writeRollout(codexRoot, 'archived_sessions/rollout-different.jsonl', [
    event(WEEK_START, 'session_meta', { id: 'second-session' }),
    first,
  ]);

  const report = await reportFor(codexRoot);
  assert.deepEqual(report.totals, counts(40, 40, 0, 0, 0));
  assert.deepEqual(report.coverage.events, { lastUsage: 4, cumulativeDelta: 0, unattributed: 0 });
  assert.equal(report.coverage.read.duplicateFiles, 0);
});

test('a replayed total cannot erase standalone increments already counted before the total catches up', async (t) => {
  const codexRoot = await isolatedCodexRoot(t);
  const first = token(WEEK_HOURS[0], {
    total_token_usage: usage(10, 10, 0, 0, 0),
    last_token_usage: usage(10, 10, 0, 0, 0),
  }, PRO);
  await writeRollout(codexRoot, ROLLOUT, [
    first,
    last(WEEK_HOURS[1], 5, PRO),
    { ...first, timestamp: WEEK_HOURS[2] },
    token(WEEK_HOURS[3], {
      total_token_usage: usage(20, 20, 0, 0, 0),
      last_token_usage: usage(5, 5, 0, 0, 0),
    }, PRO),
    cumulative(WEEK_HOURS[4], 24, PRO),
  ]);

  const report = await reportFor(codexRoot);
  assert.deepEqual(report.totals, counts(24, 24, 0, 0, 0));
  assert.deepEqual(report.coverage.events, { lastUsage: 3, cumulativeDelta: 1, unattributed: 0 });
});

test('a complete archive can identify a replay at the start of a shortened active copy', async (t) => {
  const codexRoot = await isolatedCodexRoot(t);
  const beforeWeek = '2026-11-22T15:45:00.000Z';
  const session = event(beforeWeek, 'session_meta', { id: 'fixture-shared-session' });
  const previousUse = token(beforeWeek, {
    total_token_usage: usage(10, 10, 0, 0, 0),
    last_token_usage: usage(10, 10, 0, 0, 0),
  }, PRO);
  const inWeek = [
    { ...previousUse, timestamp: WEEK_HOURS[0] },
    cumulative(WEEK_HOURS[1], 13, PRO),
  ];
  await Promise.all([
    writeRollout(codexRoot, ROLLOUT, [session, ...inWeek]),
    writeRollout(codexRoot, 'archived_sessions/rollout-complete.jsonl', [session, previousUse, ...inWeek]),
  ]);

  const report = await reportFor(codexRoot);
  assert.deepEqual(report.totals, counts(3, 3, 0, 0, 0));
  assert.deepEqual(report.coverage.events, { lastUsage: 0, cumulativeDelta: 1, unattributed: 0 });
  assert.equal(report.coverage.read.filesRead, 2);
});

test('a single-use mismatch against a consecutive cumulative jump is recorded as unattributed', async (t) => {
  const codexRoot = await isolatedCodexRoot(t);
  await writeRollout(codexRoot, ROLLOUT, [
    token(WEEK_HOURS[0], {
      total_token_usage: usage(10, 10, 0, 0, 0),
      last_token_usage: usage(10, 10, 0, 0, 0),
    }, PRO),
    token(WEEK_HOURS[1], {
      total_token_usage: usage(15, 15, 0, 0, 0),
      last_token_usage: usage(5, 5, 0, 0, 0),
    }, PRO),
    token(WEEK_HOURS[2], {
      total_token_usage: usage(19, 19, 0, 0, 0),
      last_token_usage: usage(7, 7, 0, 0, 0),
    }, PRO),
    cumulative(WEEK_HOURS[3], 29, PRO),
  ]);

  const report = await reportFor(codexRoot);
  assert.equal(report.totals.totalTokens, 25);
  assert.equal(report.coverage.reasons.counterMismatch, 1);
  assert.deepEqual(report.coverage.events, { lastUsage: 2, cumulativeDelta: 1, unattributed: 1 });
});

test('cumulative components require both endpoints, and explicit all-zero observations remain zero', async (t) => {
  const codexRoot = await isolatedCodexRoot(t);
  await writeRollout(codexRoot, ROLLOUT, [
    event(WEEK_START, 'turn_context', { model: 'gpt-5.4', service_tier: 'default' }),
    token(WEEK_HOURS[0], { total_token_usage: usage(100, 70, 30, undefined, 2) }, PRO),
    token(WEEK_HOURS[1], { total_token_usage: usage(120, 82, 38, 4, 2) }, PRO),
    token(WEEK_HOURS[2], { total_token_usage: usage(140, 94, 46, 5, 3) }, PRO),
  ]);
  await writeRollout(codexRoot, 'sessions/rollout-zero.jsonl', [
    event(WEEK_START, 'turn_context', { model: 'gpt-5.4', service_tier: 'ultrafast' }),
    last(WEEK_HOURS[0], 0, PRO),
  ]);

  const report = await reportFor(codexRoot);
  assert.deepEqual(report.totals, counts(40, 24, null, 16, 1));
  assert.deepEqual(report.byModelAndSpeed.find(row => row.speedTier === 'ultrafast')?.tokens,
    counts(0, 0, 0, 0, 0));
  assert.deepEqual(report.coverage.events, { lastUsage: 1, cumulativeDelta: 2, unattributed: 1 });
});

test('reasoning flagged as excluded requires a verifiable total before output is adjusted', async (t) => {
  const codexRoot = await isolatedCodexRoot(t);
  await writeRollout(codexRoot, ROLLOUT, [
    token(WEEK_HOURS[0], {
      last_token_usage: usage(40, 25, 10, 6, 3),
      last_usage_includes_reasoning: false,
    }, PRO),
    token(WEEK_HOURS[1], { last_token_usage: usage(undefined, 8, 2, 0, 0) }, PRO),
  ]);

  const report = await reportFor(codexRoot);
  assert.deepEqual(report.totals, counts(40, 25, 6, null, 3));
  assert.equal(report.coverage.events.lastUsage, 1);
  assert.equal(report.coverage.reasons.missingTotal, 1);
});

test('estimated imported counters do not enter usage or establish a cumulative baseline', async (t) => {
  const codexRoot = await isolatedCodexRoot(t);
  await writeRollout(codexRoot, ROLLOUT, [
    cumulative(WEEK_HOURS[0], 100, PRO),
    cumulative(WEEK_HOURS[1], 120, PRO),
    event(WEEK_HOURS[2], 'event_msg', { type: 'agent_message', message: '<EXTERNAL SESSION IMPORTED>' }),
    token(WEEK_HOURS[2], {
      total_token_usage: usage(200, 200, 0, 0, 0),
      last_token_usage: usage(80, 80, 0, 0, 0),
    }, PRO),
    cumulative(WEEK_HOURS[3], 220, PRO),
    cumulative(WEEK_HOURS[4], 230, PRO),
    event(WEEK_HOURS[5], 'event_msg', { type: 'user_message', message: '<EXTERNAL SESSION IMPORTED>' }),
    last(WEEK_HOURS[5], 5, PRO),
  ]);

  const report = await reportFor(codexRoot);
  assert.deepEqual(report.totals, counts(35, 35, 0, 0, 0));
  assert.deepEqual(report.coverage.events, { lastUsage: 1, cumulativeDelta: 2, unattributed: 3 });
  assert.equal(report.coverage.reasons.estimatedUsage, 1);
  assert.equal(report.coverage.reasons.readGap, 1);
});

test('weekly plan requires complete and consistent historical evidence', async (t) => {
  const codexRoot = await isolatedCodexRoot(t);
  await writeFile(path.join(codexRoot, 'config.toml'), 'model = "gpt-5.4"\nservice_tier = "priority"\n');
  await writeFile(path.join(codexRoot, 'auth.json'), JSON.stringify({
    plan_type: 'pro',
    OPENAI_API_KEY: PRIVATE_MARKERS.credential,
  }));
  await writeRollout(codexRoot, ROLLOUT, [
    last(WEEK_HOURS[0], 10, { ...PRO, plan_type: PRIVATE_MARKERS.plan }),
  ]);
  await writeRollout(codexRoot, 'sessions/rollout-pro.jsonl', [
    last(WEEK_HOURS[0], 10, PRO),
  ]);

  const missing = await reportFor(codexRoot);
  assert.deepEqual(missing.plan, { id: 'unknown', reason: 'missingEvidence' });
  assert.deepEqual(missing.byModelAndSpeed, [{
    model: 'unknown', speedTier: 'unknown', tokens: counts(20, 20, 0, 0, 0),
  }]);
  assertNoPrivateData(missing);

  await writeRollout(codexRoot, ROLLOUT, [
    last(WEEK_HOURS[0], 10, { ...PRO, plan_type: 'plus' }),
  ]);
  const inconsistent = await reportFor(codexRoot);
  assert.deepEqual(inconsistent.plan, { id: 'unknown', reason: 'inconsistentEvidence' });
});

test('quota snapshots stay separate across plans even for the same pool and window', async (t) => {
  const codexRoot = await isolatedCodexRoot(t);
  await writeRollout(codexRoot, ROLLOUT, [
    token(WEEK_HOURS[0], null, {
      ...PRO,
      primary: { window_minutes: 300, used_percent: 0, resets_at: 1795406400, policy: 'rolling' },
    }),
    token(WEEK_HOURS[1], null, {
      ...PRO, plan_type: 'plus',
      primary: { window_minutes: 300, used_percent: 2.75, resets_at: 1795406400 },
    }),
  ]);
  await writeRollout(codexRoot, 'archived_sessions/rollout-earlier.jsonl', [
    token(WEEK_START, null, {
      ...PRO, plan_type: 'plus',
      primary: { window_minutes: 300, used_percent: 95, resets_at: 1795406400 },
    }),
  ]);

  const report = await reportFor(codexRoot);
  assert.deepEqual(report.plan, { id: 'unknown', reason: 'noUsage' });
  assert.deepEqual(Object.fromEntries(report.quotaSnapshots.map(snapshot => [
    snapshot.plan, { usedPercent: snapshot.usedPercent, policy: snapshot.window.policy },
  ])), {
    pro: { usedPercent: 0, policy: 'rolling' },
    plus: { usedPercent: 2.75, policy: 'unknown' },
  });
});

test('an empty week has unknown totals and a directory read failure makes coverage unavailable', async (t) => {
  const codexRoot = await isolatedCodexRoot(t);
  const empty = await reportFor(codexRoot);
  assert.deepEqual(empty.totals, counts(null, null, null, null, null));
  assert.deepEqual(empty.plan, { id: 'unknown', reason: 'noUsage' });
  assert.deepEqual(empty.byModelAndSpeed, []);
  assert.deepEqual(empty.quotaSnapshots, []);
  assert.equal(empty.coverage.status, 'empty');
  assert.equal(empty.coverage.read.directoryErrors, 0);

  await writeFile(path.join(codexRoot, 'sessions'), 'not a directory');
  const unavailable = await reportFor(codexRoot);
  assert.deepEqual(unavailable.totals, empty.totals);
  assert.equal(unavailable.coverage.status, 'unavailable');
  assert.equal(unavailable.coverage.read.directoryErrors, 1);
});
