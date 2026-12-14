import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { exec, execSync, spawn } from 'node:child_process';
import { buildWeeklyReport, weeklyReportFilename } from './weekly-report.mjs';

const SERVER_VERSION = 4;
const PORT = Number(process.env.PORT || 4321);
const PUBLIC_DIR = path.resolve(import.meta.dirname, '..', 'public');
const DATA_DIR = path.resolve(import.meta.dirname, '..', 'data');
const SERVER_ERROR_LOG = path.join(DATA_DIR, 'server-error.log');
const HOOK_SCRIPT_PATH = path.resolve(import.meta.dirname, 'hook-receiver.mjs').replace(/\\/g, '/');
const FLOATING_BALL_SCRIPT = path.resolve(import.meta.dirname, 'floating-ball.ps1');
const shouldOpenBrowser = process.argv.includes('--open');
const shouldOpenWidget = process.argv.includes('--widget');
const shouldDaemonize = process.argv.includes('--daemon');
const shouldForceRestart = process.argv.includes('--restart') || process.argv.includes('--replace');

function appendServerLog(tag, err) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const detail = err instanceof Error ? err.stack || err.message : String(err);
    const line = `[${new Date().toISOString()}] [${tag}] (pid=${process.pid}) ${detail}\n`;
    if (fs.existsSync(SERVER_ERROR_LOG)) {
      const st = fs.statSync(SERVER_ERROR_LOG);
      if (st.size > 512 * 1024) {
        const tail = fs.readFileSync(SERVER_ERROR_LOG, 'utf8').slice(-256 * 1024);
        fs.writeFileSync(SERVER_ERROR_LOG, tail + line, 'utf8');
        return;
      }
    }
    fs.appendFileSync(SERVER_ERROR_LOG, line, 'utf8');
  } catch {}
}

process.on('uncaughtException', err => {
  appendServerLog('uncaughtException', err);
  console.error('[server] uncaughtException:', err);
});

process.on('unhandledRejection', reason => {
  appendServerLog('unhandledRejection', reason);
  console.error('[server] unhandledRejection:', reason);
});

// A single worker owns the SQLite cache and quota state. Large synchronous file
// reads must not stall the HTTP listener or trigger a second service startup.
// Dispatch one job at a time from a main-thread queue so aborted HTTP snapshot
// requests (e.g. rapid date switching) can be dropped before entering the worker.
let collectorWorker;
let requestId = 0;
function startCollector() {
  const worker = new Worker(new URL('./collector-worker.mjs', import.meta.url));
  let activeJob = null;
  const queue = [];

  function pump() {
    if (activeJob || queue.length === 0) return;
    while (queue.length > 0) {
      const next = queue.shift();
      if (next.cancelled) continue;
      activeJob = next;
      worker.postMessage({ id: next.id, method: next.method, args: next.args });
      return;
    }
  }

  worker.on('message', ({ id, value, error }) => {
    const job = activeJob && activeJob.id === id ? activeJob : null;
    if (job) {
      activeJob = null;
      job.cleanup?.();
      if (error) job.reject(new Error(error));
      else job.resolve(value);
    }
    pump();
  });
  worker.on('error', error => appendServerLog('collector', error));
  worker.on('exit', code => {
    if (collectorWorker === call) collectorWorker = null;
    const err = new Error('Collector stopped (' + code + ')');
    if (activeJob) {
      activeJob.cleanup?.();
      activeJob.reject(err);
      activeJob = null;
    }
    while (queue.length > 0) {
      const job = queue.shift();
      job.cleanup?.();
      if (!job.cancelled) job.reject(err);
    }
  });
  function call(method, args, signal = null) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        const err = new Error('Request aborted');
        err.code = 'ABORT_ERR';
        reject(err);
        return;
      }
      const id = ++requestId;
      const job = { id, method, args, resolve, reject, cancelled: false, cleanup: null };
      if (signal) {
        const onAbort = () => {
          job.cancelled = true;
          const idx = queue.indexOf(job);
          if (idx >= 0) {
            queue.splice(idx, 1);
            job.cleanup?.();
            const err = new Error('Request aborted');
            err.code = 'ABORT_ERR';
            reject(err);
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
        job.cleanup = () => signal.removeEventListener('abort', onAbort);
      }
      queue.push(job);
      pump();
    });
  }
  return call;
}

