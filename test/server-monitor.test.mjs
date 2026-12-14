import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { event, token, usage, writeRollout } from './fixtures/weekly-report.mjs';

test('HTTP worker keeps views consistent, including settings updates and tiny SQLite totals', { timeout: 30000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'usage-server-'));
  const home = path.join(root, 'home');
  const codex = path.join(home, '.codex');
  const now = Date.parse('2026-12-06T02:00:00Z');
  const stamp = new Date(now - 1000).toISOString();
  await mkdir(codex, { recursive: true });
  await cp(new URL('../src/', import.meta.url), path.join(root,'src'), { recursive: true });
  await writeFile(path.join(root, 'offline.mjs'), `
    Date.now = () => ${now};
    globalThis.fetch = async () => { throw new Error('offline fixture'); };
  `);
  const db = new DatabaseSync(path.join(codex, 'state_5.sqlite'));
  db.exec('CREATE TABLE threads (id TEXT, tokens_used INTEGER, updated_at INTEGER, cwd TEXT)');
  db.prepare('INSERT INTO threads VALUES (?,?,?,?)').run('tiny', 1, (now-1000)/1000, '/other/shared');
  db.close();
  await writeRollout(codex, 'sessions/rollout-worker.jsonl', [
    event(stamp, 'session_meta', { id: 'test', cwd: '/work/shared' }),
    token(stamp, { last_token_usage: usage(300, 200, 100, 0, 0) })
  ]);
  const socket = net.createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const child = spawn(process.execPath, ['--import','./offline.mjs','src/server.mjs'], {
    cwd: root, windowsHide: true,
    env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
      OMP_HOME: path.join(home,'.omp'), PORT: String(port) }
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    await rm(root, { recursive: true, force: true });
  });
  const get = async (endpoint, body) => {
    const res = await fetch('http://127.0.0.1:' + port + '/api/' + endpoint,
      body && { method: 'POST', body: JSON.stringify(body) });
    const data = await res.json();
    assert.equal(res.status, 200, data.error);
    return data;
  };
  await once(child.stdout, 'data');
  const [health, full, overview, monitor] = await Promise.all([
    get('health'), get('snapshot'), get('snapshot?view=overview'), get('monitor')
  ]);
  assert.equal(health.pid, child.pid);
  assert.equal(full.totals.combined.totalTokens, 301);
  assert.equal(full.totals.combined.estimatedSplitTurns, 1);
  assert.equal(full.projects.length, 2);
  assert.deepEqual(overview.totals, full.totals);
  assert.deepEqual(overview.projectsByPlatform.gpt, full.projects);
  assert.deepEqual(monitor.todayStats.combined, full.todayStats.combined);
  assert.ok(full.tierCostStats && !overview.tierCostStats);
  assert.ok(!monitor.projects && !monitor.quotaStatus.gpt.sevenDay.weeklyHistory);
  await get('settings', { visibleSubscriptions: [] });
  assert.deepEqual((await get('monitor')).settings.visibleSubscriptions, []);
  await get('settings', { visibleSubscriptions: ['agy-tp'] });
  assert.deepEqual((await get('snapshot?view=overview')).settings.visibleSubscriptions, ['agy-tp']);
  const sizes = [full, overview, monitor].map(data => Buffer.byteLength(JSON.stringify(data)));
  assert.ok(sizes[2] < sizes[1] && sizes[1] < sizes[0]);
  t.diagnostic('Bytes (full, overview, monitor): ' + sizes.join(', '));
});
