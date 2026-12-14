import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const now = Math.floor(Date.now() / 1000);
const day = 86400;
const iso = seconds => new Date(seconds * 1000).toISOString();

function profile(account, plan, reset, used, at = now - 180) {
  return {
    accountId: account,
    planId: plan,
    planType: plan === 'business_premium' ? 'self_serve_business_prolite' : plan,
    profileKey: account + ':' + plan,
    source: 'codex_wham_api',
    syncedAt: iso(at),
    hasFiveHourWindow: plan !== 'business_premium',
    sevenDay: { windowSeconds: 7 * day, resetsAt: iso(reset), usedPercentage: used, asOf: iso(at) }
  };
}

async function setup(t, active, profiles, rollouts) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'usage-gpt-'));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  const home = path.join(root, 'profile');
  const sessions = path.join(home, '.codex', 'sessions');
  await Promise.all([
    fs.mkdir(sessions, { recursive: true }),
    fs.mkdir(path.join(root, 'src')),
    fs.mkdir(path.join(root, 'data'))
  ]);
  for (const name of ['collector.mjs', 'pricing.mjs', 'model-registry.mjs']) {
    await fs.copyFile(new URL('../src/' + name, import.meta.url), path.join(root, 'src', name));
  }
  await fs.writeFile(path.join(root, 'data', 'live_quota.json'), JSON.stringify({
    gpt: active,
    gptProfiles: Object.fromEntries([active, ...profiles].map(p => [p.profileKey, p]))
  }));

  for (const [i, { client, plan, reset, used, at }] of rollouts.entries()) {
    const timestamp = iso(at);
    const rows = [
      { type: 'session_meta', timestamp, payload: { id: 'session-' + i, originator: client } },
      { type: 'event_msg', timestamp, payload: {
        type: 'token_count',
        info: { last_token_usage: { input_tokens: 100, output_tokens: 10 } },
        rate_limits: {
          limit_id: 'codex',
          plan_type: plan,
          primary: { window_minutes: 10080, resets_at: reset, used_percent: used }
        }
      } }
    ];
    await fs.writeFile(path.join(sessions, 'rollout-' + i + '.jsonl'), rows.map(row => JSON.stringify(row)).join('\n'));
  }
  const { stdout } = await exec(process.execPath, ['--input-type=module', '--eval', `
    globalThis.fetch = async () => { throw new Error('Network disabled in fixture'); };
    const { getDashboardSnapshot } = await import('./src/collector.mjs');
    const result = await getDashboardSnapshot({ force: true });
    const monitor = await getDashboardSnapshot({ view: 'monitor' });
    console.log(JSON.stringify({ ...result.quotaStatus.gpt, monitorUsage: monitor.quotaStatus.gpt.thirtyDay }));
  `], { cwd: root, env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home } });
  return JSON.parse(stdout.trim().split('\n').at(-1));
}

test('shows live session samples for both Codex clients and merges the mislabeled Plus profile', async t => {
  const cli = profile('cli', 'plus', now + 3 * day, 11);
  const desktop = profile('desktop', 'business_premium', now + 2 * day, 58);
  const mislabeled = {
    ...cli,
    profileKey: 'cli:business_premium',
    planId: 'business_premium',
    planDisplayName: 'ChatGPT Business Premium',
    workspaceName: 'Wrong workspace',
    syncedAt: iso(now - 300)
  };
  const gpt = await setup(t, cli, [desktop, mislabeled], [
    { client: 'codex-tui', plan: 'plus', reset: now + 3 * day, used: 12, at: now - 10 },
    { client: 'Codex Desktop', plan: desktop.planType, reset: now + 2 * day, used: 61, at: now - 20 }
  ]);
  assert.equal(gpt.detectedPlans.length, 2);
  const [current, other] = gpt.detectedPlans;
  assert.equal(current.planId, 'plus');
  assert.equal(gpt.monitorUsage.turns, 1);
  assert.equal(gpt.monitorUsage.totalTokens, current.thirtyDayTokens);
  assert.equal(current.codexClient, 'cli');
  assert.equal(current.sevenDay.usedPercentage, 12);
  assert.equal(other.accountId, 'desktop');
  assert.equal(other.codexClient, 'desktop');
  assert.equal(other.quotaSource, 'session');
  assert.equal(other.sevenDay.remainingPercentage, 39);
  assert.equal(other.sevenDay.dailyBreakdown.totalWeeklyUsedPct, 61);
  assert.equal(other.hasFiveHourLimit, false);
  assert.equal(other.thirtyDayTurns, 1);
});