function collect(method, ...args) {
  collectorWorker ??= startCollector();
  return collectorWorker(method, args, null);
}

function collectWithSignal(signal, method, ...args) {
  collectorWorker ??= startCollector();
  return collectorWorker(method, args, signal);
}

function launchFloatingBall() {
  if (process.platform !== 'win32') {
    return { ok: false, error: '当前仅支持 Windows 原生桌面悬浮球' };
  }
  if (!fs.existsSync(FLOATING_BALL_SCRIPT)) {
    return { ok: false, error: '未找到 floating-ball.ps1 脚本' };
  }
  const child = spawn(
    'powershell.exe',
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-WindowStyle',
      'Hidden',
      '-Sta',
      '-File',
      FLOATING_BALL_SCRIPT,
      '-Port',
      String(PORT)
    ],
    {
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    }
  );
  child.unref();
  return { ok: true, pid: child.pid };
}

function openBrowser(url) {
  if (process.platform === 'win32') {
    exec(` explorer "${url}"`);
  } else if (process.platform === 'darwin') {
    exec(`open "${url}"`);
  } else {
    exec(`xdg-open "${url}"`);
  }
}

function sendJson(res, status, data) {
  if (res.destroyed || res.writableEnded) return;
  try {
    if (res.headersSent) {
      res.end();
      return;
    }
    const body = JSON.stringify(data);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    });
    res.end(body);
  } catch (err) {
    appendServerLog('sendJson', err);
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    if (req.method === 'GET' && url.pathname === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        service: 'ai-usage-dashboard',
        serverVersion: SERVER_VERSION,
        pid: process.pid,
        port: PORT,
        uptimeSec: Math.round(process.uptime())
      });
    }

    if (req.method === 'GET' && ['/api/snapshot', '/api/monitor'].includes(url.pathname)) {
      const view = url.pathname === '/api/monitor' ? 'monitor'
        : url.searchParams.get('view') === 'overview' ? 'overview' : 'full';
      const days = url.searchParams.get('days');
      const tz = url.searchParams.get('tz') || null;
      const force = url.searchParams.get('force') === '1' || url.searchParams.get('force') === 'true';
      const fast = !force && (url.searchParams.get('fast') === '1' || url.searchParams.get('fast') === 'true');
      const ac = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) ac.abort();
      });
      try {
        const snapshot = await collectWithSignal(ac.signal, 'getDashboardSnapshot', { days, tz, force, fast, view });
        return sendJson(res, 200, view === 'monitor' ? snapshot : { ...snapshot, hookScriptPath: HOOK_SCRIPT_PATH });
      } catch (err) {
        if (err?.code === 'ABORT_ERR') return;
        throw err;
      }
    }

    if (req.method === 'GET' && url.pathname === '/api/reports/weekly') {
      try {
        const report = await buildWeeklyReport();
        const body = JSON.stringify(report, null, 2) + '\n';
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename="${weeklyReportFilename(report)}"`,
          'Cache-Control': 'no-store'
        });
        return res.end(body);
      } catch (err) {
        appendServerLog('weeklyReport', err);
        return sendJson(res, 500, { error: '生成上周周报失败，请重试。' });
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/settings') {
      const body = await readJsonBody(req);
      const updated = await collect('saveUserSettings', body);
      return sendJson(res, 200, { ok: true, settings: updated });
    }

    if (req.method === 'POST' && url.pathname === '/api/live-quota') {
      const body = await readJsonBody(req);
      if (!body.platform) return sendJson(res, 400, { error: 'Missing platform' });
      const updated = await collect('saveLiveQuota', body.platform, body);
      return sendJson(res, 200, { ok: true, liveQuota: updated });
    }

    if (req.method === 'GET' && url.pathname === '/api/quota-resets') {
      return sendJson(res, 200, { ok: true, quotaResets: await collect('getQuotaResetsState') });
    }

    if (req.method === 'POST' && url.pathname === '/api/quota-sync') {
      const body = await readJsonBody(req);
      const result = await collect('syncOfficialQuotasNow', {
        pool: body.pool || 'all'
      });
      return sendJson(res, 200, result);
    }

    if (req.method === 'POST' && url.pathname === '/api/launch-widget') {
      const result = launchFloatingBall();
      return sendJson(res, result.ok ? 200 : 500, result);
    }

    if (req.method === 'GET' && (url.pathname === '/voxel-orb.ico' || url.pathname === '/favicon.ico')) {
      const icoPath = path.join(PUBLIC_DIR, 'voxel-orb.ico');
      if (fs.existsSync(icoPath)) {
        const buf = fs.readFileSync(icoPath);
        res.writeHead(200, {
          'Content-Type': 'image/x-icon',
          'Cache-Control': 'public, max-age=86400'
        });
        return res.end(buf);
      }
    }

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const htmlPath = path.join(PUBLIC_DIR, 'index.html');
      const content = fs.readFileSync(htmlPath, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache'
      });
      return res.end(content);
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  } catch (err) {
    appendServerLog('request', err);
    sendJson(res, 500, { error: err?.message || String(err) });
  }
});

server.keepAliveTimeout = 65_000;
server.headersTimeout = 70_000;
server.requestTimeout = 120_000;

function probeExistingServer(port, timeoutMs = 1500) {
  return new Promise(resolve => {
    const req = http.get(
      {
        hostname: '127.0.0.1',
        port,
        path: '/api/health',
        timeout: timeoutMs
      },
      res => {
        if (res.statusCode !== 200) {
          res.resume();
          resolve(null);
          return;
        }
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch {
            resolve(null);
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
    req.on('error', () => resolve(null));
  });
}

function isHealthyCurrentServer(info) {
  return Boolean(
    info &&
      info.ok === true &&
      info.service === 'ai-usage-dashboard' &&
      Number(info.serverVersion || 0) >= SERVER_VERSION
  );
}

let portReplaceInProgress = false;
let portRetryCount = 0;

function killProcessOnPort(port, expectedPid) {
  if (!Number.isSafeInteger(expectedPid) || expectedPid <= 0 || expectedPid === process.pid) return false;
  try {
    if (process.platform === 'win32') {
      const out = execSync(`netstat -ano -p tcp`, { encoding: 'utf8', timeout: 3000 });
      const addrRe = new RegExp(`(?:127\\.0\\.0\\.1|0\\.0\\.0\\.0|\\[::\\]|\\[::1\\]):${port}(?:\\s|$)`);
      const pids = new Set();
      for (const line of out.split(/\r?\n/)) {
        if (/LISTENING/i.test(line) && addrRe.test(line)) {
          const parts = line.trim().split(/\s+/);
          const pid = Number(parts.at(-1));
          if (pid === expectedPid) pids.add(pid);
        }
      }
      for (const pid of pids) {
        try {
          process.kill(pid);
        } catch {}
      }
      return pids.size > 0;
    } else {
      const listeners = execSync(`lsof -nP -tiTCP:${port} -sTCP:LISTEN`, { encoding: 'utf8', timeout: 3000 });
      if (!listeners.trim().split(/\s+/).includes(String(expectedPid))) return false;
      process.kill(expectedPid);
      return true;
    }
  } catch {
    return false;
  }
}

server.on('error', async err => {
  if (err.code === 'EADDRINUSE') {
    const url = `http://127.0.0.1:${PORT}`;
    if (portReplaceInProgress) {
      if (portRetryCount < 20) {
        portRetryCount += 1;
        setTimeout(() => {
          server.listen(PORT, '127.0.0.1');
        }, 250);
        return;
      }
      appendServerLog('EADDRINUSE', new Error(`Port ${PORT} still busy after ${portRetryCount} retries`));
      console.error(`端口 ${PORT} 在等待释放后仍被占用，启动失败。`);
      process.exit(1);
      return;
    }

    const existing = await probeExistingServer(PORT, 1500);
    if (!shouldForceRestart && isHealthyCurrentServer(existing)) {
      console.log(`================================================================`);
      console.log(`  全局使用量仪表盘服务已在后台健康运行中！(PID ${existing.pid})`);
      console.log(`  直接访问: ${url}`);
      console.log(`================================================================`);
      if (shouldOpenBrowser) {
        openBrowser(url);
      }
      if (shouldOpenWidget) {
        launchFloatingBall();
      }
      process.exit(0);
      return;
    }

    // A slow or unrelated listener must never be mistaken for a stale dashboard.
    if (existing?.service !== 'ai-usage-dashboard' || existing.ok !== true) {
      console.error('端口 ' + PORT + ' 已被占用，未识别到可重启的仪表盘服务。');
      process.exit(1);
      return;
    }
    portReplaceInProgress = true;
    portRetryCount = 0;
    const killed = killProcessOnPort(PORT, existing.pid);
    if (killed) {
      console.log(`  检测到旧版或异常服务占用端口 ${PORT}，正在平滑热替换重启...`);
    }
    setTimeout(() => {
      server.listen(PORT, '127.0.0.1');
    }, 250);
  } else {
    appendServerLog('server.error', err);
    console.error('Server error:', err);
    process.exit(1);
  }
});

