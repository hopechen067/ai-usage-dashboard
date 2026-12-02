import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { localizeApiPayload, localizeDashboardHtml, resolveLanguage, translateJapaneseStatus } from '../src/japanese.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const htmlPath = path.join(root, 'public/index.html');
const html = fs.readFileSync(htmlPath, 'utf8');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-dashboard-ja-test-'));
const fixture = path.join(temp, 'checkout');
let child;
let baseUrl;
let serverOutput = '';

after(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM');
    if (!(await waitForChildExit(child, 1500))) {
      child.kill('SIGKILL');
      await waitForChildExit(child, 1500);
    }
  }
  fs.rmSync(temp, { recursive: true, force: true });
});

test('Node entrypoints and both localized inline scripts parse', () => {
  for (const rel of ['src/server.mjs', 'src/japanese.mjs', 'src/cli.mjs']) {
    const result = spawnSyncNodeCheck(path.join(root, rel));
    assert.equal(result.status, 0, result.stderr);
  }
  for (const source of [html, localizeDashboardHtml(html, 'ja')]) {
    const scripts = [...source.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
    assert.ok(scripts.length > 0);
    scripts.forEach((match, index) => new vm.Script(match[1], { filename: `inline-${index}.js` }));
  }
});

test('language negotiation defaults to Chinese and honors explicit query selection', () => {
  const req = (url, accept = '') => ({ url, headers: { host: 'localhost', 'accept-language': accept } });
  assert.equal(resolveLanguage(req('/')), 'zh');
  assert.equal(resolveLanguage(req('/', 'en-US,en;q=0.9')), 'zh');
  assert.equal(resolveLanguage(req('/', 'en-US,en;q=0.9,ja;q=0.8')), 'ja');
  assert.equal(resolveLanguage(req('/', 'zh-CN;q=0.6,ja-JP;q=0.9')), 'ja');
  assert.equal(resolveLanguage(req('/?lang=ja', 'zh-CN')), 'ja');
  assert.equal(resolveLanguage(req('/?lang=zh', 'ja')), 'zh');
});

test('Japanese translation preserves machine and user data while localizing presentation strings', () => {
  const payload = {
    ok: true,
    quotaStatus: { claude: { planName: 'Pro', quotaSourceLabel: '自动读取来源', status: 'official_live', used: 12.5, id: 'claude-5h' } },
    quotaResets: [{ resetSourceLabel: '自动读取来源', mode: 'in_cycle', resetAt: '2030-01-01T00:00:00Z', note: '用户输入的原文', title: 'Custom account' }],
    settings: { theme: 'voxel', preferredLanguage: 'ja', note: 'keep me' },
    accountName: '原样のアカウント'
  };
  const localized = localizeApiPayload(payload, 'ja');
  assert.notEqual(localized, payload);
  assert.notEqual(localized.quotaStatus.claude.quotaSourceLabel, payload.quotaStatus.claude.quotaSourceLabel);
  assert.deepEqual({ ...localized.quotaStatus.claude, quotaSourceLabel: payload.quotaStatus.claude.quotaSourceLabel }, payload.quotaStatus.claude);
  assert.equal(localized.quotaResets[0].resetSourceLabel, translateJapaneseStatus('自动读取来源'));
  assert.equal(localized.quotaResets[0].note, payload.quotaResets[0].note);
  assert.equal(localized.quotaResets[0].title, payload.quotaResets[0].title);
  assert.deepEqual(localized.settings, payload.settings);
  assert.equal(localized.accountName, payload.accountName);
  assert.equal(localizeApiPayload(payload, 'zh'), payload);
  assert.equal(translateJapaneseStatus('Missing platform'), 'プラットフォームを指定してください');
});

test('HTTP responses select localized HTML and Japanese dynamic error messages', async () => {
  fs.mkdirSync(fixture, { recursive: true });
  fs.cpSync(path.join(root, 'src'), path.join(fixture, 'src'), { recursive: true });
  fs.cpSync(path.join(root, 'public'), path.join(fixture, 'public'), { recursive: true });
  const bootstrap = path.join(temp, 'bootstrap.mjs');
  fs.writeFileSync(bootstrap, `import os from 'node:os';\nimport { syncBuiltinESMExports } from 'node:module';\nos.homedir = () => ${JSON.stringify(temp)};\nsyncBuiltinESMExports();\nglobalThis.fetch = async () => { throw new Error('network disabled by isolated test'); };\nimport http from 'node:http';\nconst listen = http.Server.prototype.listen;\nhttp.Server.prototype.listen = function (...args) { this.once('listening', () => console.log('TEST_ADDRESS=' + this.address().port)); return listen.apply(this, args); };\n`);
  child = spawn(process.execPath, ['--import', bootstrap, path.join(fixture, 'src/server.mjs')], {
    cwd: fixture,
    env: { ...process.env, PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { serverOutput += chunk; const match = serverOutput.match(/TEST_ADDRESS=(\d+)/); if (match) baseUrl = `http://127.0.0.1:${match[1]}`; });
  child.stderr.on('data', chunk => { serverOutput += chunk; });
  const deadline = Date.now() + 10000;
  while (!baseUrl && Date.now() < deadline && child.exitCode === null) await new Promise(resolve => setTimeout(resolve, 25));
  assert.ok(baseUrl, `temporary server did not start: ${serverOutput}`);

  const request = (url, init = {}) => fetch(url, { ...init, signal: AbortSignal.timeout(10000) });
  const ja = await request(`${baseUrl}/?lang=ja`);
  const jaHtml = await ja.text();
  assert.equal(ja.status, 200);
  assert.equal(ja.headers.get('content-language'), 'ja');
  assert.match(ja.headers.get('vary') || '', /Accept-Language/i);
  assert.match(jaHtml, /<html lang="ja">/);
  assert.match(jaHtml, /<title>AI利用状況/);
  assert.match(jaHtml, /日本語/);
  assert.match(jaHtml, /稼働/);
  assert.match(jaHtml, /使用量/);
  assert.match(jaHtml, /quota-reset-dialog/);
  assert.match(jaHtml, /id="card-quota-claude"/);

  const zh = await request(`${baseUrl}/?lang=zh`);
  const zhHtml = await zh.text();
  assert.equal(zh.headers.get('content-language'), 'zh-CN');
  assert.match(zhHtml, /<html lang="zh-CN">/);
  assert.match(zhHtml, /语言/);
  assert.doesNotMatch(zhHtml, /AI利用状況/);

  const negotiated = await request(`${baseUrl}/`, { headers: { 'Accept-Language': 'ja-JP,ja;q=0.9' } });
  assert.equal(negotiated.headers.get('content-language'), 'ja');
  assert.match(negotiated.headers.get('vary') || '', /Accept-Language/i);

  const apiError = await request(`${baseUrl}/api/live-quota?lang=ja`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({})
  });
  const errorBody = await apiError.json();
  assert.equal(apiError.status, 400);
  assert.equal(apiError.headers.get('content-language'), 'ja');
  assert.match(apiError.headers.get('vary') || '', /Accept-Language/i);
  assert.equal(errorBody.error, 'プラットフォームを指定してください');

  const snapshotResponse = await request(`${baseUrl}/api/snapshot?lang=ja&days=1`);
  const snapshot = await snapshotResponse.json();
  assert.equal(snapshotResponse.status, 200);
  assert.equal(snapshotResponse.headers.get('content-language'), 'ja');
  assert.match(snapshotResponse.headers.get('vary') || '', /Accept-Language/i);
  assert.ok(snapshot.quotaStatus?.antigravity);
  assert.ok(snapshot.quotaStatus?.gpt);
  assert.ok(snapshot.quotaStatus?.claude);
  assert.equal(snapshot.quotaStatus.antigravity.quotaSourceLabel, '5時間・7日周期の推計（brain/*/transcript.jsonl）');
  assert.equal(snapshot.quotaStatus.gpt.quotaSourceLabel, 'Codex のローカルログから5時間・7日の利用枠を推計');
  assert.equal(snapshot.quotaStatus.claude.quotaSourceLabel, '5時間・7日周期の推計（message.idで重複排除）');
  assert.equal(snapshot.quotaSyncDiagnostics.antigravity.reason, '実行中のAntigravity LanguageServerが見つかりません（Antigravityが起動しているか確認してください）');
  assert.equal(snapshot.quotaSyncDiagnostics.gpt.reason, '~/.codex/auth.json が見つかりません');
  assert.equal(snapshot.quotaSyncDiagnostics.claude.reason, '~/.claude/.credentials.json が見つからないため、Claude公式OAuthに接続できません');
  assert.equal(typeof snapshot.generatedAt, 'string');
  assert.equal(typeof snapshot.totals.combined.costUsd, 'number');
  assert.ok(Array.isArray(snapshot.recentSessions));
});

async function waitForChildExit(process, timeoutMs) {
  if (process.exitCode !== null || process.signalCode !== null) return true;
  return Promise.race([
    once(process, 'exit').then(() => true),
    new Promise(resolve => setTimeout(() => resolve(false), timeoutMs))
  ]);
}

function spawnSyncNodeCheck(file) {
  return spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
}