test('follows a new desktop quota cycle after matching its previous weekly reset', async t => {
  const cli = profile('cli', 'plus', now + day, 11);
  const desktop = profile('desktop', 'business_premium', now - day, 58, now - 2 * day);
  const gpt = await setup(t, cli, [desktop], [
    { client: 'Codex Desktop', plan: desktop.planType, reset: now - day, used: 61, at: now - 2 * day },
    { client: 'Codex Desktop', plan: desktop.planType, reset: now + 6 * day, used: 2, at: now - 20 }
  ]);
  const other = gpt.detectedPlans.find(p => p.accountId === 'desktop');
  assert.equal(other.quotaSource, 'session');
  assert.equal(other.sevenDay.usedPercentage, 2);
  assert.equal(other.sevenDay.resetsAt, iso(now + 6 * day));
});

test('keeps identical-plan accounts separate and does not guess ownership at a shared reset', async t => {
  const reset = now + 3 * day;
  const cli = profile('cli', 'plus', reset, 11);
  const desktop = profile('desktop', 'plus', reset, 58);
  const gpt = await setup(t, cli, [desktop], [
    { client: 'Codex Desktop', plan: 'plus', reset, used: 61, at: now - 20 }
  ]);
  const [current, other] = gpt.detectedPlans;
  assert.equal(current.sevenDay.usedPercentage, 11);
  assert.equal(other.sevenDay.usedPercentage, 58);
  assert.equal(other.quotaSource, 'snapshot');
  assert.equal(current.usageAttributed, false);
  assert.equal(gpt.monitorUsage, null);
  assert.equal(other.usageAttributed, false);
});

test('matches each same-plan session to its own account when weekly resets differ', async t => {
  const cli = profile('cli', 'plus', now + day, 11);
  const desktop = profile('desktop', 'plus', now + 3 * day, 58);
  const gpt = await setup(t, cli, [desktop], [
    { client: 'codex-tui', plan: 'plus', reset: now + day, used: 12, at: now - 20 },
    { client: 'Codex Desktop', plan: 'plus', reset: now + 3 * day, used: 61, at: now - 10 }
  ]);
  const [current, other] = gpt.detectedPlans;
  assert.equal(current.codexClient, 'cli');
  assert.equal(current.sevenDay.usedPercentage, 12);
  assert.equal(other.codexClient, 'desktop');
  assert.equal(other.sevenDay.usedPercentage, 61);
  assert.equal(other.usageAttributed, false);
});

test('daily weekly quota breakdown uses official Codex rate_limits trajectory instead of API cost share', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'usage-gpt-daily-'));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  const home = path.join(root, 'profile');
  const sessions = path.join(home, '.codex', 'sessions');
  await Promise.all([
    fs.mkdir(sessions, { recursive: true }),
    fs.mkdir(path.join(root, 'src')),
    fs.mkdir(path.join(root, 'data'))
  ]);
  for (const name of ['collector.mjs', 'pricing.mjs', 'model-registry.mjs']) {
    await fs.copyFile(new URL('../src/' + name, import.meta.url), path.join(root, 'src', name));
  }
  const reset = now + 5 * day;
  const active = profile('acct-biz', 'business_premium', reset, 24, now - 60);
  await fs.writeFile(path.join(root, 'data', 'live_quota.json'), JSON.stringify({
    gpt: active,
    gptProfiles: { [active.profileKey]: active }
  }));

  const day1 = iso(now - day);
  const day2 = iso(now - 60);
  const rows = [
    { type: 'session_meta', timestamp: day1, payload: { id: 'sess-daily', originator: 'Codex Desktop' } },
    { type: 'turn_context', timestamp: day1, payload: { model: 'gpt-6.2-sol' } },
    { type: 'event_msg', timestamp: day1, payload: {
      type: 'token_count',
      info: { last_token_usage: { input_tokens: 100_000, output_tokens: 1_980_000 } }, // $20 (standard context)
      rate_limits: { limit_id: 'codex', plan_type: 'self_serve_business_prolite', primary: { window_minutes: 10080, resets_at: reset, used_percent: 20 } }
    } },
    { type: 'turn_context', timestamp: day2, payload: { model: 'gpt-6.3-astra' } },
    { type: 'event_msg', timestamp: day2, payload: {
      type: 'token_count',
      info: { last_token_usage: { input_tokens: 100_000, output_tokens: 980_000 } }, // $40 (2x cost of day1, only +4% quota)
      rate_limits: { limit_id: 'codex', plan_type: 'self_serve_business_prolite', primary: { window_minutes: 10080, resets_at: reset, used_percent: 24 } }
    } }
  ];
  await fs.writeFile(path.join(sessions, 'rollout-daily.jsonl'), rows.map(row => JSON.stringify(row)).join('\n'));

  const { stdout } = await exec(process.execPath, ['--input-type=module', '--eval', `
    globalThis.fetch = async () => { throw new Error('Network disabled in fixture'); };
    const { getDashboardSnapshot } = await import('./src/collector.mjs');
    const result = await getDashboardSnapshot({ force: true, tz: 'UTC' });
    console.log(JSON.stringify(result.quotaStatus.gpt.sevenDay.dailyBreakdown));
  `], { cwd: root, env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home } });

  const bd = JSON.parse(stdout.trim().split('\n').at(-1));
  assert.equal(bd.dailyQuotaSource, 'official_samples');
  const activeDays = bd.days.filter(d => d.turns > 0);
  assert.equal(activeDays.length, 2);
  assert.equal(activeDays[0].weeklyQuotaPct, 20);
  assert.equal(activeDays[1].weeklyQuotaPct, 4);
  assert.equal(activeDays[1].cumulativeWeeklyPct, 24);
});