async function startMain() {
  const url = `http://127.0.0.1:${PORT}`;
  if (shouldDaemonize) {
    const existing = await probeExistingServer(PORT, 1500);
    if (!shouldForceRestart && isHealthyCurrentServer(existing)) {
      console.log(`================================================================`);
      console.log(`  全局使用量仪表盘服务已在后台健康运行中！(PID ${existing.pid})`);
      console.log(`  直接访问: ${url}`);
      console.log(`================================================================`);
      if (shouldOpenBrowser) openBrowser(url);
      if (shouldOpenWidget) launchFloatingBall();
      process.exit(0);
      return;
    }

    const childArgs = [fileURLToPath(import.meta.url)];
    if (shouldForceRestart) childArgs.push('--restart');
    const child = spawn(process.execPath, childArgs, {
      cwd: path.resolve(import.meta.dirname, '..'),
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    });
    child.unref();

    const oldPid = existing?.pid || null;
    const deadline = Date.now() + 6000;
    let readyInfo = null;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 200));
      const info = await probeExistingServer(PORT, 800);
      if (isHealthyCurrentServer(info) && (!shouldForceRestart || !oldPid || info.pid !== oldPid)) {
        readyInfo = info;
        break;
      }
    }

    if (readyInfo) {
      console.log(`================================================================`);
      console.log(`  AI Usage & Quota Global Dashboard 已在后台常驻启动！(PID ${readyInfo.pid})`);
      console.log(`  浏览器访问地址: ${url}`);
      console.log(`================================================================`);
      if (shouldOpenBrowser) openBrowser(url);
      if (shouldOpenWidget) launchFloatingBall();
      process.exit(0);
      return;
    }

    console.error(`后台服务启动超时，请查看错误日志: ${SERVER_ERROR_LOG}`);
    process.exit(1);
    return;
  }

  server.listen(PORT, '127.0.0.1', () => {
    console.log(`================================================================`);
    console.log(`  AI Usage & Quota Global Dashboard 已启动！(PID ${process.pid})`);
    console.log(`  浏览器访问地址: ${url}`);
    console.log(`================================================================`);
    // Warm up SQLite cache, session scans & official quota sync immediately in background
    collect('warmUpCollector').catch(err => appendServerLog('warmUpCollector', err));
    if (shouldOpenBrowser) {
      openBrowser(url);
    }
    if (shouldOpenWidget) {
      launchFloatingBall();
    }
  });
}

startMain().catch(err => {
  appendServerLog('startMain', err);
  console.error('Failed to start server:', err);
  process.exit(1);
});
