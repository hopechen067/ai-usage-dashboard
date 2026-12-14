import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { event, token, usage, writeRollout } from './fixtures/weekly-report.mjs';

const exec = promisify(execFile);
const NOW = '2026-12-06T02:00:00.000Z';
const BEFORE_SHANGHAI_MIDNIGHT = '2026-12-05T15:59:59.999Z';
const SHANGHAI_MIDNIGHT = '2026-12-05T16:00:00.000Z';
const ROLLOUT = 'sessions/rollout-dashboard.jsonl';

async function setup(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'usage-dashboard-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, 'profile');
  const codexRoot = path.join(home, '.codex');
  const src = path.join(root, 'src');
  await Promise.all([mkdir(codexRoot, { recursive: true }), mkdir(src)]);
  await Promise.all([
    ...['cli.mjs', 'collector.mjs', 'model-registry.mjs', 'pricing.mjs'].map(name =>
      copyFile(new URL(`../src/${name}`, import.meta.url), path.join(src, name))),
    writeFile(path.join(root, 'bootstrap.mjs'), `
      import { mock } from 'node:test';
      mock.timers.enable({ apis: ['Date'], now: new Date(${JSON.stringify(NOW)}) });
      globalThis.fetch = async () => { throw new Error('Network disabled in fixture'); };
    `),
  ]);

  const options = {
    cwd: root,
    env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home },
    timeout: 15000,
  };
  const run = args => exec(process.execPath, ['--import', './bootstrap.mjs', ...args], options);
  return { codexRoot, run };
}

function last(timestamp, total) {
  return token(timestamp, { last_token_usage: usage(total, total, 0, 0, 0) });
}

async function snapshots(run, requests) {
  const { stdout } = await run(['--input-type=module', '--eval', `
    const { getDashboardSnapshot } = await import('./src/collector.mjs');
    const requests = ${JSON.stringify(requests)};
    // Complete the initial pricing import before measuring overlapping requests.
    if (requests.length > 1) await getDashboardSnapshot({ days: 'all', force: true });
    const snapshots = await Promise.all(requests.map(getDashboardSnapshot));
    console.log(JSON.stringify(snapshots.map(({ timezone, todayStats, totals, dailySeries }) => ({
      timezone, today: todayStats.date, totals: totals.gpt, dailySeries
    }))));
  `]);
  return JSON.parse(stdout.trim().split('\n').at(-1));
}

function dayCounts(snapshot) {
  return snapshot.dailySeries.map(({ date, gptTokens }) => [date, gptTokens]);
}

test('parallel dashboard snapshots use each request timezone for the local day', async t => {
  const { codexRoot, run } = await setup(t);
  await writeRollout(codexRoot, ROLLOUT, [
    last(BEFORE_SHANGHAI_MIDNIGHT, 101),
    last(SHANGHAI_MIDNIGHT, 203),
  ]);
  const [newYork, shanghai] = await snapshots(run, [
    { days: 'today', tz: 'America/New_York', force: true },
    { days: 'today', tz: 'Asia/Shanghai', force: true },
  ]);
  assert.equal(newYork.timezone, 'America/New_York');
  assert.equal(newYork.today, '2026-12-05');
  assert.deepEqual(dayCounts(newYork), [['2026-12-05', 304]]);
  assert.equal(shanghai.timezone, 'Asia/Shanghai');
  assert.equal(shanghai.today, '2026-12-06');
  assert.deepEqual(dayCounts(shanghai), [['2026-12-06', 203]]);
});

test('corrected counts refresh saved aggregates even when the session timestamp and turn count match', async t => {
  const { codexRoot, run } = await setup(t);
  await writeRollout(codexRoot, ROLLOUT, [last(SHANGHAI_MIDNIGHT, 101)]);
  const { stdout } = await run(['--input-type=module', '--eval', `
    import { readFile, utimes, writeFile } from 'node:fs/promises';
    const { getDashboardSnapshot } = await import('./src/collector.mjs');
    const file = ${JSON.stringify(path.join(codexRoot, ROLLOUT))};
    await getDashboardSnapshot({ days: 'all' });
    await writeFile(file, (await readFile(file, 'utf8')).replaceAll('101', '202'));
    await utimes(file, new Date('2026-12-06T02:00:00Z'), new Date('2026-12-06T02:00:00Z'));
    const snapshot = await getDashboardSnapshot({ days: 'all', force: true });
    console.log(JSON.stringify([
      snapshot.totals.gpt.totalTokens,
      snapshot.annualDailySeries[0].gptTokens,
      snapshot.tierCostStats.all.turn.summary.totalTokens
    ]));
  `]);
  assert.deepEqual(JSON.parse(stdout.trim().split('\n').at(-1)), [202, 202, 202]);
});