test('multi-plan weekly history isolates turns by planId, merges repeated plan_switch archives, and infers inactive plan budget from its own usage', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'usage-gpt-multi-hist-'));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  const home = path.join(root, 'profile');
  const sessions = path.join(home, '.codex', 'sessions');
  await Promise.all([
    fs.mkdir(sessions, { recursive: true }),
    fs.mkdir(path.join(root, 'src')),
    fs.mkdir(path.join(root, 'data'))
  ]);
  for (const name of ['collector.mjs', 'pricing.mjs', 'model-registry.mjs']) {
    await fs.copyFile(new URL('../src/' + name, import.meta.url), path.join(root, 'src', name));
  }
  const bizReset = now + 4 * day;
  const plusReset = now + 2 * day;
  const biz = profile('acct-biz', 'business_premium', bizReset, 10, now - 60);
  const plus = profile('acct-plus', 'plus', plusReset, 50, now - 3 * day);
  await fs.writeFile(path.join(root, 'data', 'live_quota.json'), JSON.stringify({
    gpt: biz,
    gptProfiles: { [biz.profileKey]: biz, [plus.profileKey]: plus }
  }));
  await fs.writeFile(path.join(root, 'data', 'quota_history.json'), JSON.stringify({
    gpt: [
      {
        cycleStartAt: iso(plusReset - 7 * day),
        resetsAt: iso(now - 4 * day),
        naturalResetsAt: iso(plusReset),
        usedPercentage: 25,
        planId: 'plus',
        planType: 'plus',
        profileKey: plus.profileKey,
        isResetArchive: true,
        resetMode: 'plan_switch',
        resetSource: 'auto'
      },
      {
        cycleStartAt: iso(plusReset - 7 * day),
        resetsAt: iso(now - 3 * day - 60),
        naturalResetsAt: iso(plusReset),
        usedPercentage: 50,
        planId: 'plus',
        planType: 'plus',
        profileKey: plus.profileKey,
        isResetArchive: true,
        resetMode: 'plan_switch',
        resetSource: 'auto'
      }
    ]
  }));

  const overlapTs = iso(now - 4 * day - 1800);
  await fs.writeFile(path.join(sessions, 'rollout-overlap.jsonl'), [
    { type: 'session_meta', timestamp: overlapTs, payload: { id: 'sess-plus', originator: 'Codex Desktop' } },
    { type: 'turn_context', timestamp: overlapTs, payload: { model: 'gpt-6.2-sol' } },
    { type: 'event_msg', timestamp: overlapTs, payload: {
      type: 'token_count',
      info: { last_token_usage: { input_tokens: 100_000, output_tokens: 2_980_000 } }, // $30 on Plus -> $60 budget at 50%
      rate_limits: { limit_id: 'codex', plan_type: 'plus', primary: { window_minutes: 10080, resets_at: plusReset, used_percent: 50 } }
    } }
  ].map(row => JSON.stringify(row)).join('\n'));
  await fs.writeFile(path.join(sessions, 'rollout-biz-overlap.jsonl'), [
    { type: 'session_meta', timestamp: overlapTs, payload: { id: 'sess-biz', originator: 'Codex Desktop' } },
    { type: 'turn_context', timestamp: overlapTs, payload: { model: 'gpt-6.2-astra' } },
    { type: 'event_msg', timestamp: overlapTs, payload: {
      type: 'token_count',
      info: { last_token_usage: { input_tokens: 100_000, output_tokens: 7_480_000 } }, // $300 on Biz in same period
      rate_limits: { limit_id: 'codex', plan_type: 'self_serve_business_prolite', primary: { window_minutes: 10080, resets_at: bizReset - 7 * day, used_percent: 90 } }
    } }
  ].map(row => JSON.stringify(row)).join('\n'));

  const { stdout } = await exec(process.execPath, ['--input-type=module', '--eval', `
    globalThis.fetch = async () => { throw new Error('Network disabled in fixture'); };
    const { getDashboardSnapshot } = await import('./src/collector.mjs');
    const result = await getDashboardSnapshot({ force: true, tz: 'UTC' });
    console.log(JSON.stringify(result.quotaStatus.gpt));
  `], { cwd: root, env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home } });

  const gpt = JSON.parse(stdout.trim().split('\n').at(-1));
  const plusPlan = gpt.detectedPlans.find(p => p.planId === 'plus');
  assert.equal(plusPlan.sevenDayBudgetUsd, 60);
  const plusHistCycles = gpt.sevenDay.weeklyHistory.cycles.filter(c => c.planId === 'plus' && c.resetMode === 'plan_switch');
  assert.equal(plusHistCycles.length, 1);
  assert.equal(plusHistCycles[0].usedPercentage, 50);
  assert.equal(plusHistCycles[0].costUsd, 30);
});

