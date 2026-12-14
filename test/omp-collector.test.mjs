import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const NOW = '2026-12-10T14:05:00.000Z';

async function setup(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'usage-omp-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = path.join(root, 'profile');
  const ompAgentDir = path.join(home, '.omp', 'agent');
  const ompSessDir = path.join(ompAgentDir, 'sessions', '--E--demo-project--');
  const src = path.join(root, 'src');
  await Promise.all([
    mkdir(ompSessDir, { recursive: true }),
    mkdir(src, { recursive: true })
  ]);
  await Promise.all([
    ...['cli.mjs', 'collector.mjs', 'model-registry.mjs', 'pricing.mjs'].map(name =>
      copyFile(new URL(`../src/${name}`, import.meta.url), path.join(src, name))),
    writeFile(path.join(root, 'bootstrap.mjs'), `
      import { mock } from 'node:test';
      mock.timers.enable({ apis: ['Date'], now: new Date(${JSON.stringify(NOW)}) });
      globalThis.fetch = async () => { throw new Error('Network disabled in fixture'); };
    `)
  ]);

  const options = {
    cwd: root,
    env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, OMP_HOME: '' },
    timeout: 15000
  };
  const run = args => exec(process.execPath, ['--import', './bootstrap.mjs', ...args], options);
  return { home, ompAgentDir, ompSessDir, run };
}