test('cached today statistics move to the next local day at midnight', async t => {
  const { codexRoot, run } = await setup(t);
  await writeRollout(codexRoot, ROLLOUT, [last(SHANGHAI_MIDNIGHT, 101)]);
  const { stdout } = await run(['--input-type=module', '--eval', `
    import { mock } from 'node:test';
    const { getDashboardSnapshot } = await import('./src/collector.mjs');
    mock.timers.setTime(Date.parse('2026-12-06T15:59:59.999Z'));
    const today = () => getDashboardSnapshot({ days: 'today', tz: 'Asia/Shanghai' });
    const before = await today();
    mock.timers.setTime(Date.parse('2026-12-06T16:00:00.000Z'));
    const after = await today();
    console.log(JSON.stringify([before, after].map(result => [
      result.todayStats.date, result.totals.gpt.totalTokens
    ])));
  `]);
  assert.deepEqual(JSON.parse(stdout.trim().split('\n').at(-1)), [['2026-12-06', 101], ['2026-12-07', 0]]);
});

test('CLI today excludes historical model usage', async t => {
  const { codexRoot, run } = await setup(t);
  await writeRollout(codexRoot, ROLLOUT, [
    event(BEFORE_SHANGHAI_MIDNIGHT, 'turn_context', { model: 'gpt-6.1-sol' }),
    last(BEFORE_SHANGHAI_MIDNIGHT, 101),
    event(SHANGHAI_MIDNIGHT, 'turn_context', { model: 'gpt-6.2-sol' }),
    last(SHANGHAI_MIDNIGHT, 203),
  ]);
  const { stdout } = await run(['src/cli.mjs', 'today']);
  assert.match(stdout, /今日 \(当天\)/);
  const modelRows = stdout.split('\n').filter(line => line.includes('• [GPT]'));
  assert.equal(modelRows.length, 1);
  assert.match(modelRows[0], /总计\s+203\b/);
});

test('explicit null Codex service tiers restore standard pricing after priority', async t => {
  const { codexRoot, run } = await setup(t);
  await writeFile(path.join(codexRoot, 'config.toml'), 'service_tier = "priority"\n');
  const [priority, omitted, turnReset, restored, threadReset, restoredAgain, sessionReset, standard] =
    [21, 22, 23, 24, 25, 26, 27, 28].map(day => `2026-11-${day}T12:00:00.000Z`);
  await writeRollout(codexRoot, ROLLOUT, [
    last(priority, 10000),
    event(omitted, 'turn_context', { model: 'gpt-6.2-sol' }),
    last(omitted, 10000),
    event(turnReset, 'turn_context', { service_tier: null }),
    last(turnReset, 10000),
    event(restored, 'turn_context', { service_tier: 'priority' }),
    last(restored, 10000),
    event(threadReset, 'event_msg', { type: 'thread_settings_applied', thread_settings: { service_tier: null } }),
    last(threadReset, 10000),
    event(restoredAgain, 'turn_context', { service_tier: 'priority' }),
    last(restoredAgain, 10000),
  ]);
  await writeRollout(codexRoot, 'sessions/rollout-reset.jsonl', [
    event(sessionReset, 'session_meta', { id: 'reset-session', service_tier: null }),
    last(sessionReset, 10000),
    event(standard, 'turn_context', { service_tier: 'default' }),
    last(standard, 10000),
  ]);
  const [snapshot] = await snapshots(run, [{ days: 'all', force: true }]);
  const priceByDate = new Map(snapshot.dailySeries.map(({ date, gptCostUsd }) => [date, gptCostUsd]));
  const standardPrice = priceByDate.get('2026-11-28');
  assert.ok(standardPrice > 0);
  for (const day of [21, 22, 24, 26]) assert.equal(priceByDate.get(`2026-11-${day}`), standardPrice * 2);
  for (const day of [23, 25, 27]) assert.equal(priceByDate.get(`2026-11-${day}`), standardPrice);
});