test('GPT 7D quota interpolates exact 0.1% progress between official integer jumps and preserves unbiased budget inference', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'usage-gpt-exact-pct-'));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  const home = path.join(root, 'profile');
  const sessions = path.join(home, '.codex', 'sessions');
  await Promise.all([
    fs.mkdir(sessions, { recursive: true }),
    fs.mkdir(path.join(root, 'src')),
    fs.mkdir(path.join(root, 'data'))
  ]);
  for (const name of ['collector.mjs', 'pricing.mjs', 'model-registry.mjs']) {
    await fs.copyFile(new URL('../src/' + name, import.meta.url), path.join(root, 'src', name));
  }
  const reset = now + 6 * day;
  const active = profile('acct-biz', 'business_premium', reset, 2, now - 10);
  await fs.writeFile(path.join(root, 'data', 'live_quota.json'), JSON.stringify({
    gpt: active,
    gptProfiles: { [active.profileKey]: active }
  }));

  // Each 1% costs $24 on gpt-6.3-astra: 0->1% at $12 (0.5%), 1->2% at +$24 (1.5%), then +$12 in-bucket -> exact 2.0%
  const t0 = iso(now - 3600);
  const t1 = iso(now - 2400);
  const t2 = iso(now - 1200);
  const t3 = iso(now - 60);
  const rows = [
    { type: 'session_meta', timestamp: t0, payload: { id: 'sess-exact', originator: 'Codex Desktop' } },
    { type: 'turn_context', timestamp: t0, payload: { model: 'gpt-6.3-astra' } },
    { type: 'event_msg', timestamp: t0, payload: {
      type: 'token_count',
      info: { last_token_usage: { input_tokens: 100_000, output_tokens: 100_000 } }, // $4.80
      rate_limits: { limit_id: 'codex', plan_type: 'self_serve_business_prolite', primary: { window_minutes: 10080, resets_at: reset, used_percent: 0 } }
    } },
    { type: 'event_msg', timestamp: t1, payload: {
      type: 'token_count',
      info: { last_token_usage: { input_tokens: 100_000, output_tokens: 160_000 } }, // +$7.20 -> $12 total at 0->1%
      rate_limits: { limit_id: 'codex', plan_type: 'self_serve_business_prolite', primary: { window_minutes: 10080, resets_at: reset, used_percent: 1 } }
    } },
    { type: 'event_msg', timestamp: t2, payload: {
      type: 'token_count',
      info: { last_token_usage: { input_tokens: 100_000, output_tokens: 580_000 } }, // +$24 at 1->2% (1.5%)
      rate_limits: { limit_id: 'codex', plan_type: 'self_serve_business_prolite', primary: { window_minutes: 10080, resets_at: reset, used_percent: 2 } }
    } },
    { type: 'event_msg', timestamp: t3, payload: {
      type: 'token_count',
      info: { last_token_usage: { input_tokens: 100_000, output_tokens: 280_000 } }, // +$12 in-bucket -> exact 2.0%
      rate_limits: { limit_id: 'codex', plan_type: 'self_serve_business_prolite', primary: { window_minutes: 10080, resets_at: reset, used_percent: 2 } }
    } }
  ];
  await fs.writeFile(path.join(sessions, 'rollout-exact.jsonl'), rows.map(row => JSON.stringify(row)).join('\n'));

  const { stdout } = await exec(process.execPath, ['--input-type=module', '--eval', `
    globalThis.fetch = async () => { throw new Error('Network disabled in fixture'); };
    const { getDashboardSnapshot } = await import('./src/collector.mjs');
    const result = await getDashboardSnapshot({ force: true, tz: 'UTC' });
    console.log(JSON.stringify(result.quotaStatus.gpt));
  `], { cwd: root, env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home } });

  const gpt = JSON.parse(stdout.trim().split('\n').at(-1));
  assert.equal(gpt.sevenDay.officialUsedPct, 2);
  assert.equal(gpt.sevenDay.usedPercentage, 2.0);
  assert.equal(gpt.sevenDay.remainingPercentage, 98.0);
  assert.equal(gpt.sevenDay.empiricalUsdPer1Pct, 24);
  assert.equal(gpt.sevenDayBudgetUsd, 2400);
});
