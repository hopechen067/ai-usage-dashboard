import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const exec = promisify(execFile);

test('price overrides update dashboard summaries and cached sessions when changed or removed', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'usage-model-overrides-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const home = path.join(root, 'profile');
  const data = path.join(root, 'data');
  const src = path.join(root, 'src');
  const sessions = path.join(home, '.codex', 'sessions');
  await Promise.all([fs.mkdir(data), fs.mkdir(src), fs.mkdir(sessions, { recursive: true })]);
  await Promise.all(['collector.mjs', 'pricing.mjs', 'model-registry.mjs'].map(name =>
    fs.copyFile(new URL('../src/' + name, import.meta.url), path.join(src, name))
  ));

  const timestamp = new Date().toISOString();
  const rows = [
    { timestamp, type: 'session_meta', payload: { id: 'override-fixture', model: 'gpt-4o-mini' } },
    { timestamp, type: 'event_msg', payload: {
      type: 'token_count',
      info: { last_token_usage: { input_tokens: 100_000, output_tokens: 100_000 } }
    } }
  ];
  await fs.writeFile(path.join(sessions, 'rollout-overrides.jsonl'), rows.map(row => JSON.stringify(row)).join('\n'));
  const overrides = path.join(data, 'model_overrides.json');
  await fs.writeFile(overrides, JSON.stringify({ 'gpt-4o-mini': { outputPer1M: 9 } }));
  const read = async steps => {
    const { stdout } = await exec(process.execPath, ['--input-type=module', '--eval', `
      import fs from 'node:fs/promises';
      globalThis.fetch = async () => { throw new Error('Network disabled in fixture'); };
      const { getDashboardSnapshot } = await import('./src/collector.mjs');
      async function costs() {
        const snapshot = await getDashboardSnapshot({ days: 'all' });
        return [
          snapshot.totals.gpt.costUsd,
          snapshot.annualDailySeries[0].gptCostUsd,
          snapshot.tierCostStats.all.turn.summary.totalCostUsd
        ].map(cost => Math.round(cost * 1000) / 1000);
      }
      console.log(JSON.stringify(await (async () => { ${steps} })()));
    `], { cwd: root, env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home } });
    return JSON.parse(stdout.trim().split('\n').at(-1));
  };
  const [first, edited] = await read(`
    const first = await costs();
    await fs.writeFile('./data/model_overrides.json', JSON.stringify({ 'gpt-4o-mini': { outputPer1M: 0 } }));
    return [first, await costs()];
  `);
  assert.deepEqual(first, [0.915, 0.915, 0.915]);
  assert.deepEqual(edited, [0.015, 0.015, 0.015]);
  await fs.unlink(overrides);
  assert.deepEqual(await read('return costs();'), [0.075, 0.075, 0.075]);
});
