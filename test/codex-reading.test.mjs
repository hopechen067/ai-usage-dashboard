import assert from 'node:assert/strict';
import fs from 'node:fs';
import { appendFile, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { event, token, usage } from './fixtures/weekly-report.mjs';

const time = second => new Date(Date.UTC(2026, 11, 1, 0, 0, second)).toISOString();
const lines = (...rows) => rows.map(row => JSON.stringify(row) + '\r\n').join('');
const count = (second, n) => token(time(second), { total_token_usage: usage(n, n, 0, 0, 0) });
const last = (second, n) => token(time(second), { last_token_usage: usage(n, n, 0, 0, 0) });

// Exercise the parser and SQLite cache in an isolated copy without invoking
// account discovery, remote quota sync, or the user's own files.
async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'usage-codex-read-'));
  const src = path.join(root, 'src');
  const file = path.join(root, 'rollout-synthetic.jsonl');
  const collector = path.join(src, 'collector.mjs');
  const modules = [];
  t.after(async () => {
    for (const mod of modules) mod.cacheDb?.close();
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(src);
  for (const name of ['collector.mjs', 'model-registry.mjs', 'pricing.mjs']) {
    await copyFile(new URL('../src/' + name, import.meta.url), path.join(src, name));
  }
  await appendFile(collector, '\nexport { parseCodexRolloutJsonl, ensureDiskCacheLoaded, flushDiskCache, cacheDb };\n');
  async function open(load = false) {
    const mod = await import(pathToFileURL(collector).href + '?instance=' + modules.length);
    modules.push(mod);
    if (load) mod.ensureDiskCacheLoaded();
    return {
      read: defaults => mod.parseCodexRolloutJsonl(file, fs.statSync(file), defaults),
      save: mod.flushDiskCache
    };
  }
  return { file, open };
}

test('Codex resumes from SQLite after a large rollout ends mid-UTF8, without rereading the history', async t => {
  const { file, open } = await fixture(t);
  const initial = await open();
  const meta = event(time(0), 'session_meta', { id: 'large', originator: 'Codex Desktop', cwd: '/fixture' });
  const padding = event(time(1), 'response_item', { type: 'function_call_output', output: 'x'.repeat(512 * 1024) });
  const context = event(time(2), 'turn_context', { model: 'gpt-6.2-sol', effort: 'high', service_tier: 'priority' });
  const first = token(time(3), { total_token_usage: usage(120, 100, 20, 10, 4) }, {
    limit_id: 'codex', plan_type: 'plus', secondary: { used_percent: 7, window_minutes: 10080, resets_at: 1800000000 }
  });
  const tool = event(time(4), 'response_item', { type: 'function_call' });
  const prompt = Buffer.from(lines(event(time(5), 'event_msg', { type: 'user_message', message: '你好' })));
  const cut = prompt.indexOf('你') + 1;
  await writeFile(file, lines(meta) + lines(padding).repeat(16) + lines(context, first, tool));
  await appendFile(file, prompt.subarray(0, cut));
  const before = initial.read();
  assert.equal(before.turns.length, 1);
  initial.save();
  const resumed = await open(true);
  const second = token(time(6), { total_token_usage: usage(175, 140, 35, 30, 9) });
  await appendFile(file, Buffer.concat([prompt.subarray(cut), Buffer.from(JSON.stringify(second))]));
  const readSync = fs.readSync;
  let bytes = 0;
  const spy = t.mock.method(fs, 'readSync', (...args) => {
    const n = readSync(...args);
    bytes += n;
    return n;
  });
  const after = resumed.read();
  assert.ok(bytes > 0 && bytes < 20 * 1024, 'bytes read after append: ' + bytes);
  t.diagnostic('Read ' + bytes + ' bytes for ' + fs.statSync(file).size + '-byte rollout after append');
  bytes = 0;
  assert.strictEqual(resumed.read(), after);
  assert.equal(bytes, 0);
  spy.mock.restore();
  assert.equal(after.title, '你好');
  assert.equal(after.turns.length, 2);
  assert.equal(before.turns.length, 1);
  const turn = after.turns[1];
  assert.deepEqual([turn.inputTokens, turn.cacheReadTokens, turn.outputTokens, turn.thinkingTokens], [20, 20, 15, 5]);
  assert.deepEqual([turn.planId, turn.serviceTier, turn.toolCallsCount], ['plus', 'priority', 1]);
  assert.equal(turn.model, 'gpt-6.2-sol (High)');
  assert.equal(after.weeklyQuotaPoints.length, 1);
  await appendFile(file, '\n' + lines(second, token(time(7), { total_token_usage: usage(186, 150, 36, 30, 9) })));
  const incremental = resumed.read();
  const full = (await open()).read();
  const project = s => s.turns.map(v => [v.id, v.timestamp, v.inputTokens, v.outputTokens, v.thinkingTokens,
    v.cacheReadTokens, v.toolCallsCount, v.durationMs, v.promptSeq, v.serviceTier, v.planId, v.totalCostUsd]);
  assert.deepEqual(project(incremental), project(full));
  assert.equal(incremental.turns.length, 3);
});

test('Codex invalidates cached context on fallback changes, rewrites and truncation', async t => {
  const { file, open } = await fixture(t);
  const { read } = await open();
  await writeFile(file, lines(count(1, 50)));
  assert.equal(read({ model: 'model-A' }).turns[0].model, 'model-A');
  assert.equal(read({ model: 'model-B' }).turns[0].model, 'model-B');
  await writeFile(file, lines(count(1, 30), count(2, 90)));
  assert.deepEqual(read({ model: 'model-B' }).turns.map(t => t.inputTokens), [30, 60]);
  await writeFile(file, lines(count(1, 5)));
  assert.deepEqual(read({ model: 'model-B' }).turns.map(t => t.inputTokens), [5]);
});

test('Codex skips replays and malformed counters, tracks last-only credits and recovers after resets', async t => {
  const { file, open } = await fixture(t);
  const { read } = await open();
  await writeFile(file, lines(count(0, 100), last(1, 10)));
  assert.deepEqual(read().turns.map(t => t.inputTokens), [100, 10]);
  await appendFile(file, lines(
    last(1, 10), last(2, 10), count(3, 100), count(4, 120), count(5, 130),
    token(time(6), { total_token_usage: usage(140, 'bad', 0, 0, 0) }),
    token(time(7), { last_token_usage: usage(10, 10, 0, 20, 0) }),
    count(8, 150), count(9, 5), count(10, 12),
    token(time(11), { total_token_usage: usage(3, 3, 0, 0, 0), last_token_usage: usage(3, 3, 0, 0, 0) }),
    count(12, 8)
  ));
  assert.deepEqual(read().turns.map(t => t.inputTokens), [100, 10, 10, 10, 20, 7, 3, 5]);
});

test('Codex empty refreshes, out-of-order replays and missing optional counters preserve the baseline', async t => {
  const { file, open } = await fixture(t);
  const { read } = await open();
  const base = token(time(1), { total_token_usage: usage(110, 100, 10, 60, 5) });
  await writeFile(file, lines(base, token(time(2), { total_token_usage: {} })));
  read();
  await appendFile(file, lines(
    token(time(3), { total_token_usage: { input_tokens: 110, output_tokens: 15 } }),
    base,
    token(time(4), { total_token_usage: usage(150, 130, 20, 69, 7) })
  ));
  assert.deepEqual(read().turns.map(t => [t.inputTokens, t.cacheReadTokens, t.outputTokens, t.thinkingTokens]), [
    [40, 60, 10, 5], [10, 0, 5, 0], [11, 9, 5, 2]
  ]);
});