test('OMP mixed session routes openai-codex to gpt and google-ai-ultra to isolated geminiExtraSub', async t => {
  const { ompAgentDir, ompSessDir, run } = await setup(t);

  // Create agent.db with cached openai-codex usage report
  const dbPath = path.join(ompAgentDir, 'agent.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE cache (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
  `);
  const fetchedAt = Date.parse('2026-12-10T14:00:00.000Z');
  const resetsAt = Date.parse('2026-12-15T02:02:50.000Z');
  db.prepare('INSERT INTO cache (key, value, expires_at) VALUES (?, ?, ?)').run(
    'usage_cache:report:1:openai-codex:https://chatgpt.com/backend-api:oauth|account:acct-1',
    JSON.stringify({
      value: {
        provider: 'openai-codex',
        fetchedAt,
        limits: [
          {
            id: 'openai-codex:primary',
            label: '7 days',
            window: { id: '7d', label: '7 days', durationMs: 604800000, resetsAt },
            amount: { used: 45, limit: 100, remaining: 55, usedFraction: 0.45, unit: 'percent' },
            status: 'ok'
          }
        ],
        metadata: {
          planType: 'self_serve_business_prolite',
          email: 'user@example.com',
          accountId: 'acct-1'
        }
      },
      expiresAt: fetchedAt + 300000
    }),
    Math.floor(fetchedAt / 1000) + 3600
  );
  db.close();

  // Write a mixed OMP session JSONL containing both google-ai-ultra and openai-codex turns
  const sessionLines = [
    {
      type: 'session',
      version: 3,
      id: 'sess-mixed-001',
      timestamp: '2026-12-10T13:50:00.000Z',
      cwd: 'E:\\demo-project'
    },
    {
      type: 'title',
      v: 1,
      title: 'Demo OMP Mixed Session',
      source: 'auto',
      updatedAt: '2026-12-10T13:55:00.000Z'
    },
    // Aborted empty model_usage -> should be ignored
    {
      type: 'model_usage',
      id: 'mu-abort',
      timestamp: '2026-12-10T13:51:00.000Z',
      purpose: 'auto-thinking',
      provider: 'google-ai-ultra',
      model: 'gemini-4-neon',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
      stopReason: 'aborted'
    },
    // Valid google-ai-ultra assistant message
    {
      type: 'message',
      id: 'msg-gem-1',
      timestamp: '2026-12-10T13:52:00.000Z',
      message: {
        role: 'assistant',
        provider: 'google-ai-ultra',
        api: 'google-interactions',
        model: 'gemini-4-neon',
        usage: {
          input: 10000,
          output: 500,
          cacheRead: 20000,
          cacheWrite: 0,
          totalTokens: 30500,
          reasoningTokens: 200
        },
        stopReason: 'stop'
      }
    },
    // Valid google-ai-ultra model_usage (title-fork)
    {
      type: 'model_usage',
      id: 'mu-title-1',
      timestamp: '2026-12-10T13:53:00.000Z',
      purpose: 'title-fork',
      provider: 'google-ai-ultra',
      model: 'gemini-4-neon',
      duration: 5000,
      usage: {
        input: 2000,
        output: 200,
        cacheRead: 10000,
        cacheWrite: 0,
        totalTokens: 12200,
        reasoningTokens: 100
      },
      stopReason: 'stop'
    },
    // Valid openai-codex assistant message
    {
      type: 'message',
      id: 'msg-gpt-1',
      timestamp: '2026-12-10T13:54:00.000Z',
      message: {
        role: 'assistant',
        provider: 'openai-codex',
        api: 'openai-responses',
        model: 'gpt-6.2-sol',
        usage: {
          input: 8000,
          output: 600,
          cacheRead: 12000,
          cacheWrite: 0,
          totalTokens: 20600,
          reasoningTokens: 150
        },
        stopReason: 'stop'
      }
    }
  ];

  await writeFile(
    path.join(ompSessDir, '2026-12-10T13-50-00-000Z_sess-mixed-001.jsonl'),
    sessionLines.map(x => JSON.stringify(x)).join('\n') + '\n'
  );

  const { stdout } = await run([
    '--input-type=module',
    '--eval',
    `
      const { getDashboardSnapshot } = await import('./src/collector.mjs');
      const snap = await getDashboardSnapshot({ days: 'all', force: true });
      console.log(JSON.stringify({
        todayGpt: snap.todayStats.gpt,
        todayAgy: snap.todayStats.antigravity,
        agyQuota5h: snap.quotaStatus.antigravity.fiveHour,
        agyQuota7d: snap.quotaStatus.antigravity.sevenDay,
        agyQuota30d: snap.quotaStatus.antigravity.thirtyDay,
        agyExtraSub: snap.quotaStatus.antigravity.geminiExtraSub,
        gptQuota: {
          planId: snap.quotaStatus.gpt.planId,
          sevenDayTurns: snap.quotaStatus.gpt.sevenDay.turns,
          sevenDayUsedPct: snap.quotaStatus.gpt.sevenDay.usedPercentage
        },
        models: snap.models.map(m => ({
          key: m.key,
          platform: m.platform,
          isGeminiExtraSub: m.isGeminiExtraSub,
          billingSource: m.billingSource,
          turns: m.turns
        })),
        projects: snap.projects.map(p => ({
          projectLabel: p.projectLabel,
          platforms: p.platforms,
          platformKeys: p.platformKeys
        })),
        sessions: snap.recentSessions.map(s => ({
          sessionId: s.sessionId,
          platform: s.platform,
          surface: s.surface,
          billingMode: s.billingMode,
          isGeminiExtraSub: s.isGeminiExtraSub,
          turnsCount: s.turnsCount
        }))
      }));
    `
  ]);

  const res = JSON.parse(stdout.trim().split('\n').at(-1));

  // 1. OpenAI subscription (openai-codex) routed to gpt
  assert.equal(res.todayGpt.turns, 1);
  assert.equal(res.todayGpt.sessions, 1);
  assert.equal(res.gptQuota.planId, 'business_premium');
  assert.equal(res.gptQuota.sevenDayTurns, 1);
  assert.equal(res.gptQuota.sevenDayUsedPct, 45);

  // 2. Gemini extra subscription (google-ai-ultra) routed to antigravity but isolated from AGY 5H/7D/30D subscription quota
  assert.equal(res.todayAgy.turns, 2); // 1 assistant message + 1 valid model_usage (aborted skipped)
  assert.equal(res.todayAgy.geminiTurns, 0);
  assert.equal(res.todayAgy.geminiExtraSubTurns, 2);
  assert.ok(res.todayAgy.geminiExtraSubCostUsd > 0);
  assert.equal(res.agyQuota5h.turns, 0);
  assert.equal(res.agyQuota7d.turns, 0);
  assert.equal(res.agyQuota30d.turns, 0);
  assert.equal(res.agyExtraSub.fiveHour.turns, 2);
  assert.equal(res.agyExtraSub.sevenDay.turns, 2);
  assert.equal(res.agyExtraSub.thirtyDay.turns, 2);

  // 3. Models & Projects & Sessions metadata
  const extraModel = res.models.find(m => m.platform === 'antigravity');
  assert.ok(extraModel);
  assert.equal(extraModel.isGeminiExtraSub, true);
  assert.equal(extraModel.billingSource, 'gemini-extra-sub');
  assert.equal(extraModel.turns, 2);

  const gptModel = res.models.find(m => m.platform === 'gpt');
  assert.ok(gptModel);
  assert.equal(gptModel.isGeminiExtraSub, false);
  assert.equal(gptModel.turns, 1);

  assert.equal(res.projects.length, 1);
  assert.deepEqual(res.projects[0].platforms, ['OMP CLI']);
  assert.deepEqual([...res.projects[0].platformKeys].sort(), ['antigravity', 'gpt']);

  const agySession = res.sessions.find(s => s.platform === 'antigravity');
  const gptSession = res.sessions.find(s => s.platform === 'gpt');
  assert.equal(agySession.surface, 'OMP CLI');
  assert.equal(agySession.billingMode, 'gemini_extra_sub');
  assert.equal(agySession.turnsCount, 2);
  assert.equal(gptSession.surface, 'OMP CLI');
  assert.equal(gptSession.billingMode, 'subscription');
  assert.equal(gptSession.turnsCount, 1);
});