test('Codex cumulative output is consistent across reasoning counter formats', async t => {
  const { codexRoot, run } = await setup(t);
  await writeRollout(codexRoot, ROLLOUT, [
    token('2026-11-21T12:00:00.000Z', { total_token_usage: usage(120, 100, 20, 0, 5) }),
    token('2026-11-22T12:00:00.000Z', {
      total_token_usage: usage(196, 160, 27, 0, 9),
      last_usage_includes_reasoning: false,
    }),
    token('2026-11-23T12:00:00.000Z', { total_token_usage: usage(250, 200, 50, 0, 12) }),
  ]);
  const [snapshot] = await snapshots(run, [{ days: 'all', force: true }]);
  assert.deepEqual(dayCounts(snapshot), [['2026-11-21', 120], ['2026-11-22', 76], ['2026-11-23', 54]]);
  assert.equal(snapshot.totals.outputTokens, 50);
});

test('a shorter archive of an active Codex rollout preserves the complete session', async t => {
  const { codexRoot, run } = await setup(t);
  const first = [
    event(BEFORE_SHANGHAI_MIDNIGHT, 'session_meta', { id: 'shared-session' }),
    last(BEFORE_SHANGHAI_MIDNIGHT, 101),
  ];
  await Promise.all([
    writeRollout(codexRoot, ROLLOUT, [...first, last(SHANGHAI_MIDNIGHT, 203)]),
    writeRollout(codexRoot, 'archived_sessions/rollout-dashboard.jsonl', first),
  ]);
  const [snapshot] = await snapshots(run, [{ days: 'all', force: true }]);
  assert.equal(snapshot.totals.sessions, 1);
  assert.equal(snapshot.totals.turns, 2);
  assert.equal(snapshot.totals.totalTokens, 304);
});

test('calendar ranges include exactly N local dates and ignore future usage across views', async t => {
  const { codexRoot, run } = await setup(t);
  await writeRollout(codexRoot, ROLLOUT, [
    last('2026-11-29T15:59:59.999Z', 10),
    last('2026-11-29T16:00:00.000Z', 20),
    last(SHANGHAI_MIDNIGHT, 30),
    last('2026-12-06T02:00:00.001Z', 40)
  ]);
  const { stdout } = await run(['--input-type=module', '--eval', `
    const { getDashboardSnapshot, saveUserSettings } = await import('./src/collector.mjs');
    const read = view => getDashboardSnapshot({ view, days: 7 });
    const full = await read('full');
    const overview = await read('overview');
    const monitor = await read('monitor');
    saveUserSettings({ visibleSubscriptions: ['gpt','bad','gpt'] });
    const single = await read('monitor');
    saveUserSettings({ visibleSubscriptions: [] });
    const empty = await read('overview');
    console.log(JSON.stringify([
      full.totals.gpt.totalTokens, full.tierCostStats.period.turn.summary.totalTokens,
      overview.totals.gpt.totalTokens, overview.dailySeries.map(d => d.date),
      'tierCostStats' in overview, 'recentSessions' in monitor,
      monitor.todayStats.combined.totalTokens, monitor.settings.visibleSubscriptions,
      single.settings.visibleSubscriptions, empty.settings.visibleSubscriptions,
      empty.totals.gpt.totalTokens, monitor.quotaStatus.gpt.sevenDay.usedPercentage === full.quotaStatus.gpt.sevenDay.usedPercentage
    ]));
  `]);
  assert.deepEqual(JSON.parse(stdout.trim().split('\n').at(-1)), [
    50, 50, 50, ['2026-11-30', '2026-12-06'], false, false, 30,
    ['claude', 'gpt', 'agy-gemini', 'agy-tp'], ['gpt'], [], 50, true
  ]);
});
