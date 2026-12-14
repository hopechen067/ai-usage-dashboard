import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import * as staticPricing from './pricing.mjs';
import {
  SUBSCRIPTION_PLANS,
  PRICING_VERSION,
  resolveGptPlanKey as staticResolveGptPlanKey,
  getGptPlanMeta as staticGetGptPlanMeta
} from './pricing.mjs';
import { syncRpcModels, noteSeenModels, describeRegistry, loadOverrides } from './model-registry.mjs';

const execFileAsync = promisify(execFile);

const PRICING_MODULE_PATH = path.resolve(import.meta.dirname, 'pricing.mjs');
let activePricing = staticPricing;
let lastPricingMtimeMs = 0;
let activeOverrides = {};
let activeOverrideSig = null;

// Incremental file parse cache: filePath -> { mtimeMs, size, pricingVersion, ..., data }
let ENGINE_VERSION = staticPricing.PRICING_VERSION;
const CLAUDE_PARSER_VERSION = 5;
const CODEX_PARSER_VERSION = 11;
const CODEX_ROLLOUT_PARSER_VERSION = 15;
const AGY_PARSER_VERSION = 8;
const OMP_PARSER_VERSION = 1;
const GPT_WEEKLY_WINDOW_THRESHOLD_SEC = 24 * 3600;
const fileCache = new Map();
const logFileCache = new Map();
const dirtyCacheKeys = new Set();
const dirtyLogKeys = new Set();
let parsedDataRevision = 0;
let diskCacheLoaded = false;
let cacheDb = null;

async function refreshPricingModule() {
  try {
    const mtimeMs = fs.statSync(PRICING_MODULE_PATH).mtimeMs;
    if (mtimeMs !== lastPricingMtimeMs) {
      lastPricingMtimeMs = mtimeMs;
      activePricing = await import(`${pathToFileURL(PRICING_MODULE_PATH).href}?v=${Date.now()}`);
      ENGINE_VERSION = activePricing.PRICING_VERSION || ENGINE_VERSION;
    }
  } catch {}
}

function calculateTurnCost(turn) {
  return {
    ...activePricing.calculateTurnCost(turn, activeOverrides),
    _pricedOverrideSig: activeOverrideSig
  };
}

function refreshPricingOverrides() {
  const overrides = loadOverrides();
  if (overrides === activeOverrides) return;
  activeOverrides = overrides;
  activeOverrideSig = Object.keys(overrides).length
    ? createHash('sha256').update(JSON.stringify(overrides)).digest('hex').slice(0, 24)
    : null;
}

function resolveGptPlanKey(rawPlanType, planDisplayName = null) {
  const fn = activePricing.resolveGptPlanKey || staticResolveGptPlanKey;
  return fn(rawPlanType, planDisplayName);
}

function getGptPlanMeta(planKey, rawPlanType = null, planDisplayName = null, billingPeriod = null, asOfMs = Date.now()) {
  const fn = activePricing.getGptPlanMeta || staticGetGptPlanMeta;
  return fn(planKey, rawPlanType, planDisplayName, billingPeriod, asOfMs);
}

function formatGptShortPlanName(planName = '', fallback = 'Plus') {
  const s = String(planName || '')
    .replace(/^ChatGPT\s+/i, '')
    .replace(/\s*\([^)]*\)\s*/g, '')
    .trim();
  return s || fallback;
}

function inferBudgetFromOfficial(costUsd, usedPct) {
  const cost = Number(costUsd || 0);
  const pct = Number(usedPct || 0);
  if (!Number.isFinite(cost) || !Number.isFinite(pct) || cost <= 0 || pct <= 0) return null;
  const inferred = cost / (pct / 100);
  if (!Number.isFinite(inferred) || inferred <= 0) return null;
  return Number(inferred.toFixed(2));
}

// Classify OpenAI/Codex rate-limit windows strictly by actual duration instead of assuming primary=5h / secondary=7d.
// E.g. ChatGPT Business Premium (self_serve_business_prolite) puts its 7-day window (604800s / 10080min) in primary_window with secondary_window=null.
function classifyCodexRateLimitWindows(primaryWin, secondaryWin, isMinutes = false) {
  const extractSec = win => {
    if (!win || typeof win !== 'object') return 0;
    if (isMinutes) {
      const m = Number(win.window_minutes ?? win.limit_window_minutes ?? 0);
      return Number.isFinite(m) && m > 0 ? m * 60 : 0;
    }
    const s = Number(win.limit_window_seconds ?? win.windowSeconds ?? 0);
    return Number.isFinite(s) && s > 0 ? s : 0;
  };
  const isValidWin = win => Boolean(win && typeof win === 'object' && typeof (win.used_percent ?? win.usedPercentage) === 'number');

  let fiveHour = null;
  let sevenDay = null;
  const candidates = [
    { win: primaryWin, slot: 'primary' },
    { win: secondaryWin, slot: 'secondary' }
  ];
  for (const { win, slot } of candidates) {
    if (!isValidWin(win)) continue;
    const durSec = extractSec(win);
    if (durSec >= GPT_WEEKLY_WINDOW_THRESHOLD_SEC) {
      if (!sevenDay) sevenDay = win;
    } else if (durSec > 0) {
      if (!fiveHour) fiveHour = win;
    } else if (slot === 'primary') {
      if (!fiveHour) fiveHour = win;
    } else {
      if (!sevenDay) sevenDay = win;
    }
  }
  return {
    fiveHour,
    sevenDay,
    hasFiveHourWindow: Boolean(fiveHour)
  };
}

const HOME = os.homedir();
const DATA_DIR = path.resolve(import.meta.dirname, '..', 'data');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const LIVE_QUOTA_FILE = path.join(DATA_DIR, 'live_quota.json');
const QUOTA_HISTORY_FILE = path.join(DATA_DIR, 'quota_history.json');
const QUOTA_RESETS_FILE = path.join(DATA_DIR, 'quota_resets.json');
const DISK_CACHE_FILE = path.join(DATA_DIR, 'parsed_cache.json');
const SQLITE_CACHE_FILE = path.join(DATA_DIR, 'parsed_cache.sqlite');

// In-memory cache for Antigravity language_server daemon discovery
let cachedLsAuth = { pid: null, httpPort: null, csrfToken: null, lsVersion: null, checkedAt: 0 };
let cachedLsLogMeta = { mtimeMs: 0, size: 0, pid: null, httpPort: null };
// In-memory throttle cache for official live quota polling
let cachedAgyOfficialQuota = { checkedAt: 0, payload: null };
let cachedClaudeOAuthQuota = { checkedAt: 0, payload: null };
let cachedCodexOfficialQuota = { checkedAt: 0, payload: null };
let cachedCodexAccountMeta = { accountId: null, checkedAt: 0, meta: null };
let codexQuotaInFlight = null;

// Live quota sync diagnostics per platform
const quotaSyncDiagnostics = {
  antigravity: { status: 'unknown', source: null, syncedAt: null, reason: '' },
  claude: { status: 'unknown', source: null, syncedAt: null, reason: '' },
  gpt: { status: 'unknown', source: null, syncedAt: null, reason: '' }
};

// Short-TTL in-memory scan caches + single-flight deduplication
const scanStateCache = {
  claude: { scannedAt: 0, sessions: null, fileMeta: new Map() },
  antigravity: {
    scannedAt: 0,
    sessions: null,
    summaries: new Map(), // surfaceRoot -> { sig, map }
    fileMeta: new Map(),  // filePath -> { checkedAt, mtimeMs, size, dbSig }
    logIndexMemo: new Map() // surfaceRoot -> { checkedAt, map }
  },
  gpt: { scannedAt: 0, sessions: null, fileMeta: new Map() },
  omp: { scannedAt: 0, root: null, sessions: null, fileMeta: new Map() }
};
const inFlightSnapshots = new Map();
const memoizedHeavyAgg = {
  tierAllSig: '',
  tierAll: null,
  orchAllSig: '',
  orchAll: null,
  annualSig: '',
  annualSeries: null,
  repriceSig: '',
  quotaBase: { sig: '', createdAt: 0, expiresAt: 0, quotaStatus: null, quotaResetsState: null },
  todayBase: { sig: '', todayTotals: null, todayTotalsWithModels: null },
  lastSnapshots: new Map() // key -> { createdAt, expiresAt, dataSig, snapshot }
};

function parseResetTimestampMs(val) {
  if (val === null || val === undefined || val === '') return NaN;
  if (typeof val === 'number') return val < 1e11 ? val * 1000 : val;
  const n = Number(val);
  if (!Number.isNaN(n) && String(val).trim() !== '') return n < 1e11 ? n * 1000 : n;
  return Date.parse(val);
}

function hydrateSessionData(data, pricingVersion = ENGINE_VERSION) {
  if (!data) return data;
  const hydrateOne = sess => {
    if (!sess || !Array.isArray(sess.turns)) return sess;
    const plat = sess.platform;
    const surf = sess.surface;
    const sid = sess.sessionId;
    for (let i = 0; i < sess.turns.length; i++) {
      const t = sess.turns[i];
      if (!t.platform && plat) t.platform = plat;
      if (!t.surface && surf) t.surface = surf;
      if (!t.sessionId && sid) t.sessionId = sid;
      if (t._ts === undefined) {
        const parsed = Date.parse(t.timestamp);
        t._ts = Number.isNaN(parsed) ? NaN : parsed;
      }
      t.ts = t._ts;
      if (t._pricedVer === undefined && typeof t.totalCostUsd === 'number' && t.modelLabel) {
        t._pricedVer = pricingVersion;
      }
      if (t._pricedPlanId === undefined && t.platform === 'gpt') {
        t._pricedPlanId = t.planId || null;
      }
    }
    return sess;
  };
  if (Array.isArray(data)) {
    for (let i = 0; i < data.length; i++) hydrateOne(data[i]);
    return data;
  }
  return hydrateOne(data);
}

function compactSessionForCache(data) {
  const compactOne = sess => {
    if (!sess || !Array.isArray(sess.turns)) return sess;
    const compactTurns = sess.turns.map(t => {
      const out = {};
      for (const [k, v] of Object.entries(t)) {
        if (k === '_ts' || k === 'ts' || k === '_pricedVer' || k === '_pricedPlanId') continue;
        if (k === 'platform' && v === sess.platform) continue;
        if (k === 'surface' && v === sess.surface) continue;
        if (k === 'sessionId' && v === sess.sessionId) continue;
        if (v === null || v === undefined) continue;
        out[k] = v;
      }
      return out;
    });
    return { ...sess, turns: compactTurns };
  };
  if (Array.isArray(data)) return data.map(compactOne);
  return compactOne(data);
}

function openCacheDb() {
  if (cacheDb) return cacheDb;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const db = new DatabaseSync(SQLITE_CACHE_FILE);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS file_cache (
      key TEXT PRIMARY KEY,
      mtime_ms REAL NOT NULL,
      size INTEGER NOT NULL,
      pricing_ver INTEGER NOT NULL,
      parser_ver INTEGER NOT NULL DEFAULT 0,
      db_sig TEXT NOT NULL DEFAULT '',
      payload TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS log_cache (
      path TEXT PRIMARY KEY,
      mtime_ms REAL NOT NULL,
      size INTEGER NOT NULL,
      payload TEXT NOT NULL
    );
  `);
  cacheDb = db;
  return db;
}

function setFileCacheEntry(key, entry) {
  hydrateSessionData(entry.data, entry.pricingVersion || ENGINE_VERSION);
  fileCache.set(key, entry);
  dirtyCacheKeys.add(key);
  parsedDataRevision += 1;
}

function setLogCacheEntry(logPath, entry) {
  logFileCache.set(logPath, entry);
  dirtyLogKeys.add(logPath);
  parsedDataRevision += 1;
}

function ensureDiskCacheLoaded() {
  if (diskCacheLoaded) return;
  diskCacheLoaded = true;
  try {
    const db = openCacheDb();
    // Avoid holding the serialized cache alongside every hydrated session.
    const files = db.prepare('SELECT key, mtime_ms, size, pricing_ver, parser_ver, db_sig, payload FROM file_cache');
    let hasRows = false;
    for (const r of files.iterate ? files.iterate() : files.all()) {
      hasRows = true;
      if (r.key.startsWith('codex_rollout:') && r.parser_ver !== CODEX_ROLLOUT_PARSER_VERSION) continue;
      if (r.pricing_ver !== ENGINE_VERSION) continue;
      try {
        const data = hydrateSessionData(JSON.parse(r.payload), r.pricing_ver);
        const entry = {
          mtimeMs: r.mtime_ms,
          size: r.size,
          pricingVersion: r.pricing_ver,
          dbSig: r.db_sig || '',
          data
        };
        if (r.key.startsWith('codex_')) entry.codexParserVersion = r.parser_ver;
        else if (r.key.startsWith('omp:')) entry.ompParserVersion = r.parser_ver;
        else if (r.key.includes('transcript.jsonl')) entry.agyParserVersion = r.parser_ver;
        else entry.claudeParserVersion = r.parser_ver;
        fileCache.set(r.key, entry);
      } catch {}
    }

    const logs = db.prepare('SELECT path, mtime_ms, size, payload FROM log_cache');
    for (const r of logs.iterate ? logs.iterate() : logs.all()) {
      try {
        logFileCache.set(r.path, {
          mtimeMs: r.mtime_ms,
          size: r.size,
          entries: JSON.parse(r.payload)
        });
      } catch {}
    }

    // One-time automatic migration from legacy monolithic parsed_cache.json -> incremental SQLite cache
    if (!hasRows && fs.existsSync(DISK_CACHE_FILE)) {
      try {
        const rawCache = JSON.parse(fs.readFileSync(DISK_CACHE_FILE, 'utf8'));
        const deduped = new Map();
        for (const [origKey, v] of Object.entries(rawCache)) {
          if (!v || v.pricingVersion !== ENGINE_VERSION || !v.data) continue;
          let normKey = origKey;
          const agyIdx = origKey.indexOf('transcript.jsonl:');
          if (agyIdx > 0) {
            normKey = origKey.slice(0, agyIdx + 'transcript.jsonl'.length);
          }
          const prev = deduped.get(normKey);
          if (!prev || (v.mtimeMs || 0) >= (prev.mtimeMs || 0)) {
            deduped.set(normKey, v);
          }
        }
        for (const [k, v] of deduped.entries()) {
          hydrateSessionData(v.data, v.pricingVersion);
          fileCache.set(k, v);
          dirtyCacheKeys.add(k);
        }
        flushDiskCache();
        try {
          fs.unlinkSync(DISK_CACHE_FILE);
        } catch {}
      } catch {}
    }
  } catch {}
}

function flushDiskCache() {
  if (dirtyCacheKeys.size === 0 && dirtyLogKeys.size === 0) return;
  try {
    const db = openCacheDb();
    const upsertFile = db.prepare(`
      INSERT INTO file_cache (key, mtime_ms, size, pricing_ver, parser_ver, db_sig, payload)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        mtime_ms = excluded.mtime_ms,
        size = excluded.size,
        pricing_ver = excluded.pricing_ver,
        parser_ver = excluded.parser_ver,
        db_sig = excluded.db_sig,
        payload = excluded.payload
    `);
    const upsertLog = db.prepare(`
      INSERT INTO log_cache (path, mtime_ms, size, payload)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET
        mtime_ms = excluded.mtime_ms,
        size = excluded.size,
        payload = excluded.payload
    `);
    db.exec('BEGIN');
    try {
      for (const key of dirtyCacheKeys) {
        const entry = fileCache.get(key);
        if (!entry) continue;
        const parserVer =
          entry.agyParserVersion ?? entry.codexParserVersion ?? entry.ompParserVersion ?? entry.claudeParserVersion ?? 0;
        const compact = compactSessionForCache(entry.data);
        upsertFile.run(
          key,
          Number(entry.mtimeMs || 0),
          Number(entry.size || 0),
          Number(entry.pricingVersion || ENGINE_VERSION),
          Number(parserVer || 0),
          String(entry.dbSig || ''),
          JSON.stringify(compact)
        );
      }
      for (const logPath of dirtyLogKeys) {
        const entry = logFileCache.get(logPath);
        if (!entry) continue;
        upsertLog.run(
          logPath,
          Number(entry.mtimeMs || 0),
          Number(entry.size || 0),
          JSON.stringify(entry.entries || [])
        );
      }
      db.exec('COMMIT');
      dirtyCacheKeys.clear();
      dirtyLogKeys.clear();
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch {}
      throw e;
    }
  } catch {}
}

const SUBSCRIPTION_KEYS = ['claude', 'gpt', 'agy-gemini', 'agy-tp'];

function visibleSubscriptions(keys) {
  if (!Array.isArray(keys)) return [...SUBSCRIPTION_KEYS];
  return SUBSCRIPTION_KEYS.filter(key => keys.includes(key));
}

export function loadUserSettings() {
  const defaults = {
    visibleSubscriptions: [...SUBSCRIPTION_KEYS],
    claudePlan: 'pro',          // 'pro' | 'team' | 'max5x' | 'max20x'
    antigravityPlan: 'ultra5x', // 'pro' | 'ultra5x' | 'ultra'
    gptPlan: 'auto',            // 'auto' | 'free' | 'go' | 'plus' | 'team' | 'enterprise' | 'prolite' | 'business_premium' | 'pro'
    gptPlanManual: false,       // true only when user explicitly locks a non-'auto' GPT plan
    timezone: 'Asia/Shanghai',  // 'Asia/Shanghai' (东八区) | 'America/New_York' (美东)
    customClaude5hUsd: null,
    customAgy5hUsd: null,
    customGpt5hUsd: null
  };
  try {
    if (fs.existsSync(SETTINGS_FILE)) {
      const saved = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
      return { ...defaults, ...saved, visibleSubscriptions: visibleSubscriptions(saved.visibleSubscriptions) };
    }
  } catch {}
  return defaults;
}

export function saveUserSettings(patch) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const current = loadUserSettings();
  const normalizedPatch = { ...patch };
  if ('gptPlan' in normalizedPatch) {
    if (normalizedPatch.gptPlan === 'auto' || !normalizedPatch.gptPlan) {
      normalizedPatch.gptPlan = 'auto';
      normalizedPatch.gptPlanManual = false;
    } else if (normalizedPatch.gptPlanManual === undefined) {
      normalizedPatch.gptPlanManual = true;
    }
  }
  const updated = { ...current, ...normalizedPatch };
  updated.visibleSubscriptions = visibleSubscriptions(updated.visibleSubscriptions);
  const temp = SETTINGS_FILE + '.tmp.' + process.pid;
  fs.writeFileSync(temp, JSON.stringify(updated, null, 2), 'utf8');
  fs.renameSync(temp, SETTINGS_FILE);
  return updated;
}

function resolveGptObservedPlanKey(rawPlanType, planDisplayName = null) {
  const rawKey = resolveGptPlanKey(rawPlanType);
  // A generic Business plan can be refined by its workspace display name.
  return rawKey && rawKey !== 'team' ? rawKey : resolveGptPlanKey(rawPlanType, planDisplayName);
}

function normalizeGptLiveQuotaEntry(entry) {
  if (!entry || typeof entry !== 'object') return entry;
  const out = { ...entry };
  // Heal legacy payloads where a 7-day window (>= 24h) was mistakenly stored under fiveHour
  if (
    out.fiveHour &&
    Number(out.fiveHour.windowSeconds || 0) >= GPT_WEEKLY_WINDOW_THRESHOLD_SEC &&
    !out.sevenDay
  ) {
    out.sevenDay = { ...out.fiveHour };
    out.fiveHour = null;
    out.hasFiveHourWindow = false;
  }
  const observedPlanId = resolveGptObservedPlanKey(out.planType, out.planDisplayName);
  if (out.source === 'codex_wham_api' && observedPlanId) {
    if (resolveGptPlanKey(out.planType, out.planDisplayName) !== observedPlanId) {
      out.planDisplayName = null;
      out.workspaceName = null;
      out.billingPeriod = null;
    }
    if (out.planId !== observedPlanId) {
      out.planId = observedPlanId;
      out.profileKey = null;
    }
  } else if (!out.planId && (out.planType || out.planDisplayName)) {
    out.planId = observedPlanId || out.planType || null;
  }
  if (!out.profileKey && (out.accountId || out.planId)) {
    const pid = out.planId || 'plus';
    out.profileKey = out.accountId ? `${out.accountId}:${pid}` : `${out.email || 'local'}:${pid}`;
  }
  if (out.hasFiveHourWindow === undefined) {
    if (out.fiveHour && Number(out.fiveHour.windowSeconds || 18000) < GPT_WEEKLY_WINDOW_THRESHOLD_SEC) {
      out.hasFiveHourWindow = true;
    } else if (out.planId === 'business_premium') {
      out.hasFiveHourWindow = false;
    }
  }
  return out;
}

export function loadLiveQuota() {
  try {
    if (fs.existsSync(LIVE_QUOTA_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(LIVE_QUOTA_FILE, 'utf8'));
      const gptProfiles = {};
      for (const [key, entry] of Object.entries(parsed.gptProfiles || {})) {
        const profile = normalizeGptLiveQuotaEntry(entry);
        if (!profile) continue;
        const profileKey = profile.profileKey || key;
        const previous = gptProfiles[profileKey];
        if (!previous || (profile.syncedAt || profile.updatedAt || '') >= (previous.syncedAt || previous.updatedAt || '')) {
          gptProfiles[profileKey] = profile;
        }
      }
      return {
        claude: null,
        antigravity: null,
        gpt: null,
        ...parsed,
        gpt: normalizeGptLiveQuotaEntry(parsed.gpt || null),
        gptProfiles
      };
    }
  } catch {}
  return { claude: null, antigravity: null, gpt: null, gptProfiles: {} };
}

const WEEKLY_POOL_KEYS = ['claude', 'gpt', 'agy-gemini', 'agy-tp'];
const SEVEN_D_MS_CONST = 7 * 24 * 3600 * 1000;
const FIVE_H_MS_CONST = 5 * 3600 * 1000;
const CLUSTER_TOLERANCE_MS_CONST = 15 * 60 * 1000;

function makeEmptyQuotaResets() {
  return {
    pools: {
      claude: { activeOverride: null, events: [], observed: null, fiveHourObserved: null, fiveHourEvents: [], lastAnchorResetsAt: null, lastCalibrated7dBudgetUsd: null, lastCalibrated5hBudgetUsd: null, byProfile: {} },
      gpt: { activeOverride: null, events: [], observed: null, fiveHourObserved: null, fiveHourEvents: [], lastAnchorResetsAt: null, lastCalibrated7dBudgetUsd: null, lastCalibrated5hBudgetUsd: null, byProfile: {} },
      'agy-gemini': { activeOverride: null, events: [], observed: null, fiveHourObserved: null, fiveHourEvents: [], lastAnchorResetsAt: null, lastCalibrated7dBudgetUsd: null, lastCalibrated5hBudgetUsd: null, byProfile: {} },
      'agy-tp': { activeOverride: null, events: [], observed: null, fiveHourObserved: null, fiveHourEvents: [], lastAnchorResetsAt: null, lastCalibrated7dBudgetUsd: null, lastCalibrated5hBudgetUsd: null, byProfile: {} }
    }
  };
}

export function loadQuotaResets() {
  const base = makeEmptyQuotaResets();
  let dirty = false;
  try {
    if (fs.existsSync(QUOTA_RESETS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(QUOTA_RESETS_FILE, 'utf8'));
      const rawPools = parsed?.pools || {};
      for (const k of WEEKLY_POOL_KEYS) {
        if (rawPools[k] && typeof rawPools[k] === 'object') {
          const rawOv = rawPools[k].activeOverride || null;
          const cleanOv = rawOv && rawOv.source !== 'manual' ? rawOv : null;
          if (rawOv && !cleanOv) dirty = true;

          const rawEvents = Array.isArray(rawPools[k].events) ? rawPools[k].events : [];
          const cleanEvents = rawEvents.filter(
            ev => ev && ev.source !== 'manual' && !String(ev.id || '').startsWith('rst_man_')
          );
          if (cleanEvents.length !== rawEvents.length) dirty = true;

          // Sanitize polluted 5H observation where a 7-day window (>24h ahead of asOf) was saved as fiveHourObserved
          let cleanFiveHourObs = rawPools[k].fiveHourObserved || null;
          if (cleanFiveHourObs && cleanFiveHourObs.resetsAt && cleanFiveHourObs.asOf) {
            const rMs = cleanFiveHourObs.resetsAtMs || parseResetTimestampMs(cleanFiveHourObs.resetsAt);
            const aMs = parseResetTimestampMs(cleanFiveHourObs.asOf);
            if (!Number.isNaN(rMs) && !Number.isNaN(aMs) && rMs - aMs > 24 * 3600 * 1000) {
              cleanFiveHourObs = null;
              dirty = true;
            }
          }

          base.pools[k] = {
            activeOverride: cleanOv,
            events: cleanEvents,
            observed: rawPools[k].observed || null,
            fiveHourObserved: cleanFiveHourObs,
            fiveHourEvents: Array.isArray(rawPools[k].fiveHourEvents) ? rawPools[k].fiveHourEvents : [],
            lastAnchorResetsAt: rawPools[k].lastAnchorResetsAt || null,
            lastCalibrated7dBudgetUsd: typeof rawPools[k].lastCalibrated7dBudgetUsd === 'number' && rawPools[k].lastCalibrated7dBudgetUsd > 0 ? rawPools[k].lastCalibrated7dBudgetUsd : null,
            lastCalibrated5hBudgetUsd: typeof rawPools[k].lastCalibrated5hBudgetUsd === 'number' && rawPools[k].lastCalibrated5hBudgetUsd > 0 ? rawPools[k].lastCalibrated5hBudgetUsd : null,
            byProfile: rawPools[k].byProfile && typeof rawPools[k].byProfile === 'object' ? rawPools[k].byProfile : {}
          };
        }
      }
      if (dirty) {
        saveQuotaResets(base);
      }
    }
  } catch {}
  return base;
}

function saveQuotaResets(state) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = `${QUOTA_RESETS_FILE}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, QUOTA_RESETS_FILE);
  } catch {
    try {
      fs.writeFileSync(QUOTA_RESETS_FILE, JSON.stringify(state, null, 2), 'utf8');
    } catch {}
  }
}

function rememberCalibratedBudget(poolKey, { sevenDay = null, fiveHour = null, profileKey = null } = {}) {
  const valid7d = typeof sevenDay === 'number' && Number.isFinite(sevenDay) && sevenDay > 0 ? Number(sevenDay.toFixed(2)) : null;
  const valid5h = typeof fiveHour === 'number' && Number.isFinite(fiveHour) && fiveHour > 0 ? Number(fiveHour.toFixed(2)) : null;
  if (!valid7d && !valid5h) return;
  try {
    const rs = loadQuotaResets();
    const p = rs.pools[poolKey];
    if (!p) return;
    let dirty = false;
    if (profileKey) {
      if (!p.byProfile || typeof p.byProfile !== 'object') p.byProfile = {};
      if (!p.byProfile[profileKey] || typeof p.byProfile[profileKey] !== 'object') p.byProfile[profileKey] = {};
      const prof = p.byProfile[profileKey];
      if (valid7d && (typeof prof.lastCalibrated7dBudgetUsd !== 'number' || Math.abs(prof.lastCalibrated7dBudgetUsd - valid7d) >= 0.5)) {
        prof.lastCalibrated7dBudgetUsd = valid7d;
        dirty = true;
      }
      if (valid5h && (typeof prof.lastCalibrated5hBudgetUsd !== 'number' || Math.abs(prof.lastCalibrated5hBudgetUsd - valid5h) >= 0.5)) {
        prof.lastCalibrated5hBudgetUsd = valid5h;
        dirty = true;
      }
    } else {
      if (valid7d && (typeof p.lastCalibrated7dBudgetUsd !== 'number' || Math.abs(p.lastCalibrated7dBudgetUsd - valid7d) >= 0.5)) {
        p.lastCalibrated7dBudgetUsd = valid7d;
        dirty = true;
      }
      if (valid5h && (typeof p.lastCalibrated5hBudgetUsd !== 'number' || Math.abs(p.lastCalibrated5hBudgetUsd - valid5h) >= 0.5)) {
        p.lastCalibrated5hBudgetUsd = valid5h;
        dirty = true;
      }
    }
    if (dirty) saveQuotaResets(rs);
  } catch {}
}

function saveQuotaHistory(history) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = `${QUOTA_HISTORY_FILE}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(history, null, 2), 'utf8');
    fs.renameSync(tmp, QUOTA_HISTORY_FILE);
  } catch {
    try {
      fs.writeFileSync(QUOTA_HISTORY_FILE, JSON.stringify(history, null, 2), 'utf8');
    } catch {}
  }
}

// Collapse redundant consecutive 0% rolling placeholder entries and strip legacy manual reset entries
function sanitizeQuotaHistory(history) {
  let dirty = false;
  for (const k of WEEKLY_POOL_KEYS) {
    const list = Array.isArray(history[k]) ? history[k] : [];
    if (list.length === 0) continue;
    list.sort((a, b) => (parseResetTimestampMs(a.resetsAt) || 0) - (parseResetTimestampMs(b.resetsAt) || 0));
    const cleaned = [];
    for (const item of list) {
      if (
        !item ||
        !item.resetsAt ||
        item.resetSource === 'manual' ||
        String(item.id || '').startsWith('hist_rst_man_') ||
        String(item.resetEventId || '').startsWith('rst_man_')
      ) {
        dirty = true;
        continue;
      }
      const prev = cleaned.at(-1);
      const currResetMs = parseResetTimestampMs(item.resetsAt);
      const prevResetMs = prev ? parseResetTimestampMs(prev.resetsAt) : NaN;
      const bothZeroIdle =
        prev &&
        !prev.isResetArchive &&
        !item.isResetArchive &&
        !prev.resetMode &&
        !item.resetMode &&
        Number(prev.usedPercentage || 0) === 0 &&
        Number(item.usedPercentage || 0) === 0 &&
        !Number.isNaN(currResetMs) &&
        !Number.isNaN(prevResetMs) &&
        currResetMs >= prevResetMs &&
        currResetMs - prevResetMs < 6.5 * DAY_MS;
      if (bothZeroIdle) {
        cleaned[cleaned.length - 1] = item;
        dirty = true;
      } else {
        cleaned.push(item);
      }
    }
    if (cleaned.length !== list.length) {
      history[k] = cleaned;
    }
  }
  return dirty;
}

export function loadQuotaHistory() {
  const empty = { claude: [], gpt: [], 'agy-gemini': [], 'agy-tp': [] };
  try {
    if (fs.existsSync(QUOTA_HISTORY_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(QUOTA_HISTORY_FILE, 'utf8'));
      const history = {
        claude: Array.isArray(parsed.claude) ? parsed.claude : [],
        gpt: Array.isArray(parsed.gpt) ? parsed.gpt : [],
        'agy-gemini': Array.isArray(parsed['agy-gemini']) ? parsed['agy-gemini'] : [],
        'agy-tp': Array.isArray(parsed['agy-tp']) ? parsed['agy-tp'] : []
      };
      if (sanitizeQuotaHistory(history)) {
        saveQuotaHistory(history);
      }
      return history;
    }
  } catch {}
  return empty;
}

function sameQuotaHistoryProfile(previous, next) {
  return (!previous.accountId || !next.accountId || previous.accountId === next.accountId) &&
    (!previous.planId || !next.planId || previous.planId === next.planId);
}

function upsertQuotaHistoryBucket(list, entry) {
  if (!entry || !entry.resetsAt || typeof entry.usedPercentage !== 'number') return false;
  const resetMs = parseResetTimestampMs(entry.resetsAt);
  if (Number.isNaN(resetMs)) return false;

  const isArchiveEntry = Boolean(entry.isResetArchive);
  let existing = null;
  if (entry.resetEventId) {
    existing = list.find(item => item.resetEventId === entry.resetEventId);
  }
  if (!existing && !isArchiveEntry) {
    existing = list.find(item => {
      if (item.isResetArchive) return false;
      if (!sameQuotaHistoryProfile(item, entry)) return false;
      const itemResetMs = parseResetTimestampMs(item.resetsAt);
      return !Number.isNaN(itemResetMs) && Math.abs(itemResetMs - resetMs) <= CLUSTER_TOLERANCE_MS_CONST;
    });
  }

  // Merge sliding 0% idle window instead of appending duplicate 0% entries
  if (!existing && !isArchiveEntry && Number(entry.usedPercentage || 0) === 0) {
    const lastOpen = [...list].reverse().find(item =>
      !item.isResetArchive && !item.resetMode && sameQuotaHistoryProfile(item, entry)
    );
    if (lastOpen && Number(lastOpen.usedPercentage || 0) === 0) {
      const lastResetMs = parseResetTimestampMs(lastOpen.resetsAt);
      if (!Number.isNaN(lastResetMs) && Math.abs(resetMs - lastResetMs) < 6.5 * 24 * 3600 * 1000) {
        const nextIso = new Date(resetMs).toISOString();
        const nextStart = entry.cycleStartAt || new Date(resetMs - SEVEN_D_MS_CONST).toISOString();
        if (lastOpen.resetsAt === nextIso && lastOpen.cycleStartAt === nextStart && lastOpen.asOf === entry.asOf) {
          return false;
        }
        lastOpen.cycleStartAt = nextStart;
        lastOpen.resetsAt = nextIso;
        if (entry.naturalResetsAt) lastOpen.naturalResetsAt = entry.naturalResetsAt;
        if (entry.asOf) lastOpen.asOf = entry.asOf;
        if (entry.source) lastOpen.source = entry.source;
        list.sort((a, b) => Date.parse(a.resetsAt) - Date.parse(b.resetsAt));
        return true;
      }
    }
  }

  if (existing) {
    const nextUsed = entry.forceReplaceUsedPct
      ? Number(entry.usedPercentage)
      : Math.max(Number(existing.usedPercentage || 0), Number(entry.usedPercentage));
    const nextAsOf =
      entry.asOf && (!existing.asOf || entry.asOf >= existing.asOf) ? entry.asOf : existing.asOf;
    const nextStart = entry.cycleStartAt || existing.cycleStartAt;
    const nextNatural = entry.naturalResetsAt || existing.naturalResetsAt || null;
    const changed =
      Number(nextUsed.toFixed(2)) !== Number(existing.usedPercentage) ||
      nextAsOf !== existing.asOf ||
      nextStart !== existing.cycleStartAt ||
      (nextNatural && nextNatural !== existing.naturalResetsAt) ||
      Boolean(entry.isResetArchive) !== Boolean(existing.isResetArchive) ||
      (entry.resetMode && entry.resetMode !== existing.resetMode) ||
      (entry.planId && entry.planId !== existing.planId) ||
      (entry.profileKey && entry.profileKey !== existing.profileKey);
    if (!changed) return false;
    existing.usedPercentage = Number(nextUsed.toFixed(2));
    if (nextStart) existing.cycleStartAt = nextStart;
    if (entry.resetsAt) existing.resetsAt = new Date(resetMs).toISOString();
    if (nextNatural) existing.naturalResetsAt = nextNatural;
    if (nextAsOf) existing.asOf = nextAsOf;
    if (entry.source) existing.source = entry.source;
    if (entry.isResetArchive !== undefined) existing.isResetArchive = Boolean(entry.isResetArchive);
    if (entry.resetMode) existing.resetMode = entry.resetMode;
    if (entry.resetSource) existing.resetSource = entry.resetSource;
    if (entry.resetEventId) existing.resetEventId = entry.resetEventId;
    if (entry.planId) existing.planId = entry.planId;
    if (entry.planType) existing.planType = entry.planType;
    if (entry.planDisplayName) existing.planDisplayName = entry.planDisplayName;
    if (entry.accountId) existing.accountId = entry.accountId;
    if (entry.profileKey) existing.profileKey = entry.profileKey;
    list.sort((a, b) => Date.parse(a.resetsAt) - Date.parse(b.resetsAt));
    return true;
  }

  const row = {
    cycleStartAt: entry.cycleStartAt || new Date(resetMs - SEVEN_D_MS_CONST).toISOString(),
    resetsAt: new Date(resetMs).toISOString(),
    usedPercentage: Number(Number(entry.usedPercentage).toFixed(2)),
    asOf: entry.asOf || new Date().toISOString(),
    source: entry.source || 'official'
  };
  if (entry.naturalResetsAt) row.naturalResetsAt = entry.naturalResetsAt;
  if (entry.isResetArchive) row.isResetArchive = true;
  if (entry.resetMode) row.resetMode = entry.resetMode;
  if (entry.resetSource) row.resetSource = entry.resetSource;
  if (entry.resetEventId) row.resetEventId = entry.resetEventId;
  if (entry.id) row.id = entry.id;
  if (entry.planId) row.planId = entry.planId;
  if (entry.planType) row.planType = entry.planType;
  if (entry.planDisplayName) row.planDisplayName = entry.planDisplayName;
  if (entry.accountId) row.accountId = entry.accountId;
  if (entry.profileKey) row.profileKey = entry.profileKey;

  list.push(row);
  list.sort((a, b) => Date.parse(a.resetsAt) - Date.parse(b.resetsAt));
  return true;
}

function sealCycleSegmentToHistory(list, {
  archiveStartMs,
  archiveEndMs,
  naturalResetsAtMs,
  usedPct,
  mode,
  resetSource,
  eventId,
  sourceLabel,
  existingNatResetToReplaceMs = null,
  planId = null,
  planType = null,
  planDisplayName = null,
  accountId = null,
  profileKey = null
}) {
  if (!Number.isFinite(archiveStartMs) || !Number.isFinite(archiveEndMs) || archiveEndMs <= archiveStartMs + 5_000) {
    return { dirty: false, replacedBackup: null, historyId: null };
  }
  const natIso = Number.isFinite(naturalResetsAtMs) ? new Date(naturalResetsAtMs).toISOString() : null;
  const endIso = new Date(archiveEndMs).toISOString();
  const startIso = new Date(archiveStartMs).toISOString();
  const historyId = `hist_${eventId}`;

  // If there is an open (unsealed) history entry for the same natural reset window, seal it in-place
  let openIdx = -1;
  if (Number.isFinite(existingNatResetToReplaceMs)) {
    openIdx = list.findIndex(item => {
      if (item.isResetArchive) return false;
      const rMs = parseResetTimestampMs(item.resetsAt);
      const nMs = item.naturalResetsAt ? parseResetTimestampMs(item.naturalResetsAt) : rMs;
      return (
        (!Number.isNaN(rMs) && Math.abs(rMs - existingNatResetToReplaceMs) <= CLUSTER_TOLERANCE_MS_CONST) ||
        (!Number.isNaN(nMs) && Math.abs(nMs - existingNatResetToReplaceMs) <= CLUSTER_TOLERANCE_MS_CONST)
      );
    });
  }

  let replacedBackup = null;
  if (openIdx >= 0) {
    replacedBackup = { ...list[openIdx] };
    const effectiveUsed = Math.max(Number(list[openIdx].usedPercentage || 0), Number(usedPct || 0));
    list[openIdx] = {
      ...list[openIdx],
      id: historyId,
      resetEventId: eventId,
      cycleStartAt: startIso,
      resetsAt: endIso,
      naturalResetsAt: natIso || list[openIdx].naturalResetsAt || list[openIdx].resetsAt,
      usedPercentage: Number(effectiveUsed.toFixed(2)),
      asOf: endIso,
      isResetArchive: true,
      resetMode: mode,
      resetSource,
      source: sourceLabel,
      ...(planId ? { planId } : {}),
      ...(planType ? { planType } : {}),
      ...(planDisplayName ? { planDisplayName } : {}),
      ...(accountId ? { accountId } : {}),
      ...(profileKey ? { profileKey } : {})
    };
    list.sort((a, b) => Date.parse(a.resetsAt) - Date.parse(b.resetsAt));
    return { dirty: true, replacedBackup, historyId };
  }

  const dirty = upsertQuotaHistoryBucket(list, {
    id: historyId,
    resetEventId: eventId,
    cycleStartAt: startIso,
    resetsAt: endIso,
    naturalResetsAt: natIso,
    usedPercentage: Number(usedPct || 0),
    asOf: endIso,
    isResetArchive: true,
    resetMode: mode,
    resetSource,
    source: sourceLabel,
    forceReplaceUsedPct: true,
    planId,
    planType,
    planDisplayName,
    accountId,
    profileKey
  });
  return { dirty, replacedBackup: null, historyId: dirty ? historyId : null };
}

function extractFiveHourSnapshotsFromPayload(platform, payload) {
  const out = [];
  if (!payload) return out;
  const fallbackTs = payload.updatedAt || new Date().toISOString();
  if (platform === 'claude' && payload.fiveHour?.resetsAt) {
    const rMs = parseResetTimestampMs(payload.fiveHour.resetsAt);
    if (!Number.isNaN(rMs)) {
      out.push({
        poolKey: 'claude',
        usedPercentage: typeof payload.fiveHour.usedPercentage === 'number' ? Number(payload.fiveHour.usedPercentage) : 0,
        resetsAt: new Date(rMs).toISOString(),
        resetsAtMs: rMs,
        windowMs: FIVE_H_MS_CONST,
        asOf: payload.fiveHour.asOf || fallbackTs,
        source: payload.source || 'claude_oauth_api'
      });
    }
  } else if (platform === 'gpt' && payload.fiveHour?.resetsAt) {
    const winSec = Number(payload.fiveHour.windowSeconds || 5 * 3600);
    if (winSec < GPT_WEEKLY_WINDOW_THRESHOLD_SEC) {
      const winMs = winSec * 1000;
      const rMs = parseResetTimestampMs(payload.fiveHour.resetsAt);
      if (!Number.isNaN(rMs)) {
        out.push({
          poolKey: 'gpt',
          usedPercentage: typeof payload.fiveHour.usedPercentage === 'number' ? Number(payload.fiveHour.usedPercentage) : 0,
          resetsAt: new Date(rMs).toISOString(),
          resetsAtMs: rMs,
          windowMs: winMs,
          asOf: payload.fiveHour.asOf || fallbackTs,
          source: payload.source || 'codex_wham_api',
          planId: payload.planId || resolveGptPlanKey(payload.planType, payload.planDisplayName) || null,
          planType: payload.planType || null,
          accountId: payload.accountId || null,
          profileKey: payload.profileKey || null
        });
      }
    }
  } else if (platform === 'antigravity') {
    const gem5h = payload.pools?.gemini || payload.fiveHour;
    if (gem5h?.resetsAt) {
      const rMs = parseResetTimestampMs(gem5h.resetsAt);
      if (!Number.isNaN(rMs)) {
        out.push({
          poolKey: 'agy-gemini',
          usedPercentage: Number(gem5h.usedPercentageExact ?? gem5h.usedPercentage ?? 0),
          resetsAt: new Date(rMs).toISOString(),
          resetsAtMs: rMs,
          windowMs: FIVE_H_MS_CONST,
          asOf: fallbackTs,
          source: payload.source || 'language_server_rpc',
          description: gem5h.description || ''
        });
      }
    }
    const tp5h = payload.pools?.claude;
    if (tp5h?.resetsAt) {
      const rMs = parseResetTimestampMs(tp5h.resetsAt);
      if (!Number.isNaN(rMs)) {
        out.push({
          poolKey: 'agy-tp',
          usedPercentage: Number(tp5h.usedPercentageExact ?? tp5h.usedPercentage ?? 0),
          resetsAt: new Date(rMs).toISOString(),
          resetsAtMs: rMs,
          windowMs: FIVE_H_MS_CONST,
          asOf: fallbackTs,
          source: payload.source || 'language_server_rpc',
          description: tp5h.description || ''
        });
      }
    }
  }
  return out;
}

function processOfficialFiveHourTransition(resetState, snap) {
  if (!snap || Number.isNaN(snap.resetsAtMs)) return false;
  const poolKey = snap.poolKey;
  const poolState =
    resetState.pools[poolKey] ||
    (resetState.pools[poolKey] = {
      activeOverride: null,
      events: [],
      observed: null,
      fiveHourObserved: null,
      fiveHourEvents: [],
      lastAnchorResetsAt: null
    });
  if (!Array.isArray(poolState.fiveHourEvents)) poolState.fiveHourEvents = [];

  const prev = poolState.fiveHourObserved;
  const currAsOfMs = parseResetTimestampMs(snap.asOf) || Date.now();
  const currResetMs = snap.resetsAtMs;
  const currUsed = Number(snap.usedPercentage || 0);

  const sameSnapshot =
    prev &&
    Math.abs((prev.resetsAtMs || parseResetTimestampMs(prev.resetsAt)) - currResetMs) <= 1000 &&
    Number(prev.usedPercentage) === currUsed &&
    prev.asOf === snap.asOf;
  if (sameSnapshot) return false;

  if (prev) {
    const prevResetMs = prev.resetsAtMs || parseResetTimestampMs(prev.resetsAt);
    const prevUsed = Number(prev.usedPercentage || 0);
    const sameWindow = !Number.isNaN(prevResetMs) && Math.abs(currResetMs - prevResetMs) <= 5 * 60_000;
    const substantialDrop = (prevUsed >= 5 && currUsed <= 1) || (prevUsed - currUsed >= 15);
    const isEarlyReset = !sameWindow && !Number.isNaN(prevResetMs) && currAsOfMs < prevResetMs - 5 * 60_000;
    const idleShift = prevUsed === 0 && currUsed === 0 && currResetMs > prevResetMs;

    if (sameWindow && currAsOfMs < currResetMs && substantialDrop) {
      poolState.fiveHourEvents.push({
        id: `rst5h_auto_${poolKey}_${currAsOfMs}`,
        pool: poolKey,
        window: '5h',
        mode: 'in_cycle',
        source: 'auto',
        resetAt: new Date(currAsOfMs).toISOString(),
        naturalResetsAt: new Date(currResetMs).toISOString(),
        prevResetsAt: new Date(prevResetMs).toISOString(),
        prevUsedPct: prevUsed,
        currUsedPct: currUsed,
        note: `5H 窗口官方回血重置 (${prevUsed}% → ${currUsed}%)`,
        createdAt: new Date().toISOString()
      });
      if (poolState.fiveHourEvents.length > 30) poolState.fiveHourEvents = poolState.fiveHourEvents.slice(-30);
    } else if (isEarlyReset && !idleShift && (prevUsed > 0 || Math.abs(currResetMs - prevResetMs) > 10 * 60_000)) {
      poolState.fiveHourEvents.push({
        id: `rst5h_auto_${poolKey}_${currAsOfMs}`,
        pool: poolKey,
        window: '5h',
        mode: 'recalculate',
        source: 'auto',
        resetAt: new Date(currAsOfMs).toISOString(),
        naturalResetsAt: new Date(currResetMs).toISOString(),
        prevResetsAt: new Date(prevResetMs).toISOString(),
        prevUsedPct: prevUsed,
        currUsedPct: currUsed,
        note: `5H 窗口官方重算重置时间 (${new Date(prevResetMs).toISOString().slice(11, 16)} → ${new Date(currResetMs).toISOString().slice(11, 16)} UTC)`,
        createdAt: new Date().toISOString()
      });
      if (poolState.fiveHourEvents.length > 30) poolState.fiveHourEvents = poolState.fiveHourEvents.slice(-30);
    }
  }

  poolState.fiveHourObserved = {
    usedPercentage: currUsed,
    resetsAt: snap.resetsAt,
    resetsAtMs: currResetMs,
    asOf: snap.asOf,
    source: snap.source,
    description: snap.description || ''
  };
  return true;
}

function extractPoolSnapshotsFromPayload(platform, payload) {
  const out = [];
  if (!payload) return out;
  const fallbackTs = payload.updatedAt || new Date().toISOString();
  if (platform === 'claude' && payload.sevenDay?.resetsAt && typeof payload.sevenDay.usedPercentage === 'number') {
    const rMs = parseResetTimestampMs(payload.sevenDay.resetsAt);
    const wMs = payload.sevenDay.windowStartedAt ? Date.parse(payload.sevenDay.windowStartedAt) : NaN;
    out.push({
      poolKey: 'claude',
      usedPercentage: Number(payload.sevenDay.usedPercentage),
      resetsAt: !Number.isNaN(rMs) ? new Date(rMs).toISOString() : payload.sevenDay.resetsAt,
      resetsAtMs: rMs,
      cycleStartAt: !Number.isNaN(wMs) ? new Date(wMs).toISOString() : (!Number.isNaN(rMs) ? new Date(rMs - SEVEN_D_MS_CONST).toISOString() : null),
      windowMs: SEVEN_D_MS_CONST,
      asOf: payload.sevenDay.asOf || fallbackTs,
      source: payload.source || 'claude_oauth_api'
    });
  } else if (platform === 'gpt') {
    const weeklyWin =
      payload.sevenDay?.resetsAt && typeof payload.sevenDay.usedPercentage === 'number'
        ? payload.sevenDay
        : payload.fiveHour?.resetsAt &&
          typeof payload.fiveHour.usedPercentage === 'number' &&
          Number(payload.fiveHour.windowSeconds || 0) >= GPT_WEEKLY_WINDOW_THRESHOLD_SEC
        ? payload.fiveHour
        : null;
    if (weeklyWin) {
      const winMs = Number(weeklyWin.windowSeconds || 7 * 24 * 3600) * 1000;
      const rMs = parseResetTimestampMs(weeklyWin.resetsAt);
      const planId = payload.planId || resolveGptPlanKey(payload.planType, payload.planDisplayName) || null;
      const profileKey =
        payload.profileKey ||
        (payload.accountId || planId
          ? `${payload.accountId || payload.email || 'local'}:${planId || 'plus'}`
          : null);
      out.push({
        poolKey: 'gpt',
        usedPercentage: Number(weeklyWin.usedPercentage),
        resetsAt: !Number.isNaN(rMs) ? new Date(rMs).toISOString() : weeklyWin.resetsAt,
        resetsAtMs: rMs,
        cycleStartAt: !Number.isNaN(rMs) ? new Date(rMs - winMs).toISOString() : null,
        windowMs: winMs,
        asOf: weeklyWin.asOf || fallbackTs,
        source: payload.source || 'codex_wham_api',
        planId,
        planType: payload.planType || null,
        planDisplayName: payload.planDisplayName || null,
        accountId: payload.accountId || null,
        profileKey
      });
    }
  } else if (platform === 'antigravity' && payload.pools) {
    const gemW = payload.pools.geminiWeekly;
    if (gemW?.resetsAt && typeof (gemW.usedPercentageExact ?? gemW.usedPercentage) === 'number') {
      const rMs = parseResetTimestampMs(gemW.resetsAt);
      out.push({
        poolKey: 'agy-gemini',
        usedPercentage: Number(gemW.usedPercentageExact ?? gemW.usedPercentage),
        resetsAt: !Number.isNaN(rMs) ? new Date(rMs).toISOString() : gemW.resetsAt,
        resetsAtMs: rMs,
        cycleStartAt: !Number.isNaN(rMs) ? new Date(rMs - SEVEN_D_MS_CONST).toISOString() : null,
        windowMs: SEVEN_D_MS_CONST,
        asOf: fallbackTs,
        source: payload.source || 'language_server_rpc'
      });
    }
    const tpW = payload.pools.claudeWeekly;
    if (tpW?.resetsAt && typeof (tpW.usedPercentageExact ?? tpW.usedPercentage) === 'number') {
      const rMs = parseResetTimestampMs(tpW.resetsAt);
      out.push({
        poolKey: 'agy-tp',
        usedPercentage: Number(tpW.usedPercentageExact ?? tpW.usedPercentage),
        resetsAt: !Number.isNaN(rMs) ? new Date(rMs).toISOString() : tpW.resetsAt,
        resetsAtMs: rMs,
        cycleStartAt: !Number.isNaN(rMs) ? new Date(rMs - SEVEN_D_MS_CONST).toISOString() : null,
        windowMs: SEVEN_D_MS_CONST,
        asOf: fallbackTs,
        source: payload.source || 'language_server_rpc'
      });
    }
  }
  return out;
}

// Detect official intra-cycle resets (same resetsAt, significant used% drop) and natural-reset recalculations
function processOfficialQuotaTransition(history, resetState, snap) {
  if (!snap || Number.isNaN(snap.resetsAtMs)) return { historyDirty: false, resetsDirty: false };
  const poolKey = snap.poolKey;
  const poolState =
    resetState.pools[poolKey] ||
    (resetState.pools[poolKey] = {
      activeOverride: null,
      events: [],
      observed: null,
      fiveHourObserved: null,
      fiveHourEvents: [],
      lastAnchorResetsAt: null,
      byProfile: {}
    });
  if (!poolState.byProfile || typeof poolState.byProfile !== 'object') {
    poolState.byProfile = {};
  }
  const prev = poolState.observed;
  const list = history[poolKey] || (history[poolKey] = []);

  let historyDirty = false;
  let resetsDirty = false;

  const currAsOfMs = parseResetTimestampMs(snap.asOf) || Date.now();
  const currResetMs = snap.resetsAtMs;
  const currUsed = Number(snap.usedPercentage);
  const windowMs = snap.windowMs || SEVEN_D_MS_CONST;
  const currProfileKey = snap.profileKey || snap.planId || null;

  const sameSnapshot =
    prev &&
    Math.abs((prev.resetsAtMs || parseResetTimestampMs(prev.resetsAt)) - currResetMs) <= 1000 &&
    Number(prev.usedPercentage) === currUsed &&
    prev.asOf === snap.asOf &&
    (prev.profileKey || prev.planId || null) === currProfileKey;
  if (sameSnapshot) {
    return { historyDirty, resetsDirty };
  }

  let effectiveCycleStartIso = snap.cycleStartAt;

  if (prev) {
    const prevResetMs = prev.resetsAtMs || parseResetTimestampMs(prev.resetsAt);
    const prevUsed = Number(prev.usedPercentage || 0);
    const prevAsOfMs = parseResetTimestampMs(prev.asOf) || (currAsOfMs - 60_000);
    const sameNaturalReset = !Number.isNaN(prevResetMs) && Math.abs(currResetMs - prevResetMs) <= CLUSTER_TOLERANCE_MS_CONST;

    const activeOv = poolState.activeOverride;
    const ovStartMs = activeOv ? Date.parse(activeOv.cycleStartAt) : NaN;
    const ovNatResetMs = activeOv ? Date.parse(activeOv.naturalResetsAt) : NaN;
    const prevStageStartMs =
      activeOv && !Number.isNaN(ovStartMs) && !Number.isNaN(ovNatResetMs) && Math.abs(ovNatResetMs - prevResetMs) <= CLUSTER_TOLERANCE_MS_CONST
        ? ovStartMs
        : (prev.cycleStartAt ? Date.parse(prev.cycleStartAt) : prevResetMs - windowMs);

    const substantialDrop =
      (prevUsed >= 5 && currUsed <= 1) || (prevUsed - currUsed >= 15);

    // Detect GPT plan / account switch (isolates previous plan's cycle history from the newly logged-in plan)
    const prevProfileKey =
      prev.profileKey ||
      prev.planId ||
      (poolKey === 'gpt' && !sameNaturalReset && snap.planId && snap.planId !== 'plus' ? 'legacy:plus' : null);
    const isPlanSwitch =
      poolKey === 'gpt' &&
      Boolean(prevProfileKey && currProfileKey && prevProfileKey !== currProfileKey);

    if (isPlanSwitch) {
      const eventId = `rst_plan_${poolKey}_${currAsOfMs}`;
      const newStartMs = snap.cycleStartAt ? Date.parse(snap.cycleStartAt) : currResetMs - windowMs;
      const archiveEndMs = Math.max(
        prevStageStartMs + 60_000,
        Math.min(
          currAsOfMs,
          !Number.isNaN(prevResetMs) ? prevResetMs : currAsOfMs
        )
      );
      const prevPlanId = prev.planId || 'plus';
      const prevPlanMeta = getGptPlanMeta(prevPlanId, prev.planType || prevPlanId, prev.planDisplayName);
      const currPlanMeta = getGptPlanMeta(snap.planId, snap.planType, snap.planDisplayName);
      const prevLabel = formatGptShortPlanName(prevPlanMeta.name, prevPlanId);
      const currLabel = formatGptShortPlanName(currPlanMeta.name, snap.planId || 'GPT');

      if (!Number.isNaN(prevResetMs) && (prevUsed > 0 || archiveEndMs > prevStageStartMs + 60_000)) {
        const sealed = sealCycleSegmentToHistory(list, {
          archiveStartMs: prevStageStartMs,
          archiveEndMs,
          naturalResetsAtMs: prevResetMs,
          usedPct: prevUsed,
          mode: 'plan_switch',
          resetSource: 'auto',
          eventId,
          sourceLabel: `套餐切换归档 (${prevLabel})`,
          existingNatResetToReplaceMs: prevResetMs,
          planId: prevPlanId,
          planType: prev.planType || prevPlanId,
          planDisplayName: prev.planDisplayName || prevLabel,
          accountId: prev.accountId || null,
          profileKey: prevProfileKey
        });
        if (sealed.dirty) historyDirty = true;
      }

      poolState.byProfile[prevProfileKey] = {
        ...prev,
        planId: prevPlanId,
        planType: prev.planType || prevPlanId,
        profileKey: prevProfileKey
      };

      const ev = {
        id: eventId,
        pool: poolKey,
        window: '7d',
        mode: 'plan_switch',
        source: 'auto',
        resetAt: new Date(archiveEndMs).toISOString(),
        cycleStartAt: Number.isFinite(newStartMs) ? new Date(newStartMs).toISOString() : new Date(archiveEndMs).toISOString(),
        naturalResetsAt: new Date(currResetMs).toISOString(),
        prevCycleStartAt: new Date(prevStageStartMs).toISOString(),
        prevResetsAt: !Number.isNaN(prevResetMs) ? new Date(prevResetMs).toISOString() : null,
        prevUsedPct: prevUsed,
        currUsedPct: currUsed,
        prevPlanId,
        currPlanId: snap.planId || null,
        note: `自动检测到 GPT 套餐切换 (${prevLabel} → ${currLabel})`,
        createdAt: new Date().toISOString()
      };
      poolState.events.push(ev);
      if (poolState.events.length > 50) poolState.events = poolState.events.slice(-50);

      poolState.activeOverride = null;
      poolState.fiveHourObserved = null;
      poolState.lastAnchorResetsAt = new Date(currResetMs).toISOString();
      resetsDirty = true;
    } else if (sameNaturalReset && currAsOfMs < currResetMs && substantialDrop) {
      const eventId = `rst_auto_${poolKey}_${currAsOfMs}`;
      const resetAtMs = Math.max(prevAsOfMs, currAsOfMs);
      const resetAtIso = new Date(resetAtMs).toISOString();
      const natResetIso = new Date(currResetMs).toISOString();

      const sealed = sealCycleSegmentToHistory(list, {
        archiveStartMs: prevStageStartMs,
        archiveEndMs: resetAtMs,
        naturalResetsAtMs: currResetMs,
        usedPct: prevUsed,
        mode: 'in_cycle',
        resetSource: 'auto',
        eventId,
        sourceLabel: `${snap.source || 'official'} (周内重置前段)`,
        existingNatResetToReplaceMs: currResetMs
      });
      if (sealed.dirty) historyDirty = true;

      const ev = {
        id: eventId,
        pool: poolKey,
        window: '7d',
        mode: 'in_cycle',
        source: 'auto',
        resetAt: resetAtIso,
        cycleStartAt: resetAtIso,
        naturalResetsAt: natResetIso,
        prevCycleStartAt: new Date(prevStageStartMs).toISOString(),
        prevResetsAt: natResetIso,
        prevUsedPct: prevUsed,
        currUsedPct: currUsed,
        archivedHistoryId: sealed.historyId,
        replacedBackup: sealed.replacedBackup,
        note: `自动检测到官方周内重置 (${prevUsed}% → ${currUsed}%)，自然重置时间不变`,
        createdAt: new Date().toISOString()
      };
      poolState.events.push(ev);
      if (poolState.events.length > 50) poolState.events = poolState.events.slice(-50);

      poolState.activeOverride = {
        eventId,
        mode: 'in_cycle',
        source: 'auto',
        resetAt: resetAtIso,
        cycleStartAt: resetAtIso,
        naturalResetsAt: natResetIso,
        windowMs,
        baseOfficialUsedPct: currUsed,
        snapshotUsedPctAtReset: prevUsed,
        snapshotResetsAtAtReset: natResetIso,
        snapshotAsOfAtReset: snap.asOf,
        prevCycleStartAt: ev.prevCycleStartAt,
        prevResetsAt: natResetIso,
        prevUsedPct: prevUsed,
        note: ev.note
      };
      poolState.lastAnchorResetsAt = natResetIso;
      resetsDirty = true;
      effectiveCycleStartIso = resetAtIso;
    } else if (!sameNaturalReset && !Number.isNaN(prevResetMs)) {
      const bothZeroIdle =
        prevUsed === 0 &&
        currUsed === 0 &&
        currAsOfMs < prevResetMs &&
        currResetMs > prevResetMs &&
        (currResetMs - prevResetMs) < 6.5 * DAY_MS;

      if (!bothZeroIdle) {
        const isEarlyReset = currAsOfMs < prevResetMs - CLUSTER_TOLERANCE_MS_CONST;
        const newStartMs = snap.cycleStartAt ? Date.parse(snap.cycleStartAt) : currResetMs - windowMs;
        const diffFromPrev = currResetMs - prevResetMs;
        const nearestWeekMult = Math.round(diffFromPrev / windowMs);
        const alignedNaturalStep =
          nearestWeekMult >= 1 && Math.abs(diffFromPrev - nearestWeekMult * windowMs) <= CLUSTER_TOLERANCE_MS_CONST;

        if (isEarlyReset || !alignedNaturalStep) {
          const eventId = `rst_auto_${poolKey}_${currAsOfMs}`;
          const resetAtMs = isEarlyReset
            ? Math.max(
                prevStageStartMs + 60_000,
                Math.min(currAsOfMs, Number.isFinite(newStartMs) && newStartMs > prevStageStartMs ? newStartMs : currAsOfMs)
              )
            : Math.max(prevResetMs, Number.isFinite(newStartMs) ? newStartMs : currAsOfMs);
          const resetAtIso = new Date(resetAtMs).toISOString();
          const newNatIso = new Date(currResetMs).toISOString();
          const prevNatIso = new Date(prevResetMs).toISOString();

          if (isEarlyReset && (prevUsed > 0 || resetAtMs > prevStageStartMs + 60_000)) {
            const sealed = sealCycleSegmentToHistory(list, {
              archiveStartMs: prevStageStartMs,
              archiveEndMs: resetAtMs,
              naturalResetsAtMs: prevResetMs,
              usedPct: prevUsed,
              mode: 'recalculate',
              resetSource: 'auto',
              eventId,
              sourceLabel: `${snap.source || 'official'} (官方重置重算前段)`,
              existingNatResetToReplaceMs: prevResetMs
            });
            if (sealed.dirty) historyDirty = true;
          }

          if (isEarlyReset || substantialDrop || !alignedNaturalStep) {
            const ev = {
              id: eventId,
              pool: poolKey,
              window: '7d',
              mode: 'recalculate',
              source: 'auto',
              resetAt: resetAtIso,
              cycleStartAt: Number.isFinite(newStartMs) ? new Date(newStartMs).toISOString() : resetAtIso,
              naturalResetsAt: newNatIso,
              prevCycleStartAt: new Date(prevStageStartMs).toISOString(),
              prevResetsAt: prevNatIso,
              prevUsedPct: prevUsed,
              currUsedPct: currUsed,
              note: isEarlyReset
                ? `自动检测到官方重算重置时间 (${prevNatIso.slice(5, 16)} → ${newNatIso.slice(5, 16)} UTC)`
                : `自动检测到新周期重新锚定 (${newNatIso.slice(5, 16)} UTC)`,
              createdAt: new Date().toISOString()
            };
            poolState.events.push(ev);
            if (poolState.events.length > 50) poolState.events = poolState.events.slice(-50);

            poolState.activeOverride = null;
            poolState.lastAnchorResetsAt = newNatIso;
            resetsDirty = true;
          }
        } else if (poolState.activeOverride && currAsOfMs >= parseResetTimestampMs(poolState.activeOverride.naturalResetsAt)) {
          poolState.activeOverride = null;
          poolState.lastAnchorResetsAt = new Date(currResetMs).toISOString();
          resetsDirty = true;
        }
      }
    }
  }

  if (
    poolState.activeOverride &&
    poolState.activeOverride.mode === 'in_cycle' &&
    Math.abs(Date.parse(poolState.activeOverride.naturalResetsAt) - currResetMs) <= CLUSTER_TOLERANCE_MS_CONST
  ) {
    effectiveCycleStartIso = poolState.activeOverride.cycleStartAt;
  }

  const upserted = upsertQuotaHistoryBucket(list, {
    cycleStartAt: effectiveCycleStartIso,
    resetsAt: snap.resetsAt,
    naturalResetsAt: snap.resetsAt,
    usedPercentage: currUsed,
    asOf: snap.asOf,
    source: snap.source,
    planId: snap.planId || null,
    planType: snap.planType || null,
    planDisplayName: snap.planDisplayName || null,
    accountId: snap.accountId || null,
    profileKey: currProfileKey
  });
  if (upserted) historyDirty = true;

  poolState.observed = {
    usedPercentage: currUsed,
    resetsAt: snap.resetsAt,
    resetsAtMs: currResetMs,
    cycleStartAt: effectiveCycleStartIso,
    asOf: snap.asOf,
    source: snap.source,
    ...(snap.planId ? { planId: snap.planId } : {}),
    ...(snap.planType ? { planType: snap.planType } : {}),
    ...(snap.planDisplayName ? { planDisplayName: snap.planDisplayName } : {}),
    ...(snap.accountId ? { accountId: snap.accountId } : {}),
    ...(currProfileKey ? { profileKey: currProfileKey } : {})
  };
  if (currProfileKey) {
    poolState.byProfile[currProfileKey] = { ...poolState.observed };
  }
  resetsDirty = true;

  return { historyDirty, resetsDirty };
}

function archivePlatformQuotaToHistory(history, platform, payload, resetState = null) {
  if (!payload) return { historyDirty: false, resetsDirty: false };
  const snaps = extractPoolSnapshotsFromPayload(platform, payload);
  const fhSnaps = extractFiveHourSnapshotsFromPayload(platform, payload);
  let historyDirty = false;
  let resetsDirty = false;
  const rs = resetState || loadQuotaResets();
  for (const s of snaps) {
    const res = processOfficialQuotaTransition(history, rs, s);
    if (res.historyDirty) historyDirty = true;
    if (res.resetsDirty) resetsDirty = true;
  }
  for (const s5 of fhSnaps) {
    if (processOfficialFiveHourTransition(rs, s5)) {
      resetsDirty = true;
    }
  }
  if (resetsDirty && !resetState) {
    saveQuotaResets(rs);
  }
  return { historyDirty, resetsDirty };
}

function archiveLiveQuotaSnapshot(liveQuota, resetState = null) {
  if (!liveQuota) return loadQuotaHistory();
  const history = loadQuotaHistory();
  const rs = resetState || loadQuotaResets();
  let historyDirty = false;
  let resetsDirty = false;
  for (const platform of ['claude', 'gpt', 'antigravity']) {
    const res = archivePlatformQuotaToHistory(history, platform, liveQuota[platform], rs);
    if (res.historyDirty) historyDirty = true;
    if (res.resetsDirty) resetsDirty = true;
  }
  if (historyDirty) saveQuotaHistory(history);
  if (resetsDirty && !resetState) saveQuotaResets(rs);
  return history;
}

export function saveLiveQuota(platform, payload) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const current = loadLiveQuota();
  const prevEntry = current[platform];
  const merged = {
    ...current[platform],
    ...payload,
    updatedAt: new Date().toISOString()
  };
  current[platform] = platform === 'gpt' ? normalizeGptLiveQuotaEntry(merged) : merged;
  if (platform === 'gpt' && current.gpt) {
    if (!current.gptProfiles || typeof current.gptProfiles !== 'object') {
      current.gptProfiles = {};
    }
    // Preserve previous profile entry before overwriting if switching profiles
    if (prevEntry) {
      const normPrev = normalizeGptLiveQuotaEntry(prevEntry);
      const prevKey = normPrev?.profileKey;
      if (prevKey && prevKey !== current.gpt.profileKey && !current.gptProfiles[prevKey]) {
        current.gptProfiles[prevKey] = normPrev;
      }
    }
    const pKey = current.gpt.profileKey;
    if (pKey) {
      current.gptProfiles[pKey] = {
        ...current.gptProfiles[pKey],
        ...current.gpt
      };
    }
  }
  try {
    const tmp = `${LIVE_QUOTA_FILE}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(current, null, 2), 'utf8');
    fs.renameSync(tmp, LIVE_QUOTA_FILE);
  } catch {
    fs.writeFileSync(LIVE_QUOTA_FILE, JSON.stringify(current, null, 2), 'utf8');
  }
  try {
    const history = loadQuotaHistory();
    const rs = loadQuotaResets();
    let historyDirty = false;
    let resetsDirty = false;
    if (prevEntry) {
      const r1 = archivePlatformQuotaToHistory(history, platform, prevEntry, rs);
      if (r1.historyDirty) historyDirty = true;
      if (r1.resetsDirty) resetsDirty = true;
    }
    const r2 = archivePlatformQuotaToHistory(history, platform, current[platform], rs);
    if (r2.historyDirty) historyDirty = true;
    if (r2.resetsDirty) resetsDirty = true;
    if (historyDirty) saveQuotaHistory(history);
    if (resetsDirty) saveQuotaResets(rs);
  } catch {}
  return current;
}

function formatWorkspaceLabel(rawPath = '') {
  if (!rawPath) return '未指定工作区 (Global)';
  const normalized = rawPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const scratchMatch = normalized.match(/scratch-workspaces\/[^/]+\/[^/]+\/(scratch-[^/]+)/i);
  if (scratchMatch) {
    return `Claude Workspace (${scratchMatch[1]})`;
  }
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length >= 2) {
    return parts.slice(-2).join('/');
  }
  return normalized;
}

function cleanUserPreview(raw = '') {
  if (!raw || typeof raw !== 'string') return '';
  let text = raw
    .replace(/<USER_REQUEST>/gi, '')
    .replace(/<\/USER_REQUEST>/gi, '')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.slice(0, 90);
}

// 1. Scan Claude Code JSONL files in ~/.claude/projects
function parseClaudeJsonlFile(filePath, stat) {
  const cached = fileCache.get(filePath);
  if (
    cached &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.size === stat.size &&
    cached.pricingVersion === ENGINE_VERSION &&
    cached.claudeParserVersion === CLAUDE_PARSER_VERSION
  ) {
    return cached.data;
  }

  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.split('\n');
  // Deduplicate turns by message.id (Claude Code writes multiple streaming lines per API turn)
  const turnMap = new Map();
  const uuidMap = new Map();
  let lastPreRequestTsMs = null;
  let sessionId = '';
  let cwd = '';
  let firstUserPrompt = '';
  let firstTimestamp = null;
  let lastTimestamp = null;
  let promptSeq = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line);
      if (obj.sessionId && !sessionId) sessionId = obj.sessionId;
      if (obj.cwd && !cwd) cwd = obj.cwd;
      const objTsMs = obj.timestamp ? Date.parse(obj.timestamp) : NaN;
      if (obj.timestamp) {
        if (!firstTimestamp || obj.timestamp < firstTimestamp) firstTimestamp = obj.timestamp;
        if (!lastTimestamp || obj.timestamp > lastTimestamp) lastTimestamp = obj.timestamp;
      }

      const msg = obj.message;
      const isAssistantUsageLine = Boolean(msg && msg.usage && msg.model && msg.model !== '<synthetic>');
      const attachmentType = obj.attachment?.type || null;

      if (obj.uuid) {
        uuidMap.set(obj.uuid, {
          parentUuid: obj.parentUuid || null,
          tsMs: objTsMs,
          msgId: isAssistantUsageLine ? (msg.id || null) : null,
          attachmentType
        });
      }

      if (!isAssistantUsageLine && attachmentType !== 'deferred_tools_record' && !Number.isNaN(objTsMs)) {
        lastPreRequestTsMs = objTsMs;
      }

      if (obj.type === 'user' && !obj.isMeta && !obj.isCompactSummary && obj.message?.content) {
        const c = obj.message.content;
        const isOnlyToolResult = Array.isArray(c) && c.length > 0 && c.every(b => b && b.type === 'tool_result');
        if (!isOnlyToolResult) {
          promptSeq += 1;
        }
      }

      if (!firstUserPrompt && obj.type === 'user' && obj.message?.content) {
        if (typeof obj.message.content === 'string') {
          firstUserPrompt = cleanUserPreview(obj.message.content);
        } else if (Array.isArray(obj.message.content)) {
          const textBlock = obj.message.content.find(b => b.type === 'text' && b.text);
          if (textBlock) firstUserPrompt = cleanUserPreview(textBlock.text);
        }
      }

      if (isAssistantUsageLine) {
        const msgId = msg.id || `${sessionId}_line_${i}`;
        const u = msg.usage;
        const inputTokens = Number(u.input_tokens || 0);
        const cacheCreationTokens = Number(u.cache_creation_input_tokens || 0);
        const cacheReadTokens = Number(u.cache_read_input_tokens || 0);
        const outputTokens = Number(u.output_tokens || 0);
        const thinkingTokens = Number(u.output_tokens_details?.thinking_tokens || 0);

        if (inputTokens + cacheCreationTokens + cacheReadTokens + outputTokens === 0) {
          continue;
        }

        const prev = turnMap.get(msgId);
        let reqStartMs = prev?.reqStartMs ?? null;
        if (reqStartMs === null) {
          let currParent = obj.parentUuid || null;
          let hops = 0;
          while (currParent && hops < 8) {
            const pNode = uuidMap.get(currParent);
            if (!pNode) break;
            if (
              pNode.msgId !== msgId &&
              pNode.attachmentType !== 'deferred_tools_record' &&
              !Number.isNaN(pNode.tsMs)
            ) {
              reqStartMs = pNode.tsMs;
              break;
            }
            currParent = pNode.parentUuid;
            hops++;
          }
          if (reqStartMs === null && lastPreRequestTsMs !== null) {
            reqStartMs = lastPreRequestTsMs;
          }
        }

        const endTsMs = !Number.isNaN(objTsMs)
          ? Math.max(prev?.endTsMs || 0, objTsMs)
          : prev?.endTsMs || 0;
        const thinkingDurationMs = Math.max(
          prev?.thinkingDurationMs || 0,
          Number(obj.thinkingDurationMs || 0)
        );

        const toolIds = prev?.toolIds || new Set();
        if (Array.isArray(msg.content)) {
          for (const c of msg.content) {
            if (c.type === 'tool_use') {
              toolIds.add(c.id || `line_${i}`);
            }
          }
        }

        const prevTokTotal = prev
          ? prev.inputTokens + prev.cacheCreationTokens + prev.cacheReadTokens + prev.outputTokens
          : -1;
        const curTokTotal = inputTokens + cacheCreationTokens + cacheReadTokens + outputTokens;
        const keepPrevUsage = curTokTotal < prevTokTotal;

        // Always keep the entry with highest cumulative usage for the same message.id
        turnMap.set(msgId, {
          id: msgId,
          platform: 'claude',
          surface:
            cwd.includes('AppData\\Roaming\\Claude') || cwd.includes('AppData/Roaming/Claude')
              ? 'Claude Desktop'
              : 'Claude Code CLI',
          sessionId: sessionId || path.basename(filePath, '.jsonl'),
          promptSeq: prev?.promptSeq || promptSeq || 1,
          timestamp: obj.timestamp || lastTimestamp || new Date(stat.mtimeMs).toISOString(),
          model: msg.model || prev?.model,
          inputTokens: keepPrevUsage ? prev.inputTokens : inputTokens,
          cacheCreationTokens: keepPrevUsage ? prev.cacheCreationTokens : cacheCreationTokens,
          cacheReadTokens: keepPrevUsage ? prev.cacheReadTokens : cacheReadTokens,
          outputTokens: keepPrevUsage ? prev.outputTokens : outputTokens,
          thinkingTokens: keepPrevUsage ? prev.thinkingTokens : thinkingTokens,
          toolCallsCount: toolIds.size,
          toolIds,
          reqStartMs,
          endTsMs,
          thinkingDurationMs
        });
      }
    } catch {}
  }

  if (!sessionId) sessionId = path.basename(filePath, '.jsonl');
  for (const t of turnMap.values()) {
    t.sessionId = sessionId;
  }

  const turns = Array.from(turnMap.values()).map(({ toolIds, reqStartMs, endTsMs, ...t }) => {
    let durationMs = null;
    let tps = null;
    let thinkingTps = null;

    if (t.thinkingDurationMs >= 100 && t.thinkingTokens > 0) {
      const rawThinkTps = t.thinkingTokens / (t.thinkingDurationMs / 1000);
      if (rawThinkTps > 0 && rawThinkTps <= 450) {
        thinkingTps = Number(rawThinkTps.toFixed(1));
      }
    }

    let rawDurMs = reqStartMs && endTsMs > reqStartMs ? endTsMs - reqStartMs : 0;
    if (t.thinkingDurationMs > 0 && (!rawDurMs || rawDurMs < t.thinkingDurationMs)) {
      rawDurMs = t.thinkingDurationMs;
    }
    if (rawDurMs >= 150 && rawDurMs <= 300_000 && t.outputTokens > 0) {
      const rawTps = t.outputTokens / (rawDurMs / 1000);
      if (rawTps > 0 && rawTps <= 450) {
        durationMs = Math.round(rawDurMs);
        tps = Number(rawTps.toFixed(1));
      }
    }
    if (tps === null && thinkingTps !== null && t.thinkingDurationMs > 0) {
      durationMs = Math.round(t.thinkingDurationMs);
      tps = thinkingTps;
    }

    const turnWithPerf = {
      ...t,
      thinkingDurationMs: t.thinkingDurationMs > 0 ? Math.round(t.thinkingDurationMs) : null,
      durationMs,
      tps,
      thinkingTps
    };
    const cost = calculateTurnCost(turnWithPerf);
    return { ...turnWithPerf, ...cost };
  });

  const data = {
    sessionId,
    platform: 'claude',
    surface:
      cwd.includes('AppData\\Roaming\\Claude') || cwd.includes('AppData/Roaming/Claude')
        ? 'Claude Desktop'
        : 'Claude Code CLI',
    projectPath: cwd,
    projectLabel: formatWorkspaceLabel(cwd),
    title: firstUserPrompt || `Claude Session ${sessionId.slice(0, 8)}`,
    firstTimestamp: firstTimestamp || new Date(stat.mtimeMs).toISOString(),
    lastTimestamp: lastTimestamp || new Date(stat.mtimeMs).toISOString(),
    turns
  };

  setFileCacheEntry(filePath, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    pricingVersion: ENGINE_VERSION,
    claudeParserVersion: CLAUDE_PARSER_VERSION,
    data
  });
  return data;
}

function scanAllClaudeSessions({ force = false, maxAgeMs = 6000 } = {}) {
  ensureDiskCacheLoaded();
  const now = Date.now();
  if (!force && scanStateCache.claude.sessions && now >= scanStateCache.claude.scannedAt && now - scanStateCache.claude.scannedAt < maxAgeMs) {
    return scanStateCache.claude.sessions;
  }
  const claudeProjectsDir = path.join(HOME, '.claude', 'projects');
  if (!fs.existsSync(claudeProjectsDir)) return [];

  const jsonlFiles = [];
  function walk(dir) {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        jsonlFiles.push(fullPath);
      }
    }
  }
  walk(claudeProjectsDir);

  // Parse all non-empty Claude JSONL files first (skip repeated stat for cold files >12h old within 45s)
  const parsedFiles = [];
  const fileMeta = scanStateCache.claude.fileMeta;
  for (const file of jsonlFiles) {
    try {
      const memo = fileMeta.get(file);
      let stat;
      if (
        !force &&
        memo &&
        now - memo.mtimeMs > 12 * 3600 * 1000 &&
        now - memo.checkedAt < 45_000 &&
        fileCache.has(file)
      ) {
        stat = { mtimeMs: memo.mtimeMs, size: memo.size };
      } else {
        stat = fs.statSync(file);
        fileMeta.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, checkedAt: now });
      }
      const parsed = parseClaudeJsonlFile(file, stat);
      if (parsed.turns.length > 0) parsedFiles.push(parsed);
    } catch {}
  }

  // Merge files sharing the same sessionId (e.g., mirrored AppData paths or subagent logs)
  const sessionsById = new Map();
  const bestTurnById = new Map();
  const turnTotalTok = t =>
    (t.inputTokens || 0) + (t.cacheCreationTokens || 0) + (t.cacheReadTokens || 0) + (t.outputTokens || 0);

  for (const parsed of parsedFiles) {
    for (const t of parsed.turns) {
      const prev = bestTurnById.get(t.id);
      if (!prev || turnTotalTok(t) > turnTotalTok(prev)) {
        bestTurnById.set(t.id, t);
      }
    }
    const existing = sessionsById.get(parsed.sessionId);
    if (!existing) {
      sessionsById.set(parsed.sessionId, {
        ...parsed,
        turns: [...parsed.turns]
      });
    } else {
      const turnIds = new Set(existing.turns.map(t => t.id));
      for (const t of parsed.turns) {
        if (!turnIds.has(t.id)) {
          existing.turns.push(t);
          turnIds.add(t.id);
        }
      }
      if (parsed.firstTimestamp < existing.firstTimestamp) {
        existing.firstTimestamp = parsed.firstTimestamp;
      }
      if (parsed.lastTimestamp > existing.lastTimestamp) {
        existing.lastTimestamp = parsed.lastTimestamp;
      }
      if (existing.title.startsWith('Claude Session') && !parsed.title.startsWith('Claude Session')) {
        existing.title = parsed.title;
      }
    }
  }

  // Globally deduplicate forked/worktree sessions sharing the same message.id across files
  const mergedSessions = Array.from(sessionsById.values()).sort((a, b) => {
    const tsCmp = String(a.firstTimestamp || '').localeCompare(String(b.firstTimestamp || ''));
    if (tsCmp !== 0) return tsCmp;
    return b.turns.length - a.turns.length;
  });

  const claimedTurnIds = new Set();
  const finalSessions = [];
  for (const sess of mergedSessions) {
    const uniqueTurns = [];
    for (const rawTurn of sess.turns) {
      if (claimedTurnIds.has(rawTurn.id)) continue;
      claimedTurnIds.add(rawTurn.id);
      const best = bestTurnById.get(rawTurn.id) || rawTurn;
      uniqueTurns.push(best.sessionId === sess.sessionId ? best : { ...best, sessionId: sess.sessionId });
    }
    if (uniqueTurns.length === 0) continue;
    finalSessions.push({ ...sess, turns: uniqueTurns });
  }

  scanStateCache.claude.sessions = finalSessions;
  scanStateCache.claude.scannedAt = Date.now();
  return finalSessions;
}

// 2. Scan Google Antigravity sessions across antigravity, antigravity-cli, antigravity-ide
function loadAntigravitySummaries(surfaceDir) {
  const dbPath = path.join(surfaceDir, 'conversation_summaries.db');
  const sig = dbSignature(dbPath);
  if (!sig || sig === '-|-') return new Map();
  const cached = scanStateCache.antigravity.summaries.get(surfaceDir);
  if (cached && cached.sig === sig) return cached.map;

  const summaryMap = new Map();
  try {
    const db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    const rows = db
      .prepare(
        `SELECT conversation_id, title, preview, workspace_uris, parent_conversation_id, agent_name, last_modified_time
         FROM conversation_summaries`
      )
      .all();
    for (const r of rows) {
      let workspacePath = '';
      if (r.workspace_uris) {
        try {
          const uris = JSON.parse(r.workspace_uris);
          if (Array.isArray(uris) && uris.length > 0) {
            workspacePath = decodeURIComponent(uris[0].replace(/^file:\/\/\/?/i, ''));
          }
        } catch {}
      }
      summaryMap.set(r.conversation_id, {
        title: r.title || r.preview || '',
        preview: r.preview || '',
        workspacePath,
        parentConversationId: r.parent_conversation_id || '',
        agentName: r.agent_name || '',
        lastModifiedTime: r.last_modified_time || 0
      });
    }
    db.close();
    scanStateCache.antigravity.summaries.set(surfaceDir, { sig, map: summaryMap });
  } catch {}
  return summaryMap;
}

// --- Per-call actual model attribution -------------------------------------------------------
// Antigravity stores one `gen_metadata` protobuf row per LLM call in <surface>/conversations/<id>.db.
// Each row carries the real model that served the call (field 1.21 display label such as
// "Gemini 4 Argon (Low)", field 1.19 base id) plus token usage (1.4.2 input / 1.4.3 output),
// which lets us attribute every turn to the model that was actually invoked, instead of guessing
// from "Model Selection" notes, invoke_subagent arguments or the parent conversation.
function pbReadFields(buf) {
  const fields = [];
  let i = 0;
  const varint = () => {
    let v = 0n;
    let s = 0n;
    let b;
    do {
      if (i >= buf.length) throw new Error('eof');
      b = buf[i++];
      v |= BigInt(b & 0x7f) << s;
      s += 7n;
    } while (b & 0x80);
    return v;
  };
  while (i < buf.length) {
    const tag = varint();
    const fn = Number(tag >> 3n);
    const wt = Number(tag & 7n);
    if (wt === 0) fields.push({ fn, v: varint() });
    else if (wt === 1) i += 8;
    else if (wt === 5) i += 4;
    else if (wt === 2) {
      const l = Number(varint());
      if (i + l > buf.length) throw new Error('len');
      fields.push({ fn, b: buf.subarray(i, i + l) });
      i += l;
    } else throw new Error('wire');
  }
  return fields;
}

function loadGenModelRows(dbPath) {
  const rows = [];
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    for (const r of db.prepare('SELECT data FROM gen_metadata ORDER BY idx').all()) {
      try {
        const top = pbReadFields(Buffer.from(r.data));
        const inner = top.find(f => f.fn === 1 && f.b);
        if (!inner) {
          rows.push(null);
          continue;
        }
        const f = pbReadFields(inner.b);
        const usage = f.find(x => x.fn === 4 && x.b);
        const u = usage ? pbReadFields(usage.b) : [];
        const str = fn => {
          const x = f.find(y => y.fn === fn && y.b);
          return x ? x.b.toString('utf8') : '';
        };
        let modelEnum = '';
        let cascadeId = '';
        let lastStepIndex = null;
        for (const x of f) {
          if (x.fn === 20 && x.b) {
            try {
              const kv = pbReadFields(x.b);
              const k = kv.find(y => y.fn === 1 && y.b)?.b.toString('utf8');
              const v = kv.find(y => y.fn === 2 && y.b)?.b.toString('utf8');
              if (k === 'model_enum' && v) modelEnum = v;
              else if (k === 'cascade_id' && v) cascadeId = v;
              else if (k === 'last_step_index' && v !== undefined) {
                const n = Number(v);
                if (Number.isFinite(n)) lastStepIndex = n;
              }
            } catch {}
          }
        }
        const respBytes = u.find(x => x.fn === 11 && x.b)?.b;
        rows.push({
          inputTokens: Number(u.find(x => x.fn === 2)?.v ?? -1n),
          outputTokens: Number(u.find(x => x.fn === 3)?.v ?? -1n),
          cacheReadTokens: Number(u.find(x => x.fn === 5)?.v ?? 0n),
          lastStepIndex,
          modelId: str(19),
          label: str(21),
          modelEnum,
          cascadeId,
          responseId: respBytes ? respBytes.toString('utf8') : ''
        });
      } catch {
        rows.push(null);
      }
    }
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {}
  }
  return rows;
}

function dbSignature(dbPath, existingFileNames = null) {
  try {
    const baseName = existingFileNames ? path.basename(dbPath) : null;
    const p1 =
      !existingFileNames || existingFileNames.has(baseName)
        ? (() => {
            try {
              const st = fs.statSync(dbPath);
              return `${st.mtimeMs}:${st.size}`;
            } catch {
              return '-';
            }
          })()
        : '-';
    const walPath = `${dbPath}-wal`;
    const p2 =
      !existingFileNames || existingFileNames.has(`${baseName}-wal`)
        ? (() => {
            try {
              const st = fs.statSync(walPath);
              return `${st.mtimeMs}:${st.size}`;
            } catch {
              return '-';
            }
          })()
        : '-';
    return `${p1}|${p2}`;
  } catch {
    return '';
  }
}

async function dbSignatureAsync(dbPath, existingFileNames = null) {
  try {
    const baseName = existingFileNames ? path.basename(dbPath) : null;
    const [p1, p2] = await Promise.all([
      !existingFileNames || existingFileNames.has(baseName)
        ? fsp.stat(dbPath).then(st => `${st.mtimeMs}:${st.size}`).catch(() => '-')
        : Promise.resolve('-'),
      !existingFileNames || existingFileNames.has(`${baseName}-wal`)
        ? fsp.stat(`${dbPath}-wal`).then(st => `${st.mtimeMs}:${st.size}`).catch(() => '-')
        : Promise.resolve('-')
    ]);
    return `${p1}|${p2}`;
  } catch {
    return '';
  }
}

const GEN_MODEL_ENUM_MAP = {
  MODEL_PLACEHOLDER_M669: 'gemini-4-hydrogen',      // Legacy Orchestrator offloaded Hydrogen executor
  MODEL_PLACEHOLDER_M667: 'gemini-4-carbon',        // Legacy Orchestrator (Carbon) planner
  MODEL_PLACEHOLDER_M681: 'gemini-4-argon',         // Legacy Orchestrator (Argon) planner
  MODEL_PLACEHOLDER_M537: 'gemini-4-neon',          // Legacy Orchestrator (Neon) planner
  MODEL_PLACEHOLDER_M532: 'gemini-4-neon-high',
  MODEL_PLACEHOLDER_M533: 'gemini-4-neon-medium',
  MODEL_PLACEHOLDER_M534: 'gemini-4-neon-low',
  MODEL_PLACEHOLDER_M535: 'gemini-4-neon-xhigh',
  MODEL_PLACEHOLDER_M525: 'gemini-4-hydrogen-high',
  MODEL_PLACEHOLDER_M526: 'gemini-4-hydrogen-medium',
  MODEL_PLACEHOLDER_M527: 'gemini-4-hydrogen-low',
  MODEL_PLACEHOLDER_M528: 'gemini-4-hydrogen-xhigh',
  MODEL_PLACEHOLDER_M530: 'gemini-4-hydrogen-high', // gemini-4-hydrogen-tiered-high
  MODEL_PLACEHOLDER_M346: 'gemini-4-hydrogen-high',       // Vertex AI / Gateway Hydrogen High
  MODEL_PLACEHOLDER_M340: 'gemini-4-hydrogen',            // Vertex AI / Gateway Hydrogen
  MODEL_PLACEHOLDER_M461: 'gemini-4-hydrogen-high',       // Vertex AI / Gateway Hydrogen (High)
  MODEL_PLACEHOLDER_M427: 'gemini-4-carbon-high',
  MODEL_PLACEHOLDER_M437: 'gemini-4-carbon-medium',
  MODEL_PLACEHOLDER_M438: 'gemini-4-carbon-low',
  MODEL_PLACEHOLDER_M417: 'gemini-4-argon-high',
  MODEL_PLACEHOLDER_M418: 'gemini-4-argon-medium',
  MODEL_PLACEHOLDER_M419: 'gemini-4-argon-low',
  MODEL_PLACEHOLDER_M318: 'gemini-flash-high',
  MODEL_PLACEHOLDER_M319: 'gemini-flash-medium',
  MODEL_PLACEHOLDER_M320: 'gemini-flash-low',
  MODEL_PLACEHOLDER_M322: 'gemini-flash',
  MODEL_PLACEHOLDER_M400: 'claude-opus-5-5-low',
  MODEL_PLACEHOLDER_M401: 'claude-opus-5-5-medium',
  MODEL_PLACEHOLDER_M402: 'claude-opus-5-5-high',
  MODEL_PLACEHOLDER_M403: 'claude-sonnet-5-5-low',
  MODEL_PLACEHOLDER_M404: 'claude-sonnet-5-5-medium',
  MODEL_PLACEHOLDER_M405: 'claude-sonnet-5-5-high'
};

const LEGACY_ORCH_PLANNER_ENUMS = new Set([
  'MODEL_PLACEHOLDER_M667',
  'MODEL_PLACEHOLDER_M681',
  'MODEL_PLACEHOLDER_M537'
]);
const LEGACY_ORCH_EXECUTOR_ENUMS = new Set(['MODEL_PLACEHOLDER_M669']);

function detectLegacyOrchestratorRole(row) {
  if (!row) return null;
  if (LEGACY_ORCH_PLANNER_ENUMS.has(row.modelEnum)) return 'planner';
  if (LEGACY_ORCH_EXECUTOR_ENUMS.has(row.modelEnum)) return 'executor';
  const mid = String(row.modelId || '').toLowerCase();
  const lbl = String(row.label || '').toLowerCase();
  if (mid === 'gemini-flash-worker-agy' || (lbl.includes('orchestrator') && /hydrogen|flash/.test(lbl))) {
    return 'executor';
  }
  if (mid.startsWith('gemini-pro-orchestrator') || lbl.includes('orchestrator')) {
    return 'planner';
  }
  return null;
}

function isThirdPartyAgyModel(m) {
  return /claude|gpt|opus|sonnet|haiku|fable/i.test(String(m || ''));
}

function pickDominantTurnModel(turns) {
  if (!Array.isArray(turns) || turns.length === 0) return null;
  const counts = new Map();
  for (const t of turns) {
    const label = t.modelLabel || t.model || 'Unknown';
    const cur = counts.get(label);
    if (cur) {
      cur.turns += 1;
      cur.costUsd += Number(t.totalCostUsd || 0);
    } else {
      counts.set(label, {
        label,
        modelKey: t.model || label,
        turns: 1,
        costUsd: Number(t.totalCostUsd || 0)
      });
    }
  }
  let best = null;
  for (const entry of counts.values()) {
    if (!best || entry.turns > best.turns || (entry.turns === best.turns && entry.costUsd > best.costUsd)) {
      best = entry;
    }
  }
  return best;
}

function summarizeOrchestratorTurns(turns) {
  const plannerTurns = [];
  const executorTurns = [];
  for (const t of turns) {
    if (t.orchestratorRole === 'executor') executorTurns.push(t);
    else if (t.orchestratorRole === 'planner') plannerTurns.push(t);
  }
  const plannerDom = pickDominantTurnModel(plannerTurns);
  const executorDom = pickDominantTurnModel(executorTurns);
  const plannerLabel = plannerDom?.label || null;
  const executorLabel = executorDom?.label || null;
  const plannerModelKey = plannerDom?.modelKey || null;
  const executorModelKey = executorDom?.modelKey || null;
  let pair = null;
  if (plannerLabel && executorLabel) pair = `${plannerLabel} → ${executorLabel}`;
  else if (executorLabel) pair = `子代理委派 → ${executorLabel}`;
  else if (plannerLabel) pair = `${plannerLabel} → (未委派)`;

  const isCrossPool = Boolean(
    plannerDom &&
      executorDom &&
      isThirdPartyAgyModel(plannerModelKey || plannerLabel) !==
        isThirdPartyAgyModel(executorModelKey || executorLabel)
  );
  return {
    plannerTurns,
    executorTurns,
    plannerDom,
    executorDom,
    plannerLabel,
    executorLabel,
    plannerModelKey,
    executorModelKey,
    pair,
    isCrossPool
  };
}

// Enum IDs exclusively observed on external Vertex AI / gateway configs (never in Antigravity consumer configs)
const EXTERNAL_API_MODEL_ENUMS = new Set([
  'MODEL_PLACEHOLDER_M340',
  'MODEL_PLACEHOLDER_M346',
  'MODEL_PLACEHOLDER_M461'
]);

/**
 * Parse ~/.gemini/<surface>/log/cli*.log to map ResponseID -> authMethod / request URL.
 * Distinguishes Antigravity consumer subscription calls (cloudcode-pa + authMethod=consumer)
 * from Vertex AI / local gateway / ADC calls.
 */
function loadAntigravityLogIndex(surfaceRoot) {
  const responseMap = new Map();
  const logDir = path.join(surfaceRoot, 'log');
  if (!fs.existsSync(logDir)) return responseMap;

  let logFiles = [];
  try {
    logFiles = fs
      .readdirSync(logDir, { withFileTypes: true })
      .filter(d => d.isFile() && /^cli(?:-[A-Za-z0-9_.-]+)?\.log$/i.test(d.name))
      .map(d => path.join(logDir, d.name))
      .sort();
  } catch {
    return responseMap;
  }

  for (const logPath of logFiles) {
    try {
      const st = fs.statSync(logPath);
      const cached = logFileCache.get(logPath);
      let entries;
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        entries = cached.entries;
      } else {
        entries = [];
        const content = fs.readFileSync(logPath, 'utf8');
        let currentAuthMethod = '';
        for (const line of content.split(/\r?\n/)) {
          const authMatch = line.match(/applyAuthResult:.*?\bauthMethod=([A-Za-z0-9_-]+)/);
          if (authMatch) {
            currentAuthMethod = authMatch[1].toLowerCase();
            continue;
          }
          const reqMatch = line.match(/URL:\s*(https?:\/\/\S+).*?\bResponseID:\s*([A-Za-z0-9_-]+)/);
          if (!reqMatch) continue;
          const url = reqMatch[1];
          const responseId = reqMatch[2];
          const isConsumerUrl = url.includes('cloudcode-pa.googleapis.com');
          const isConsumerAuth = !currentAuthMethod || currentAuthMethod === 'consumer';
          const isExternalApi = !isConsumerUrl || !isConsumerAuth;
          let billingSource = 'subscription';
          if (isExternalApi) {
            if (currentAuthMethod === 'gateway' || /127\.0\.0\.1|localhost/i.test(url)) {
              billingSource = 'vertex-gateway';
            } else if (currentAuthMethod === 'adc' || /aiplatform\.googleapis\.com/i.test(url)) {
              billingSource = 'vertex-ai';
            } else {
              billingSource = 'external-api';
            }
          }
          entries.push({
            responseId,
            info: { isExternalApi, billingSource, endpoint: url, authMethod: currentAuthMethod }
          });
        }
        setLogCacheEntry(logPath, { mtimeMs: st.mtimeMs, size: st.size, entries });
      }
      for (const item of entries) {
        responseMap.set(item.responseId, item.info);
      }
    } catch {}
  }
  return responseMap;
}

function classifyAntigravityTurnSource({ responseId, modelEnum, rawLabel, logIndex }) {
  if (responseId && logIndex?.has(responseId)) {
    return logIndex.get(responseId);
  }
  if (modelEnum && EXTERNAL_API_MODEL_ENUMS.has(modelEnum)) {
    return { isExternalApi: true, billingSource: 'vertex-ai' };
  }
  const trimmed = String(rawLabel || '').trim();
  if (/^(?:projects\/|gemini-4-hydrogen(?:-(?:low|medium|high|xhigh))?$)/.test(trimmed)) {
    return { isExternalApi: true, billingSource: 'vertex-ai' };
  }
  return { isExternalApi: false, billingSource: 'subscription' };
}

/** Align transcript turns to gen_metadata rows (same order) and stamp the real model on each turn. */
function applyGenModels(turns, rows, convId = '', logIndex = null) {
  if (!rows || rows.length === 0 || turns.length === 0) return 0;
  const filteredRows =
    convId && rows.some(r => r && r.cascadeId === convId)
      ? rows.filter(r => !r || !r.cascadeId || r.cascadeId === convId)
      : rows;
  const sameCount = filteredRows.length === turns.length;
  let j = 0;
  let matched = 0;
  turns.forEach((t, i) => {
    let hit = -1;
    for (let k = j; k < Math.min(filteredRows.length, j + 64); k++) {
      const r = filteredRows[k];
      if (r && r.inputTokens === t.inputTokens && r.outputTokens === t.outputTokens) {
        hit = k;
        break;
      }
    }
    if (hit < 0 && sameCount && filteredRows[i]) hit = i;
    if (hit < 0) return;
    j = hit + 1;
    const row = filteredRows[hit];
    t.responseId = row.responseId || '';
    t.modelEnum = row.modelEnum || '';
    t.rawModelLabel = row.label || row.modelId || '';
    const srcInfo = classifyAntigravityTurnSource({
      responseId: t.responseId,
      modelEnum: t.modelEnum,
      rawLabel: t.rawModelLabel,
      logIndex
    });
    t.isExternalApi = Boolean(srcInfo.isExternalApi);
    t.billingSource = srcInfo.billingSource || (t.isExternalApi ? 'vertex-ai' : 'subscription');

    const mappedByEnum = row.modelEnum ? GEN_MODEL_ENUM_MAP[row.modelEnum] : '';
    const name =
      mappedByEnum ||
      (row.modelId === 'gemini-flash-worker-agy' ? 'gemini-4-hydrogen' : '') ||
      row.label ||
      row.modelId;
    if (!name) return;
    t.model = name;
    t.modelSource = 'gen_metadata';
    const legacyRole = detectLegacyOrchestratorRole(row);
    if (legacyRole) t._legacyOrchRole = legacyRole;
    matched++;
  });
  return matched;
}

function parseAntigravityTranscript(filePath, stat, convId, surfaceLabel, meta = {}) {
  const cacheKey = filePath;
  const cached = fileCache.get(cacheKey);
  const dbSig =
    meta.dbSig !== undefined
      ? meta.dbSig
      : meta.dbPath
      ? dbSignature(meta.dbPath, meta.convFileNames || null)
      : '';
  if (
    cached &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.size === stat.size &&
    cached.pricingVersion === ENGINE_VERSION &&
    cached.agyParserVersion === AGY_PARSER_VERSION &&
    cached.dbSig === dbSig &&
    cached.data?.spawnedSubagents !== undefined &&
    !cached.data?.turns?.some(t => String(t.model).startsWith('(['))
  ) {
    const out = cached.data;
    if (meta.title && meta.title !== out.title) {
      out.title = meta.title;
    }
    if (meta.workspacePath && meta.workspacePath !== out.projectPath) {
      out.projectPath = meta.workspacePath;
      out.projectLabel = formatWorkspaceLabel(meta.workspacePath);
    }
    return out;
  }

  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.split('\n');

  let activeModel = meta.agentName === 'research' ? 'Gemini 3.8 Flash' : 'Gemini 4 Argon (High)';
  let activeModelIsExternalSlug = false;
  let hasExplicitModel = false;
  let planExecPhase = 'plan';
  let sawPlanExecProtocol = false;
  let sawLegacyOrchModel = false;
  let swarmMemberName = '';
  let detectedParentId = meta.parentConversationId || '';
  const spawnedSubagents = {};
  let firstUserPrompt = '';
  let firstTimestamp = null;
  let lastTimestamp = null;
  let promptSeq = 0;
  let workspaceFromLogs = meta.workspacePath || '';
  const turns = [];
  const legacyPlannerSteps = [];
  const parsedSteps = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line);
      parsedSteps.push({ obj, lineIdx: i });
    } catch {}
  }

  let fullLinesCache = null;
  const getFullStepObj = lineIdx => {
    try {
      if (fullLinesCache === null) {
        const fullPath = filePath.replace(/transcript\.jsonl$/i, 'transcript_full.jsonl');
        fullLinesCache = fs.existsSync(fullPath)
          ? fs.readFileSync(fullPath, 'utf8').split('\n')
          : [];
      }
      const raw = fullLinesCache[lineIdx]?.trim();
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  };

  for (let idx = 0; idx < parsedSteps.length; idx++) {
    const { obj, lineIdx: i } = parsedSteps[idx];
    try {
      if (obj.created_at) {
        if (!firstTimestamp || obj.created_at < firstTimestamp) firstTimestamp = obj.created_at;
        if (!lastTimestamp || obj.created_at > lastTimestamp) lastTimestamp = obj.created_at;
      }

      if (idx === 0 && obj.type === 'SYSTEM_MESSAGE' && typeof obj.content === 'string') {
        const senderMatch = obj.content.match(/sender=([0-9a-f-]{36})/i);
        if (senderMatch && !detectedParentId) {
          detectedParentId = senderMatch[1];
        }
        if (!firstUserPrompt) {
          const contentMatch = obj.content.match(/content=([^\r\n<]+)/);
          // Swarm workers start with a generic "[swarm] new board message #N" ping; the real
          // assignment text arrives in the next step (handled below), so don't use the ping as title.
          if (contentMatch && !/^\[swarm\]/i.test(contentMatch[1].trim())) {
            firstUserPrompt = cleanUserPreview(contentMatch[1]);
          }
        }
      }

      // Swarm worker: "You have just started. Your assignment (recorded on the board as #1 for @name):\n\n<brief>"
      if (
        !swarmMemberName &&
        idx <= 3 &&
        obj.type === 'SYSTEM_MESSAGE' &&
        typeof obj.content === 'string'
      ) {
        const asg = obj.content.match(
          /Your assignment \(recorded on the board as #\d+ for @([\w-]+)\):\s*([\s\S]*?)(?:\r?\n\s*\r?\n|<\/SYSTEM_MESSAGE>|$)/
        );
        if (asg) {
          swarmMemberName = asg[1];
          const brief = cleanUserPreview(asg[2]);
          if (brief) firstUserPrompt = `[swarm · ${swarmMemberName}] ${brief}`;
          else firstUserPrompt = `[swarm · ${swarmMemberName}]`;
        }
      }

      // Detect plan_execute_protocol handoff markers only on SYSTEM_MESSAGE (never tool output)
      if (obj.type === 'SYSTEM_MESSAGE' && typeof obj.content === 'string') {
        if (/Plan mode is off:\s*this turn runs on the execution model/i.test(obj.content)) {
          sawPlanExecProtocol = true;
          planExecPhase = 'execute';
        } else if (/\[plan review\]\s*Plan mode is on:\s*this turn runs on the planning model/i.test(obj.content)) {
          sawPlanExecProtocol = true;
          planExecPhase = 'plan';
        }
      }

      if (obj.type === 'USER_INPUT' && typeof obj.content === 'string') {
        promptSeq += 1;
        planExecPhase = 'plan';
        const modelMatch = obj.content.match(
          /<USER_SETTINGS_CHANGE>[\s\S]*?Model Selection` from .*? to ([^\r\n<]+?)(?:\.\s+No need|\.\s*$|\r?\n|<)/i
        );
        if (modelMatch) {
          activeModel = modelMatch[1].trim();
          activeModelIsExternalSlug = /^(?:projects\/|gemini-4-hydrogen(?:-(?:low|medium|high|xhigh))?$)/.test(activeModel);
          if (/orchestrator/i.test(activeModel)) sawLegacyOrchModel = true;
          hasExplicitModel = true;
        }
        if (!firstUserPrompt) {
          firstUserPrompt = cleanUserPreview(obj.content);
        }
      }

      if (obj.type === 'PLANNER_RESPONSE') {
        const toolCallsList = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
        const hasExitPlan = toolCallsList.some(tc => tc.name === 'exit_plan_mode');
        const hasEnterPlan = toolCallsList.some(tc => tc.name === 'enter_plan_mode');
        if (hasExitPlan || hasEnterPlan) sawPlanExecProtocol = true;
        const turnPhase = hasExitPlan ? 'plan' : hasEnterPlan ? 'execute' : planExecPhase;

        const inputTokens = Number(obj.input_tokens || 0);
        const cacheReadTokens = Number(obj.cache_read_tokens || 0);
        const outputTokens = Number(obj.output_tokens || 0);
        const hasInlineTokens = inputTokens + cacheReadTokens + outputTokens > 0;
        if (!hasInlineTokens && !(meta.dbPath && fs.existsSync(meta.dbPath))) {
          if (hasExitPlan) planExecPhase = 'execute';
          else if (hasEnterPlan) planExecPhase = 'plan';
          continue;
        }

        if (Array.isArray(obj.tool_calls)) {
          if (!workspaceFromLogs) {
            for (const tc of obj.tool_calls) {
              const p = tc.args?.Path || tc.args?.CommandLine || '';
              const m = String(p).match(/([A-Za-z]:\\+[^"'\s\\]+\\+[^"'\s\\]+(?:\\+[^"'\s\\]+)?)/);
              if (m && !/\\(Users|Windows|Program Files|AppData)\\/i.test(m[1])) {
                workspaceFromLogs = m[1].replace(/\\\\/g, '\\');
                break;
              }
            }
          }

          let subCalls = obj.tool_calls.filter(tc => tc.name === 'invoke_subagent');
          if (subCalls.length > 0) {
            if (
              Array.isArray(obj.truncated_fields) &&
              obj.truncated_fields.includes('tool_calls')
            ) {
              const fullObj = getFullStepObj(i);
              if (fullObj && Array.isArray(fullObj.tool_calls)) {
                subCalls = fullObj.tool_calls.filter(tc => tc.name === 'invoke_subagent');
              }
            }
            const spawnedIds = [];
            for (let j = idx + 1; j < parsedSteps.length; j++) {
              const stepJ = parsedSteps[j].obj;
              if (stepJ.type === 'PLANNER_RESPONSE') break;
              if (
                (stepJ.type === 'GENERIC' || stepJ.type === 'SYSTEM_MESSAGE') &&
                typeof stepJ.content === 'string'
              ) {
                let textJ = stepJ.content;
                if (
                  !textJ.includes('conversationId') &&
                  Array.isArray(stepJ.truncated_fields) &&
                  stepJ.truncated_fields.includes('content')
                ) {
                  const fullJ = getFullStepObj(parsedSteps[j].lineIdx);
                  if (fullJ && typeof fullJ.content === 'string') textJ = fullJ.content;
                }
                const mSub = textJ.match(
                  /Created the following subagent:[\s\S]*?"conversationId"\s*:\s*"([0-9a-f-]{36})"/i
                );
                if (mSub) spawnedIds.push(mSub[1]);
              }
            }
            for (let k = 0; k < Math.min(subCalls.length, spawnedIds.length); k++) {
              const rawM = String(subCalls[k].args?.Model || '')
                .replace(/^["'\s\\]+|["'\s\\]+$/g, '')
                .toLowerCase();
              const rawType = String(subCalls[k].args?.TypeName || '')
                .replace(/^["'\s\\]+|["'\s\\]+$/g, '')
                .toLowerCase();
              let subModel = '__INHERIT__';
              if (
                rawM === 'flash' ||
                rawM === 'flash_lite' ||
                rawM.includes('flash') ||
                (!rawM && rawType === 'research')
              ) {
                subModel = 'Gemini 3.8 Flash';
              } else if (rawM === 'pro') {
                subModel = 'Gemini 4 Argon (High)';
              } else if (rawM && rawM !== 'inherit') {
                subModel = rawM;
              }
              spawnedSubagents[spawnedIds[k]] =
                subModel === '__INHERIT__' ? `__INHERIT__:${activeModel}` : subModel;
            }
          }
        }

        let rawDurMs = 0;
        let durationMs = null;
        let tps = null;
        const nextStep = parsedSteps[idx + 1]?.obj;
        if (nextStep && nextStep.type === 'GENERIC') {
          const startMs = obj.created_at ? Date.parse(obj.created_at) : NaN;
          const endMs = nextStep.created_at ? Date.parse(nextStep.created_at) : NaN;
          rawDurMs = !Number.isNaN(startMs) && !Number.isNaN(endMs) ? endMs - startMs : 0;
          if (rawDurMs <= 0 && idx > 0) {
            const prevStep = parsedSteps[idx - 1]?.obj;
            const prevMs = prevStep?.created_at ? Date.parse(prevStep.created_at) : NaN;
            if (!Number.isNaN(prevMs) && !Number.isNaN(endMs) && endMs > prevMs && endMs - prevMs <= 60_000) {
              rawDurMs = endMs - prevMs;
            }
          }
          if (outputTokens > 0 && rawDurMs >= 1000 && rawDurMs <= 180_000) {
            const rawTps = outputTokens / (rawDurMs / 1000);
            if (rawTps > 0 && rawTps <= 400) {
              durationMs = Math.round(rawDurMs);
              tps = Number(rawTps.toFixed(1));
            }
          }
        }

        if (!hasInlineTokens) {
          legacyPlannerSteps.push({
            stepIndex: obj.step_index ?? i,
            promptSeq: promptSeq || 1,
            timestamp: obj.created_at || lastTimestamp || new Date(stat.mtimeMs).toISOString(),
            fallbackModel: activeModel,
            fallbackIsExternal: activeModelIsExternalSlug,
            _planExecPhase: turnPhase,
            rawDurMs,
            toolCallsCount: toolCallsList.length
          });
          if (hasExitPlan) planExecPhase = 'execute';
          else if (hasEnterPlan) planExecPhase = 'plan';
          continue;
        }

        const turnBase = {
          id: `${convId}_step_${obj.step_index ?? i}`,
          platform: 'antigravity',
          surface: surfaceLabel,
          sessionId: convId,
          promptSeq: promptSeq || 1,
          timestamp: obj.created_at || lastTimestamp || new Date(stat.mtimeMs).toISOString(),
          model: activeModel,
          isExternalApi: activeModelIsExternalSlug,
          billingSource: activeModelIsExternalSlug ? 'vertex-ai' : 'subscription',
          _planExecPhase: turnPhase,
          inputTokens,
          cacheCreationTokens: 0,
          cacheReadTokens,
          outputTokens,
          thinkingTokens: 0,
          thinkingDurationMs: null,
          durationMs,
          tps,
          thinkingTps: null,
          toolCallsCount: toolCallsList.length
        };
        const cost = calculateTurnCost(turnBase);
        turns.push({ ...turnBase, ...cost });
        if (hasExitPlan) planExecPhase = 'execute';
        else if (hasEnterPlan) planExecPhase = 'plan';
      }
    } catch {}
  }

  const finalWorkspace = meta.workspacePath || workspaceFromLogs;

  // Prefer the model that actually served each call (gen_metadata) over inferred models,
  // and recover legacy Antigravity sessions whose transcript.jsonl lacked inline token fields.
  let genMatched = 0;
  if (meta.dbPath && fs.existsSync(meta.dbPath)) {
    const genRows = loadGenModelRows(meta.dbPath);
    if (turns.length === 0 && legacyPlannerSteps.length > 0 && Array.isArray(genRows) && genRows.length > 0) {
      const filteredRows =
        convId && genRows.some(r => r && r.cascadeId === convId)
          ? genRows.filter(r => !r || !r.cascadeId || r.cascadeId === convId)
          : genRows;
      const sameCount = filteredRows.length === legacyPlannerSteps.length;
      let cursor = 0;
      for (let li = 0; li < legacyPlannerSteps.length; li++) {
        const step = legacyPlannerSteps[li];
        let hit = -1;
        for (let k = cursor; k < filteredRows.length; k++) {
          const r = filteredRows[k];
          if (r && r.lastStepIndex !== null && r.lastStepIndex + 1 === step.stepIndex) {
            hit = k;
            break;
          }
        }
        if (hit < 0 && sameCount && filteredRows[li]) hit = li;
        if (hit < 0) continue;
        cursor = hit + 1;
        const row = filteredRows[hit];
        const inT = Math.max(0, Number(row.inputTokens || 0));
        const crT = Math.max(0, Number(row.cacheReadTokens || 0));
        const outT = Math.max(0, Number(row.outputTokens || 0));
        if (inT + crT + outT <= 0) continue;

        let durationMs = null;
        let tps = null;
        if (outT > 0 && step.rawDurMs >= 1000 && step.rawDurMs <= 180_000) {
          const rawTps = outT / (step.rawDurMs / 1000);
          if (rawTps > 0 && rawTps <= 400) {
            durationMs = Math.round(step.rawDurMs);
            tps = Number(rawTps.toFixed(1));
          }
        }

        const mappedByEnum = row.modelEnum ? GEN_MODEL_ENUM_MAP[row.modelEnum] : '';
        const modelName =
          mappedByEnum ||
          (row.modelId === 'gemini-flash-worker-agy' ? 'gemini-4-hydrogen' : '') ||
          row.label ||
          row.modelId ||
          step.fallbackModel;
        const rawLabel = row.label || row.modelId || '';
        const legacyRole = detectLegacyOrchestratorRole(row);
        const srcInfo = classifyAntigravityTurnSource({
          responseId: row.responseId || '',
          modelEnum: row.modelEnum || '',
          rawLabel,
          logIndex: meta.logIndex || null
        });
        const turnBase = {
          id: `${convId}_step_${step.stepIndex}`,
          platform: 'antigravity',
          surface: surfaceLabel,
          sessionId: convId,
          promptSeq: step.promptSeq || 1,
          timestamp: step.timestamp,
          model: modelName,
          modelSource: 'gen_metadata',
          responseId: row.responseId || '',
          modelEnum: row.modelEnum || '',
          rawModelLabel: rawLabel,
          _planExecPhase: step._planExecPhase,
          ...(legacyRole ? { _legacyOrchRole: legacyRole } : {}),
          isExternalApi: Boolean(srcInfo.isExternalApi || step.fallbackIsExternal),
          billingSource: srcInfo.billingSource || (step.fallbackIsExternal ? 'vertex-ai' : 'subscription'),
          inputTokens: inT,
          cacheCreationTokens: 0,
          cacheReadTokens: crT,
          outputTokens: outT,
          thinkingTokens: 0,
          thinkingDurationMs: null,
          durationMs,
          tps,
          thinkingTps: null,
          toolCallsCount: step.toolCallsCount
        };
        turns.push({ ...turnBase, ...calculateTurnCost(turnBase) });
        genMatched++;
      }
    } else if (turns.length > 0 && Array.isArray(genRows) && genRows.length > 0) {
      genMatched = applyGenModels(turns, genRows, convId, meta.logIndex || null);
      if (genMatched > 0) {
        for (let ti = 0; ti < turns.length; ti++) {
          if (turns[ti].modelSource === 'gen_metadata') {
            turns[ti] = { ...turns[ti], ...calculateTurnCost(turns[ti]) };
          }
        }
      }
    }
    if (genMatched > 0) {
      // If all gen_metadata-matched turns in this session are external API, mark remaining unannotated turns likewise
      const genTurns = turns.filter(t => t.modelSource === 'gen_metadata');
      if (genTurns.length > 0 && genTurns.every(t => t.isExternalApi)) {
        const dominantSource = genTurns[0].billingSource || 'vertex-ai';
        for (const t of turns) {
          if (t.modelSource !== 'gen_metadata' && !t.isExternalApi) {
            t.isExternalApi = true;
            t.billingSource = dominantSource;
          }
        }
      }
    }
  }

  const hasLegacyOrch = sawLegacyOrchModel || turns.some(t => Boolean(t._legacyOrchRole));
  const isOrchestrator = sawPlanExecProtocol || hasLegacyOrch;
  const orchestratorVersion = isOrchestrator ? (hasLegacyOrch ? 'legacy' : 'custom') : null;
  for (const t of turns) {
    if (isOrchestrator) {
      t.orchestratorRole = t._legacyOrchRole || (t._planExecPhase === 'execute' ? 'executor' : 'planner');
      t.orchestratorVersion = orchestratorVersion;
    }
    delete t._planExecPhase;
    delete t._legacyOrchRole;
  }
  const orchInfo = isOrchestrator ? summarizeOrchestratorTurns(turns) : null;

  const externalCount = turns.filter(t => t.isExternalApi).length;
  const sessionIsExternal = turns.length > 0 && externalCount === turns.length;
  const dominantExternalSource = turns.find(t => t.isExternalApi)?.billingSource || 'subscription';

  const data = {
    sessionId: convId,
    platform: 'antigravity',
    surface: surfaceLabel,
    projectPath: finalWorkspace,
    projectLabel: formatWorkspaceLabel(finalWorkspace),
    title: meta.title || firstUserPrompt || `Antigravity ${convId.slice(0, 8)}`,
    isSubagent: Boolean(detectedParentId),
    parentConversationId: detectedParentId || null,
    hasExplicitModel,
    hasGenModels: genMatched > 0,
    isOrchestrator,
    orchestratorVersion,
    orchestratorPlannerModel: orchInfo?.plannerLabel || null,
    orchestratorExecutorModel: orchInfo?.executorLabel || null,
    orchestratorPair: orchInfo?.pair || null,
    orchestratorCrossPool: Boolean(orchInfo?.isCrossPool),
    isExternalApi: sessionIsExternal,
    hasExternalApi: externalCount > 0,
    billingSource: sessionIsExternal ? dominantExternalSource : externalCount > 0 ? 'mixed' : 'subscription',
    swarmMemberName: swarmMemberName || null,
    spawnedSubagents,
    firstTimestamp: firstTimestamp || new Date(stat.mtimeMs).toISOString(),
    lastTimestamp: lastTimestamp || new Date(stat.mtimeMs).toISOString(),
    turns
  };

  setFileCacheEntry(cacheKey, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    pricingVersion: ENGINE_VERSION,
    agyParserVersion: AGY_PARSER_VERSION,
    dbSig,
    data
  });
  return data;
}

function loadSwarmRoster(convDir, outMap) {
  const membersPath = path.join(convDir, '.system_generated', 'swarm', 'members.json');
  try {
    if (!fs.existsSync(membersPath)) return;
    const roster = JSON.parse(fs.readFileSync(membersPath, 'utf8'));
    for (const [name, m] of Object.entries(roster?.members || {})) {
      if (!m?.conversation_id || m.role === 'coordinator') continue;
      const model = m.applied_model || m.model || m.desired_model;
      if (model) outMap.set(m.conversation_id, { name, model });
    }
  } catch {}
}

function refreshSessionExternalBilling(session, logIndex) {
  if (!session?.turns?.length) return session;
  let changed = false;
  const refreshedTurns = session.turns.map(t => {
    const srcInfo = classifyAntigravityTurnSource({
      responseId: t.responseId,
      modelEnum: t.modelEnum,
      rawLabel: t.rawModelLabel,
      logIndex
    });
    const nextExt = t.responseId && logIndex?.has(t.responseId)
      ? Boolean(srcInfo.isExternalApi)
      : Boolean(t.isExternalApi || srcInfo.isExternalApi);
    const nextSrc = t.responseId && logIndex?.has(t.responseId)
      ? srcInfo.billingSource
      : t.billingSource || srcInfo.billingSource;
    if (Boolean(t.isExternalApi) !== nextExt || (t.billingSource || 'subscription') !== nextSrc) {
      changed = true;
      return { ...t, isExternalApi: nextExt, billingSource: nextSrc };
    }
    return t;
  });

  const turns = changed ? refreshedTurns : session.turns;
  const externalCount = turns.filter(t => t.isExternalApi).length;
  const sessionIsExternal = turns.length > 0 && externalCount === turns.length;
  const dominantExternalSource = turns.find(t => t.isExternalApi)?.billingSource || 'subscription';
  const nextBillingSource = sessionIsExternal ? dominantExternalSource : externalCount > 0 ? 'mixed' : 'subscription';
  if (!changed && Boolean(session.isExternalApi) === sessionIsExternal && session.billingSource === nextBillingSource) {
    return session;
  }
  return {
    ...session,
    isExternalApi: sessionIsExternal,
    hasExternalApi: externalCount > 0,
    billingSource: nextBillingSource,
    turns
  };
}

function finalizeAntigravitySessions(sessions, swarmModelMap) {
  // Post-pass: resolve subagent models & external-API provenance from parent sessions
  const subagentModelMap = new Map();
  const sessionById = new Map();
  for (const sess of sessions) {
    sessionById.set(sess.sessionId, sess);
    if (sess.spawnedSubagents) {
      for (const [childId, mod] of Object.entries(sess.spawnedSubagents)) {
        subagentModelMap.set(childId, { parentId: sess.sessionId, model: mod });
      }
    }
  }

  for (let pass = 0; pass < 3; pass++) {
    for (const sess of sessions) {
      const entry = subagentModelMap.get(sess.sessionId);
      const swarmEntry = swarmModelMap.get(sess.sessionId);
      const parentSess = sessionById.get(entry?.parentId || sess.parentConversationId);

      // Propagate external-API status to subagent turns without their own gen_metadata/log record
      if (parentSess?.isExternalApi && sess.turns.some(t => t.modelSource !== 'gen_metadata' && !t.isExternalApi)) {
        const parentBilling = parentSess.billingSource || 'vertex-ai';
        sess.turns = sess.turns.map(t =>
          t.modelSource === 'gen_metadata' || t.isExternalApi
            ? t
            : { ...t, isExternalApi: true, billingSource: parentBilling }
        );
        sess.isExternalApi = sess.turns.every(t => t.isExternalApi);
        sess.hasExternalApi = sess.turns.some(t => t.isExternalApi);
        sess.billingSource = sess.isExternalApi ? parentBilling : 'mixed';
      }

      if (sess.hasExplicitModel) continue;
      let resolvedModel = null;
      if (swarmEntry) {
        resolvedModel = swarmEntry.model;
        if (!sess.swarmMemberName) sess.swarmMemberName = swarmEntry.name;
      } else if (entry) {
        if (entry.model.startsWith('__INHERIT__:')) {
          resolvedModel =
            parentSess?.turns?.[0]?.model || entry.model.slice('__INHERIT__:'.length);
        } else {
          resolvedModel = entry.model;
        }
      } else if (sess.isSubagent && sess.parentConversationId) {
        if (parentSess?.turns?.length > 0) {
          resolvedModel = parentSess.turns[0].model;
        }
      }
      if (
        resolvedModel &&
        sess.turns.some(t => t.modelSource !== 'gen_metadata' && t.model !== resolvedModel)
      ) {
        sess.turns = sess.turns.map(t => {
          if (t.modelSource === 'gen_metadata') return t;
          const updatedBase = { ...t, model: resolvedModel };
          return { ...updatedBase, ...calculateTurnCost(updatedBase), _pricedVer: ENGINE_VERSION };
        });
      }
    }
  }
  return sessions;
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let idx = 0;
  const worker = async () => {
    while (idx < items.length) {
      const i = idx++;
      results[i] = await fn(items[i], i);
    }
  };
  const workers = [];
  for (let w = 0; w < Math.min(limit, items.length); w++) workers.push(worker());
  await Promise.all(workers);
  return results;
}

export async function scanAllAntigravitySessionsAsync({ force = false, maxAgeMs = 6000 } = {}) {
  ensureDiskCacheLoaded();
  const now = Date.now();
  if (!force && scanStateCache.antigravity.sessions && now >= scanStateCache.antigravity.scannedAt && now - scanStateCache.antigravity.scannedAt < maxAgeMs) {
    return scanStateCache.antigravity.sessions;
  }

  const surfaces = [
    { dir: 'antigravity', label: 'Antigravity 2.0' },
    { dir: 'antigravity-cli', label: 'Antigravity CLI' },
    { dir: 'antigravity-ide', label: 'Antigravity IDE' }
  ];

  const sessions = [];
  const swarmModelMap = new Map();
  const fileMeta = scanStateCache.antigravity.fileMeta;

  for (const s of surfaces) {
    const surfaceRoot = path.join(HOME, '.gemini', s.dir);
    const brainDir = path.join(surfaceRoot, 'brain');
    if (!fs.existsSync(brainDir)) continue;

    const summaryMap = loadAntigravitySummaries(surfaceRoot);
    const logIndex = loadAntigravityLogIndex(surfaceRoot);
    const convsDir = path.join(surfaceRoot, 'conversations');
    let convFileNames = null;
    try {
      convFileNames = new Set(fs.readdirSync(convsDir));
    } catch {
      convFileNames = new Set();
    }

    let convDirs = [];
    try {
      convDirs = fs.readdirSync(brainDir, { withFileTypes: true }).filter(d => d.isDirectory());
    } catch {
      continue;
    }

    const parsedList = await mapWithConcurrency(convDirs, 24, async d => {
      const convId = d.name;
      const convDir = path.join(brainDir, convId);
      const transcriptPath = path.join(convDir, '.system_generated', 'logs', 'transcript.jsonl');
      const dbPath = path.join(convsDir, `${convId}.db`);
      const memo = fileMeta.get(transcriptPath);

      // Fast path: cold sessions unchanged for >12h skip repeated NTFS stat within 45s
      if (
        !force &&
        memo &&
        now - memo.mtimeMs > 12 * 3600 * 1000 &&
        now - memo.checkedAt < 45_000 &&
        fileCache.has(transcriptPath)
      ) {
        if (memo.swarmEntries) {
          for (const [cid, val] of memo.swarmEntries) swarmModelMap.set(cid, val);
        }
        const meta = {
          ...(summaryMap.get(convId) || {}),
          dbPath,
          dbSig: memo.dbSig,
          convFileNames,
          logIndex
        };
        const parsed = refreshSessionExternalBilling(
          parseAntigravityTranscript(transcriptPath, { mtimeMs: memo.mtimeMs, size: memo.size }, convId, s.label, meta),
          logIndex
        );
        return parsed.turns.length > 0 ? parsed : null;
      }

      // Parallel async stat for transcript + db/wal + swarm roster
      const membersPath = path.join(convDir, '.system_generated', 'swarm', 'members.json');
      const [trStat, dbSig, membersRaw] = await Promise.all([
        fsp.stat(transcriptPath).catch(() => null),
        dbSignatureAsync(dbPath, convFileNames),
        fsp.readFile(membersPath, 'utf8').catch(() => null)
      ]);

      let swarmEntries = null;
      if (membersRaw) {
        try {
          const roster = JSON.parse(membersRaw);
          swarmEntries = [];
          for (const [name, m] of Object.entries(roster?.members || {})) {
            if (!m?.conversation_id || m.role === 'coordinator') continue;
            const model = m.applied_model || m.model || m.desired_model;
            if (model) {
              swarmModelMap.set(m.conversation_id, { name, model });
              swarmEntries.push([m.conversation_id, { name, model }]);
            }
          }
        } catch {}
      }

      if (!trStat) return null;
      fileMeta.set(transcriptPath, {
        checkedAt: now,
        mtimeMs: trStat.mtimeMs,
        size: trStat.size,
        dbSig,
        swarmEntries
      });

      try {
        const meta = {
          ...(summaryMap.get(convId) || {}),
          dbPath,
          dbSig,
          convFileNames,
          logIndex
        };
        const parsed = refreshSessionExternalBilling(
          parseAntigravityTranscript(transcriptPath, trStat, convId, s.label, meta),
          logIndex
        );
        return parsed.turns.length > 0 ? parsed : null;
      } catch {
        return null;
      }
    });

    for (const p of parsedList) {
      if (p) sessions.push(p);
    }
  }

  const finalSessions = finalizeAntigravitySessions(sessions, swarmModelMap);
  scanStateCache.antigravity.sessions = finalSessions;
  scanStateCache.antigravity.scannedAt = Date.now();
  return finalSessions;
}

export function scanAllAntigravitySessions() {
  ensureDiskCacheLoaded();
  const surfaces = [
    { dir: 'antigravity', label: 'Antigravity 2.0' },
    { dir: 'antigravity-cli', label: 'Antigravity CLI' },
    { dir: 'antigravity-ide', label: 'Antigravity IDE' }
  ];

  const sessions = [];
  const swarmModelMap = new Map();
  for (const s of surfaces) {
    const surfaceRoot = path.join(HOME, '.gemini', s.dir);
    const brainDir = path.join(surfaceRoot, 'brain');
    if (!fs.existsSync(brainDir)) continue;

    const summaryMap = loadAntigravitySummaries(surfaceRoot);
    const logIndex = loadAntigravityLogIndex(surfaceRoot);
    const convsDir = path.join(surfaceRoot, 'conversations');
    let convFileNames = null;
    try {
      convFileNames = new Set(fs.readdirSync(convsDir));
    } catch {
      convFileNames = new Set();
    }
    let convDirs = [];
    try {
      convDirs = fs.readdirSync(brainDir, { withFileTypes: true }).filter(d => d.isDirectory());
    } catch {
      continue;
    }

    for (const d of convDirs) {
      const convId = d.name;
      loadSwarmRoster(path.join(brainDir, convId), swarmModelMap);
      const transcriptPath = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
      let stat;
      try {
        stat = fs.statSync(transcriptPath);
      } catch {
        continue;
      }
      try {
        const meta = {
          ...(summaryMap.get(convId) || {}),
          dbPath: path.join(convsDir, `${convId}.db`),
          convFileNames,
          logIndex
        };
        const parsed = refreshSessionExternalBilling(
          parseAntigravityTranscript(transcriptPath, stat, convId, s.label, meta),
          logIndex
        );
        if (parsed.turns.length > 0) {
          sessions.push(parsed);
        }
      } catch {}
    }
  }

  return finalizeAntigravitySessions(sessions, swarmModelMap);
}

// 2.5 Scan OpenAI / Codex GPT sessions (~/.codex/sessions, state_5.sqlite, logs_2.sqlite)
function loadCodexAuthInfo() {
  const authPath = path.join(HOME, '.codex', 'auth.json');
  if (!fs.existsSync(authPath)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(authPath, 'utf8'));
    const idToken = raw?.tokens?.id_token;
    if (!idToken || typeof idToken !== 'string') return null;
    const parts = idToken.split('.');
    if (parts.length < 2) return null;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    const oaiAuth = payload['https://api.openai.com/auth'] || {};
    const rawPlanType = oaiAuth.chatgpt_plan_type ? String(oaiAuth.chatgpt_plan_type).toLowerCase() : null;
    return {
      email: payload.email || null,
      accountId: oaiAuth.chatgpt_account_id || raw?.tokens?.account_id || raw?.account_id || null,
      planType: rawPlanType,
      planId: resolveGptPlanKey(rawPlanType),
      subscriptionStart: oaiAuth.chatgpt_subscription_active_start || null,
      subscriptionUntil: oaiAuth.chatgpt_subscription_active_until || null
    };
  } catch {
    return null;
  }
}

function formatCodexModelWithEffort(rawModel, effort, defaultModel = 'gpt-6.2-sol') {
  const base = rawModel || defaultModel;
  if (!effort) return base;
  const eff = String(effort).toLowerCase();
  if (eff === 'ultra') return `${base} (Ultra)`;
  if (eff === 'max') return `${base} (Max)`;
  if (eff === 'xhigh') return `${base} (xHigh)`;
  if (eff === 'high') return `${base} (High)`;
  if (eff === 'medium') return `${base} (Medium)`;
  if (eff === 'low') return `${base} (Low)`;
  if (eff === 'minimal') return `${base} (Minimal)`;
  return base;
}

const MAX_SINGLE_JSONL_LINE_BYTES = 8 * 1024 * 1024;

// Compare bounded samples at the old file boundaries before trusting an append.
// Store only their digest, never raw lines (which may include large tool outputs).
function codexBoundaryDigest(fd, size) {
  const hash = createHash('sha256');
  const buf = Buffer.allocUnsafe(Math.min(4096, size));
  for (const offset of [0, Math.max(buf.length, size - buf.length)]) {
    const length = Math.min(buf.length, size - offset);
    if (length <= 0) break;
    if (fs.readSync(fd, buf, 0, length, offset) !== length) throw new Error('Short rollout read');
    hash.update(buf.subarray(0, length));
  }
  return hash.digest('hex');
}

function forEachCodexJsonlLineSync(fd, start, end, onLine) {
  // Read exactly the snapshot size. A writer may append while this scan is running.
  const buf = Buffer.allocUnsafe(Math.min(1024 * 1024, end - start));
  let chunks = [];
  let lineBytes = 0;
  let lineStart = start;
  const flush = tail => {
    if (!lineBytes || lineBytes > MAX_SINGLE_JSONL_LINE_BYTES) return true;
    const bytes = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, lineBytes);
    const line = bytes.toString('utf8').trim();
    if (!line) return true;
    let obj;
    try { obj = JSON.parse(line); } catch { return !tail; }
    onLine(obj);
    return true;
  };
  for (let offset = start; offset < end;) {
    const count = fs.readSync(fd, buf, 0, Math.min(buf.length, end - offset), offset);
    if (!count) throw new Error('Rollout truncated during read');
    const block = buf.subarray(0, count);
    let pos = 0;
    while (pos < count) {
      const nl = block.indexOf(0x0a, pos);
      const piece = block.subarray(pos, nl < 0 ? count : nl);
      lineBytes += piece.length;
      if (lineBytes <= MAX_SINGLE_JSONL_LINE_BYTES && piece.length) {
        // Only an unfinished line needs a copy across buffer reuses.
        chunks.push(nl < 0 ? Buffer.from(piece) : piece);
      }
      if (nl < 0) break;
      flush(false);
      chunks = [];
      lineBytes = 0;
      pos = nl + 1;
      lineStart = offset + pos;
    }
    offset += count;
  }
  // Valid final JSON counts immediately even without LF. A partial UTF-8/JSON
  // record is replayed from its byte boundary when more bytes arrive.
  return flush(true) ? end : lineStart;
}

function parseCodexRolloutJsonl(filePath, stat, fallbackDefaults = {}) {
  const cacheKey = `codex_rollout:${filePath}`;
  const cached = fileCache.get(cacheKey);
  const identity = JSON.stringify([stat.dev, stat.ino, stat.birthtimeMs, fallbackDefaults]) + '|';
  const signature = identity + stat.ctimeMs + '|';
  const compatible = cached?.codexParserVersion === CODEX_ROLLOUT_PARSER_VERSION &&
    cached.pricingVersion === ENGINE_VERSION && cached.dbSig?.startsWith(identity);
  if (compatible && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size &&
      cached.dbSig.startsWith(signature)) return cached.data;

  const fd = fs.openSync(filePath, 'r');
  try {
    let resume = null;
    if (compatible && stat.size > cached.size && stat.mtimeMs >= cached.mtimeMs) {
      let saved;
      try { saved = JSON.parse(cached.dbSig.slice(cached.dbSig.indexOf('|', identity.length) + 1)); } catch {}
      if (Number.isSafeInteger(saved?.offset) && saved.offset >= 0 && saved.offset <= cached.size &&
          saved.digest === codexBoundaryDigest(fd, cached.size)) {
        resume = saved;
      }
    }
    const digest = codexBoundaryDigest(fd, stat.size);
    const { data, state } = readCodexRollout(fd, filePath, stat, fallbackDefaults, resume, cached?.data);
    setFileCacheEntry(cacheKey, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      pricingVersion: ENGINE_VERSION,
      codexParserVersion: CODEX_ROLLOUT_PARSER_VERSION,
      dbSig: signature + JSON.stringify({ ...state, digest }),
      data
    });
    return data;
  } finally {
    fs.closeSync(fd);
  }
}

function codexTokenCounters(raw, excludesReasoning) {
  if (!raw || typeof raw !== 'object') return null;
  // Empty quota refreshes do not reset the cumulative usage counters.
  if (raw.input_tokens == null && raw.output_tokens == null && raw.total_tokens == null) return null;
  const input = Number(raw.input_tokens ?? 0);
  const cached = Number(raw.cached_input_tokens ?? 0);
  const write = Number(raw.cache_write_input_tokens ?? 0);
  let output = Number(raw.output_tokens ?? 0);
  const reasoning = Number(raw.reasoning_output_tokens ?? 0);
  const total = Number(raw.total_tokens ?? (input + output));
  if (![input, cached, write, output, reasoning, total].every(n => Number.isSafeInteger(n) && n >= 0)) return null;
  if (excludesReasoning && input + output + reasoning === total) output += reasoning;
  if (input + output !== total || cached + write > input || reasoning > output) return null;
  return { input, cached, write, output, reasoning, total };
}

function readCodexRollout(fd, filePath, stat, fallbackDefaults, resume, previous) {
  let {
    sessionId = path.basename(filePath, '.jsonl').replace(/^rollout-[^-]+-/, ''),
    codexClient = null, cwd = '', firstUserPrompt = '', firstTimestamp = null, lastTimestamp = null,
    activeModel = fallbackDefaults.model || 'gpt-6.2-sol',
    activeEffort = fallbackDefaults.effort || '',
    activeServiceTier = fallbackDefaults.serviceTier || 'default',
    promptSeq = 0, sawTaskStarted = false, lastTurnStartMs = null, pendingToolCalls = 0,
    prevTotalTokens = 0, prevInputTokens = 0, prevCachedTokens = 0, prevCacheWriteTokens = 0,
    prevOutputTokens = 0, prevReasoningTokens = 0, lastUsageKey = null, lastCumulative = 0,
    lastCumulativeMs = null,
    activePlanType = null, activePlanId = null
  } = resume || {};
  let latestRateLimits = resume ? previous.latestRateLimits : null;
  const weeklyQuotaPoints = resume ? previous.weeklyQuotaPoints.slice() : [];
  const turns = resume ? previous.turns.slice() : [];

  const offset = forEachCodexJsonlLineSync(fd, resume?.offset || 0, stat.size, obj => {
    try {
      const tsMs = Date.parse(obj.timestamp);
      const tsStr = Number.isFinite(tsMs) ? obj.timestamp : null;
      if (tsStr) {
        if (!firstTimestamp || tsStr < firstTimestamp) firstTimestamp = tsStr;
        if (!lastTimestamp || tsStr > lastTimestamp) lastTimestamp = tsStr;
      }

      if (obj.type === 'session_meta' && obj.payload) {
        if (obj.payload.id) sessionId = obj.payload.id;
        const originator = obj.payload.originator;
        if (originator === 'Codex Desktop' || originator === 'codex_work_desktop') codexClient = 'desktop';
        if (originator === 'codex-tui' || obj.payload.source === 'cli') codexClient ||= 'cli';
        if (obj.payload.cwd && !cwd) cwd = obj.payload.cwd;
        if (obj.payload.model) activeModel = obj.payload.model;
        if (Object.hasOwn(obj.payload, 'service_tier')) {
          activeServiceTier = obj.payload.service_tier || 'default';
        }
      } else if (obj.type === 'turn_context' && obj.payload) {
        if (obj.payload.cwd && !cwd) cwd = obj.payload.cwd;
        if (obj.payload.model) activeModel = obj.payload.model;
        if (obj.payload.effort || obj.payload.reasoning_effort) {
          activeEffort = obj.payload.effort || obj.payload.reasoning_effort;
        }
        if (Object.hasOwn(obj.payload, 'service_tier')) {
          activeServiceTier = obj.payload.service_tier || 'default';
        }
        if (!Number.isNaN(tsMs)) lastTurnStartMs = tsMs;
      } else if (obj.type === 'response_item' && obj.payload) {
        if (obj.payload.type === 'function_call' || obj.payload.type === 'custom_tool_call') {
          pendingToolCalls += 1;
        } else if (obj.payload.type === 'message' && obj.payload.role === 'user' && !firstUserPrompt) {
          const cArr = Array.isArray(obj.payload.content) ? obj.payload.content : [];
          for (const c of cArr) {
            if ((c.type === 'input_text' || c.type === 'text') && c.text) {
              const cleaned = cleanUserPreview(c.text);
              if (cleaned) {
                firstUserPrompt = cleaned;
                break;
              }
            }
          }
        }
      } else if (obj.type === 'event_msg' && obj.payload) {
        const p = obj.payload;
        if (p.type === 'thread_settings_applied' && p.thread_settings) {
          const ts = p.thread_settings;
          if (ts.cwd && !cwd) cwd = ts.cwd;
          if (ts.model) activeModel = ts.model;
          if (ts.effort || ts.reasoning_effort) {
            activeEffort = ts.effort || ts.reasoning_effort;
          }
          if (Object.hasOwn(ts, 'service_tier')) {
            activeServiceTier = ts.service_tier || 'default';
          }
        }
        if (p.type === 'user_message' && p.message) {
          if (!firstUserPrompt) firstUserPrompt = cleanUserPreview(p.message);
          if (!sawTaskStarted) promptSeq += 1;
        }
        if (p.type === 'task_started') {
          sawTaskStarted = true;
          promptSeq += 1;
          if (!Number.isNaN(tsMs)) lastTurnStartMs = tsMs;
        }
        if (p.rate_limits) {
          const rl = p.rate_limits;
          const rlTs = tsStr || new Date(stat.mtimeMs).toISOString();
          const rlPlanType = rl.plan_type ? String(rl.plan_type).toLowerCase() : null;
          const rlPlanId = rlPlanType ? (resolveGptPlanKey(rlPlanType) || rlPlanType) : null;
          if (rlPlanType) {
            if (!activePlanType) {
              // Use the first observed plan for earlier turns, even if later turns switch accounts.
              for (let i = 0; i < turns.length; i++) {
                const priced = { ...turns[i], planType: rlPlanType, planId: rlPlanId, _pricedPlanId: rlPlanId };
                turns[i] = { ...priced, ...calculateTurnCost(priced) };
              }
            }
            activePlanType = rlPlanType;
            activePlanId = rlPlanId;
          }
          const classified = classifyCodexRateLimitWindows(rl.primary, rl.secondary, true);
          const hasValid5h = Boolean(classified.fiveHour);
          const hasValid7d = Boolean(classified.sevenDay);
          const hasValidPrimary = rl.primary && typeof rl.primary.used_percent === 'number';
          const hasValidSecondary = rl.secondary && typeof rl.secondary.used_percent === 'number';
          const isCodexBucket = !rl.limit_id || rl.limit_id === 'codex';
          // Avoid letting secondary/empty buckets (e.g. limit_id: "premium" with null windows) overwrite valid codex limits
          if (isCodexBucket && (hasValid5h || hasValid7d || hasValidPrimary || hasValidSecondary)) {
            const prev = latestRateLimits || {};
            const samePlan = !prev.planId || !rlPlanId || prev.planId === rlPlanId;
            latestRateLimits = {
              ...(samePlan ? prev : {}),
              ...rl,
              planType: rlPlanType || (samePlan ? prev.planType : null) || null,
              planId: rlPlanId || (samePlan ? prev.planId : null) || null,
              hasFiveHourWindow: hasValid5h || (samePlan && !hasValid7d && Boolean(prev.fiveHour)),
              fiveHour: hasValid5h
                ? { ...classified.fiveHour, _ts: rlTs, planType: rlPlanType, planId: rlPlanId }
                : samePlan && hasValid5h === false && !hasValid7d
                ? prev.fiveHour || null
                : hasValid5h
                ? { ...classified.fiveHour, _ts: rlTs, planType: rlPlanType, planId: rlPlanId }
                : (samePlan && rlPlanId !== 'business_premium' ? prev.fiveHour || null : null),
              sevenDay: hasValid7d
                ? { ...classified.sevenDay, _ts: rlTs, planType: rlPlanType, planId: rlPlanId }
                : (samePlan ? prev.sevenDay || null : null),
              primary: hasValidPrimary
                ? { ...rl.primary, _ts: rlTs }
                : (samePlan ? prev.primary || null : null),
              secondary: hasValidSecondary
                ? { ...rl.secondary, _ts: rlTs }
                : (samePlan ? prev.secondary || null : null),
              timestamp: rlTs
            };
            if (hasValid7d) {
              const resetsAtMs7d = parseResetTimestampMs(classified.sevenDay.resets_at);
              const usedPct7d = Number(classified.sevenDay.used_percent);
              const pointTsMs = !Number.isNaN(tsMs) ? tsMs : Date.parse(rlTs);
              if (Number.isFinite(resetsAtMs7d) && Number.isFinite(usedPct7d) && Number.isFinite(pointTsMs)) {
                const prevPt = weeklyQuotaPoints.at(-1);
                if (
                  prevPt &&
                  prevPt.planId === rlPlanId &&
                  Math.abs(prevPt.resetsAtMs - resetsAtMs7d) <= 60_000 &&
                  prevPt.usedPct === usedPct7d
                ) {
                  const prevPrev = weeklyQuotaPoints.length >= 2 ? weeklyQuotaPoints[weeklyQuotaPoints.length - 2] : null;
                  if (
                    prevPrev &&
                    prevPrev.planId === rlPlanId &&
                    Math.abs(prevPrev.resetsAtMs - resetsAtMs7d) <= 60_000 &&
                    prevPrev.usedPct === usedPct7d
                  ) {
                    weeklyQuotaPoints[weeklyQuotaPoints.length - 1] = { ...prevPt, ts: pointTsMs };
                  } else {
                    weeklyQuotaPoints.push({ ts: pointTsMs, usedPct: usedPct7d, resetsAtMs: resetsAtMs7d, planId: rlPlanId });
                  }
                } else {
                  weeklyQuotaPoints.push({ ts: pointTsMs, usedPct: usedPct7d, resetsAtMs: resetsAtMs7d, planId: rlPlanId });
                }
              }
            }
          } else if (isCodexBucket && !latestRateLimits) {
            latestRateLimits = {
              ...rl,
              planType: rlPlanType,
              planId: rlPlanId,
              fiveHour: null,
              sevenDay: null,
              hasFiveHourWindow: rlPlanId !== 'business_premium',
              timestamp: rlTs
            };
          }
        }
        if (p.type === 'token_count' && p.info) {
          const excludesReasoning = p.info.last_usage_includes_reasoning === false;
          const rawTotal = p.info.total_token_usage;
          const total = codexTokenCounters(rawTotal, excludesReasoning);
          const last = codexTokenCounters(p.info.last_token_usage, excludesReasoning);
          let delta = last;
          if (total) {
            // Last-only events may be ahead of the cumulative stream. Only a
            // drop below an observed cumulative value can be a counter reset.
            const reset = total.total < lastCumulative;
            if (reset && lastCumulativeMs != null && tsMs <= lastCumulativeMs) return;
            lastCumulative = total.total;
            if (tsStr) lastCumulativeMs = tsMs;
            if (!reset && total.total <= prevTotalTokens) return;
            if (reset) {
              // Without a matching last usage the lower snapshot is a new
              // baseline, not evidence that those tokens were just consumed.
              delta = last?.total === total.total ? last : null;
            } else {
              // Some snapshots omit optional counters. Absence is not a drop
              // to zero and must not discard an otherwise valid token delta.
              if (rawTotal.cached_input_tokens == null) total.cached = prevCachedTokens;
              if (rawTotal.cache_write_input_tokens == null) total.write = prevCacheWriteTokens;
              if (rawTotal.reasoning_output_tokens == null) total.reasoning = prevReasoningTokens;
              const input = total.input - prevInputTokens;
              const output = total.output - prevOutputTokens;
              const cached = total.cached - prevCachedTokens;
              const write = total.write - prevCacheWriteTokens;
              const reasoning = total.reasoning - prevReasoningTokens;
              delta = input >= 0 && output >= 0 && cached >= 0 && write >= 0 && cached + write <= input &&
                reasoning >= 0 && reasoning <= output
                ? { input, cached, write, output, reasoning }
                : last?.total === total.total - prevTotalTokens ? last : null;
            }
            prevInputTokens = total.input;
            prevCachedTokens = total.cached;
            prevCacheWriteTokens = total.write;
            prevOutputTokens = total.output;
            prevReasoningTokens = total.reasoning;
            prevTotalTokens = total.total;
          } else if (last && !rawTotal) {
            // The same last-only event may be replayed with refreshed quotas.
            // Distinct timestamps with identical usage remain separate turns.
            const key = tsStr && JSON.stringify([tsStr, last]);
            if (key && key === lastUsageKey) return;
            prevInputTokens += last.input;
            prevCachedTokens += last.cached;
            prevCacheWriteTokens += last.write;
            prevOutputTokens += last.output;
            prevReasoningTokens += last.reasoning;
            prevTotalTokens += last.total;
          } else {
            return;
          }
          if (!delta || delta.input + delta.output <= 0) return;
          lastUsageKey = tsStr && last ? JSON.stringify([tsStr, last]) : null;
          const inputTokens = delta.input - delta.cached - delta.write;
          const cacheReadTokens = delta.cached;
          const cacheCreationTokens = delta.write;
          const outputTokens = delta.output;
          const thinkingTokens = delta.reasoning;

          let durationMs = null;
          let tps = null;
          if (lastTurnStartMs && !Number.isNaN(tsMs) && tsMs > lastTurnStartMs) {
            const rawDur = tsMs - lastTurnStartMs;
            if (rawDur >= 150 && rawDur <= 600_000 && outputTokens > 0) {
              const rawTps = outputTokens / (rawDur / 1000);
              if (rawTps > 0 && rawTps <= 600) {
                durationMs = Math.round(rawDur);
                tps = Number(rawTps.toFixed(1));
              }
            }
          }
          if (!Number.isNaN(tsMs)) lastTurnStartMs = tsMs;

          const modelWithEffort = formatCodexModelWithEffort(activeModel, activeEffort, fallbackDefaults.model);
          const turnBase = {
            id: `${sessionId}_turn_${turns.length + 1}`,
            platform: 'gpt',
            surface: 'Codex',
            sessionId,
            promptSeq: promptSeq || 1,
            timestamp: tsStr || lastTimestamp || new Date(stat.mtimeMs).toISOString(),
            model: modelWithEffort,
            serviceTier: activeServiceTier,
            planType: activePlanType,
            planId: activePlanId,
            inputTokens,
            cacheCreationTokens,
            cacheReadTokens,
            outputTokens,
            thinkingTokens,
            thinkingDurationMs: null,
            durationMs,
            tps,
            thinkingTps: null,
            toolCallsCount: pendingToolCalls
          };
          pendingToolCalls = 0;
          const cost = calculateTurnCost(turnBase);
          turns.push({ ...turnBase, ...cost });
        }
      }
    } catch {}
  });

  const data = {
    sessionId,
    platform: 'gpt',
    surface: 'Codex',
    projectPath: cwd,
    projectLabel: formatWorkspaceLabel(cwd),
    title: firstUserPrompt || `Codex ${sessionId.slice(0, 8)}`,
    isSubagent: false,
    firstTimestamp: firstTimestamp || new Date(stat.mtimeMs).toISOString(),
    lastTimestamp: lastTimestamp || new Date(stat.mtimeMs).toISOString(),
    planType: activePlanType,
    planId: activePlanId,
    codexClient,
    latestRateLimits,
    weeklyQuotaPoints,
    turns
  };

  const state = {
    offset, sessionId, codexClient, cwd, firstUserPrompt, firstTimestamp, lastTimestamp,
    activeModel, activeEffort, activeServiceTier, promptSeq, sawTaskStarted, lastTurnStartMs, pendingToolCalls,
    prevTotalTokens, prevInputTokens, prevCachedTokens, prevCacheWriteTokens, prevOutputTokens, prevReasoningTokens,
    lastUsageKey, lastCumulative, lastCumulativeMs, activePlanType, activePlanId
  };
  return { data, state };
}

function scanAllGptSessions({ force = false, maxAgeMs = 6000 } = {}) {
  ensureDiskCacheLoaded();
  const now = Date.now();
  if (!force && scanStateCache.gpt.sessions && now >= scanStateCache.gpt.scannedAt && now - scanStateCache.gpt.scannedAt < maxAgeMs) {
    return scanStateCache.gpt.sessions;
  }
  const codexRoot = path.join(HOME, '.codex');
  if (!fs.existsSync(codexRoot)) return [];

  const sessionMap = new Map();

  // 1. Read default model, reasoning effort & service_tier from ~/.codex/config.toml
  let defaultModel = 'gpt-6.2-sol';
  let defaultEffort = 'high';
  let defaultServiceTier = 'default';
  let defaultProjectPath = '';
  const configPath = path.join(codexRoot, 'config.toml');
  if (fs.existsSync(configPath)) {
    try {
      const toml = fs.readFileSync(configPath, 'utf8');
      const mMatch = toml.match(/^\s*model\s*=\s*"([^"]+)"/m);
      const eMatch = toml.match(/^\s*model_reasoning_effort\s*=\s*"([^"]+)"/m);
      const sMatch = toml.match(/^\s*service_tier\s*=\s*"([^"]+)"/m);
      const pMatch = toml.match(/\[projects\.'([^']+)'\]/);
      if (mMatch) defaultModel = mMatch[1];
      if (eMatch) defaultEffort = eMatch[1];
      if (sMatch) defaultServiceTier = sMatch[1];
      if (pMatch) defaultProjectPath = pMatch[1];
    } catch {}
  }
  const rolloutFallback = { model: defaultModel, effort: defaultEffort, serviceTier: defaultServiceTier };

  // 2. Scan rollout JSONL files in ~/.codex/sessions and ~/.codex/archived_sessions
  const seenRolloutSessionIds = new Set();
  const gptFileMeta = scanStateCache.gpt.fileMeta;
  const walkJsonlDirs = dir => {
    if (!fs.existsSync(dir)) return;
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walkJsonlDirs(full);
        } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
          try {
            const memo = gptFileMeta.get(full);
            let stat;
            if (
              !force &&
              memo &&
              now >= memo.checkedAt &&
              now - memo.stat.mtimeMs > 12 * 3600 * 1000 &&
              now - memo.checkedAt < 45_000 &&
              fileCache.has(`codex_rollout:${full}`)
            ) {
              stat = memo.stat;
            } else {
              stat = fs.statSync(full);
              gptFileMeta.set(full, { stat, checkedAt: now });
            }
            const parsed = parseCodexRolloutJsonl(full, stat, rolloutFallback);
            if (parsed.sessionId) seenRolloutSessionIds.add(parsed.sessionId);
            const previous = sessionMap.get(parsed.sessionId);
            // A shorter archived copy can coexist with a live rollout for the same session.
            if (parsed.turns.length > (previous?.turns.length ?? 0) ||
                (previous && parsed.turns.length === previous.turns.length && parsed.lastTimestamp > previous.lastTimestamp)) {
              sessionMap.set(parsed.sessionId, parsed);
            }
          } catch {}
        }
      }
    } catch {}
  };
  walkJsonlDirs(path.join(codexRoot, 'sessions'));
  walkJsonlDirs(path.join(codexRoot, 'archived_sessions'));

  // 3. Check ~/.codex/state_5.sqlite (`threads` & `projects`)
  const accountPlanMap = new Map();
  try {
    const liveOnDisk = loadLiveQuota();
    const profileSources = [
      liveOnDisk?.gpt,
      ...Object.values(liveOnDisk?.gptProfiles || {})
    ].filter(Boolean);
    for (const p of profileSources) {
      if (!p.accountId) continue;
      const pid = p.planId || resolveGptPlanKey(p.planType, p.planDisplayName);
      if (pid) {
        accountPlanMap.set(p.accountId, { planId: pid, planType: p.planType || pid });
      }
    }
    const authOnDisk = loadCodexAuthInfo();
    if (authOnDisk?.accountId && !accountPlanMap.has(authOnDisk.accountId)) {
      const pid = resolveGptPlanKey(authOnDisk.planType);
      if (pid) accountPlanMap.set(authOnDisk.accountId, { planId: pid, planType: authOnDisk.planType || pid });
    }
  } catch {}
  const threadAccountMap = new Map();

  const stateDbPath = path.join(codexRoot, 'state_5.sqlite');
  if (fs.existsSync(stateDbPath)) {
    let db = null;
    try {
      db = new DatabaseSync(stateDbPath, { open: true, readOnly: true });
      if (!defaultProjectPath) {
        try {
          const projRow = db.prepare('SELECT path FROM projects LIMIT 1').get();
          if (projRow?.path) defaultProjectPath = projRow.path;
        } catch {}
      }
      const rows = db.prepare('SELECT * FROM threads').all();
      for (const r of rows) {
        if (!r.id) continue;
        const threadAcctId = r.creator_account_id || null;
        const acctMeta = threadAcctId ? accountPlanMap.get(threadAcctId) || null : null;
        if (threadAcctId || acctMeta) {
          threadAccountMap.set(r.id, {
            accountId: threadAcctId,
            planId: acctMeta?.planId || null,
            planType: acctMeta?.planType || null
          });
        }
        // If a rollout JSONL file exists on disk for this thread, treat it as authoritative:
        // a rollout with 0 token_count events (e.g. forked/aborted thread inheriting parent's tokens_used)
        // must NOT fall through to synthesize a duplicate turn from r.tokens_used.
        if (seenRolloutSessionIds.has(r.id)) {
          const existing = sessionMap.get(r.id);
          if (existing) {
            if (r.title || r.first_user_message) {
              existing.title = cleanUserPreview(r.title || r.first_user_message) || existing.title;
            }
            if (r.cwd && !existing.projectPath) {
              existing.projectPath = r.cwd;
              existing.projectLabel = formatWorkspaceLabel(r.cwd);
            }
          }
          continue;
        }
        if (r.rollout_path && fs.existsSync(r.rollout_path)) {
          seenRolloutSessionIds.add(r.id);
          if (!sessionMap.has(r.id)) {
            try {
              const stat = fs.statSync(r.rollout_path);
              const parsed = parseCodexRolloutJsonl(r.rollout_path, stat, rolloutFallback);
              if (parsed.turns.length > 0) {
                if (r.title || r.first_user_message) {
                  parsed.title = cleanUserPreview(r.title || r.first_user_message) || parsed.title;
                }
                if (r.cwd && !parsed.projectPath) {
                  parsed.projectPath = r.cwd;
                  parsed.projectLabel = formatWorkspaceLabel(r.cwd);
                }
                sessionMap.set(r.id, parsed);
              }
            } catch {}
          }
          continue;
        }
        const totalTok = Number(r.tokens_used || 0);
        if (Number.isSafeInteger(totalTok) && totalTok > 0 && !sessionMap.has(r.id)) {
          const tsIso = r.updated_at
            ? new Date(Number(r.updated_at) * 1000).toISOString()
            : new Date().toISOString();
          const firstIso = r.created_at
            ? new Date(Number(r.created_at) * 1000).toISOString()
            : tsIso;
          const mod = formatCodexModelWithEffort(
            r.model || defaultModel,
            r.reasoning_effort || defaultEffort
          );
          // Fallback split calibrated from real Codex rollout transcripts (~96% cached, ~3.5% fresh input, ~0.5% output)
          const cacheReadTokens = Math.round(totalTok * 0.96);
          const inputTokens = Math.min(totalTok - cacheReadTokens, Math.round(totalTok * 0.035));
          const outputTokens = totalTok - cacheReadTokens - inputTokens;
          const turnBase = {
            id: `${r.id}_state_1`,
            estimatedSplit: true,
            platform: 'gpt',
            surface: 'Codex Desktop',
            sessionId: r.id,
            timestamp: tsIso,
            model: mod,
            serviceTier: 'default',
            planType: acctMeta?.planType || null,
            planId: acctMeta?.planId || null,
            disableLongContext: true,
            inputTokens,
            cacheCreationTokens: 0,
            cacheReadTokens,
            outputTokens,
            thinkingTokens: 0,
            thinkingDurationMs: null,
            durationMs: null,
            tps: null,
            thinkingTps: null,
            toolCallsCount: 0
          };
          const cost = calculateTurnCost(turnBase);
          const cwd = r.cwd || defaultProjectPath;
          sessionMap.set(r.id, {
            sessionId: r.id,
            platform: 'gpt',
            surface: 'Codex Desktop',
            projectPath: cwd,
            projectLabel: formatWorkspaceLabel(cwd),
            title: cleanUserPreview(r.title || r.name || r.first_user_message) || `Codex ${r.id.slice(0, 8)}`,
            isSubagent: false,
            planType: acctMeta?.planType || null,
            planId: acctMeta?.planId || null,
            accountId: threadAcctId,
            firstTimestamp: firstIso,
            lastTimestamp: tsIso,
            turns: [{ ...turnBase, ...cost }]
          });
        }
      }
    } catch {} finally {
      try { db?.close(); } catch {}
    }
  }

  // 4. Scan ~/.codex/logs_2.sqlite for Codex Desktop / App-Server live turns not yet in sessionMap
  const logsDbPath = path.join(codexRoot, 'logs_2.sqlite');
  const logsWalPath = path.join(codexRoot, 'logs_2.sqlite-wal');
  if (fs.existsSync(logsDbPath)) {
    const statMain = fs.statSync(logsDbPath);
    const statWal = fs.existsSync(logsWalPath) ? fs.statSync(logsWalPath) : { mtimeMs: 0, size: 0 };
    const combinedMtime = Math.max(statMain.mtimeMs, statWal.mtimeMs);
    const combinedSize = statMain.size + statWal.size;
    const cacheKey = `codex_logs_db:${logsDbPath}`;
    const cached = fileCache.get(cacheKey);

    let logSessions = null;
    if (
      cached &&
      cached.mtimeMs === combinedMtime &&
      cached.size === combinedSize &&
      cached.pricingVersion === ENGINE_VERSION &&
      cached.codexParserVersion === CODEX_PARSER_VERSION
    ) {
      logSessions = cached.data;
    } else {
      let db = null;
      try {
        db = new DatabaseSync(logsDbPath, { open: true, readOnly: true });
        const statement = db
          .prepare(
            `SELECT id, ts, ts_nanos, target, thread_id, feedback_log_body
             FROM logs
             WHERE thread_id IS NOT NULL
               AND (
                 feedback_log_body LIKE '%post sampling token usage%'
                 OR target = 'feedback_tags'
                 OR target = 'codex_skills_extension::shadow_selection_experiment'
                 OR feedback_log_body LIKE '%ToolCall:%'
               )
             ORDER BY ts ASC, ts_nanos ASC, id ASC`
          );
        const rows = statement.iterate ? statement.iterate() : statement.all();

        const byThread = new Map();
        for (const r of rows) {
          const tid = r.thread_id;
          if (!tid) continue;
          if (!byThread.has(tid)) {
            byThread.set(tid, {
              threadId: tid,
              cwd: defaultProjectPath,
              model: defaultModel,
              effort: defaultEffort,
              serviceTier: defaultServiceTier,
              firstTsMs: null,
              lastTsMs: null,
              lastActivityTsMs: null,
              pendingTools: 0,
              isShadowExperiment: false,
              rawSamplingSteps: []
            });
          }
          const st = byThread.get(tid);
          const rowTsMs = Number(r.ts) * 1000 + Math.round(Number(r.ts_nanos || 0) / 1e6);
          if (!st.firstTsMs || rowTsMs < st.firstTsMs) st.firstTsMs = rowTsMs;
          if (!st.lastTsMs || rowTsMs > st.lastTsMs) st.lastTsMs = rowTsMs;

          const body = String(r.feedback_log_body || '');
          if (
            r.target === 'codex_skills_extension::shadow_selection_experiment' ||
            body.includes('shadow_selection_experiment')
          ) {
            st.isShadowExperiment = true;
          }
          const cwdMatch = body.match(/\bcwd=([^\s\x1b]+)/);
          if (cwdMatch && cwdMatch[1]) {
            st.cwd = cwdMatch[1].replace(/^["']|["']$/g, '');
          }
          const modMatch = body.match(/\bmodel=([a-zA-Z0-9._-]+)/);
          if (modMatch && modMatch[1]) {
            st.model = modMatch[1];
          }
          const effMatch = body.match(/reasoning_effort=([a-zA-Z0-9_-]+)/);
          if (effMatch && effMatch[1]) {
            st.effort = effMatch[1];
          }
          const tierMatch = body.match(/service_tier=([a-zA-Z0-9_-]+)/);
          if (tierMatch && tierMatch[1]) {
            st.serviceTier = tierMatch[1];
          }

          if (body.includes('ToolCall:')) {
            st.pendingTools += 1;
            st.lastActivityTsMs = rowTsMs;
          } else if (r.target === 'feedback_tags' && body.includes('stream_events_utils')) {
            st.lastActivityTsMs = rowTsMs;
          } else if (body.includes('post sampling token usage')) {
            const totMatch = body.match(/total_usage_tokens=(\d+)/);
            const turnIdMatch = body.match(/turn_id=([0-9a-f-]+)/i);
            const totalUsageTokens = totMatch ? Number(totMatch[1]) : 0;
            if (totalUsageTokens > 0) {
              st.rawSamplingSteps.push({
                id: r.id,
                turnId: turnIdMatch ? turnIdMatch[1] : `${tid}_${st.rawSamplingSteps.length + 1}`,
                tsMs: rowTsMs,
                startTsMs: st.lastActivityTsMs,
                totalUsageTokens,
                model: st.model,
                effort: st.effort,
                serviceTier: st.serviceTier,
                toolCallsCount: st.pendingTools
              });
              st.pendingTools = 0;
              st.lastActivityTsMs = rowTsMs;
            }
          }
        }

        logSessions = [];
        for (const st of byThread.values()) {
          if (st.isShadowExperiment || st.rawSamplingSteps.length === 0) continue;
          const turns = [];
          const turnIdSeqMap = new Map();
          let prevTotal = 0;
          for (let idx = 0; idx < st.rawSamplingSteps.length; idx++) {
            const step = st.rawSamplingSteps[idx];
            if (!turnIdSeqMap.has(step.turnId)) {
              turnIdSeqMap.set(step.turnId, turnIdSeqMap.size + 1);
            }
            const stepPromptSeq = turnIdSeqMap.get(step.turnId);
            const curTotal = step.totalUsageTokens;
            if (idx > 0 && curTotal === prevTotal) continue;
            const turnDelta = idx === 0 || curTotal < prevTotal ? curTotal : curTotal - prevTotal;
            prevTotal = curTotal;
            if (turnDelta <= 0) continue;

            // `total_usage_tokens` in logs_2 is cumulative session/context usage; count ONLY the step delta.
            const cacheReadTokens = Math.round(turnDelta * 0.80);
            const outCap = idx === 0 ? 1200 : 2500;
            const outRatio = idx === 0 ? 0.03 : 0.15;
            const outputTokens = Math.min(
              turnDelta - cacheReadTokens,
              Math.min(outCap, Math.max(1, Math.round(turnDelta * outRatio)))
            );
            const inputTokens = Math.max(0, turnDelta - cacheReadTokens - outputTokens);

            let durationMs = null;
            let tps = null;
            if (step.startTsMs && step.tsMs > step.startTsMs) {
              const rawDur = step.tsMs - step.startTsMs;
              if (rawDur >= 150 && rawDur <= 180_000 && outputTokens > 0) {
                const rawTps = outputTokens / (rawDur / 1000);
                if (rawTps > 0 && rawTps <= 500) {
                  durationMs = Math.round(rawDur);
                  tps = Number(rawTps.toFixed(1));
                }
              }
            }

            const modelLabelStr = formatCodexModelWithEffort(step.model, step.effort);
            const turnBase = {
              id: `${st.threadId}_step_${step.id}`,
              estimatedSplit: true,
              platform: 'gpt',
              surface: 'Codex Desktop',
              sessionId: st.threadId,
              promptSeq: stepPromptSeq,
              timestamp: new Date(step.tsMs).toISOString(),
              model: modelLabelStr,
              serviceTier: step.serviceTier || defaultServiceTier,
              inputTokens,
              cacheCreationTokens: 0,
              cacheReadTokens,
              outputTokens,
              thinkingTokens: 0,
              thinkingDurationMs: null,
              durationMs,
              tps,
              thinkingTps: null,
              toolCallsCount: step.toolCallsCount
            };
            const cost = calculateTurnCost(turnBase);
            turns.push({ ...turnBase, ...cost });
          }

          const projLabel = formatWorkspaceLabel(st.cwd);
          logSessions.push({
            sessionId: st.threadId,
            platform: 'gpt',
            surface: 'Codex Desktop',
            projectPath: st.cwd,
            projectLabel: projLabel,
            title: `Codex · ${projLabel.split('/').pop() || st.threadId.slice(0, 8)} (${st.threadId.slice(-6)})`,
            isSubagent: false,
            firstTimestamp: new Date(st.firstTsMs || Date.now()).toISOString(),
            lastTimestamp: new Date(st.lastTsMs || Date.now()).toISOString(),
            turns
          });
        }

        setFileCacheEntry(cacheKey, {
          mtimeMs: combinedMtime,
          size: combinedSize,
          pricingVersion: ENGINE_VERSION,
          codexParserVersion: CODEX_PARSER_VERSION,
          data: logSessions
        });
      } catch {
        logSessions = [];
      } finally {
        try { db?.close(); } catch {}
      }
    }

    if (Array.isArray(logSessions)) {
      for (const ls of logSessions) {
        if (!sessionMap.has(ls.sessionId)) {
          const acctMeta = threadAccountMap.get(ls.sessionId);
          if (acctMeta?.planId && !ls.planId) {
            const enrichedTurns = (ls.turns || []).map(t => {
              const updated = {
                ...t,
                planId: t.planId || acctMeta.planId,
                planType: t.planType || acctMeta.planType
              };
              return { ...updated, ...calculateTurnCost(updated) };
            });
            sessionMap.set(ls.sessionId, {
              ...ls,
              planId: acctMeta.planId,
              planType: acctMeta.planType,
              accountId: acctMeta.accountId || null,
              turns: enrichedTurns
            });
          } else {
            sessionMap.set(ls.sessionId, ls);
          }
        }
      }
    }
  }

  const finalSessions = Array.from(sessionMap.values());
  scanStateCache.gpt.sessions = finalSessions;
  scanStateCache.gpt.scannedAt = Date.now();
  return finalSessions;
}

// 2.8 OMP CLI (`~/.omp/agent/sessions/**/*.jsonl` & `~/.omp/agent/agent.db`)
// Routes openai-codex turns into `gpt` (shared OpenAI subscription) and google-ai-ultra turns into
// `antigravity` with `isGeminiExtraSub: true` (isolated from Antigravity 5H/7D official quota pools).
function getOmpRoot() {
  const custom = process.env.OMP_HOME;
  if (custom && String(custom).trim()) return path.resolve(String(custom).trim());
  return path.join(HOME, '.omp');
}

function classifyOmpProvider(rawProvider = '', rawModel = '') {
  const p = String(rawProvider || '').trim().toLowerCase();
  const m = String(rawModel || '').trim().toLowerCase();

  if (
    p.includes('openai') ||
    p.includes('codex') ||
    p.includes('chatgpt') ||
    (!p && (m.startsWith('gpt') || m.startsWith('o3') || m.startsWith('o4') || m.includes('codex')))
  ) {
    return {
      platform: 'gpt',
      isGeminiExtraSub: false,
      billingSource: 'subscription',
      codexClient: 'omp'
    };
  }

  if (
    p.includes('google') ||
    p.includes('gemini') ||
    p.includes('vertex') ||
    (!p && m.includes('gemini'))
  ) {
    return {
      platform: 'antigravity',
      isGeminiExtraSub: true,
      billingSource: 'gemini-extra-sub',
      codexClient: null
    };
  }

  if (
    p.includes('anthropic') ||
    p.includes('claude') ||
    (!p && m.includes('claude'))
  ) {
    return {
      platform: 'claude',
      isGeminiExtraSub: false,
      billingSource: 'subscription',
      codexClient: null
    };
  }

  return null;
}

function loadOmpAccountMeta(ompRoot) {
  const meta = {
    openai: null,
    google: null
  };
  const dbPath = path.join(ompRoot, 'agent', 'agent.db');
  if (!fs.existsSync(dbPath)) return meta;

  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare("SELECT key, value FROM cache WHERE key LIKE 'usage_cache:report:%'")
      .all();
    for (const r of rows) {
      if (!r?.value) continue;
      let parsed = null;
      try {
        parsed = JSON.parse(r.value);
      } catch {
        continue;
      }
      const report = parsed?.value;
      if (!report || typeof report !== 'object') continue;
      const prov = String(report.provider || '').toLowerCase();
      if (prov.includes('openai') || prov.includes('codex')) {
        const fetchedAtMs = Number(report.fetchedAt || 0);
        const fetchedIso = fetchedAtMs > 0 ? new Date(fetchedAtMs).toISOString() : null;
        const planType = report.metadata?.planType ? String(report.metadata.planType).toLowerCase() : null;
        const planId = planType ? (resolveGptPlanKey(planType) || planType) : null;
        const accountId = report.metadata?.accountId || null;
        const email = report.metadata?.email || null;

        let fiveHour = null;
        let sevenDay = null;
        const limits = Array.isArray(report.limits) ? report.limits : [];
        for (const lim of limits) {
          const durMs = Number(lim?.window?.durationMs || 0);
          const resetsAtMs = Number(lim?.window?.resetsAt || 0);
          const amt = lim?.amount || {};
          let usedPct = null;
          if (typeof amt.used === 'number' && amt.unit === 'percent') {
            usedPct = amt.used;
          } else if (typeof amt.usedFraction === 'number') {
            usedPct = Number((amt.usedFraction * 100).toFixed(2));
          }
          if (usedPct === null || !Number.isFinite(usedPct)) continue;
          const winObj = {
            used_percent: usedPct,
            window_minutes: durMs > 0 ? Math.round(durMs / 60_000) : 0,
            resets_at: resetsAtMs > 0 ? Math.floor(resetsAtMs / 1000) : null,
            _ts: fetchedIso || ''
          };
          if (durMs >= GPT_WEEKLY_WINDOW_THRESHOLD_SEC * 1000) {
            if (!sevenDay) sevenDay = winObj;
          } else if (durMs > 0) {
            if (!fiveHour) fiveHour = winObj;
          }
        }

        const candidate = {
          planType,
          planId,
          accountId,
          email,
          fetchedAtMs,
          latestRateLimits: (fiveHour || sevenDay)
            ? {
                timestamp: fetchedIso || '',
                planType,
                planId,
                fiveHour,
                sevenDay,
                hasFiveHourWindow: Boolean(fiveHour)
              }
            : null
        };
        if (!meta.openai || candidate.fetchedAtMs >= (meta.openai.fetchedAtMs || 0)) {
          meta.openai = candidate;
        }
      }
    }
  } catch {
    // Ignore locked/missing/incompatible agent.db gracefully
  } finally {
    try { db?.close(); } catch {}
  }
  return meta;
}

function parseOmpSessionJsonl(filePath, stat, ompMeta = null) {
  const cacheKey = `omp:${filePath}`;
  const metaSig = ompMeta?.openai ? `${ompMeta.openai.planId || ''}:${ompMeta.openai.fetchedAtMs || 0}` : '';
  const cached = fileCache.get(cacheKey);
  if (
    cached &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.size === stat.size &&
    cached.pricingVersion === ENGINE_VERSION &&
    cached.ompParserVersion === OMP_PARSER_VERSION &&
    (cached.dbSig || '') === metaSig
  ) {
    return cached.data;
  }

  let content;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch {
    return [];
  }

  const lines = content.split(/\r?\n/);
  let rawSessionId = path.basename(filePath, '.jsonl');
  let cwd = '';
  let title = '';
  let sessionFirstTs = '';
  const seenTurnIds = new Set();
  const turnsByPlatform = {
    claude: [],
    antigravity: [],
    gpt: []
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    if (obj.type === 'session') {
      if (obj.id) rawSessionId = String(obj.id);
      if (obj.cwd) cwd = String(obj.cwd);
      if (obj.timestamp) sessionFirstTs = String(obj.timestamp);
      continue;
    }

    if (obj.type === 'title' || obj.type === 'title_change') {
      if (obj.title && typeof obj.title === 'string') {
        title = obj.title.trim();
      }
      continue;
    }

    let provider = '';
    let model = '';
    let usage = null;
    let stopReason = '';
    let timestamp = obj.timestamp || '';
    let durationMs = null;
    let toolCallsCount = 0;
    let turnId = obj.id ? String(obj.id) : `${i}`;

    if (obj.type === 'message' && obj.message && obj.message.role === 'assistant' && obj.message.usage) {
      const msg = obj.message;
      provider = msg.provider || '';
      model = msg.model || '';
      usage = msg.usage;
      stopReason = msg.stopReason || '';
      if (!timestamp && msg.timestamp) {
        timestamp = typeof msg.timestamp === 'number' ? new Date(msg.timestamp).toISOString() : String(msg.timestamp);
      }
      if (Array.isArray(msg.content)) {
        for (const blk of msg.content) {
          if (blk && (blk.type === 'toolCall' || blk.type === 'tool_use')) toolCallsCount += 1;
        }
      }
    } else if (obj.type === 'model_usage' && obj.usage) {
      provider = obj.provider || '';
      model = obj.model || '';
      usage = obj.usage;
      stopReason = obj.stopReason || '';
      if (typeof obj.duration === 'number' && obj.duration > 0) {
        durationMs = obj.duration;
      }
    } else {
      continue;
    }

    if (!usage || typeof usage !== 'object') continue;
    const inputTokens = Math.max(0, Number(usage.input || 0));
    const cacheReadTokens = Math.max(0, Number(usage.cacheRead || 0));
    const cacheCreationTokens = Math.max(0, Number(usage.cacheWrite || 0));
    const outputTokens = Math.max(0, Number(usage.output || 0));
    const thinkingTokens = Math.max(0, Number(usage.reasoningTokens || 0));

    if (inputTokens + cacheReadTokens + cacheCreationTokens + outputTokens <= 0) continue;
    if (stopReason === 'aborted' && outputTokens <= 0 && inputTokens <= 0) continue;

    const dedupeKey = `${obj.type}:${turnId}`;
    if (seenTurnIds.has(dedupeKey)) continue;
    seenTurnIds.add(dedupeKey);

    const route = classifyOmpProvider(provider, model);
    if (!route) continue;

    if (!timestamp) {
      timestamp = sessionFirstTs || new Date(stat.mtimeMs).toISOString();
    }

    const planType = route.platform === 'gpt' ? (ompMeta?.openai?.planType || null) : null;
    const planId = route.platform === 'gpt' ? (ompMeta?.openai?.planId || null) : null;

    let tps = null;
    if (durationMs && durationMs >= 300 && outputTokens >= 15) {
      const calcTps = outputTokens / (durationMs / 1000);
      if (Number.isFinite(calcTps) && calcTps > 0 && calcTps < 2000) {
        tps = Number(calcTps.toFixed(1));
      }
    }

    const turnBase = {
      id: `omp:${rawSessionId}:${turnId}`,
      platform: route.platform,
      surface: 'OMP CLI',
      sessionId: `omp:${rawSessionId}:${route.platform}`,
      timestamp,
      model: model || provider || 'unknown',
      provider: provider || null,
      inputTokens,
      cacheCreationTokens,
      cacheReadTokens,
      outputTokens,
      thinkingTokens,
      toolCallsCount,
      durationMs,
      tps,
      isExternalApi: false,
      isGeminiExtraSub: route.isGeminiExtraSub,
      billingSource: route.billingSource,
      ...(route.platform === 'gpt' ? { planType, planId } : {})
    };

    const cost = calculateTurnCost(turnBase);
    turnsByPlatform[route.platform].push({
      ...turnBase,
      ...cost
    });
  }

  const sessions = [];
  const projLabel = formatWorkspaceLabel(cwd);
  const fallbackTitle = title || `OMP: ${projLabel}`;

  for (const plat of ['claude', 'antigravity', 'gpt']) {
    const platTurns = turnsByPlatform[plat];
    if (platTurns.length === 0) continue;
    platTurns.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
    const firstTs = platTurns[0].timestamp || sessionFirstTs || new Date(stat.mtimeMs).toISOString();
    const lastTs = platTurns[platTurns.length - 1].timestamp || firstTs;

    const sessObj = {
      sessionId: `omp:${rawSessionId}:${plat}`,
      platform: plat,
      surface: 'OMP CLI',
      projectPath: cwd,
      projectLabel: projLabel,
      title: fallbackTitle,
      firstTimestamp: firstTs,
      lastTimestamp: lastTs,
      turns: platTurns
    };

    if (plat === 'antigravity') {
      sessObj.isGeminiExtraSub = true;
      sessObj.billingSource = 'gemini-extra-sub';
    } else if (plat === 'gpt') {
      sessObj.codexClient = 'omp';
      sessObj.planType = ompMeta?.openai?.planType || null;
      sessObj.planId = ompMeta?.openai?.planId || null;
    }

    sessions.push(sessObj);
  }

  setFileCacheEntry(cacheKey, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    pricingVersion: ENGINE_VERSION,
    ompParserVersion: OMP_PARSER_VERSION,
    dbSig: metaSig,
    data: sessions
  });
  return sessions;
}

export function scanAllOmpSessions({ force = false, maxAgeMs = 6000 } = {}) {
  const ompRoot = getOmpRoot();
  const now = Date.now();
  if (
    !force &&
    scanStateCache.omp.sessions &&
    scanStateCache.omp.root === ompRoot &&
    now >= scanStateCache.omp.scannedAt &&
    now - scanStateCache.omp.scannedAt < maxAgeMs
  ) {
    return scanStateCache.omp.sessions;
  }

  const grouped = { claude: [], antigravity: [], gpt: [] };
  const sessionsRoot = path.join(ompRoot, 'agent', 'sessions');
  if (!fs.existsSync(sessionsRoot)) {
    scanStateCache.omp = { scannedAt: now, root: ompRoot, sessions: grouped, fileMeta: new Map() };
    return grouped;
  }

  const ompMeta = loadOmpAccountMeta(ompRoot);
  const stack = [sessionsRoot];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const fullPath = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        stack.push(fullPath);
      } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
        let stat;
        try {
          stat = fs.statSync(fullPath);
        } catch {
          continue;
        }
        const parsedList = parseOmpSessionJsonl(fullPath, stat, ompMeta);
        for (const sess of parsedList) {
          if (grouped[sess.platform]) grouped[sess.platform].push(sess);
        }
      }
    }
  }

  // Attach OMP's cached openai-codex rate limits to the latest OMP GPT session so Codex fallback quota stays fresh
  if (grouped.gpt.length > 0 && ompMeta?.openai?.latestRateLimits) {
    grouped.gpt.sort((a, b) => (b.lastTimestamp || '').localeCompare(a.lastTimestamp || ''));
    grouped.gpt[0] = {
      ...grouped.gpt[0],
      latestRateLimits: ompMeta.openai.latestRateLimits
    };
  }

  scanStateCache.omp = { scannedAt: Date.now(), root: ompRoot, sessions: grouped, fileMeta: new Map() };
  return grouped;
}

// 3. Official Local Quota Discovery: Claude Desktop `plan-usage-history.json` + `.claude.json`
function loadClaudeOfficialPlanUsage() {
  let accountInfo = null;
  const claudeJsonPath = path.join(HOME, '.claude.json');
  if (fs.existsSync(claudeJsonPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8'));
      if (raw.oauthAccount) {
        accountInfo = {
          email: raw.oauthAccount.emailAddress || null,
          orgUuid: raw.oauthAccount.organizationUuid || null,
          organizationType: raw.oauthAccount.organizationType || null, // e.g. 'claude_pro'
          rateLimitTier: raw.oauthAccount.organizationRateLimitTier || null,
          subscriptionCreatedAt: raw.oauthAccount.subscriptionCreatedAt || null
        };
      }
    } catch {}
  }

  // Locate plan-usage-history.json across standard Roaming and Windows MSIX Packages
  const candidatePaths = [
    path.join(HOME, 'AppData', 'Roaming', 'Claude', 'plan-usage-history.json')
  ];
  const packagesDir = path.join(HOME, 'AppData', 'Local', 'Packages');
  if (fs.existsSync(packagesDir)) {
    try {
      for (const d of fs.readdirSync(packagesDir)) {
        if (/^Claude_/i.test(d)) {
          candidatePaths.unshift(
            path.join(packagesDir, d, 'LocalCache', 'Roaming', 'Claude', 'plan-usage-history.json')
          );
        }
      }
    } catch {}
  }

  for (const p of candidatePaths) {
    if (!fs.existsSync(p)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (Array.isArray(parsed.samples) && parsed.samples.length > 0) {
        const validSamples = parsed.samples.filter(
          s =>
            s &&
            typeof s.t === 'number' &&
            s.u &&
            (typeof s.u.fh === 'number' || typeof s.u.sd === 'number') &&
            (!accountInfo?.orgUuid || !s.org || s.org === accountInfo.orgUuid)
        );
        if (validSamples.length > 0) {
          return {
            sourcePath: p,
            accountInfo,
            samples: validSamples
          };
        }
      }
    } catch {}
  }

  return { sourcePath: null, accountInfo, samples: [] };
}

function isProcessAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

// 3.5 Official Live Quota Discovery: Claude Code OAuth API (`https://api.anthropic.com/api/oauth/usage`)
async function fetchClaudeOfficialOAuthQuota({ force = false } = {}) {
  const now = Date.now();
  const cached5hResetMs = parseResetTimestampMs(cachedClaudeOAuthQuota.payload?.fiveHour?.resetsAt);
  const cached7dResetMs = parseResetTimestampMs(cachedClaudeOAuthQuota.payload?.sevenDay?.resetsAt);
  const hasExpiredWindow =
    (!Number.isNaN(cached5hResetMs) && now >= cached5hResetMs) ||
    (!Number.isNaN(cached7dResetMs) && now >= cached7dResetMs);

  if (!force && !hasExpiredWindow && now - cachedClaudeOAuthQuota.checkedAt < 45_000) {
    if (cachedClaudeOAuthQuota.payload || now - cachedClaudeOAuthQuota.checkedAt < 30_000) {
      return cachedClaudeOAuthQuota.payload;
    }
  }
  const credPath = path.join(HOME, '.claude', '.credentials.json');
  if (!fs.existsSync(credPath)) {
    quotaSyncDiagnostics.claude = {
      status: 'missing',
      source: null,
      syncedAt: quotaSyncDiagnostics.claude.syncedAt,
      reason: '未找到 ~/.claude/.credentials.json，无法直连 Claude 官方 OAuth'
    };
    return null;
  }

  try {
    const raw = JSON.parse(fs.readFileSync(credPath, 'utf8'));
    const oauth = raw?.claudeAiOauth;
    const accessToken = oauth?.accessToken;
    if (!accessToken) {
      quotaSyncDiagnostics.claude = {
        status: 'missing',
        source: null,
        syncedAt: quotaSyncDiagnostics.claude.syncedAt,
        reason: 'Claude OAuth 凭证缺少 accessToken'
      };
      return null;
    }
    if (oauth.expiresAt && Number(oauth.expiresAt) < now - 60_000) {
      const expIso = new Date(Number(oauth.expiresAt)).toISOString();
      quotaSyncDiagnostics.claude = {
        status: 'auth_expired',
        source: 'claude_oauth_api',
        syncedAt: quotaSyncDiagnostics.claude.syncedAt,
        reason: `Claude OAuth 凭证已于 ${expIso.slice(0, 16).replace('T', ' ')} UTC 过期，运行一次 Claude Code 后会自动恢复直连`
      };
      return null;
    }

    cachedClaudeOAuthQuota.checkedAt = now;
    const res = await fetch('https://api.anthropic.com/api/oauth/usage', {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'anthropic-beta': 'oauth-2025-04-20',
        Accept: 'application/json'
      },
      signal: AbortSignal.timeout(force ? 4000 : 2200)
    }).catch(() => null);

    if (!res?.ok) {
      quotaSyncDiagnostics.claude = {
        status: res?.status === 401 ? 'auth_expired' : 'offline',
        source: 'claude_oauth_api',
        syncedAt: quotaSyncDiagnostics.claude.syncedAt,
        reason: res ? `Claude OAuth API 返回 HTTP ${res.status}` : 'Claude OAuth API 网络超时或不可达'
      };
      return cachedClaudeOAuthQuota.payload;
    }
    const data = await res.json().catch(() => null);
    if (!data || (!data.five_hour && !data.seven_day)) return cachedClaudeOAuthQuota.payload;

    const fh = data.five_hour;
    const sd = data.seven_day;
    const bd = data.seven_day_breakdown;
    const syncedIso = new Date(now).toISOString();

    const payload = {
      source: 'claude_oauth_api',
      syncedAt: syncedIso,
      fiveHour: fh
        ? {
            usedPercentage: typeof fh.utilization === 'number' ? Number(fh.utilization) : null,
            resetsAt: fh.resets_at || null,
            asOf: syncedIso
          }
        : null,
      sevenDay: sd
        ? {
            usedPercentage: typeof sd.utilization === 'number' ? Number(sd.utilization) : null,
            resetsAt: sd.resets_at || null,
            windowStartedAt: bd?.window_started_at || null,
            asOf: bd?.as_of || syncedIso
          }
        : null,
      subscriptionType: oauth.subscriptionType || null,
      rateLimitTier: oauth.rateLimitTier || null
    };

    cachedClaudeOAuthQuota.payload = payload;
    quotaSyncDiagnostics.claude = {
      status: 'live',
      source: 'claude_oauth_api',
      syncedAt: syncedIso,
      reason: '已实时读取 Claude 官方 OAuth 5H / 7D 重置时间'
    };
    saveLiveQuota('claude', payload);
    return payload;
  } catch (err) {
    quotaSyncDiagnostics.claude = {
      status: 'offline',
      source: 'claude_oauth_api',
      syncedAt: quotaSyncDiagnostics.claude.syncedAt,
      reason: err?.message || '读取 Claude 官方 OAuth 失败'
    };
    return cachedClaudeOAuthQuota.payload;
  }
}

// 3.6 Official Live Quota Discovery: OpenAI Codex / ChatGPT API (`https://chatgpt.com/backend-api/wham/usage`)
async function fetchCodexOfficialQuota({ force = false } = {}) {
  const now = Date.now();
  const cached5hResetMs = parseResetTimestampMs(cachedCodexOfficialQuota.payload?.fiveHour?.resetsAt);
  const cached7dResetMs = parseResetTimestampMs(cachedCodexOfficialQuota.payload?.sevenDay?.resetsAt);
  const hasExpiredWindow =
    (!Number.isNaN(cached5hResetMs) && now >= cached5hResetMs) ||
    (!Number.isNaN(cached7dResetMs) && now >= cached7dResetMs);

  if (!force && codexQuotaInFlight) {
    return codexQuotaInFlight;
  }

  if (!force && !hasExpiredWindow && now - cachedCodexOfficialQuota.checkedAt < 25_000) {
    return cachedCodexOfficialQuota.payload;
  }

  const job = (async () => {
    const authPath = path.join(HOME, '.codex', 'auth.json');
    if (!fs.existsSync(authPath)) {
      quotaSyncDiagnostics.gpt = {
        status: 'missing',
        source: null,
        syncedAt: quotaSyncDiagnostics.gpt.syncedAt,
        reason: '未找到 ~/.codex/auth.json'
      };
      return null;
    }

    try {
      const raw = JSON.parse(fs.readFileSync(authPath, 'utf8'));
      const accessToken = raw?.tokens?.access_token;
      if (!accessToken) {
        quotaSyncDiagnostics.gpt = {
          status: 'missing',
          source: null,
          syncedAt: quotaSyncDiagnostics.gpt.syncedAt,
          reason: 'Codex auth.json 缺少 access_token'
        };
        return null;
      }

      const authInfo = loadCodexAuthInfo();
      const accountId = raw?.tokens?.account_id || raw?.account_id || authInfo?.accountId || null;
      const headers = {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
        'User-Agent': 'codex-cli'
      };
      if (accountId) {
        headers['ChatGPT-Account-Id'] = accountId;
      }

      // Kick off accounts/check metadata lookup in parallel (non-blocking) if cache is stale or force=true
      const hasFreshMeta =
        !force &&
        cachedCodexAccountMeta.meta &&
        cachedCodexAccountMeta.accountId === accountId &&
        now - cachedCodexAccountMeta.checkedAt < 10 * 60_000;

      const metaPromise = hasFreshMeta
        ? Promise.resolve(cachedCodexAccountMeta.meta)
        : fetch('https://chatgpt.com/backend-api/accounts/check/v4-2023-04-27', {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              Accept: 'application/json',
              'User-Agent': 'codex-cli'
            },
            signal: AbortSignal.timeout(5000)
          })
            .then(r => (r?.ok ? r.json().catch(() => null) : null))
            .then(metaData => {
              const acctEntry =
                (accountId && metaData?.accounts?.[accountId]) ||
                Object.values(metaData?.accounts || {}).find(
                  a => a?.account?.account_id === accountId
                ) ||
                null;
              if (acctEntry?.account) {
                const parsedMeta = {
                  planDisplayName: acctEntry.account.plan_display_name || null,
                  workspaceName: acctEntry.account.name || null,
                  structure: acctEntry.account.structure || null,
                  billingPeriod: acctEntry.entitlement?.billing_period || null,
                  subscriptionPlan: acctEntry.entitlement?.subscription_plan || null
                };
                cachedCodexAccountMeta = {
                  accountId,
                  checkedAt: Date.now(),
                  meta: parsedMeta
                };
                return parsedMeta;
              }
              return null;
            })
            .catch(() => null);

      cachedCodexOfficialQuota.checkedAt = now;
      // Use generous timeout (8.5s normal / 10s force); caller's raceWithBudget already prevents UI stalls
      const res = await fetch('https://chatgpt.com/backend-api/wham/usage', {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(force ? 10000 : 8500)
      }).catch(() => null);

      if (!res?.ok) {
        // Retry in ~10s on transient timeout/network error instead of locking out for 25s
        if (!force) cachedCodexOfficialQuota.checkedAt = now - 15_000;
        quotaSyncDiagnostics.gpt = {
          status: res?.status === 401 ? 'auth_expired' : 'offline',
          source: 'codex_wham_api',
          syncedAt: quotaSyncDiagnostics.gpt.syncedAt,
          reason: res ? `Codex WHAM API 返回 HTTP ${res.status}` : 'Codex WHAM API 网络超时或不可达'
        };
        return hasExpiredWindow ? null : cachedCodexOfficialQuota.payload;
      }
      const data = await res.json().catch(() => null);
      if (!data || !data.rate_limit) {
        if (!force) cachedCodexOfficialQuota.checkedAt = now - 15_000;
        return hasExpiredWindow ? null : cachedCodexOfficialQuota.payload;
      }

      const rl = data.rate_limit;
      const syncedIso = new Date().toISOString();
      const effectiveAccountId = data.account_id || accountId || null;

      // Wait briefly (max 800ms) for parallel accounts/check; fall back to cached/disk metadata so WHAM save is never blocked
      const metadata = await raceWithBudget(metaPromise, 800);
      const resolvedMeta = effectiveAccountId && accountId === effectiveAccountId
        ? metadata || (cachedCodexAccountMeta.accountId === effectiveAccountId ? cachedCodexAccountMeta.meta : null)
        : null;

      const toWindowObj = (win, fallbackSeconds) => {
        if (!win || typeof win.used_percent !== 'number') return null;
        let resetsAt = null;
        if (win.reset_at) {
          const resetMs = parseResetTimestampMs(win.reset_at);
          if (!Number.isNaN(resetMs)) resetsAt = new Date(resetMs).toISOString();
        } else if (typeof win.reset_after_seconds === 'number') {
          resetsAt = new Date(Date.now() + win.reset_after_seconds * 1000).toISOString();
        }
        return {
          usedPercentage: Number(win.used_percent),
          windowSeconds: Number(win.limit_window_seconds || fallbackSeconds),
          resetsAt,
          asOf: syncedIso
        };
      };

      const classified = classifyCodexRateLimitWindows(rl.primary_window, rl.secondary_window, false);
      const fiveHourObj = toWindowObj(classified.fiveHour, 18000);
      const sevenDayObj = toWindowObj(classified.sevenDay, 604800);
      const rawPlanType = data.plan_type ? String(data.plan_type).toLowerCase() : authInfo?.planType || null;
      const prevDiskGpt = loadLiveQuota()?.gpt || null;
      const samePrevAcct = effectiveAccountId && prevDiskGpt?.accountId === effectiveAccountId &&
        (!rawPlanType || prevDiskGpt.planType === rawPlanType);
      const planDisplayName =
        resolvedMeta?.planDisplayName || (samePrevAcct ? prevDiskGpt.planDisplayName : null) || null;
      const workspaceName =
        resolvedMeta?.workspaceName || (samePrevAcct ? prevDiskGpt.workspaceName : null) || null;
      const billingPeriod =
        resolvedMeta?.billingPeriod || (samePrevAcct ? prevDiskGpt.billingPeriod : null) || null;
      const planId = resolveGptObservedPlanKey(rawPlanType, planDisplayName) || rawPlanType || 'plus';
      const email = data.email || authInfo?.email || null;
      const profileKey = effectiveAccountId
        ? `${effectiveAccountId}:${planId}`
        : `${email || 'local'}:${planId}`;

      const payload = {
        source: 'codex_wham_api',
        syncedAt: syncedIso,
        email,
        accountId: effectiveAccountId,
        workspaceName,
        planType: rawPlanType,
        planId,
        planDisplayName,
        billingPeriod,
        profileKey,
        hasFiveHourWindow: Boolean(fiveHourObj),
        allowed: rl.allowed ?? null,
        limitReached: rl.limit_reached ?? null,
        fiveHour: fiveHourObj,
        sevenDay: sevenDayObj
      };

      cachedCodexOfficialQuota.payload = payload;
      cachedCodexOfficialQuota.checkedAt = Date.now();
      quotaSyncDiagnostics.gpt = {
        status: 'live',
        source: 'codex_wham_api',
        syncedAt: syncedIso,
        reason: fiveHourObj
          ? '已实时读取 Codex 官方 5H / 7D 重置时间'
          : '已实时读取 Codex 官方 7D 重置时间（当前套餐无 5H 限制）'
      };
      saveLiveQuota('gpt', payload);
      return payload;
    } catch (err) {
      if (!force) cachedCodexOfficialQuota.checkedAt = now - 15_000;
      quotaSyncDiagnostics.gpt = {
        status: 'offline',
        source: 'codex_wham_api',
        syncedAt: quotaSyncDiagnostics.gpt.syncedAt,
        reason: err?.message || '读取 Codex 官方配额失败'
      };
      return hasExpiredWindow ? null : cachedCodexOfficialQuota.payload;
    }
  })();

  codexQuotaInFlight = job;
  try {
    return await job;
  } finally {
    if (codexQuotaInFlight === job) {
      codexQuotaInFlight = null;
    }
  }
}

// Fast local discovery for Antigravity language_server daemon:
// Primary: `~/.gemini/antigravity/daemon/hub_<httpPort>.json` (< 2ms, zero child processes)
// Secondary: scan live `hub_*.json` by mtime + PID liveness
// Fallback (legacy builds): async PowerShell process lookup
async function discoverAntigravityDaemon({ forceRefresh = false } = {}) {
  const now = Date.now();
  if (
    !forceRefresh &&
    cachedLsAuth.httpPort &&
    cachedLsAuth.csrfToken &&
    (!cachedLsAuth.pid || isProcessAlive(cachedLsAuth.pid))
  ) {
    return cachedLsAuth;
  }

  let logPid = null;
  let logPort = null;
  const lsLog = path.join(HOME, 'AppData', 'Roaming', 'Antigravity', 'logs', 'language_server.log');
  try {
    const st = fs.statSync(lsLog);
    if (st.mtimeMs === cachedLsLogMeta.mtimeMs && st.size === cachedLsLogMeta.size && cachedLsLogMeta.httpPort) {
      logPid = cachedLsLogMeta.pid;
      logPort = cachedLsLogMeta.httpPort;
    } else {
      const logContent = fs.readFileSync(lsLog, 'utf8');
      logPid = [...logContent.matchAll(/Starting language server process with pid (\d+)/g)].at(-1)?.[1] || null;
      logPort = [...logContent.matchAll(/listening on random port at (\d+) for HTTP\b/g)].at(-1)?.[1] || null;
      cachedLsLogMeta = { mtimeMs: st.mtimeMs, size: st.size, pid: logPid, httpPort: logPort };
    }
  } catch {}

  const daemonDirs = [
    path.join(HOME, '.gemini', 'antigravity', 'daemon'),
    path.join(HOME, '.gemini', 'antigravity-ide', 'daemon'),
    path.join(HOME, '.gemini', 'antigravity-cli', 'daemon')
  ];

  // 1. Direct hit by port from language_server.log
  if (logPort) {
    for (const dDir of daemonDirs) {
      const exactPath = path.join(dDir, `hub_${logPort}.json`);
      try {
        if (fs.existsSync(exactPath)) {
          const hub = JSON.parse(fs.readFileSync(exactPath, 'utf8'));
          if (hub?.httpPort && hub?.csrfToken && (!hub.pid || isProcessAlive(hub.pid))) {
            cachedLsAuth = {
              pid: String(hub.pid || logPid || ''),
              httpPort: String(hub.httpPort),
              csrfToken: hub.csrfToken,
              lsVersion: hub.lsVersion || null,
              checkedAt: now
            };
            return cachedLsAuth;
          }
        }
      } catch {}
    }
  }

  // 2. Scan daemon hub_*.json sorted by mtime desc and pick the newest alive daemon
  const candidates = [];
  for (const dDir of daemonDirs) {
    try {
      if (!fs.existsSync(dDir)) continue;
      for (const name of fs.readdirSync(dDir)) {
        if (!/^hub_\d+\.json$/i.test(name)) continue;
        const full = path.join(dDir, name);
        try {
          const st = fs.statSync(full);
          candidates.push({ full, mtimeMs: st.mtimeMs });
        } catch {}
      }
    } catch {}
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  for (const cand of candidates.slice(0, 12)) {
    try {
      const hub = JSON.parse(fs.readFileSync(cand.full, 'utf8'));
      if (hub?.httpPort && hub?.csrfToken && (!hub.pid || isProcessAlive(hub.pid))) {
        cachedLsAuth = {
          pid: String(hub.pid || ''),
          httpPort: String(hub.httpPort),
          csrfToken: hub.csrfToken,
          lsVersion: hub.lsVersion || null,
          checkedAt: now
        };
        return cachedLsAuth;
      }
    } catch {}
  }

  // 3. Legacy fallback (older Antigravity builds passing --csrf_token on argv): non-blocking async execFile
  if (logPort && (forceRefresh || now - cachedLsAuth.checkedAt > 30_000)) {
    cachedLsAuth.checkedAt = now;
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          "Get-CimInstance Win32_Process -Filter \"Name = 'language_server.exe'\" | Select-Object ProcessId, CommandLine | ConvertTo-Json"
        ],
        { encoding: 'utf8', timeout: 3000, windowsHide: true }
      );
      const proc = JSON.parse(stdout);
      const list = Array.isArray(proc) ? proc : proc ? [proc] : [];
      const matched = list.find(p => String(p.ProcessId) === String(logPid)) || list[0];
      const csrf = matched?.CommandLine?.match(/--csrf_token[=\s]+([^\s"]+)/)?.[1] || null;
      if (csrf) {
        cachedLsAuth = {
          pid: String(matched?.ProcessId || logPid || ''),
          httpPort: String(logPort),
          csrfToken: csrf,
          lsVersion: null,
          checkedAt: now
        };
        return cachedLsAuth;
      }
    } catch {}
  }

  return null;
}

// 4. Official Local Quota Discovery: Antigravity `language_server.exe` RPC (`GetUserStatus` + `RetrieveUserQuotaSummary`)
export async function fetchAntigravityOfficialQuota({ force = false } = {}) {
  const now = Date.now();
  const cachedPools = cachedAgyOfficialQuota.payload?.pools;
  const agyResetTimes = [
    cachedPools?.gemini?.resetsAt,
    cachedPools?.geminiWeekly?.resetsAt,
    cachedPools?.claude?.resetsAt,
    cachedPools?.claudeWeekly?.resetsAt
  ]
    .map(parseResetTimestampMs)
    .filter(ms => !Number.isNaN(ms));
  const hasExpiredWindow = agyResetTimes.some(ms => now >= ms);

  if (!force && !hasExpiredWindow && now - cachedAgyOfficialQuota.checkedAt < 15_000) {
    if (cachedAgyOfficialQuota.payload || now - cachedAgyOfficialQuota.checkedAt < 10_000) {
      return cachedAgyOfficialQuota.payload;
    }
  }

  try {
    let auth = await discoverAntigravityDaemon({ forceRefresh: force });
    if (!auth?.httpPort || !auth?.csrfToken) {
      quotaSyncDiagnostics.antigravity = {
        status: 'offline',
        source: 'language_server_rpc',
        syncedAt: quotaSyncDiagnostics.antigravity.syncedAt,
        reason: '未检测到运行中的 Antigravity LanguageServer（请确认 Antigravity 已打开）'
      };
      return null;
    }

    const callRpc = async targetAuth => {
      const rpcHeaders = {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-codeium-csrf-token': targetAuth.csrfToken
      };
      const timeoutMs = force ? 3500 : 1800;
      return Promise.all([
        fetch(
          `http://127.0.0.1:${targetAuth.httpPort}/exa.language_server_pb.LanguageServerService/GetUserStatus`,
          {
            method: 'POST',
            headers: rpcHeaders,
            body: JSON.stringify({
              metadata: {
                ideName: 'antigravity',
                extensionName: 'antigravity',
                locale: 'zh'
              }
            }),
            signal: AbortSignal.timeout(timeoutMs)
          }
        ).catch(() => null),
        fetch(
          `http://127.0.0.1:${targetAuth.httpPort}/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary`,
          {
            method: 'POST',
            headers: rpcHeaders,
            body: JSON.stringify({ forceRefresh: Boolean(force || hasExpiredWindow) }),
            signal: AbortSignal.timeout(timeoutMs)
          }
        ).catch(() => null)
      ]);
    };

    cachedAgyOfficialQuota.checkedAt = now;
    let [statusRes, summaryRes] = await callRpc(auth);

    // If cached daemon restarted or token rotated, rediscover once and retry
    if (!statusRes?.ok && !summaryRes?.ok) {
      cachedLsAuth = { pid: null, httpPort: null, csrfToken: null, lsVersion: null, checkedAt: 0 };
      const freshAuth = await discoverAntigravityDaemon({ forceRefresh: true });
      if (freshAuth?.httpPort && freshAuth?.csrfToken && freshAuth.httpPort !== auth.httpPort) {
        auth = freshAuth;
        [statusRes, summaryRes] = await callRpc(auth);
      }
    }

    if (!statusRes?.ok && !summaryRes?.ok) {
      quotaSyncDiagnostics.antigravity = {
        status: 'offline',
        source: 'language_server_rpc',
        syncedAt: quotaSyncDiagnostics.antigravity.syncedAt,
        reason: `Antigravity RPC 请求失败 (port ${auth.httpPort})`
      };
      return hasExpiredWindow ? null : cachedAgyOfficialQuota.payload;
    }

    const statusData = statusRes?.ok ? await statusRes.json().catch(() => null) : null;
    const summaryData = summaryRes?.ok ? await summaryRes.json().catch(() => null) : null;

    const us = statusData?.userStatus || {};
    const groups = summaryData?.response?.groups || [];

    const toBucketObj = (bucket, fallbackLabel = '') => {
      if (!bucket) return null;
      const rem = Number(bucket.remainingFraction ?? 1);
      const usedPct = Number(Math.max(0, Math.min(100, (1 - rem) * 100)).toFixed(2));
      return {
        bucketId: bucket.bucketId || fallbackLabel,
        displayName: bucket.displayName || fallbackLabel,
        window: bucket.window || '',
        description: bucket.description || '',
        remainingFraction: rem,
        usedPercentage: Number(usedPct.toFixed(1)),
        usedPercentageExact: usedPct,
        remainingPercentage: Number((100 - usedPct).toFixed(1)),
        nativeRemainingPct: Math.round(rem * 100), // Matches Antigravity native UI `Math.round(rem * 100)% left`
        resetsAt: bucket.resetTime || null
      };
    };

    // Extract buckets from RetrieveUserQuotaSummary (`Gemini Models` & `Claude and GPT models`)
    const geminiGroup =
      groups.find(g => /gemini/i.test(g.displayName)) || groups[0] || null;
    const thirdPartyGroup =
      groups.find(g => /claude|gpt/i.test(g.displayName)) || groups[1] || null;

    const findBucket = (grp, winKey) =>
      (grp?.buckets || []).find(
        b =>
          String(b.window || '').toLowerCase() === winKey ||
          String(b.bucketId || '').toLowerCase().includes(winKey)
      );

    let gemini5h = toBucketObj(findBucket(geminiGroup, '5h'), 'gemini-5h');
    const geminiWeekly = toBucketObj(findBucket(geminiGroup, 'weekly'), 'gemini-weekly');
    let thirdParty5h = toBucketObj(findBucket(thirdPartyGroup, '5h'), '3p-5h');
    const thirdPartyWeekly = toBucketObj(findBucket(thirdPartyGroup, 'weekly'), '3p-weekly');

    // Fallback to GetUserStatus clientModelConfigs if RetrieveUserQuotaSummary wasn't available
    const configs = us.cascadeModelConfigData?.clientModelConfigs || [];
    try {
      syncRpcModels(configs);
    } catch {}
    if (!gemini5h) {
      const geminiConfig =
        configs.find(c => /gemini-4-carbon-high/i.test(c.modelId)) ||
        configs.find(c => /gemini-4-argon-high/i.test(c.modelId)) ||
        configs.find(c => /gemini-4-neon-high/i.test(c.modelId)) ||
        configs.find(c => /gemini-4-hydrogen-high/i.test(c.modelId)) ||
        configs.find(c => /gemini-pro-orchestrator/i.test(c.modelId)) ||
        configs.find(c => /gemini/i.test(c.modelId));
      if (geminiConfig?.quotaInfo) {
        gemini5h = toBucketObj(
          {
            bucketId: 'gemini-5h',
            displayName: geminiConfig.label,
            window: '5h',
            remainingFraction: geminiConfig.quotaInfo.remainingFraction,
            resetTime: geminiConfig.quotaInfo.resetTime
          },
          'gemini-5h'
        );
      }
    }
    if (!thirdParty5h) {
      const claudeConfig =
        configs.find(c => /claude-opus-5-5-high/i.test(c.modelId)) ||
        configs.find(c => /claude/i.test(c.modelId));
      if (claudeConfig?.quotaInfo) {
        thirdParty5h = toBucketObj(
          {
            bucketId: '3p-5h',
            displayName: claudeConfig.label,
            window: '5h',
            remainingFraction: claudeConfig.quotaInfo.remainingFraction,
            resetTime: claudeConfig.quotaInfo.resetTime
          },
          '3p-5h'
        );
      }
    }

    const syncedIso = new Date(now).toISOString();
    const payload = {
      source: 'language_server_rpc',
      syncedAt: syncedIso,
      lsVersion: auth.lsVersion || null,
      email: us.email || null,
      userTierId: us.userTier?.id || null,       // e.g. 'g1-ultra-lite-tier'
      userTierName: us.userTier?.name || null,   // e.g. 'Google AI Ultra'
      userTierUpgradeText: us.userTier?.upgradeSubscriptionText || null,
      summaryDescription: summaryData?.response?.description || null,
      fiveHour: gemini5h
        ? {
            usedPercentage: gemini5h.usedPercentage,
            remainingPercentage: gemini5h.remainingPercentage,
            nativeRemainingPct: gemini5h.nativeRemainingPct,
            resetsAt: gemini5h.resetsAt
          }
        : null,
      pools: {
        gemini: gemini5h,
        geminiWeekly,
        claude: thirdParty5h,
        claudeWeekly: thirdPartyWeekly
      }
    };

    cachedAgyOfficialQuota.payload = payload;
    quotaSyncDiagnostics.antigravity = {
      status: 'live',
      source: 'language_server_rpc',
      syncedAt: syncedIso,
      reason: `已直连 Antigravity LS${auth.lsVersion ? ` v${auth.lsVersion}` : ''} · 实时读取双池 5H / 7D 重置时间`
    };
    saveLiveQuota('antigravity', payload);
    return payload;
  } catch (err) {
    quotaSyncDiagnostics.antigravity = {
      status: 'offline',
      source: 'language_server_rpc',
      syncedAt: quotaSyncDiagnostics.antigravity.syncedAt,
      reason: err?.message || '读取 Antigravity 官方配额异常'
    };
    return hasExpiredWindow ? null : cachedAgyOfficialQuota.payload;
  }
}

// Helper: Discrete fixed-duration cycle walker (for fallback when no server resetTime is present)
// Starts a window of `windowDurationMs` at the first turn; any turn before `wStart + windowDurationMs`
// falls in that window; the first turn at/after `wStart + windowDurationMs` starts a new window.
function findDiscreteCycleWindow(sortedTurns, windowDurationMs, nowMs) {
  if (sortedTurns.length === 0) {
    return { cycleStartMs: nowMs - windowDurationMs, resetsAtMs: null, turnsInCycle: [] };
  }
  let wStart = sortedTurns[0].ts;
  for (let i = 1; i < sortedTurns.length; i++) {
    const ts = sortedTurns[i].ts;
    if (ts >= wStart + windowDurationMs) {
      wStart = ts;
    }
  }
  // If the last discrete window already expired before nowMs, the active window is empty & reset
  if (nowMs >= wStart + windowDurationMs) {
    return { cycleStartMs: nowMs, resetsAtMs: null, turnsInCycle: [] };
  }
  const turnsInCycle = sortedTurns.filter(t => t.ts >= wStart);
  return {
    cycleStartMs: wStart,
    resetsAtMs: wStart + windowDurationMs,
    turnsInCycle
  };
}

// Dynamic Timezone Engine: Supports UTC+8 ('Asia/Shanghai' / 东八区) and US Eastern ('America/New_York' / 美东, auto EDT/EST)
const DAY_MS = 24 * 3600 * 1000;
let activeTimezoneId = 'Asia/Shanghai';

function normalizeTimezoneId(tz) {
  if (!tz || tz === 'Asia/Shanghai') return 'Asia/Shanghai';
  if (tz === 'America/New_York') return 'America/New_York';
  const s = String(tz).trim().toLowerCase();
  if (s === 'et' || s === 'us-east' || s === 'est' || s === 'edt' || s.includes('new_york') || s.includes('america')) {
    return 'America/New_York';
  }
  return 'Asia/Shanghai';
}

function getTzLabel(tz = activeTimezoneId) {
  return normalizeTimezoneId(tz) === 'America/New_York' ? '美东 (ET)' : '东八区 (UTC+8)';
}

// Compute exact UTC offset in ms for a given timestamp in the active timezone (handles US Eastern DST automatically)
function getTzOffsetMsAt(tsMs, tz = activeTimezoneId) {
  const norm = normalizeTimezoneId(tz);
  if (norm === 'Asia/Shanghai') {
    return 8 * 3600 * 1000;
  }
  // America/New_York: DST starts 2nd Sunday in March at 07:00 UTC (2am EST) and ends 1st Sunday in November at 06:00 UTC (2am EDT)
  const d = new Date(tsMs);
  const year = d.getUTCFullYear();
  // March 1st UTC day of week
  const mar1Day = new Date(Date.UTC(year, 2, 1)).getUTCDay();
  const secondSunMar = 8 + ((7 - mar1Day) % 7);
  const dstStartUtcMs = Date.UTC(year, 2, secondSunMar, 7, 0, 0, 0);

  // November 1st UTC day of week
  const nov1Day = new Date(Date.UTC(year, 10, 1)).getUTCDay();
  const firstSunNov = 1 + ((7 - nov1Day) % 7);
  const dstEndUtcMs = Date.UTC(year, 10, firstSunNov, 6, 0, 0, 0);

  const isEdt = tsMs >= dstStartUtcMs && tsMs < dstEndUtcMs;
  return (isEdt ? -4 : -5) * 3600 * 1000;
}

function toTzShiftedDate(msOrIso, tz = activeTimezoneId) {
  const ts = typeof msOrIso === 'number' ? msOrIso : Date.parse(msOrIso);
  if (Number.isNaN(ts)) return null;
  return new Date(ts + getTzOffsetMsAt(ts, tz));
}

let _lastDayTz = '';
let _lastDayStartMs = NaN;
let _lastDayEndMs = NaN;
let _lastDayStr = '';

function getLocalDateAndHour(ts, tz = activeTimezoneId) {
  const norm = normalizeTimezoneId(tz);
  if (norm === _lastDayTz && ts >= _lastDayStartMs && ts < _lastDayEndMs) {
    return { dayKey: _lastDayStr, hour: Math.floor((ts - _lastDayStartMs) / 3600_000) };
  }
  const offsetMs = getTzOffsetMsAt(ts, norm);
  const shifted = new Date(ts + offsetMs);
  const yyyy = shifted.getUTCFullYear();
  const mm = shifted.getUTCMonth();
  const dd = shifted.getUTCDate();
  const dayStr = `${yyyy}-${mm < 9 ? '0' : ''}${mm + 1}-${dd < 10 ? '0' : ''}${dd}`;
  const hour = shifted.getUTCHours();
  const dayStartMs = Date.UTC(yyyy, mm, dd, 0, 0, 0, 0) - offsetMs;
  const dayEndMs = dayStartMs + DAY_MS;
  // For DST zones (America/New_York), only cache when offset is identical at both ends of the day
  if (norm === 'Asia/Shanghai' || getTzOffsetMsAt(dayEndMs - 1, norm) === offsetMs && getTzOffsetMsAt(dayStartMs, norm) === offsetMs) {
    _lastDayTz = norm;
    _lastDayStartMs = dayStartMs;
    _lastDayEndMs = dayEndMs;
    _lastDayStr = dayStr;
  }
  return { dayKey: dayStr, hour };
}

function toLocalDateStr(msOrIso, tz = activeTimezoneId) {
  const ts = typeof msOrIso === 'number' ? msOrIso : Date.parse(msOrIso);
  if (Number.isNaN(ts)) return '';
  return getLocalDateAndHour(ts, tz).dayKey;
}

function toLocalHM(msOrIso, tz = activeTimezoneId) {
  const d = toTzShiftedDate(msOrIso, tz);
  if (!d) return '--:--';
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

function toLocalHMS(msOrIso, tz = activeTimezoneId) {
  const d = toTzShiftedDate(msOrIso, tz);
  if (!d) return '--:--:--';
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}:${String(d.getUTCSeconds()).padStart(2, '0')}`;
}

function getTzDayStartMs(msOrIso, tz = activeTimezoneId) {
  const ts = typeof msOrIso === 'number' ? msOrIso : Date.parse(msOrIso);
  if (Number.isNaN(ts)) return 0;
  const offsetMs = getTzOffsetMsAt(ts, tz);
  const d = new Date(ts + offsetMs);
  const approxMidnightMs =
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0, 0) - offsetMs;
  // Refine once in case a DST boundary was crossed during the day
  const offsetAtMidnight = getTzOffsetMsAt(approxMidnightMs, tz);
  return (
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0, 0) - offsetAtMidnight
  );
}

function getTzWeekdayIndex(msOrIso, tz = activeTimezoneId) {
  const d = toTzShiftedDate(msOrIso, tz);
  return d ? d.getUTCDay() : 0;
}

function getTzHour(msOrIso, tz = activeTimezoneId) {
  const d = toTzShiftedDate(msOrIso, tz);
  return d ? d.getUTCHours() : 0;
}

// Compute daily breakdown of 7-day weekly quota + 5-hour windows triggered/used per day
function buildWeeklyDailyBreakdown({
  sortedTurns,
  cycle7dStartMs,
  sevenDayResetsAtMs,
  sevenDayUsedPct,
  sevenDayBudgetUsd,
  fiveHourBudgetUsd,
  nowMs,
  startGraceMs = 45 * 1000,
  resetInfo = null,
  officialQuotaPoints = null
}) {
  const FIVE_H_MS = 5 * 3600 * 1000;
  const SEVEN_D_MS = 7 * 24 * 3600 * 1000;
  const START_GRACE_MS = Math.max(0, Number(startGraceMs ?? 45 * 1000));
  const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  const todayStr = toLocalDateStr(nowMs);

  const effStartMs = cycle7dStartMs || nowMs - SEVEN_D_MS;
  const effEndMs = sevenDayResetsAtMs || effStartMs + SEVEN_D_MS;

  // 1. Reconstruct all discrete 5-hour windows across the recent history up to nowMs
  const turnsForWindows = sortedTurns.filter(t => t.ts >= effStartMs - FIVE_H_MS);
  const all5hWindows = [];
  let curWin = null;
  for (const t of turnsForWindows) {
    if (!curWin || t.ts >= curWin.endMs) {
      curWin = {
        index: all5hWindows.length + 1,
        startMs: t.ts,
        endMs: t.ts + FIVE_H_MS,
        lastTurnMs: t.ts,
        turns: 1,
        costUsd: t.totalCostUsd,
        totalTokens:
          t.inputTokens + t.cacheCreationTokens + t.cacheReadTokens + t.outputTokens
      };
      all5hWindows.push(curWin);
    } else {
      curWin.lastTurnMs = t.ts;
      curWin.turns += 1;
      curWin.costUsd += t.totalCostUsd;
      curWin.totalTokens +=
        t.inputTokens + t.cacheCreationTokens + t.cacheReadTokens + t.outputTokens;
    }
  }

  // 2. Build the calendar days in active timezone covering [effStartMs .. min(nowMs, effEndMs)]
  const startDayMs = getTzDayStartMs(effStartMs);
  const endDayBoundMs = Math.max(nowMs, effEndMs - 1000);
  const endDayMs = getTzDayStartMs(endDayBoundMs);

  const dayList = [];
  const dayMap = new Map();
  let cursorMs = startDayMs;
  let safety = 0;
  while (cursorMs <= endDayMs && safety < 10) {
    safety++;
    const dateStr = toLocalDateStr(cursorMs + 2 * 3600 * 1000);
    const dayStartMs = getTzDayStartMs(cursorMs + 2 * 3600 * 1000);
    const nextDayStartMs = getTzDayStartMs(dayStartMs + 26 * 3600 * 1000);
    const dayEndMs = nextDayStartMs > dayStartMs ? nextDayStartMs : dayStartMs + DAY_MS;
    const sliceStartMs = Math.max(dayStartMs, effStartMs - START_GRACE_MS);
    const sliceEndMs = Math.min(dayEndMs, effEndMs);

    const startNotePrefix = resetInfo?.mode === 'in_cycle' ? '周内重置起算 ' : resetInfo?.mode === 'recalculate' ? '重算起算 ' : '';
    const entry = {
      date: dateStr,
      shortDate: dateStr.slice(5),
      weekday: weekdays[getTzWeekdayIndex(dayStartMs + 2 * 3600 * 1000)],
      isToday: dateStr === todayStr,
      isFuture: dayStartMs > nowMs,
      isPartialCycleStart: dayStartMs < effStartMs && effStartMs < dayEndMs,
      isPartialCycleEnd: dayStartMs < effEndMs && effEndMs < dayEndMs,
      cycleSliceNote:
        dayStartMs < effStartMs && effStartMs < dayEndMs
          ? `${startNotePrefix}${toLocalHM(effStartMs)} 起算`
          : dayStartMs < effEndMs && effEndMs < dayEndMs
          ? `至 ${toLocalHM(effEndMs)} 重置`
          : '',
      dayStartMs,
      dayEndMs,
      sliceStartMs,
      sliceEndMs,
      turnsList: [],
      allDayTurnsList: []
    };
    dayList.push(entry);
    dayMap.set(dateStr, entry);
    cursorMs = dayEndMs;
  }

  // 3. Assign turns to days (both strictly inside current 7d cycle and full-day for reference)
  const cycleTurns = sortedTurns.filter(
    t => t.ts >= effStartMs - START_GRACE_MS && t.ts <= effEndMs
  );
  for (const t of sortedTurns) {
    const dStr = toLocalDateStr(t.ts);
    const dEntry = dayMap.get(dStr);
    if (!dEntry) continue;
    dEntry.allDayTurnsList.push(t);
    if (t.ts >= effStartMs - START_GRACE_MS && t.ts <= effEndMs) {
      dEntry.turnsList.push(t);
    }
  }

  // 4. Compute raw weekly quota % per day (prefer official daily rate_limits trajectory when available;
  //    otherwise distribute `sevenDayUsedPct` proportionally by API cost across cycle days)
  const totalCycleCostUsd = cycleTurns.reduce((s, t) => s + t.totalCostUsd, 0);
  const targetWeekUsedPct = Math.max(0, Number(sevenDayUsedPct || 0));
  const hasValid7dBudget = typeof sevenDayBudgetUsd === 'number' && Number.isFinite(sevenDayBudgetUsd) && sevenDayBudgetUsd > 0;
  const hasValid5hBudget = typeof fiveHourBudgetUsd === 'number' && Number.isFinite(fiveHourBudgetUsd) && fiveHourBudgetUsd > 0;
  const safe7dBudget = hasValid7dBudget ? sevenDayBudgetUsd : null;
  const safe5hBudget = hasValid5hBudget ? fiveHourBudgetUsd : null;

  for (const d of dayList) {
    d.metrics = sumTurnMetrics(d.turnsList);
    d.rawWeeklyPct = 0;
  }

  let usedOfficialDailyPoints = false;
  if (Array.isArray(officialQuotaPoints) && officialQuotaPoints.length > 0 && targetWeekUsedPct > 0) {
    const validPoints = officialQuotaPoints
      .filter(
        p =>
          p &&
          Number.isFinite(p.ts) &&
          Number.isFinite(p.usedPct) &&
          p.ts >= effStartMs - START_GRACE_MS &&
          p.ts <= effEndMs + 60_000
      )
      .sort((a, b) => a.ts - b.ts);

    if (validPoints.length > 0) {
      const dayObservedMax = dayList.map(d => {
        if (d.isFuture) return null;
        let maxPct = null;
        for (const p of validPoints) {
          if (p.ts >= d.sliceStartMs && p.ts <= d.sliceEndMs) {
            if (maxPct === null || p.usedPct > maxPct) maxPct = p.usedPct;
          }
        }
        return maxPct;
      });

      const anchors = [{ idx: -1, cumPct: 0 }];
      let runningMax = 0;
      for (let i = 0; i < dayList.length; i++) {
        if (dayObservedMax[i] === null) continue;
        const clamped = Math.min(targetWeekUsedPct, Math.max(runningMax, dayObservedMax[i]));
        runningMax = clamped;
        anchors.push({ idx: i, cumPct: clamped });
      }

      if (anchors.length > 1) {
        let lastActiveIdx = -1;
        for (let i = dayList.length - 1; i >= 0; i--) {
          if (!dayList[i].isFuture && dayList[i].metrics.turns > 0) {
            lastActiveIdx = i;
            break;
          }
        }
        if (lastActiveIdx < 0) {
          for (let i = dayList.length - 1; i >= 0; i--) {
            if (!dayList[i].isFuture) {
              lastActiveIdx = i;
              break;
            }
          }
        }
        if (runningMax < targetWeekUsedPct && lastActiveIdx >= 0) {
          const lastAnchor = anchors[anchors.length - 1];
          if (lastAnchor.idx >= lastActiveIdx) {
            lastAnchor.cumPct = targetWeekUsedPct;
          } else {
            anchors.push({ idx: lastActiveIdx, cumPct: targetWeekUsedPct });
          }
        }

        for (let k = 1; k < anchors.length; k++) {
          const prevA = anchors[k - 1];
          const currA = anchors[k];
          const deltaPct = Math.max(0, currA.cumPct - prevA.cumPct);
          const spanStart = prevA.idx + 1;
          const spanEnd = currA.idx;
          if (spanStart > spanEnd) continue;
          if (spanStart === spanEnd) {
            dayList[spanEnd].rawWeeklyPct = deltaPct;
          } else {
            let spanCost = 0;
            for (let i = spanStart; i <= spanEnd; i++) spanCost += dayList[i].metrics.costUsd;
            if (spanCost > 0) {
              for (let i = spanStart; i <= spanEnd; i++) {
                dayList[i].rawWeeklyPct = (dayList[i].metrics.costUsd / spanCost) * deltaPct;
              }
            } else {
              dayList[spanEnd].rawWeeklyPct = deltaPct;
            }
          }
        }
        usedOfficialDailyPoints = true;
      }
    }
  }

  let rawPctSum = 0;
  for (const d of dayList) {
    if (!usedOfficialDailyPoints) {
      if (totalCycleCostUsd > 0 && targetWeekUsedPct > 0) {
        d.rawWeeklyPct = (d.metrics.costUsd / totalCycleCostUsd) * targetWeekUsedPct;
      } else if (safe7dBudget) {
        d.rawWeeklyPct = Math.min(100, (d.metrics.costUsd / safe7dBudget) * 100);
      } else {
        d.rawWeeklyPct = 0;
      }
    }
    rawPctSum += d.rawWeeklyPct;
  }

  // Also count distinct 5h windows active in each day and across the whole 7d cycle
  const cycle5hWindows = all5hWindows.filter(
    w => w.lastTurnMs >= effStartMs - START_GRACE_MS && w.startMs <= effEndMs
  );

  let cumulativeRawPct = 0;
  const formattedDays = dayList.map(d => {
    const m = d.metrics;
    const weeklyQuotaPct = Number(d.rawWeeklyPct.toFixed(2));
    cumulativeRawPct += d.rawWeeklyPct;
    const cumulativeWeeklyPct = Number(Math.min(100, cumulativeRawPct).toFixed(1));
    const shareOfUsedPct =
      rawPctSum > 0 ? Number(((d.rawWeeklyPct / rawPctSum) * 100).toFixed(1)) : 0;

    // Discrete 5h windows that had turns on this day (within the 7d cycle)
    const dayWindows = [];
    for (const w of cycle5hWindows) {
      const turnsInWinOnDay = d.turnsList.filter(
        t => t.ts >= w.startMs && t.ts < w.endMs
      );
      if (turnsInWinOnDay.length > 0) {
        const winCostOnDay = turnsInWinOnDay.reduce((s, t) => s + t.totalCostUsd, 0);
        const winPctLoad = safe5hBudget
          ? Math.min(100, Number(((winCostOnDay / safe5hBudget) * 100).toFixed(1)))
          : 0;
        const firstTs = turnsInWinOnDay[0].ts;
        dayWindows.push({
          windowIndex: w.index,
          startedToday: w.startMs >= d.dayStartMs && w.startMs < d.dayEndMs,
          startLabel: toLocalHM(firstTs),
          endLabel: toLocalHM(w.endMs),
          rangeLabel: `${toLocalHM(w.startMs)}~${toLocalHM(w.endMs)}`,
          turns: turnsInWinOnDay.length,
          costUsd: Number(winCostOnDay.toFixed(2)),
          fiveHourUsedPct: winPctLoad
        });
      }
    }

    const fiveHourEquivalent = safe5hBudget ? Number((m.costUsd / safe5hBudget).toFixed(2)) : 0;

    return {
      date: d.date,
      shortDate: d.shortDate,
      weekday: d.weekday,
      isToday: d.isToday,
      isFuture: d.isFuture,
      cycleSliceNote: d.cycleSliceNote,
      weeklyQuotaPct,
      cumulativeWeeklyPct,
      shareOfUsedPct,
      fiveHourWindowsCount: dayWindows.length,
      fiveHourWindowsStarted: dayWindows.filter(w => w.startedToday).length,
      fiveHourEquivalent,
      fiveHourWindows: dayWindows,
      turns: m.turns,
      totalTokens: m.totalTokens,
      inputTokens: m.inputTokens,
      cacheReadTokens: m.cacheReadTokens,
      outputTokens: m.outputTokens,
      costUsd: Number(m.costUsd.toFixed(2)),
      avgTps: m.avgTps,
      peakTps: m.peakTps
    };
  });

  const activeDaysCount = formattedDays.filter(d => d.turns > 0).length;
  const elapsedDaysCount = Math.max(
    1,
    formattedDays.filter(d => !d.isFuture).length
  );
  const avgDailyWeeklyPct = Number((targetWeekUsedPct / elapsedDaysCount).toFixed(2));
  const total5hEquivalents = Number(
    formattedDays.reduce((s, d) => s + d.fiveHourEquivalent, 0).toFixed(2)
  );
  const peakDay = formattedDays.reduce(
    (best, d) => (!best || d.weeklyQuotaPct > best.weeklyQuotaPct ? d : best),
    null
  );

  return {
    cycleStartAt: new Date(effStartMs).toISOString(),
    resetsAt: new Date(effEndMs).toISOString(),
    naturalCycleStartAt: resetInfo?.naturalCycleStartAt || new Date(effEndMs - SEVEN_D_MS).toISOString(),
    naturalResetsAt: resetInfo?.naturalResetsAt || new Date(effEndMs).toISOString(),
    resetMode: resetInfo?.mode || 'natural',
    resetSource: resetInfo?.source || 'official',
    resetAt: resetInfo?.resetAt || null,
    resetNote: resetInfo?.note || null,
    dailyQuotaSource: usedOfficialDailyPoints ? 'official_samples' : 'cost_proportional',
    totalWeeklyUsedPct: Number(targetWeekUsedPct.toFixed(1)),
    remainingWeeklyPct: Number(Math.max(0, 100 - targetWeekUsedPct).toFixed(1)),
    activeDaysCount,
    elapsedDaysCount,
    avgDailyWeeklyPct,
    totalFiveHourWindowsCount: cycle5hWindows.length,
    totalFiveHourEquivalents: total5hEquivalents,
    fiveHourToWeeklyRatio: safe7dBudget && safe5hBudget ? Number((safe7dBudget / safe5hBudget).toFixed(1)) : null,
    peakDay: peakDay && peakDay.turns > 0 ? { date: peakDay.date, shortDate: peakDay.shortDate, weekday: peakDay.weekday, weeklyQuotaPct: peakDay.weeklyQuotaPct } : null,
    days: formattedDays
  };
}

function historyRecordsToOfficialPastCycles(records = [], sourceFallback = '官方周期记录') {
  const SEVEN_D_MS = 7 * 24 * 3600 * 1000;
  const out = [];
  for (const r of records) {
    if (!r || !r.resetsAt || typeof r.usedPercentage !== 'number') continue;
    const endMs = parseResetTimestampMs(r.resetsAt);
    if (Number.isNaN(endMs)) continue;
    const startParsed = r.cycleStartAt ? Date.parse(r.cycleStartAt) : NaN;
    const startMs = !Number.isNaN(startParsed) && startParsed < endMs ? startParsed : endMs - SEVEN_D_MS;
    const natResetMs = r.naturalResetsAt ? parseResetTimestampMs(r.naturalResetsAt) : endMs;
    out.push({
      startMs,
      endMs,
      naturalResetsAtMs: Number.isNaN(natResetMs) ? endMs : natResetMs,
      usedPct: Number(r.usedPercentage),
      sourceLabel: r.source || sourceFallback,
      isResetArchive: Boolean(r.isResetArchive),
      resetMode: r.resetMode || 'natural',
      resetSource: r.resetSource || 'official',
      planId: r.planId || null,
      planType: r.planType || null,
      planDisplayName: r.planDisplayName || null
    });
  }
  return out;
}

function buildWeeklyHistoryCycles({
  sortedTurns,
  currentCycleStartMs,
  sevenDayBudgetUsd,
  fiveHourBudgetUsd,
  officialPastCycles = [],
  nowMs = Date.now(),
  currentResetMode = 'natural',
  resolveCyclePlan = null
}) {
  const FIVE_H_MS = 5 * 3600 * 1000;
  const SEVEN_D_MS = 7 * 24 * 3600 * 1000;
  const START_GRACE_MS = 45 * 1000;
  const SMALL_GAP_ABSORB_MS = 6 * 3600 * 1000;
  const currentStartGrace = currentResetMode !== 'natural' ? 0 : START_GRACE_MS;
  const safe7dBudget = typeof sevenDayBudgetUsd === 'number' && sevenDayBudgetUsd > 0 ? sevenDayBudgetUsd : null;
  const safe5hBudget = typeof fiveHourBudgetUsd === 'number' && fiveHourBudgetUsd > 0 ? fiveHourBudgetUsd : null;
  const effCurrentStartMs = currentCycleStartMs || nowMs - SEVEN_D_MS;

  const pastTurns = sortedTurns.filter(t => t.ts < effCurrentStartMs - currentStartGrace);

  // Filter out unsealed duplicates that share a naturalResetsAt with an explicitly sealed reset archive
  const archiveNatEndList = officialPastCycles
    .filter(o => o && o.isResetArchive && Number.isFinite(o.naturalResetsAtMs))
    .map(o => ({ startMs: o.startMs, endMs: o.endMs, natMs: o.naturalResetsAtMs }));

  const filteredOfficial = officialPastCycles.filter(o => {
    if (!o || !Number.isFinite(o.endMs) || !Number.isFinite(o.startMs)) return false;
    if (o.endMs > effCurrentStartMs + 15 * 60_000) return false;
    if (!o.isResetArchive) {
      const shadowed = archiveNatEndList.some(
        a =>
          Math.abs(o.endMs - a.natMs) <= 2 * 3600 * 1000 &&
          o.startMs < a.endMs &&
          o.endMs > a.startMs
      );
      if (shadowed) return false;
    }
    return true;
  });

  // Deduplicate & sort official past cycle records ascending by endMs
  const rawOff = filteredOfficial
    .map(o => ({
      startMs: o.startMs,
      endMs: Math.min(o.endMs, effCurrentStartMs),
      naturalResetsAtMs: Number.isFinite(o.naturalResetsAtMs) ? o.naturalResetsAtMs : o.endMs,
      usedPct: typeof o.usedPct === 'number' ? o.usedPct : null,
      sourceLabel: o.sourceLabel || '官方周期记录',
      isResetArchive: Boolean(o.isResetArchive),
      resetMode: o.resetMode || 'natural',
      resetSource: o.resetSource || 'official',
      planId: o.planId || null,
      planType: o.planType || null,
      planDisplayName: o.planDisplayName || null
    }))
    .filter(o => o.endMs > o.startMs + 15_000)
    .sort((a, b) => a.endMs - b.endMs);

  const dedupOff = [];
  for (const o of rawOff) {
    // Merge repeated plan_switch archives belonging to the same plan & same natural cycle
    if (o.resetMode === 'plan_switch' && Number.isFinite(o.naturalResetsAtMs)) {
      const sameSwitchIdx = dedupOff.findIndex(
        e =>
          e.resetMode === 'plan_switch' &&
          Number.isFinite(e.naturalResetsAtMs) &&
          Math.abs(e.naturalResetsAtMs - o.naturalResetsAtMs) <= 2 * 3600 * 1000 &&
          ((!e.planId && !o.planId) || e.planId === o.planId)
      );
      if (sameSwitchIdx >= 0) {
        const target = dedupOff[sameSwitchIdx];
        if (o.usedPct !== null && (target.usedPct === null || o.usedPct >= target.usedPct)) {
          target.usedPct = o.usedPct;
          target.sourceLabel = o.sourceLabel;
        }
        target.endMs = Math.max(target.endMs, o.endMs);
        target.startMs = Math.min(target.startMs, o.startMs);
        continue;
      }
    }

    const prev = dedupOff.at(-1);
    const samePlan = !prev || ((!prev.planId && !o.planId) || prev.planId === o.planId);
    const bothAreNormal = prev && !prev.isResetArchive && !o.isResetArchive;
    const sameCloseSegment =
      prev &&
      samePlan &&
      Math.abs(o.endMs - prev.endMs) <= (bothAreNormal ? 2 * 3600 * 1000 : 15 * 60 * 1000) &&
      (bothAreNormal || Math.abs(o.startMs - prev.startMs) <= 15 * 60 * 1000);

    if (sameCloseSegment) {
      if (o.isResetArchive && !prev.isResetArchive) {
        dedupOff[dedupOff.length - 1] = { ...o };
      } else if (!o.isResetArchive && prev.isResetArchive) {
        // Keep the explicit reset archive
      } else {
        if (o.usedPct !== null && (prev.usedPct === null || o.usedPct >= prev.usedPct)) {
          prev.usedPct = o.usedPct;
          prev.sourceLabel = o.sourceLabel;
        }
        prev.endMs = Math.max(prev.endMs, o.endMs);
        prev.startMs = Math.min(prev.startMs, o.startMs);
      }
    } else {
      dedupOff.push({ ...o });
    }
  }
  dedupOff.sort((a, b) => a.endMs - b.endMs);
  for (let i = 1; i < dedupOff.length; i++) {
    const samePlan = (!dedupOff[i].planId && !dedupOff[i - 1].planId) || dedupOff[i].planId === dedupOff[i - 1].planId;
    if (!samePlan) continue;
    const gapMs = dedupOff[i].startMs - dedupOff[i - 1].endMs;
    if (gapMs < 0 || gapMs <= SMALL_GAP_ABSORB_MS) {
      dedupOff[i].startMs = dedupOff[i - 1].endMs;
    }
  }

  const windows = [];
  const pushBackwardSlices = (fromMs, toMs, clampToFrom = true) => {
    let end = toMs;
    let safety = 0;
    while (end > fromMs + 60_000 && safety < 120) {
      safety++;
      const rawStart = end - SEVEN_D_MS;
      let start = clampToFrom ? Math.max(fromMs, rawStart) : rawStart;
      if (clampToFrom && start > fromMs && start - fromMs <= SMALL_GAP_ABSORB_MS) {
        start = fromMs;
      }
      windows.push({
        startMs: start,
        endMs: end,
        naturalResetsAtMs: end,
        isOfficial: false,
        usedPct: null,
        sourceLabel: '按参考周预算估算',
        resetMode: 'natural',
        resetSource: 'estimated',
        isResetArchive: false
      });
      end = start;
    }
  };

  let cursorMs = effCurrentStartMs;
  let lastWindowPlanId = null;
  for (let i = dedupOff.length - 1; i >= 0; i--) {
    const o = dedupOff[i];
    const samePlanAsCursor = !lastWindowPlanId || !o.planId || o.planId === lastWindowPlanId;
    const effEnd = samePlanAsCursor ? Math.min(o.endMs, cursorMs) : Math.min(o.endMs, effCurrentStartMs);
    const gapMs = cursorMs - effEnd;
    if (samePlanAsCursor && gapMs > SMALL_GAP_ABSORB_MS) {
      pushBackwardSlices(effEnd, cursorMs, true);
    }
    const windowEnd = samePlanAsCursor && gapMs > 0 && gapMs <= SMALL_GAP_ABSORB_MS ? cursorMs : effEnd;
    if (windowEnd > o.startMs + 15_000) {
      windows.push({
        startMs: o.startMs,
        endMs: windowEnd,
        naturalResetsAtMs: o.naturalResetsAtMs || effEnd,
        isOfficial: o.usedPct !== null,
        usedPct: o.usedPct,
        sourceLabel: o.sourceLabel,
        resetMode: o.resetMode || 'natural',
        resetSource: o.resetSource || 'official',
        isResetArchive: Boolean(o.isResetArchive),
        planId: o.planId || null,
        planType: o.planType || null,
        planDisplayName: o.planDisplayName || null
      });
    }
    if (o.startMs < cursorMs) {
      cursorMs = o.startMs;
      lastWindowPlanId = o.planId || lastWindowPlanId;
    }
  }

  const earliestTurnTs = pastTurns[0]?.ts;
  if (earliestTurnTs && earliestTurnTs < cursorMs) {
    pushBackwardSlices(earliestTurnTs - 1, cursorMs, false);
  }

  // Sort newest-first and assign each past turn to at most one cycle (respecting planId isolation when tagged)
  windows.sort((a, b) => b.endMs - a.endMs);
  const hasPlanTaggedPastTurns = pastTurns.some(t => Boolean(t.planId));
  const assignedTurns = new Set();
  const cycles = [];

  // pastTurns is sorted ascending by ts; binary-search each window's lower bound to avoid O(W * N) full scans
  const lowerBoundTs = targetMs => {
    let lo = 0;
    let hi = pastTurns.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (pastTurns[mid].ts < targetMs) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };

  for (const w of windows) {
    const winGrace = w.isResetArchive ? 0 : START_GRACE_MS;
    const minTs = w.startMs - winGrace;
    const wt = [];
    for (let idx = lowerBoundTs(minTs); idx < pastTurns.length; idx++) {
      const t = pastTurns[idx];
      if (t.ts >= w.endMs) break;
      if (assignedTurns.has(t)) continue;
      if (w.planId && hasPlanTaggedPastTurns && t.planId && t.planId !== w.planId) continue;
      assignedTurns.add(t);
      wt.push(t);
    }
    if (wt.length === 0 && !w.isOfficial) continue;

    const metrics = sumTurnMetrics(wt);
    const activeDaySet = new Set();
    let fiveHourWindowsCount = 0;
    let cur5hEndMs = 0;
    for (const t of wt) {
      activeDaySet.add(toLocalDateStr(t.ts));
      if (!cur5hEndMs || t.ts >= cur5hEndMs) {
        fiveHourWindowsCount++;
        cur5hEndMs = t.ts + FIVE_H_MS;
      }
    }

    const cyclePlanInfo = typeof resolveCyclePlan === 'function' ? resolveCyclePlan(wt, w) : null;
    const isOfficialCycle = Boolean(w.isOfficial && typeof w.usedPct === 'number');
    const empiricalCycle7dBudget =
      isOfficialCycle && w.usedPct > 0 && metrics.costUsd > 0
        ? inferBudgetFromOfficial(metrics.costUsd, w.usedPct)
        : null;
    const fallbackCycle7dBudget =
      safe7dBudget ||
      (cyclePlanInfo?.sevenDayBudgetUsd > 0 ? Number(cyclePlanInfo.sevenDayBudgetUsd) : null) ||
      100;
    const cycle7dBudget = empiricalCycle7dBudget || fallbackCycle7dBudget;
    const cycle5hBudget =
      safe5hBudget ||
      (cyclePlanInfo?.fiveHourBudgetUsd > 0 ? Number(cyclePlanInfo.fiveHourBudgetUsd) : null) ||
      null;
    const durationDays = Number(Math.max(0.1, (w.endMs - w.startMs) / DAY_MS).toFixed(1));
    const budgetRatioPct = Number(((metrics.costUsd / cycle7dBudget) * 100).toFixed(1));
    const usedPercentage =
      isOfficialCycle
        ? Number(w.usedPct.toFixed(1))
        : budgetRatioPct;
    const natResetsAtMs = Number.isFinite(w.naturalResetsAtMs) ? w.naturalResetsAtMs : w.endMs;
    const isEarlyReset = Boolean(w.isResetArchive || natResetsAtMs > w.endMs + 15 * 60_000);

    cycles.push({
      index: cycles.length + 1,
      cycleStartAt: new Date(w.startMs).toISOString(),
      cycleEndAt: new Date(w.endMs).toISOString(),
      naturalResetsAt: new Date(natResetsAtMs).toISOString(),
      resetMode: w.resetMode || 'natural',
      resetSource: w.resetSource || 'official',
      isEarlyReset,
      durationDays,
      usedPercentage,
      isOfficialQuota: isOfficialCycle,
      quotaSourceLabel: w.sourceLabel,
      ...(cyclePlanInfo?.planId ? { planId: cyclePlanInfo.planId } : {}),
      ...(cyclePlanInfo?.planName ? { planName: cyclePlanInfo.planName } : {}),
      ...(cyclePlanInfo?.shortPlanName ? { shortPlanName: cyclePlanInfo.shortPlanName } : {}),
      ...(cyclePlanInfo?.monthlyPriceUsd !== undefined ? { planMonthlyPriceUsd: cyclePlanInfo.monthlyPriceUsd } : {}),
      budgetUsd: Number(cycle7dBudget.toFixed(2)),
      isEmpiricalBudget: Boolean(empiricalCycle7dBudget),
      budgetRatioPct,
      costUsd: Number(metrics.costUsd.toFixed(2)),
      avgDailyCostUsd: Number((metrics.costUsd / Math.max(1, durationDays)).toFixed(2)),
      activeDaysCount: activeDaySet.size,
      fiveHourWindowsCount,
      fiveHourEquivalents: cycle5hBudget ? Number((metrics.costUsd / cycle5hBudget).toFixed(2)) : 0,
      turns: metrics.turns,
      totalTokens: metrics.totalTokens,
      inputTokens: metrics.inputTokens,
      cacheReadTokens: metrics.cacheReadTokens,
      outputTokens: metrics.outputTokens,
      avgTps: metrics.avgTps,
      peakTps: metrics.peakTps
    });
  }

  // Refine estimated (non-official) past cycles using the empirical mean budget of official cycles with the same planId
  const empSumsByPlan = new Map();
  for (const c of cycles) {
    if (c.isEmpiricalBudget && c.budgetUsd > 0) {
      const key = c.planId || '_default';
      const acc = empSumsByPlan.get(key) || { sum: 0, count: 0 };
      acc.sum += c.budgetUsd;
      acc.count += 1;
      empSumsByPlan.set(key, acc);
    }
  }
  for (const c of cycles) {
    if (!c.isOfficialQuota) {
      const key = c.planId || '_default';
      const acc = empSumsByPlan.get(key) || empSumsByPlan.get('_default');
      if (acc && acc.count > 0) {
        const meanBudget = Number((acc.sum / acc.count).toFixed(2));
        c.budgetUsd = meanBudget;
        c.budgetRatioPct = Number(((c.costUsd / meanBudget) * 100).toFixed(1));
        c.usedPercentage = c.budgetRatioPct;
      }
    }
  }

  const cyclesCount = cycles.length;
  const officialCyclesCount = cycles.filter(c => c.isOfficialQuota).length;
  const totalCostUsd = Number(cycles.reduce((s, c) => s + c.costUsd, 0).toFixed(2));
  const avgCostUsd = cyclesCount > 0 ? Number((totalCostUsd / cyclesCount).toFixed(2)) : 0;
  const maxCostUsd = cyclesCount > 0 ? Number(Math.max(...cycles.map(c => c.costUsd)).toFixed(2)) : 0;
  const avgUsedPct =
    cyclesCount > 0
      ? Number((cycles.reduce((s, c) => s + c.usedPercentage, 0) / cyclesCount).toFixed(1))
      : 0;
  const totalTurns = cycles.reduce((s, c) => s + c.turns, 0);
  const totalTokens = cycles.reduce((s, c) => s + c.totalTokens, 0);
  const totalFiveHourWindows = cycles.reduce((s, c) => s + c.fiveHourWindowsCount, 0);
  const avgFiveHourWindows =
    cyclesCount > 0 ? Number((totalFiveHourWindows / cyclesCount).toFixed(1)) : 0;

  return {
    cyclesCount,
    officialCyclesCount,
    estimatedCyclesCount: cyclesCount - officialCyclesCount,
    totalCostUsd,
    avgCostUsd,
    maxCostUsd,
    avgUsedPct,
    totalTurns,
    totalTokens,
    totalFiveHourWindows,
    avgFiveHourWindows,
    earliestCycleStartAt: cycles.at(-1)?.cycleStartAt || null,
    latestCycleEndAt: cycles[0]?.cycleEndAt || null,
    cycles
  };
}

// Unified Weekly Cycle & Quota-Reset Resolution Engine
// Handles: (1) normal natural cycle, (2) in_cycle reset (preserves naturalResetsAt), (3) recalculate reset (new naturalResetsAt = resetAt + windowMs)
function resolveWeeklyCycleWithResets({
  poolKey,
  nowMs,
  windowMs = SEVEN_D_MS_CONST,
  baseCycleStartMs,
  baseResetsAtMs,
  baseUsedPct,
  baseUsedExact = null,
  baseNativeRemPct = null,
  baseAsOfMs = null,
  baseIsOfficial = false,
  baseSourceLabel = '',
  baseStartGraceMs = 45 * 1000,
  resetRecord = null,
  sortedTurns = [],
  defaultBudgetUsd = 100,
  initialCalibratedBudgetUsd = null,
  historicalCalibratedBudgetUsd = null,
  minBudgetCost = 0.01,
  minBudgetPct = 0.01,
  inCycleSampleResetMs = null
}) {
  const safeDefaultBudget = Math.max(0.01, Number(defaultBudgetUsd || 100));
  const fallbackHistBudget =
    (typeof initialCalibratedBudgetUsd === 'number' && initialCalibratedBudgetUsd > 0
      ? Number(initialCalibratedBudgetUsd.toFixed(2))
      : null) ||
    (typeof historicalCalibratedBudgetUsd === 'number' && historicalCalibratedBudgetUsd > 0
      ? Number(historicalCalibratedBudgetUsd.toFixed(2))
      : null);
  let budgetUsd = fallbackHistBudget || safeDefaultBudget;
  let budgetSource = fallbackHistBudget ? 'history_inferred' : 'offline_fallback';

  const ov = resetRecord?.activeOverride || null;
  let effectiveStartMs = baseCycleStartMs;
  let effectiveResetsAtMs = baseResetsAtMs;
  let naturalCycleStartMs = effectiveResetsAtMs
    ? effectiveResetsAtMs - windowMs
    : effectiveStartMs;
  let startGraceMs = baseStartGraceMs;

  let mode = 'natural';
  let source = baseIsOfficial ? 'official' : 'estimated';
  let resetAtMs = null;
  let resetNote = null;
  let hasActiveOverride = false;
  let useOfficialPct = Boolean(baseIsOfficial && typeof baseUsedPct === 'number');
  let allowBudgetCalibration = useOfficialPct;
  let finalSourceLabel = baseSourceLabel;

  // Check if an official auto-detected override is active and not yet expired
  const ovResetMs = ov?.resetAt ? Date.parse(ov.resetAt) : NaN;
  const ovNatResetMs = ov?.naturalResetsAt ? Date.parse(ov.naturalResetsAt) : NaN;
  const ovActive =
    ov &&
    ov.source === 'auto' &&
    Number.isFinite(ovResetMs) &&
    Number.isFinite(ovNatResetMs) &&
    nowMs < ovNatResetMs;

  // Also check if `lastAnchorResetsAt` exists from a past `recalculate` event when no fresh official future resetsAt is present
  const anchorMs = resetRecord?.lastAnchorResetsAt ? Date.parse(resetRecord.lastAnchorResetsAt) : NaN;
  if (!ovActive && !baseIsOfficial && Number.isFinite(anchorMs)) {
    let steppedReset = anchorMs;
    while (nowMs >= steppedReset) {
      steppedReset += windowMs;
    }
    if (!effectiveResetsAtMs || Math.abs(effectiveResetsAtMs - steppedReset) > CLUSTER_TOLERANCE_MS_CONST) {
      effectiveResetsAtMs = steppedReset;
      effectiveStartMs = steppedReset - windowMs;
      naturalCycleStartMs = effectiveStartMs;
      startGraceMs = 0;
    }
  }

  if (ovActive) {
    hasActiveOverride = true;
    mode = ov.mode === 'recalculate' ? 'recalculate' : 'in_cycle';
    source = 'auto';
    resetAtMs = ovResetMs;
    effectiveStartMs = ovResetMs;
    effectiveResetsAtMs = ovNatResetMs;
    naturalCycleStartMs = ovNatResetMs - windowMs;
    startGraceMs = 1000;

    const sameWindow =
      baseIsOfficial &&
      Number.isFinite(baseResetsAtMs) &&
      Math.abs(baseResetsAtMs - ovNatResetMs) <= CLUSTER_TOLERANCE_MS_CONST;
    useOfficialPct = Boolean(sameWindow && typeof baseUsedPct === 'number');
    allowBudgetCalibration = useOfficialPct;
    const timeTag = toLocalHMS(ovResetMs);
    resetNote =
      mode === 'in_cycle'
        ? `已自动识别周内重置 (自 ${timeTag} 起重算消耗 · 原自然重置时间不变)`
        : `已自动识别完全重置 (自 ${timeTag} 起重算新自然重置周期)`;
    finalSourceLabel = `${baseSourceLabel ? baseSourceLabel + ' · ' : ''}${mode === 'in_cycle' ? '周内重置已对齐' : '自然周期已重算'}`;
  } else if (
    inCycleSampleResetMs &&
    Number.isFinite(effectiveStartMs) &&
    Number.isFinite(effectiveResetsAtMs) &&
    inCycleSampleResetMs > effectiveStartMs + 60_000 &&
    inCycleSampleResetMs < effectiveResetsAtMs
  ) {
    // Claude Desktop plan-usage-history.json detected an intra-cycle reset within the current natural week
    mode = 'in_cycle';
    source = 'auto';
    resetAtMs = inCycleSampleResetMs;
    effectiveStartMs = inCycleSampleResetMs;
    startGraceMs = 0;
    const timeTag = toLocalHMS(inCycleSampleResetMs);
    resetNote = `检测到采样周内重置 (自 ${timeTag} 起算 · 原自然重置时间不变)`;
    finalSourceLabel = `${baseSourceLabel ? baseSourceLabel + ' · ' : ''}周内重置已对齐`;
  } else {
    // Check if there was a recent recalculate event that matches current official natural cycle
    const recentRecalc = (resetRecord?.events || []).slice().reverse().find(e =>
      e.mode === 'recalculate' &&
      e.naturalResetsAt &&
      effectiveResetsAtMs &&
      Math.abs(Date.parse(e.naturalResetsAt) - effectiveResetsAtMs) <= CLUSTER_TOLERANCE_MS_CONST
    );
    if (recentRecalc) {
      mode = 'recalculate';
      source = recentRecalc.source || 'auto';
      resetAtMs = Date.parse(recentRecalc.resetAt);
      resetNote = recentRecalc.note || '当前周期为重置后重新计算的自然周期';
    }
  }

  // Filter turns strictly inside the resolved effective weekly window
  const turns7d = sortedTurns.filter(t => t.ts >= effectiveStartMs - startGraceMs);
  const stats7d = sumTurnMetrics(turns7d);

  // Calibrate 7d budget ONLY when official percentage corresponds to the same effective segment
  let finalUsedPct = null;
  let finalUsedExact = null;
  let finalNativeRemPct = null;

  if (useOfficialPct && typeof baseUsedPct === 'number') {
    finalUsedPct = Number(baseUsedPct);
    finalUsedExact = typeof baseUsedExact === 'number' ? Number(baseUsedExact) : finalUsedPct;
    finalNativeRemPct =
      typeof baseNativeRemPct === 'number'
        ? baseNativeRemPct
        : Math.round(Math.max(0, 100 - finalUsedPct));
    if (allowBudgetCalibration && finalUsedExact >= minBudgetPct && stats7d.costUsd >= minBudgetCost) {
      budgetUsd = inferBudgetFromOfficial(stats7d.costUsd, finalUsedExact);
      budgetSource = budgetUsd ? 'live_inferred' : 'pending';
    } else if (fallbackHistBudget) {
      budgetUsd = fallbackHistBudget;
      budgetSource = 'history_inferred';
    } else {
      budgetUsd = null;
      budgetSource = 'pending';
    }
  } else {
    const estBudget = fallbackHistBudget || safeDefaultBudget;
    budgetUsd = estBudget;
    budgetSource = fallbackHistBudget ? 'history_inferred' : 'offline_fallback';
    finalUsedPct = Math.min(100, (stats7d.costUsd / estBudget) * 100);
    finalUsedExact = Number(finalUsedPct.toFixed(2));
    finalNativeRemPct = Math.round(Math.max(0, 100 - finalUsedPct));
  }

  // Count how many in-cycle resets occurred within this natural cycle
  const natStartRef = Number.isFinite(naturalCycleStartMs) ? naturalCycleStartMs : effectiveStartMs;
  const natEndRef = Number.isFinite(effectiveResetsAtMs) ? effectiveResetsAtMs : effectiveStartMs + windowMs;
  const eventCountInNaturalCycle = (resetRecord?.events || []).filter(e => {
    const rMs = Date.parse(e.resetAt);
    return (
      e.mode === 'in_cycle' &&
      Number.isFinite(rMs) &&
      rMs >= natStartRef - 60_000 &&
      rMs <= natEndRef + 60_000
    );
  }).length;

  const lastEvent = resetRecord?.events?.length ? resetRecord.events.at(-1) : null;

  const resetInfo = {
    pool: poolKey,
    mode,
    source,
    resetAt: resetAtMs ? new Date(resetAtMs).toISOString() : null,
    naturalCycleStartAt: Number.isFinite(naturalCycleStartMs) ? new Date(naturalCycleStartMs).toISOString() : new Date(effectiveStartMs).toISOString(),
    naturalResetsAt: Number.isFinite(effectiveResetsAtMs) ? new Date(effectiveResetsAtMs).toISOString() : null,
    effectiveCycleStartAt: new Date(effectiveStartMs).toISOString(),
    hasActiveOverride,
    usedOfficialSync: useOfficialPct,
    eventCountInNaturalCycle,
    note: resetNote,
    lastEvent: lastEvent
      ? {
          id: lastEvent.id,
          mode: lastEvent.mode,
          source: lastEvent.source,
          resetAt: lastEvent.resetAt,
          naturalResetsAt: lastEvent.naturalResetsAt,
          prevUsedPct: lastEvent.prevUsedPct,
          note: lastEvent.note
        }
      : null
  };

  return {
    cycle7dStartMs: effectiveStartMs,
    sevenDayResetsAtMs: effectiveResetsAtMs,
    sevenDayUsedPct: finalUsedPct,
    sevenDayUsedExact: finalUsedExact,
    sevenDayNativeRemPct: finalNativeRemPct,
    sevenDayBudgetUsd: budgetUsd,
    sevenDayBudgetSource: budgetSource,
    turns7d,
    stats7d,
    startGraceMs,
    quotaSourceLabel: finalSourceLabel,
    isOfficialPctActive: useOfficialPct,
    resetInfo
  };
}

// Reconcile any active overrides that have reached their naturalResetsAt boundary
function reconcileExpiredQuotaResets(nowMs, turnsByPool, settings, liveQuota) {
  const rs = loadQuotaResets();
  const history = loadQuotaHistory();
  let resetsDirty = false;
  let historyDirty = false;

  const planCatalog = activePricing.SUBSCRIPTION_PLANS || SUBSCRIPTION_PLANS;
  const resolvedGptPlanKey =
    (settings.gptPlanManual && settings.gptPlan && settings.gptPlan !== 'auto' ? settings.gptPlan : null) ||
    resolveGptPlanKey(liveQuota?.gpt?.planType, liveQuota?.gpt?.planDisplayName) ||
    (settings.gptPlan && settings.gptPlan !== 'auto' ? settings.gptPlan : 'plus');
  const resolvedGptPlan = getGptPlanMeta(resolvedGptPlanKey, liveQuota?.gpt?.planType, liveQuota?.gpt?.planDisplayName, liveQuota?.gpt?.billingPeriod);
  const defaultBudgets = {
    claude: (planCatalog.claude?.[settings.claudePlan || 'pro'] || planCatalog.claude.pro).sevenDayBudgetUsd,
    gpt: resolvedGptPlan.sevenDayBudgetUsd,
    'agy-gemini': (planCatalog.antigravity?.[settings.antigravityPlan || 'ultra5x'] || Object.values(planCatalog.antigravity)[0]).sevenDayBudgetUsd,
    'agy-tp': (planCatalog.antigravity?.[settings.antigravityPlan || 'ultra5x'] || Object.values(planCatalog.antigravity)[0]).thirdParty7dBudgetUsd || 31.1
  };

  for (const poolKey of WEEKLY_POOL_KEYS) {
    const pState = rs.pools[poolKey];
    const ov = pState?.activeOverride;
    if (!ov || !ov.naturalResetsAt) continue;

    const natEndMs = Date.parse(ov.naturalResetsAt);
    const startMs = Date.parse(ov.cycleStartAt || ov.resetAt);
    if (Number.isNaN(natEndMs) || nowMs < natEndMs) continue;

    // Override period has naturally expired! Archive that post-reset segment if it had turns or non-zero usage
    const turns = (turnsByPool[poolKey] || []).filter(t => t.ts >= startMs && t.ts < natEndMs);
    const cost = turns.reduce((s, t) => s + t.totalCostUsd, 0);
    const budget = Math.max(0.01, Number(defaultBudgets[poolKey] || 100));
    let finalUsedPct = Math.min(100, (cost / budget) * 100);

    // Check if liveQuota still holds a matching snapshot for that expired window
    const liveSnaps =
      poolKey === 'claude'
        ? extractPoolSnapshotsFromPayload('claude', liveQuota.claude)
        : poolKey === 'gpt'
        ? extractPoolSnapshotsFromPayload('gpt', liveQuota.gpt)
        : extractPoolSnapshotsFromPayload('antigravity', liveQuota.antigravity).filter(s => s.poolKey === poolKey);
    const matchingLive = liveSnaps.find(s => Math.abs(s.resetsAtMs - natEndMs) <= CLUSTER_TOLERANCE_MS_CONST);
    if (matchingLive && typeof matchingLive.usedPercentage === 'number') {
      finalUsedPct = Math.max(finalUsedPct, matchingLive.usedPercentage);
    }

    if (turns.length > 0 || finalUsedPct > 0) {
      const sealed = sealCycleSegmentToHistory(history[poolKey], {
        archiveStartMs: startMs,
        archiveEndMs: natEndMs,
        naturalResetsAtMs: natEndMs,
        usedPct: Number(finalUsedPct.toFixed(1)),
        mode: ov.mode === 'recalculate' ? 'recalculate' : 'in_cycle',
        resetSource: 'auto',
        eventId: `${ov.eventId}_end`,
        sourceLabel: ov.mode === 'recalculate' ? '重算自然周期已结束' : '周内重置后段已结束',
        existingNatResetToReplaceMs: natEndMs
      });
      if (sealed.dirty) historyDirty = true;
    }

    if (ov.mode === 'recalculate') {
      pState.lastAnchorResetsAt = new Date(natEndMs).toISOString();
    }
    pState.activeOverride = null;
    resetsDirty = true;
  }

  if (historyDirty) saveQuotaHistory(history);
  if (resetsDirty) saveQuotaResets(rs);
  return { quotaResets: rs, quotaHistory: history };
}

function createTpsTracker(trackSamples = false) {
  return {
    timedTurns: 0,
    timedOutputTokens: 0,
    timedDurationMs: 0,
    peakTps: 0,
    thinkingTimedTurns: 0,
    thinkingTimedTokens: 0,
    thinkingTimedDurationMs: 0,
    samples: trackSamples ? [] : null
  };
}

function addTurnToTpsTracker(tracker, turn) {
  if (turn.durationMs > 0 && turn.outputTokens > 0 && turn.tps > 0) {
    tracker.timedTurns += 1;
    tracker.timedOutputTokens += turn.outputTokens;
    tracker.timedDurationMs += turn.durationMs;
    if (turn.outputTokens >= 30 && turn.tps > tracker.peakTps) {
      tracker.peakTps = turn.tps;
    } else if (tracker.peakTps === 0 && turn.tps > tracker.peakTps) {
      tracker.peakTps = turn.tps;
    }
    if (tracker.samples) {
      const ts = turn._ts !== undefined ? turn._ts : turn.timestamp ? Date.parse(turn.timestamp) : 0;
      tracker.samples.push({
        ts: Number.isNaN(ts) ? 0 : ts,
        tps: turn.tps,
        out: turn.outputTokens
      });
    }
  }
  if (turn.thinkingDurationMs > 0 && turn.thinkingTokens > 0 && turn.thinkingTps > 0) {
    tracker.thinkingTimedTurns += 1;
    tracker.thinkingTimedTokens += turn.thinkingTokens;
    tracker.thinkingTimedDurationMs += turn.thinkingDurationMs;
  }
}

function finalizeTpsTracker(tracker, { includeTrend = false, maxTrendPoints = 20 } = {}) {
  const avgTps =
    tracker.timedDurationMs > 0
      ? Number((tracker.timedOutputTokens / (tracker.timedDurationMs / 1000)).toFixed(1))
      : 0;
  const avgThinkingTps =
    tracker.thinkingTimedDurationMs > 0
      ? Number((tracker.thinkingTimedTokens / (tracker.thinkingTimedDurationMs / 1000)).toFixed(1))
      : 0;
  const result = {
    timedTurns: tracker.timedTurns,
    avgTps,
    peakTps: Number(tracker.peakTps.toFixed(1)),
    avgThinkingTps
  };
  if (includeTrend && tracker.samples) {
    const sorted = tracker.samples
      .slice()
      .sort((a, b) => a.ts - b.ts);
    const substantial = sorted.filter(s => s.out >= 15);
    const source = substantial.length >= 2 ? substantial : sorted;
    result.tpsTrend = source.slice(-maxTrendPoints).map(s => Number(s.tps.toFixed(1)));
  }
  return result;
}

function sumTurnMetrics(arr) {
  const tpsTracker = createTpsTracker();
  const base = arr.reduce(
    (acc, item) => {
      acc.turns += 1;
      acc.inputTokens += item.inputTokens;
      acc.cacheCreationTokens += item.cacheCreationTokens;
      acc.cacheReadTokens += item.cacheReadTokens;
      acc.outputTokens += item.outputTokens;
      acc.totalTokens +=
        item.inputTokens + item.cacheCreationTokens + item.cacheReadTokens + item.outputTokens;
      acc.costUsd += item.totalCostUsd;
      acc.cacheSavingsUsd += item.cacheSavingsUsd;
      addTurnToTpsTracker(tpsTracker, item);
      return acc;
    },
    {
      turns: 0,
      inputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      cacheSavingsUsd: 0
    }
  );
  return { ...base, ...finalizeTpsTracker(tpsTracker) };
}

// 5. Compute subscription quota status + exact cycle boundaries for Claude & Antigravity
function computeClaudeQuota(allTurns, settings, liveQuotaEntry, officialHistory, quotaHistoryRecords = [], quotaResetRecord = null) {
  const nowMs = Date.now();
  const FIVE_H_MS = 5 * 3600 * 1000;
  const SEVEN_D_MS = 7 * 24 * 3600 * 1000;
  const THIRTY_D_MS = 30 * 24 * 3600 * 1000;

  const sortedTurns = [];
  for (let i = 0; i < allTurns.length; i++) {
    const t = allTurns[i];
    if (t.ts === undefined) t.ts = t._ts !== undefined ? t._ts : Date.parse(t.timestamp);
    if (!Number.isNaN(t.ts)) sortedTurns.push(t);
  }
  sortedTurns.sort((a, b) => a.ts - b.ts);

  const planCatalog = (activePricing.SUBSCRIPTION_PLANS || SUBSCRIPTION_PLANS).claude;
  const selectedPlanKey = settings.claudePlan || 'pro';
  const plan = planCatalog[selectedPlanKey] || planCatalog.pro;

  let fiveHourBudgetUsd = settings.customClaude5hUsd || plan.fiveHourBudgetUsd;
  let calibrated7dBudgetUsd = plan.sevenDayBudgetUsd;

  const samples = officialHistory?.samples || [];
  let isOfficialLiveQuota = false;
  let quotaSourceLabel = '离散 5h/7d 周期测算 · 按 message.id 去重';

  let cycle5hStartMs = null;
  let fiveHourResetsAtMs = null;
  let fiveHourUsedPct = null;

  let baseCycle7dStartMs = null;
  let base7dResetsAtMs = null;
  let base7dUsedPct = null;
  let base7dAsOfMs = null;
  let base7dIsOfficial = false;
  let base7dStartGraceMs = 45 * 1000;

  // Step A: Use Claude Desktop official `plan-usage-history.json` if available
  if (samples.length > 0) {
    // 1. Calibrate 5-hour equivalent USD budget from historical 5h ramps (0% -> >=25%)
    if (!settings.customClaude5hUsd) {
      const rampBudgets = [];
      let rampStartMs = null;
      for (let i = 1; i < samples.length; i++) {
        if (samples[i - 1].u.fh === 0 && samples[i].u.fh > 0) {
          rampStartMs = samples[i - 1].t;
        }
        if (
          rampStartMs &&
          samples[i].u.fh >= 25 &&
          (i + 1 === samples.length || samples[i + 1].u.fh < samples[i].u.fh)
        ) {
          const c = sortedTurns
            .filter(t => t.ts >= rampStartMs && t.ts <= samples[i].t)
            .reduce((s, t) => s + t.totalCostUsd, 0);
          if (c > 1) {
            rampBudgets.push(c / (samples[i].u.fh / 100));
          }
          rampStartMs = null;
        }
      }
      if (rampBudgets.length >= 3) {
        rampBudgets.sort((a, b) => a - b);
        fiveHourBudgetUsd = Number(rampBudgets[Math.floor(rampBudgets.length / 2)].toFixed(2));
      }
    }

    // 2. Pinpoint exact current 7-day cycle boundary from `u.sd` resets
    let last7dResetIdx = 0;
    for (let i = 1; i < samples.length; i++) {
      const prevSd = samples[i - 1].u.sd;
      const currSd = samples[i].u.sd;
      if (typeof prevSd === 'number' && typeof currSd === 'number') {
        if (currSd < prevSd - 4 || (currSd === 0 && prevSd > 0)) {
          last7dResetIdx = i;
        }
      }
    }
    let start7dIdx = last7dResetIdx;
    while (
      start7dIdx + 1 < samples.length &&
      samples[start7dIdx].u.sd === 0 &&
      samples[start7dIdx + 1].u.sd === 0
    ) {
      start7dIdx++;
    }
    const raw7dAnchorMs =
      samples[start7dIdx].u.sd === 0
        ? samples[start7dIdx].t
        : samples[last7dResetIdx - 1]?.t || samples[last7dResetIdx].t;
    const candidate7dTurns = sortedTurns.filter(t => t.ts >= raw7dAnchorMs);
    baseCycle7dStartMs = candidate7dTurns[0]?.ts || raw7dAnchorMs;
    // If more than 7 days have passed since baseCycle7dStartMs without a new sample, roll forward by 7d steps
    while (nowMs >= baseCycle7dStartMs + SEVEN_D_MS) {
      baseCycle7dStartMs += SEVEN_D_MS;
    }
    base7dResetsAtMs = baseCycle7dStartMs + SEVEN_D_MS;

    const latestSample = samples.at(-1);
    if (latestSample.t >= baseCycle7dStartMs && typeof latestSample.u.sd === 'number') {
      const costAtSample7d = sortedTurns
        .filter(t => t.ts >= baseCycle7dStartMs && t.ts <= latestSample.t)
        .reduce((s, t) => s + t.totalCostUsd, 0);
      if (latestSample.u.sd >= 8 && costAtSample7d > 5) {
        calibrated7dBudgetUsd = Number((costAtSample7d / (latestSample.u.sd / 100)).toFixed(2));
      }
      const deltaCostAfter7d = sortedTurns
        .filter(t => t.ts > latestSample.t)
        .reduce((s, t) => s + t.totalCostUsd, 0);
      base7dUsedPct = Math.min(
        100,
        latestSample.u.sd + (deltaCostAfter7d / calibrated7dBudgetUsd) * 100
      );
      base7dAsOfMs = latestSample.t;
      base7dIsOfficial = true;
      isOfficialLiveQuota = true;
    }

    // 3. Pinpoint exact current 5-hour cycle boundary from `u.fh` resets
    let last5hResetIdx = 0;
    for (let i = 1; i < samples.length; i++) {
      if (typeof samples[i].u.fh === 'number' && typeof samples[i - 1].u.fh === 'number') {
        if (samples[i].u.fh < samples[i - 1].u.fh) {
          last5hResetIdx = i;
        }
      }
    }
    let start5hIdx = last5hResetIdx;
    while (
      start5hIdx + 1 < samples.length &&
      samples[start5hIdx].u.fh === 0 &&
      samples[start5hIdx + 1].u.fh === 0
    ) {
      start5hIdx++;
    }
    const atResetSample = samples[start5hIdx];
    if (atResetSample.u.fh === 0) {
      const turnsAfterZero = sortedTurns.filter(t => t.ts >= atResetSample.t);
      cycle5hStartMs = turnsAfterZero[0]?.ts || null;
    } else {
      const prevSampleT = samples[start5hIdx - 1]?.t || atResetSample.t - 15 * 60 * 1000;
      const targetInitialCost = (atResetSample.u.fh / 100) * fiveHourBudgetUsd;
      const intervalTurns = sortedTurns.filter(t => t.ts > prevSampleT && t.ts <= atResetSample.t);
      let accCost = 0;
      let chosenStart = atResetSample.t;
      for (let i = intervalTurns.length - 1; i >= 0; i--) {
        accCost += intervalTurns[i].totalCostUsd;
        chosenStart = intervalTurns[i].ts;
        if (accCost >= targetInitialCost * 1.35) break;
      }
      cycle5hStartMs = chosenStart;
    }

    if (cycle5hStartMs && nowMs < cycle5hStartMs + FIVE_H_MS) {
      fiveHourResetsAtMs = cycle5hStartMs + FIVE_H_MS;
      if (latestSample.t >= cycle5hStartMs && typeof latestSample.u.fh === 'number') {
        const deltaCostAfter5h = sortedTurns
          .filter(t => t.ts > latestSample.t)
          .reduce((s, t) => s + t.totalCostUsd, 0);
        fiveHourUsedPct = Math.min(
          100,
          latestSample.u.fh + (deltaCostAfter5h / fiveHourBudgetUsd) * 100
        );
        isOfficialLiveQuota = true;
      }
    } else if (cycle5hStartMs) {
      const postExpiryTurns = sortedTurns.filter(t => t.ts >= cycle5hStartMs + FIVE_H_MS);
      const discrete = findDiscreteCycleWindow(postExpiryTurns, FIVE_H_MS, nowMs);
      cycle5hStartMs = discrete.cycleStartMs;
      fiveHourResetsAtMs = discrete.resetsAtMs;
      if (discrete.turnsInCycle.length === 0) {
        fiveHourUsedPct = 0;
        isOfficialLiveQuota = true;
      }
    }

    const sampleTimeStr = toLocalHMS(latestSample.t);
    quotaSourceLabel = `已直连 Claude Desktop 官方配额记录 (同步于 ${sampleTimeStr} ${getTzLabel()}) · 周期已对齐`;
  }

  // Step B: Override with Claude OAuth API or Claude Code statusLine live quota if fresher
  if (liveQuotaEntry?.fiveHour?.resetsAt) {
    const resetMs = parseResetTimestampMs(liveQuotaEntry.fiveHour.resetsAt);
    if (!Number.isNaN(resetMs) && resetMs > nowMs) {
      fiveHourResetsAtMs = resetMs;
      cycle5hStartMs = resetMs - FIVE_H_MS;
      if (typeof liveQuotaEntry.fiveHour.usedPercentage === 'number') {
        fiveHourUsedPct = liveQuotaEntry.fiveHour.usedPercentage;
        isOfficialLiveQuota = true;
      }
    }
  }
  let liveIsSameActiveCycle = false;
  if (liveQuotaEntry?.sevenDay) {
    const sdEntry = liveQuotaEntry.sevenDay;
    const reset7dMs = parseResetTimestampMs(sdEntry.resetsAt);
    if (!Number.isNaN(reset7dMs)) {
      let effReset7dMs = reset7dMs;
      while (nowMs >= effReset7dMs) {
        effReset7dMs += SEVEN_D_MS;
      }
      const winStartMs = sdEntry.windowStartedAt ? Date.parse(sdEntry.windowStartedAt) : NaN;
      base7dResetsAtMs = effReset7dMs;
      baseCycle7dStartMs =
        !Number.isNaN(winStartMs) && effReset7dMs === reset7dMs
          ? winStartMs
          : effReset7dMs - SEVEN_D_MS;
      liveIsSameActiveCycle = effReset7dMs === reset7dMs;
      base7dStartGraceMs = 0;
    } else {
      liveIsSameActiveCycle = true;
    }
    if (liveIsSameActiveCycle && typeof sdEntry.usedPercentage === 'number') {
      base7dUsedPct = sdEntry.usedPercentage;
      base7dAsOfMs = parseResetTimestampMs(sdEntry.asOf || liveQuotaEntry.updatedAt) || nowMs;
      base7dIsOfficial = true;
      isOfficialLiveQuota = true;
    } else if (!liveIsSameActiveCycle) {
      // Previous official live cycle expired; reset sample-derived stale 7d percentage unless samples cover the new cycle
      if (!base7dAsOfMs || base7dAsOfMs < baseCycle7dStartMs) {
        base7dUsedPct = null;
        base7dIsOfficial = false;
      }
    }
  }
  if (liveQuotaEntry?.source === 'claude_oauth_api' && isOfficialLiveQuota) {
    const syncTs = liveQuotaEntry.sevenDay?.asOf || liveQuotaEntry.updatedAt || new Date(nowMs).toISOString();
    quotaSourceLabel = `已直连 Claude 官方 OAuth 实时配额 (同步于 ${toLocalHMS(syncTs)} ${getTzLabel()}) · 周期已对齐`;
  } else if (liveQuotaEntry?.source === 'claude_oauth_api' && !liveIsSameActiveCycle && liveQuotaEntry?.sevenDay?.resetsAt) {
    const syncTs = liveQuotaEntry.sevenDay?.asOf || liveQuotaEntry.updatedAt || new Date(nowMs).toISOString();
    quotaSourceLabel = `已按 Claude OAuth 周期对齐 (上期同步于 ${toLocalHMS(syncTs)} ${getTzLabel()}) · 本期按消费估算`;
  } else if (isOfficialLiveQuota && (liveQuotaEntry?.fiveHour?.usedPercentage != null || liveQuotaEntry?.sevenDay?.usedPercentage != null)) {
    quotaSourceLabel = '已直连 Claude Code StatusLine 实时配额与重置周期';
  }

  // Detect any intra-cycle reset inside current natural week from Claude Desktop samples
  let inCycleSampleResetMs = null;
  if (samples.length > 1 && baseCycle7dStartMs && base7dResetsAtMs) {
    for (let i = 1; i < samples.length; i++) {
      const prevSd = samples[i - 1].u.sd;
      const currSd = samples[i].u.sd;
      const tMs = samples[i].t;
      if (
        tMs > baseCycle7dStartMs + 60_000 &&
        tMs < base7dResetsAtMs &&
        typeof prevSd === 'number' &&
        typeof currSd === 'number' &&
        ((prevSd >= 5 && currSd <= 1) || prevSd - currSd >= 15)
      ) {
        inCycleSampleResetMs = tMs;
      }
    }
  }

  // Step C: Fallback to discrete cycle windows if no official history
  if (!cycle5hStartMs) {
    const discrete5h = findDiscreteCycleWindow(sortedTurns, FIVE_H_MS, nowMs);
    cycle5hStartMs = discrete5h.cycleStartMs;
    fiveHourResetsAtMs = discrete5h.resetsAtMs;
  }
  if (!baseCycle7dStartMs) {
    const discrete7d = findDiscreteCycleWindow(sortedTurns, SEVEN_D_MS, nowMs);
    baseCycle7dStartMs = discrete7d.cycleStartMs;
    base7dResetsAtMs = discrete7d.resetsAtMs;
  }

  const turns5h = sortedTurns.filter(t => t.ts >= cycle5hStartMs);
  const turns30d = sortedTurns.filter(t => t.ts >= nowMs - THIRTY_D_MS);
  const stats5h = sumTurnMetrics(turns5h);
  const stats30d = sumTurnMetrics(turns30d);

  const claudeHist5hBudget = quotaResetRecord?.lastCalibrated5hBudgetUsd || null;
  const claudeHist7dBudget = quotaResetRecord?.lastCalibrated7dBudgetUsd || null;
  let fiveHourBudgetSource = settings.customClaude5hUsd ? 'custom' : 'offline_fallback';
  if (settings.customClaude5hUsd) {
    fiveHourBudgetUsd = settings.customClaude5hUsd;
    fiveHourBudgetSource = 'custom';
  } else if (isOfficialLiveQuota && typeof fiveHourUsedPct === 'number') {
    const inferred5h = inferBudgetFromOfficial(stats5h.costUsd, fiveHourUsedPct);
    if (inferred5h) {
      fiveHourBudgetUsd = inferred5h;
      fiveHourBudgetSource = 'live_inferred';
    } else if (claudeHist5hBudget) {
      fiveHourBudgetUsd = claudeHist5hBudget;
      fiveHourBudgetSource = 'history_inferred';
    } else {
      fiveHourBudgetUsd = null;
      fiveHourBudgetSource = 'pending';
    }
  } else if (fiveHourUsedPct === null) {
    const est5h = claudeHist5hBudget || plan.fiveHourBudgetUsd;
    fiveHourBudgetUsd = est5h;
    fiveHourBudgetSource = claudeHist5hBudget ? 'history_inferred' : 'offline_fallback';
    fiveHourUsedPct = Math.min(100, (stats5h.costUsd / est5h) * 100);
  }

  // Step D: Resolve active reset overrides (in_cycle vs recalculate) and compute 7d metrics
  const resolved7d = resolveWeeklyCycleWithResets({
    poolKey: 'claude',
    nowMs,
    windowMs: SEVEN_D_MS,
    baseCycleStartMs: baseCycle7dStartMs,
    baseResetsAtMs: base7dResetsAtMs,
    baseUsedPct: base7dUsedPct,
    baseAsOfMs: base7dAsOfMs,
    baseIsOfficial: base7dIsOfficial,
    baseSourceLabel: quotaSourceLabel,
    baseStartGraceMs: base7dStartGraceMs,
    resetRecord: quotaResetRecord,
    sortedTurns,
    defaultBudgetUsd: plan.sevenDayBudgetUsd,
    initialCalibratedBudgetUsd: calibrated7dBudgetUsd !== plan.sevenDayBudgetUsd ? calibrated7dBudgetUsd : null,
    historicalCalibratedBudgetUsd: claudeHist7dBudget,
    minBudgetCost: 0.01,
    minBudgetPct: 0.01,
    inCycleSampleResetMs
  });

  const cycle7dStartMs = resolved7d.cycle7dStartMs;
  const sevenDayResetsAtMs = resolved7d.sevenDayResetsAtMs;
  const sevenDayUsedPct = resolved7d.sevenDayUsedPct;
  const sevenDayBudgetUsd = resolved7d.sevenDayBudgetUsd;
  const sevenDayBudgetSource = resolved7d.sevenDayBudgetSource;
  const stats7d = resolved7d.stats7d;
  quotaSourceLabel = resolved7d.quotaSourceLabel || quotaSourceLabel;

  rememberCalibratedBudget('claude', {
    sevenDay: sevenDayBudgetSource === 'live_inferred' ? sevenDayBudgetUsd : null,
    fiveHour: fiveHourBudgetSource === 'live_inferred' ? fiveHourBudgetUsd : null
  });

  const roiMultiplier = plan.monthlyPriceUsd > 0 ? stats30d.costUsd / plan.monthlyPriceUsd : 0;

  const dailyBreakdown = buildWeeklyDailyBreakdown({
    sortedTurns,
    cycle7dStartMs,
    sevenDayResetsAtMs,
    sevenDayUsedPct,
    sevenDayBudgetUsd,
    fiveHourBudgetUsd,
    nowMs,
    startGraceMs: resolved7d.startGraceMs,
    resetInfo: resolved7d.resetInfo
  });

  // Reconstruct historical weekly cycles from quota_history.json + plan-usage-history.json + expired liveQuota
  const historyRecords = historyRecordsToOfficialPastCycles(quotaHistoryRecords, 'Claude OAuth 官方记录');
  if (liveQuotaEntry?.sevenDay?.resetsAt && typeof liveQuotaEntry.sevenDay.usedPercentage === 'number') {
    const lrMs = parseResetTimestampMs(liveQuotaEntry.sevenDay.resetsAt);
    if (!Number.isNaN(lrMs) && lrMs <= cycle7dStartMs + 15 * 60_000) {
      const lwStart = liveQuotaEntry.sevenDay.windowStartedAt ? Date.parse(liveQuotaEntry.sevenDay.windowStartedAt) : NaN;
      historyRecords.push({
        startMs: !Number.isNaN(lwStart) && lwStart < lrMs ? lwStart : lrMs - SEVEN_D_MS,
        endMs: lrMs,
        naturalResetsAtMs: lrMs,
        usedPct: liveQuotaEntry.sevenDay.usedPercentage,
        sourceLabel: 'Claude OAuth 官方记录',
        isResetArchive: false,
        resetMode: 'natural',
        resetSource: 'official'
      });
    }
  }

  const sampleSegments = [];
  if (samples.length > 0) {
    let curSeg = [];
    for (const s of samples) {
      if (typeof s?.u?.sd !== 'number') continue;
      if (curSeg.length > 0 && (s.u.sd < curSeg.at(-1).u.sd - 2 || (s.u.sd === 0 && curSeg.at(-1).u.sd > 0))) {
        sampleSegments.push(curSeg);
        curSeg = [];
      }
      curSeg.push(s);
    }
    if (curSeg.length > 0) sampleSegments.push(curSeg);
  }

  const knownLaterBoundaries = [
    ...historyRecords.map(h => h.startMs),
    cycle7dStartMs
  ].filter(v => Number.isFinite(v)).sort((a, b) => a - b);

  const claudeOfficialPastCycles = [...historyRecords];
  for (let i = 0; i < sampleSegments.length; i++) {
    const seg = sampleSegments[i];
    const nextSeg = sampleSegments[i + 1];
    const lastSample = seg.at(-1);
    let segEndMs = nextSeg ? nextSeg[0].t : knownLaterBoundaries.find(b => b > lastSample.t) || seg[0].t + SEVEN_D_MS;
    if (segEndMs > cycle7dStartMs) segEndMs = cycle7dStartMs;
    if (segEndMs <= seg[0].t + 60_000) continue;

    const segStartMs =
      seg[0].u.sd === 0
        ? seg[0].t
        : Math.max(sortedTurns[0]?.ts || segEndMs - SEVEN_D_MS, segEndMs - SEVEN_D_MS);
    const deltaCost = sortedTurns
      .filter(t => t.ts > lastSample.t && t.ts < segEndMs)
      .reduce((s, t) => s + t.totalCostUsd, 0);
    const usedPct = Math.min(100, lastSample.u.sd + (deltaCost / Math.max(1, sevenDayBudgetUsd)) * 100);

    const isSegInCycle = nextSeg && segEndMs - segStartMs < SEVEN_D_MS - 3 * 3600 * 1000;
    claudeOfficialPastCycles.push({
      startMs: segStartMs,
      endMs: segEndMs,
      naturalResetsAtMs: isSegInCycle ? sevenDayResetsAtMs || segEndMs : segEndMs,
      usedPct: Number(usedPct.toFixed(1)),
      sourceLabel: 'Claude Desktop 官方配额记录',
      isResetArchive: isSegInCycle,
      resetMode: isSegInCycle ? 'in_cycle' : 'natural',
      resetSource: 'official'
    });
  }

  const weeklyHistory = buildWeeklyHistoryCycles({
    sortedTurns,
    currentCycleStartMs: cycle7dStartMs,
    sevenDayBudgetUsd,
    fiveHourBudgetUsd,
    officialPastCycles: claudeOfficialPastCycles,
    nowMs,
    currentResetMode: resolved7d.resetInfo.mode
  });

  const claude5hSource =
    liveQuotaEntry?.fiveHour?.resetsAt && parseResetTimestampMs(liveQuotaEntry.fiveHour.resetsAt) > nowMs
      ? 'official_live'
      : samples.length > 0 && isOfficialLiveQuota
      ? 'official_cached'
      : 'estimated';
  const claude7dSource = resolved7d.isOfficialPctActive
    ? 'official_live'
    : liveQuotaEntry?.sevenDay?.resetsAt || samples.length > 0
    ? 'official_cached'
    : 'estimated';
  const claudeSyncedAt =
    liveQuotaEntry?.syncedAt ||
    liveQuotaEntry?.sevenDay?.asOf ||
    liveQuotaEntry?.updatedAt ||
    (samples.length > 0 ? new Date(samples.at(-1).t).toISOString() : null);

  return {
    platform: 'claude',
    planId: plan.id,
    planName: plan.name,
    monthlyPriceUsd: plan.monthlyPriceUsd,
    fiveHourBudgetUsd: typeof fiveHourBudgetUsd === 'number' ? Number(fiveHourBudgetUsd.toFixed(2)) : null,
    sevenDayBudgetUsd: typeof sevenDayBudgetUsd === 'number' ? Number(sevenDayBudgetUsd.toFixed(2)) : null,
    fiveHourBudgetSource,
    sevenDayBudgetSource,
    isOfficialLiveQuota: isOfficialLiveQuota || resolved7d.isOfficialPctActive,
    quotaSourceLabel,
    accountEmail: officialHistory?.accountInfo?.email || null,
    syncDiagnostic: quotaSyncDiagnostics.claude,
    fiveHour: {
      ...stats5h,
      usedPercentage: Number(fiveHourUsedPct.toFixed(1)),
      remainingPercentage: Number(Math.max(0, 100 - fiveHourUsedPct).toFixed(1)),
      cycleStartAt: new Date(cycle5hStartMs).toISOString(),
      resetsAt: fiveHourResetsAtMs ? new Date(fiveHourResetsAtMs).toISOString() : null,
      resetSource: claude5hSource,
      resetSourceLabel:
        claude5hSource === 'official_live'
          ? 'Claude 官方 OAuth 实时直连'
          : claude5hSource === 'official_cached'
          ? 'Claude Desktop 官方历史对齐'
          : '本地 5H 离散窗口推算',
      syncedAt: claudeSyncedAt
    },
    sevenDay: {
      ...stats7d,
      usedPercentage: Number(sevenDayUsedPct.toFixed(1)),
      remainingPercentage: Number(Math.max(0, 100 - sevenDayUsedPct).toFixed(1)),
      cycleStartAt: new Date(cycle7dStartMs).toISOString(),
      resetsAt: sevenDayResetsAtMs ? new Date(sevenDayResetsAtMs).toISOString() : null,
      resetSource: claude7dSource,
      resetSourceLabel:
        claude7dSource === 'official_live'
          ? 'Claude 官方实时直连'
          : claude7dSource === 'official_cached'
          ? 'Claude 官方周期顺延对齐'
          : '本地 7D 离散周期推算',
      syncedAt: claudeSyncedAt,
      resetInfo: resolved7d.resetInfo,
      dailyBreakdown,
      weeklyHistory
    },
    thirtyDay: {
      ...stats30d,
      roiMultiplier: Number(roiMultiplier.toFixed(2)),
      roiPercentage: Math.round(roiMultiplier * 100)
    }
  };
}

function computeAntigravityQuota(allTurns, settings, liveQuotaEntry, quotaHistoryMap = {}, quotaResetsMap = {}) {
  const nowMs = Date.now();
  const FIVE_H_MS = 5 * 3600 * 1000;
  const SEVEN_D_MS = 7 * 24 * 3600 * 1000;
  const THIRTY_D_MS = 30 * 24 * 3600 * 1000;
  const START_GRACE_MS = 45 * 1000; // Include the triggering turn whose created_at precedes server stream-end resetTime by a few seconds

  const sortedTurns = [];
  for (let i = 0; i < allTurns.length; i++) {
    const t = allTurns[i];
    if (t.ts === undefined) t.ts = t._ts !== undefined ? t._ts : Date.parse(t.timestamp);
    if (!Number.isNaN(t.ts)) sortedTurns.push(t);
  }
  sortedTurns.sort((a, b) => a.ts - b.ts);

  // Exclude external API / Vertex AI / local gateway calls and OMP Gemini extra-subscription calls
  // from Antigravity subscription quota pools so official 5H/7D inference stays pure.
  const externalTurns = sortedTurns.filter(t => Boolean(t.isExternalApi));
  const geminiExtraSubTurns = sortedTurns.filter(t => Boolean(t.isGeminiExtraSub) && !t.isExternalApi);
  const subscriptionTurns = sortedTurns.filter(t => !t.isExternalApi && !t.isGeminiExtraSub);

  // Separate subscription turns into Gemini native pool vs Third-Party (Claude & GPT) pool
  const geminiTurns = subscriptionTurns.filter(t => !isThirdPartyAgyModel(t.model));
  const thirdPartyTurns = subscriptionTurns.filter(t => isThirdPartyAgyModel(t.model));

  const planCatalog = (activePricing.SUBSCRIPTION_PLANS || SUBSCRIPTION_PLANS).antigravity;
  let selectedPlanKey = settings.antigravityPlan || 'ultra5x';
  if (
    liveQuotaEntry?.userTierId === 'g1-ultra-lite-tier' &&
    selectedPlanKey === 'ultra'
  ) {
    selectedPlanKey = 'ultra5x';
  }
  const plan = planCatalog[selectedPlanKey] || planCatalog.ultra5x || Object.values(planCatalog)[0];

  let fiveHourBudgetUsd = settings.customAgy5hUsd || plan.fiveHourBudgetUsd;
  let thirdParty5hBudgetUsd = plan.thirdParty5hBudgetUsd || 15.6;

  let isOfficialLiveQuota = false;
  let quotaSourceLabel = '离散 5h/7d 周期测算 · brain/*/transcript.jsonl';

  // --- 1. Gemini Models Pool (5h & 7d Weekly) ---
  let cycle5hStartMs = null;
  let fiveHourResetsAtMs = null;
  let fiveHourUsedPct = null;
  let fiveHourUsedExact = null;
  let fiveHourNativeRemPct = null;

  const gemini5hBucket = liveQuotaEntry?.pools?.gemini || liveQuotaEntry?.fiveHour;
  if (gemini5hBucket?.resetsAt) {
    const resetMs = Date.parse(gemini5hBucket.resetsAt);
    if (!Number.isNaN(resetMs) && resetMs > nowMs) {
      fiveHourResetsAtMs = resetMs;
      cycle5hStartMs = resetMs - FIVE_H_MS;
      if (typeof gemini5hBucket.usedPercentage === 'number') {
        fiveHourUsedPct = gemini5hBucket.usedPercentage;
        fiveHourUsedExact = gemini5hBucket.usedPercentageExact ?? gemini5hBucket.usedPercentage;
        fiveHourNativeRemPct =
          gemini5hBucket.nativeRemainingPct ?? Math.round(100 - fiveHourUsedPct);
        isOfficialLiveQuota = true;
        const tierTag = liveQuotaEntry.userTierId ? ` (${liveQuotaEntry.userTierId})` : '';
        quotaSourceLabel = `已直连 Antigravity LanguageServer 官方配额${tierTag} · 含 Gemini 与 Claude/GPT 双池`;
      }
    }
  }
  if (!cycle5hStartMs) {
    const discrete5h = findDiscreteCycleWindow(geminiTurns, FIVE_H_MS, nowMs);
    cycle5hStartMs = discrete5h.cycleStartMs;
    fiveHourResetsAtMs = discrete5h.resetsAtMs;
  }

  let baseGem7dStartMs = null;
  let baseGem7dResetsAtMs = null;
  let baseGem7dUsedPct = null;
  let baseGem7dUsedExact = null;
  let baseGem7dNativeRemPct = null;
  let baseGem7dIsOfficial = false;
  const gemAsOfMs = liveQuotaEntry?.updatedAt ? Date.parse(liveQuotaEntry.updatedAt) : null;

  const geminiWeeklyBucket = liveQuotaEntry?.pools?.geminiWeekly;
  if (geminiWeeklyBucket?.resetsAt) {
    const reset7dMs = Date.parse(geminiWeeklyBucket.resetsAt);
    if (!Number.isNaN(reset7dMs) && reset7dMs > nowMs) {
      baseGem7dResetsAtMs = reset7dMs;
      baseGem7dStartMs = reset7dMs - SEVEN_D_MS;
      if (typeof geminiWeeklyBucket.usedPercentage === 'number') {
        baseGem7dUsedPct = geminiWeeklyBucket.usedPercentage;
        baseGem7dUsedExact =
          geminiWeeklyBucket.usedPercentageExact ?? geminiWeeklyBucket.usedPercentage;
        baseGem7dNativeRemPct =
          geminiWeeklyBucket.nativeRemainingPct ?? Math.round(100 - baseGem7dUsedPct);
        baseGem7dIsOfficial = true;
      }
    }
  }
  if (!baseGem7dStartMs) {
    const discrete7d = findDiscreteCycleWindow(geminiTurns, SEVEN_D_MS, nowMs);
    baseGem7dStartMs = discrete7d.cycleStartMs;
    baseGem7dResetsAtMs = discrete7d.resetsAtMs;
  }

  const turns5h = geminiTurns.filter(t => t.ts >= cycle5hStartMs - START_GRACE_MS);
  const turns30d = subscriptionTurns.filter(t => t.ts >= nowMs - THIRTY_D_MS);
  const stats5h = sumTurnMetrics(turns5h);
  const stats30d = sumTurnMetrics(turns30d);

  const gemHist5hBudget = quotaResetsMap['agy-gemini']?.lastCalibrated5hBudgetUsd || null;
  const gemHist7dBudget = quotaResetsMap['agy-gemini']?.lastCalibrated7dBudgetUsd || null;
  let fiveHourBudgetSource = settings.customAgy5hUsd ? 'custom' : 'offline_fallback';
  if (settings.customAgy5hUsd) {
    fiveHourBudgetUsd = settings.customAgy5hUsd;
    fiveHourBudgetSource = 'custom';
  } else if (isOfficialLiveQuota && typeof fiveHourUsedExact === 'number') {
    const inferred5h = inferBudgetFromOfficial(stats5h.costUsd, fiveHourUsedExact);
    if (inferred5h) {
      fiveHourBudgetUsd = inferred5h;
      fiveHourBudgetSource = 'live_inferred';
    } else if (gemHist5hBudget) {
      fiveHourBudgetUsd = gemHist5hBudget;
      fiveHourBudgetSource = 'history_inferred';
    } else {
      fiveHourBudgetUsd = null;
      fiveHourBudgetSource = 'pending';
    }
  } else if (fiveHourUsedPct === null) {
    const est5h = gemHist5hBudget || plan.fiveHourBudgetUsd;
    fiveHourBudgetUsd = est5h;
    fiveHourBudgetSource = gemHist5hBudget ? 'history_inferred' : 'offline_fallback';
    fiveHourUsedPct = Math.min(100, (stats5h.costUsd / est5h) * 100);
    fiveHourNativeRemPct = Math.round(Math.max(0, 100 - fiveHourUsedPct));
  }

  const gemResolved = resolveWeeklyCycleWithResets({
    poolKey: 'agy-gemini',
    nowMs,
    windowMs: SEVEN_D_MS,
    baseCycleStartMs: baseGem7dStartMs,
    baseResetsAtMs: baseGem7dResetsAtMs,
    baseUsedPct: baseGem7dUsedPct,
    baseUsedExact: baseGem7dUsedExact,
    baseNativeRemPct: baseGem7dNativeRemPct,
    baseAsOfMs: gemAsOfMs,
    baseIsOfficial: baseGem7dIsOfficial,
    baseSourceLabel: quotaSourceLabel,
    baseStartGraceMs: START_GRACE_MS,
    resetRecord: quotaResetsMap['agy-gemini'] || null,
    sortedTurns: geminiTurns,
    defaultBudgetUsd: plan.sevenDayBudgetUsd,
    historicalCalibratedBudgetUsd: gemHist7dBudget,
    minBudgetCost: 0.01,
    minBudgetPct: 0.01
  });

  const cycle7dStartMs = gemResolved.cycle7dStartMs;
  const sevenDayResetsAtMs = gemResolved.sevenDayResetsAtMs;
  const sevenDayUsedPct = gemResolved.sevenDayUsedPct;
  const sevenDayNativeRemPct = gemResolved.sevenDayNativeRemPct;
  const sevenDayBudgetUsd = gemResolved.sevenDayBudgetUsd;
  const sevenDayBudgetSource = gemResolved.sevenDayBudgetSource;
  const stats7d = gemResolved.stats7d;
  if (gemResolved.quotaSourceLabel) quotaSourceLabel = gemResolved.quotaSourceLabel;

  rememberCalibratedBudget('agy-gemini', {
    sevenDay: sevenDayBudgetSource === 'live_inferred' ? sevenDayBudgetUsd : null,
    fiveHour: fiveHourBudgetSource === 'live_inferred' ? fiveHourBudgetUsd : null
  });

  const extStats5h = sumTurnMetrics(externalTurns.filter(t => t.ts >= cycle5hStartMs - START_GRACE_MS));
  const extStats7d = sumTurnMetrics(externalTurns.filter(t => t.ts >= cycle7dStartMs - gemResolved.startGraceMs));
  const extStats30d = sumTurnMetrics(externalTurns.filter(t => t.ts >= nowMs - THIRTY_D_MS));

  const extraSubStats5h = sumTurnMetrics(geminiExtraSubTurns.filter(t => t.ts >= nowMs - FIVE_H_MS));
  const extraSubStats7d = sumTurnMetrics(geminiExtraSubTurns.filter(t => t.ts >= nowMs - SEVEN_D_MS));
  const extraSubStats30d = sumTurnMetrics(geminiExtraSubTurns.filter(t => t.ts >= nowMs - THIRTY_D_MS));

  // --- 2. Third-Party Pool ("Claude and GPT models": 5h & 7d Weekly) ---
  let tp5hStartMs = null;
  let tp5hResetsAtMs = null;
  let tp5hUsedPct = null;
  let tp5hUsedExact = null;
  let tp5hNativeRemPct = null;

  const tp5hBucket = liveQuotaEntry?.pools?.claude;
  if (tp5hBucket?.resetsAt) {
    const resetMs = Date.parse(tp5hBucket.resetsAt);
    if (!Number.isNaN(resetMs) && resetMs > nowMs) {
      tp5hResetsAtMs = resetMs;
      tp5hStartMs = resetMs - FIVE_H_MS;
      if (typeof tp5hBucket.usedPercentage === 'number') {
        tp5hUsedPct = tp5hBucket.usedPercentage;
        tp5hUsedExact = tp5hBucket.usedPercentageExact ?? tp5hBucket.usedPercentage;
        tp5hNativeRemPct = tp5hBucket.nativeRemainingPct ?? Math.round(100 - tp5hUsedPct);
      }
    }
  }
  if (!tp5hStartMs) {
    const discreteTp5h = findDiscreteCycleWindow(thirdPartyTurns, FIVE_H_MS, nowMs);
    tp5hStartMs = discreteTp5h.cycleStartMs;
    tp5hResetsAtMs = discreteTp5h.resetsAtMs;
  }

  let baseTp7dStartMs = null;
  let baseTp7dResetsAtMs = null;
  let baseTp7dUsedPct = null;
  let baseTp7dUsedExact = null;
  let baseTp7dNativeRemPct = null;
  let baseTp7dIsOfficial = false;

  const tpWeeklyBucket = liveQuotaEntry?.pools?.claudeWeekly;
  if (tpWeeklyBucket?.resetsAt) {
    const reset7dMs = Date.parse(tpWeeklyBucket.resetsAt);
    if (!Number.isNaN(reset7dMs) && reset7dMs > nowMs) {
      baseTp7dResetsAtMs = reset7dMs;
      baseTp7dStartMs = reset7dMs - SEVEN_D_MS;
      if (typeof tpWeeklyBucket.usedPercentage === 'number') {
        baseTp7dUsedPct = tpWeeklyBucket.usedPercentage;
        baseTp7dUsedExact = tpWeeklyBucket.usedPercentageExact ?? tpWeeklyBucket.usedPercentage;
        baseTp7dNativeRemPct = tpWeeklyBucket.nativeRemainingPct ?? Math.round(100 - baseTp7dUsedPct);
        baseTp7dIsOfficial = true;
      }
    }
  }
  if (!baseTp7dStartMs) {
    const discreteTp7d = findDiscreteCycleWindow(thirdPartyTurns, SEVEN_D_MS, nowMs);
    baseTp7dStartMs = discreteTp7d.cycleStartMs;
    baseTp7dResetsAtMs = discreteTp7d.resetsAtMs;
  }

  const tpTurns5h = thirdPartyTurns.filter(t => t.ts >= tp5hStartMs - START_GRACE_MS);
  const tpStats5h = sumTurnMetrics(tpTurns5h);

  const tpHist5hBudget = quotaResetsMap['agy-tp']?.lastCalibrated5hBudgetUsd || null;
  const tpHist7dBudget = quotaResetsMap['agy-tp']?.lastCalibrated7dBudgetUsd || null;
  let tp5hBudgetSource = 'offline_fallback';
  if (typeof tp5hUsedExact === 'number') {
    const inferredTp5h = inferBudgetFromOfficial(tpStats5h.costUsd, tp5hUsedExact);
    if (inferredTp5h) {
      thirdParty5hBudgetUsd = inferredTp5h;
      tp5hBudgetSource = 'live_inferred';
    } else if (tpHist5hBudget) {
      thirdParty5hBudgetUsd = tpHist5hBudget;
      tp5hBudgetSource = 'history_inferred';
    } else {
      thirdParty5hBudgetUsd = null;
      tp5hBudgetSource = 'pending';
    }
  } else if (tp5hUsedPct === null) {
    const estTp5h = tpHist5hBudget || plan.thirdParty5hBudgetUsd || 15.6;
    thirdParty5hBudgetUsd = estTp5h;
    tp5hBudgetSource = tpHist5hBudget ? 'history_inferred' : 'offline_fallback';
    tp5hUsedPct = Math.min(100, (tpStats5h.costUsd / estTp5h) * 100);
    tp5hNativeRemPct = Math.round(Math.max(0, 100 - tp5hUsedPct));
  }

  const tpResolved = resolveWeeklyCycleWithResets({
    poolKey: 'agy-tp',
    nowMs,
    windowMs: SEVEN_D_MS,
    baseCycleStartMs: baseTp7dStartMs,
    baseResetsAtMs: baseTp7dResetsAtMs,
    baseUsedPct: baseTp7dUsedPct,
    baseUsedExact: baseTp7dUsedExact,
    baseNativeRemPct: baseTp7dNativeRemPct,
    baseAsOfMs: gemAsOfMs,
    baseIsOfficial: baseTp7dIsOfficial,
    baseSourceLabel: isOfficialLiveQuota ? 'Antigravity 第三方官方配额直连' : '离散 7d 周期测算',
    baseStartGraceMs: START_GRACE_MS,
    resetRecord: quotaResetsMap['agy-tp'] || null,
    sortedTurns: thirdPartyTurns,
    defaultBudgetUsd: plan.thirdParty7dBudgetUsd || 31.1,
    historicalCalibratedBudgetUsd: tpHist7dBudget,
    minBudgetCost: 0.01,
    minBudgetPct: 0.01
  });

  const tp7dStartMs = tpResolved.cycle7dStartMs;
  const tp7dResetsAtMs = tpResolved.sevenDayResetsAtMs;
  const tp7dUsedPct = tpResolved.sevenDayUsedPct;
  const tp7dNativeRemPct = tpResolved.sevenDayNativeRemPct;
  const thirdParty7dBudgetUsd = tpResolved.sevenDayBudgetUsd;
  const tp7dBudgetSource = tpResolved.sevenDayBudgetSource;
  const tpStats7d = tpResolved.stats7d;

  rememberCalibratedBudget('agy-tp', {
    sevenDay: tp7dBudgetSource === 'live_inferred' ? thirdParty7dBudgetUsd : null,
    fiveHour: tp5hBudgetSource === 'live_inferred' ? thirdParty5hBudgetUsd : null
  });

  const roiMultiplier = plan.monthlyPriceUsd > 0 ? stats30d.costUsd / plan.monthlyPriceUsd : 0;

  const geminiDailyBreakdown = buildWeeklyDailyBreakdown({
    sortedTurns: geminiTurns,
    cycle7dStartMs,
    sevenDayResetsAtMs,
    sevenDayUsedPct,
    sevenDayBudgetUsd,
    fiveHourBudgetUsd,
    nowMs,
    startGraceMs: gemResolved.startGraceMs,
    resetInfo: gemResolved.resetInfo
  });

  const tpDailyBreakdown = buildWeeklyDailyBreakdown({
    sortedTurns: thirdPartyTurns,
    cycle7dStartMs: tp7dStartMs,
    sevenDayResetsAtMs: tp7dResetsAtMs,
    sevenDayUsedPct: tp7dUsedPct,
    sevenDayBudgetUsd: thirdParty7dBudgetUsd,
    fiveHourBudgetUsd: thirdParty5hBudgetUsd,
    nowMs,
    startGraceMs: tpResolved.startGraceMs,
    resetInfo: tpResolved.resetInfo
  });

  const geminiOfficialPastCycles = historyRecordsToOfficialPastCycles(
    quotaHistoryMap['agy-gemini'] || [],
    'Antigravity 官方配额记录'
  );
  if (geminiWeeklyBucket?.resetsAt && typeof (geminiWeeklyBucket.usedPercentageExact ?? geminiWeeklyBucket.usedPercentage) === 'number') {
    const grMs = parseResetTimestampMs(geminiWeeklyBucket.resetsAt);
    if (!Number.isNaN(grMs) && grMs <= cycle7dStartMs + 15 * 60_000) {
      geminiOfficialPastCycles.push({
        startMs: grMs - SEVEN_D_MS,
        endMs: grMs,
        naturalResetsAtMs: grMs,
        usedPct: Number(geminiWeeklyBucket.usedPercentageExact ?? geminiWeeklyBucket.usedPercentage),
        sourceLabel: 'Antigravity 官方配额记录',
        isResetArchive: false,
        resetMode: 'natural',
        resetSource: 'official'
      });
    }
  }

  const tpOfficialPastCycles = historyRecordsToOfficialPastCycles(
    quotaHistoryMap['agy-tp'] || [],
    'Antigravity 第三方官方配额记录'
  );
  if (tpWeeklyBucket?.resetsAt && typeof (tpWeeklyBucket.usedPercentageExact ?? tpWeeklyBucket.usedPercentage) === 'number') {
    const trMs = parseResetTimestampMs(tpWeeklyBucket.resetsAt);
    if (!Number.isNaN(trMs) && trMs <= tp7dStartMs + 15 * 60_000) {
      tpOfficialPastCycles.push({
        startMs: trMs - SEVEN_D_MS,
        endMs: trMs,
        naturalResetsAtMs: trMs,
        usedPct: Number(tpWeeklyBucket.usedPercentageExact ?? tpWeeklyBucket.usedPercentage),
        sourceLabel: 'Antigravity 第三方官方配额记录',
        isResetArchive: false,
        resetMode: 'natural',
        resetSource: 'official'
      });
    }
  }

  const geminiWeeklyHistory = buildWeeklyHistoryCycles({
    sortedTurns: geminiTurns,
    currentCycleStartMs: cycle7dStartMs,
    sevenDayBudgetUsd,
    fiveHourBudgetUsd,
    officialPastCycles: geminiOfficialPastCycles,
    nowMs,
    currentResetMode: gemResolved.resetInfo.mode
  });

  const tpWeeklyHistory = buildWeeklyHistoryCycles({
    sortedTurns: thirdPartyTurns,
    currentCycleStartMs: tp7dStartMs,
    sevenDayBudgetUsd: thirdParty7dBudgetUsd,
    fiveHourBudgetUsd: thirdParty5hBudgetUsd,
    officialPastCycles: tpOfficialPastCycles,
    nowMs,
    currentResetMode: tpResolved.resetInfo.mode
  });

  return {
    platform: 'antigravity',
    planId: plan.id,
    planName: plan.name,
    monthlyPriceUsd: plan.monthlyPriceUsd,
    fiveHourBudgetUsd: typeof fiveHourBudgetUsd === 'number' ? Number(fiveHourBudgetUsd.toFixed(2)) : null,
    sevenDayBudgetUsd: typeof sevenDayBudgetUsd === 'number' ? Number(sevenDayBudgetUsd.toFixed(2)) : null,
    fiveHourBudgetSource,
    sevenDayBudgetSource,
    thirdParty5hBudgetUsd: Number(thirdParty5hBudgetUsd.toFixed(2)),
    thirdParty7dBudgetUsd: Number(thirdParty7dBudgetUsd.toFixed(2)),
    isOfficialLiveQuota,
    quotaSourceLabel,
    accountEmail: liveQuotaEntry?.email || null,
    userTierId: liveQuotaEntry?.userTierId || null,
    pools: liveQuotaEntry?.pools || null,
    fiveHour: {
      ...stats5h,
      usedPercentage: Number(fiveHourUsedPct.toFixed(1)),
      remainingPercentage: Number(Math.max(0, 100 - fiveHourUsedPct).toFixed(1)),
      nativeRemainingPct: fiveHourNativeRemPct,
      cycleStartAt: new Date(cycle5hStartMs).toISOString(),
      resetsAt: fiveHourResetsAtMs ? new Date(fiveHourResetsAtMs).toISOString() : null,
      resetSource: isOfficialLiveQuota ? 'official_live' : 'estimated',
      resetSourceLabel: isOfficialLiveQuota
        ? `Antigravity LanguageServer 实时直连${liveQuotaEntry?.lsVersion ? ` (v${liveQuotaEntry.lsVersion})` : ''}`
        : '本地 5H 离散窗口推算',
      syncedAt: liveQuotaEntry?.syncedAt || liveQuotaEntry?.updatedAt || null,
      officialDescription: gemini5hBucket?.description || ''
    },
    sevenDay: {
      ...stats7d,
      usedPercentage: Number(sevenDayUsedPct.toFixed(1)),
      remainingPercentage: Number(Math.max(0, 100 - sevenDayUsedPct).toFixed(1)),
      nativeRemainingPct: sevenDayNativeRemPct,
      cycleStartAt: new Date(cycle7dStartMs).toISOString(),
      resetsAt: sevenDayResetsAtMs ? new Date(sevenDayResetsAtMs).toISOString() : null,
      resetSource: gemResolved.isOfficialPctActive ? 'official_live' : baseGem7dIsOfficial ? 'official_cached' : 'estimated',
      resetSourceLabel: gemResolved.isOfficialPctActive
        ? `Antigravity LanguageServer 实时直连${liveQuotaEntry?.lsVersion ? ` (v${liveQuotaEntry.lsVersion})` : ''}`
        : '本地 7D 周期推算',
      syncedAt: liveQuotaEntry?.syncedAt || liveQuotaEntry?.updatedAt || null,
      officialDescription: geminiWeeklyBucket?.description || '',
      resetInfo: gemResolved.resetInfo,
      dailyBreakdown: geminiDailyBreakdown,
      weeklyHistory: geminiWeeklyHistory
    },
    syncDiagnostic: quotaSyncDiagnostics.antigravity,
    thirdParty: {
      groupName: 'Claude and GPT models',
      modelsLabel: 'Claude Opus 5.5 · Claude Sonnet 5.5 · GPT-OSS 120B',
      fiveHourBudgetUsd: typeof thirdParty5hBudgetUsd === 'number' ? Number(thirdParty5hBudgetUsd.toFixed(2)) : null,
      sevenDayBudgetUsd: typeof thirdParty7dBudgetUsd === 'number' ? Number(thirdParty7dBudgetUsd.toFixed(2)) : null,
      fiveHourBudgetSource: tp5hBudgetSource,
      sevenDayBudgetSource: tp7dBudgetSource,
      quotaSourceLabel: tpResolved.quotaSourceLabel,
      fiveHour: {
        ...tpStats5h,
        usedPercentage: Number(tp5hUsedPct.toFixed(1)),
        remainingPercentage: Number(Math.max(0, 100 - tp5hUsedPct).toFixed(1)),
        nativeRemainingPct: tp5hNativeRemPct,
        cycleStartAt: new Date(tp5hStartMs).toISOString(),
        resetsAt: tp5hResetsAtMs ? new Date(tp5hResetsAtMs).toISOString() : null,
        resetSource: tp5hBucket?.resetsAt && Date.parse(tp5hBucket.resetsAt) > nowMs ? 'official_live' : 'estimated',
        resetSourceLabel:
          tp5hBucket?.resetsAt && Date.parse(tp5hBucket.resetsAt) > nowMs
            ? 'Antigravity 第三方官方池实时直连'
            : '本地 5H 离散窗口推算',
        syncedAt: liveQuotaEntry?.syncedAt || liveQuotaEntry?.updatedAt || null,
        officialDescription: tp5hBucket?.description || ''
      },
      sevenDay: {
        ...tpStats7d,
        usedPercentage: Number(tp7dUsedPct.toFixed(1)),
        remainingPercentage: Number(Math.max(0, 100 - tp7dUsedPct).toFixed(1)),
        nativeRemainingPct: tp7dNativeRemPct,
        cycleStartAt: new Date(tp7dStartMs).toISOString(),
        resetsAt: tp7dResetsAtMs ? new Date(tp7dResetsAtMs).toISOString() : null,
        resetSource: tpResolved.isOfficialPctActive ? 'official_live' : baseTp7dIsOfficial ? 'official_cached' : 'estimated',
        resetSourceLabel: tpResolved.isOfficialPctActive
          ? 'Antigravity 第三方官方池实时直连'
          : '本地 7D 周期推算',
        syncedAt: liveQuotaEntry?.syncedAt || liveQuotaEntry?.updatedAt || null,
        officialDescription: tpWeeklyBucket?.description || '',
        resetInfo: tpResolved.resetInfo,
        dailyBreakdown: tpDailyBreakdown,
        weeklyHistory: tpWeeklyHistory
      }
    },
    thirtyDay: {
      ...stats30d,
      roiMultiplier: Number(roiMultiplier.toFixed(2)),
      roiPercentage: Math.round(roiMultiplier * 100)
    },
    externalApi: {
      fiveHour: extStats5h,
      sevenDay: extStats7d,
      thirtyDay: extStats30d
    },
    geminiExtraSub: {
      fiveHour: extraSubStats5h,
      sevenDay: extraSubStats7d,
      thirtyDay: extraSubStats30d
    }
  };
}

function matchGptSessionQuota(profile, profiles, samples) {
  const planId = profile.planId;
  const samePlanProfiles = profiles.filter(p => p.planId === planId);
  const resetMs = parseResetTimestampMs(profile.sevenDay?.resetsAt);
  if (!Number.isFinite(resetMs) || samePlanProfiles.some(p =>
    p.profileKey !== profile.profileKey && parseResetTimestampMs(p.sevenDay?.resetsAt) === resetMs
  )) return null;

  const samePlanSamples = samples.filter(s => s.planId === planId && Number.isFinite(parseResetTimestampMs(s.resets_at)));
  const matching = samePlanSamples.filter(s => parseResetTimestampMs(s.resets_at) === resetMs);
  const latestMatch = matching.reduce((latest, s) => !latest || s._ts > latest._ts ? s : latest, null);
  if (!latestMatch) return null;

  // Follow a new weekly window when both the stored account and the observed client are unambiguous.
  const clients = new Set(samePlanSamples.map(s => s.codexClient).filter(Boolean));
  const canFollowClient = samePlanProfiles.length === 1 && latestMatch.codexClient && clients.size === 1;
  return canFollowClient
    ? samePlanSamples.reduce((latest, s) =>
        s.codexClient === latestMatch.codexClient && s._ts > latest._ts ? s : latest, latestMatch)
    : latestMatch;
}

function gptProfileWindow(saved, observed, savedObservedAt = null) {
  const savedAt = parseResetTimestampMs(saved?.asOf || savedObservedAt);
  const useSession = typeof observed?.used_percent === 'number' &&
    (!Number.isFinite(savedAt) || Date.parse(observed._ts) > savedAt);
  const window = useSession ? {
    usedPercentage: observed.used_percent,
    windowSeconds: observed.window_minutes * 60,
    resetsAt: parseResetTimestampMs(observed.resets_at),
    asOf: observed._ts
  } : saved;
  if (typeof window?.usedPercentage !== 'number') return null;
  const resetMs = parseResetTimestampMs(window.resetsAt);
  return {
    ...window,
    resetsAt: Number.isFinite(resetMs) ? new Date(resetMs).toISOString() : null,
    asOf: window.asOf || savedObservedAt,
    remainingPercentage: Number(Math.max(0, 100 - window.usedPercentage).toFixed(1))
  };
}

function estimateExactGptWeeklyPct({
  officialIntPct,
  turns7d = [],
  officialPoints = [],
  cycleStartMs = null,
  startGraceMs = 45 * 1000,
  fallbackBudgetUsd = null,
  latestObservedTsMs = null
}) {
  if (typeof officialIntPct !== 'number' || !Number.isFinite(officialIntPct)) return null;
  const nativeInt = Math.max(0, Math.min(100, Math.round(officialIntPct)));
  if (nativeInt >= 100) {
    return {
      exactPct: 100,
      displayPct: 100,
      nativeIntPct: 100,
      usdPer1Pct: null,
      inBucketCostUsd: 0,
      exactPoints: officialPoints
    };
  }

  const effStartMs = Number.isFinite(cycleStartMs) ? cycleStartMs - Math.max(0, startGraceMs) : 0;
  const validPts = (Array.isArray(officialPoints) ? officialPoints : [])
    .filter(p => p && Number.isFinite(p.ts) && Number.isFinite(p.usedPct) && p.ts >= effStartMs)
    .sort((a, b) => a.ts - b.ts);

  const sumCostBetween = (fromTs, toTs, inclusiveFrom = false) => {
    let sum = 0;
    for (let i = 0; i < turns7d.length; i++) {
      const t = turns7d[i];
      if (inclusiveFrom ? t.ts < fromTs : t.ts <= fromTs) continue;
      if (t.ts > toTs) break;
      sum += t.totalCostUsd || 0;
    }
    return sum;
  };

  const jumps = [];
  let highWater = null;
  for (const p of validPts) {
    const v = Math.round(p.usedPct);
    if (highWater === null) {
      highWater = v;
      continue;
    }
    if (v > highWater) {
      jumps.push({ from: highWater, to: v, delta: v - highWater, ts: p.ts });
      highWater = v;
    }
  }

  const fullJumpSamples = [];
  let zeroToOneRate = null;
  for (let i = 0; i < jumps.length; i++) {
    const j = jumps[i];
    const prevTs = i > 0 ? jumps[i - 1].ts : effStartMs;
    const segCost = sumCostBetween(prevTs, j.ts, i === 0);
    if (segCost <= 0) continue;
    if (j.from >= 1) {
      j.usdPer1Pct = segCost / j.delta;
      fullJumpSamples.push({ cost: segCost, span: j.delta, rate: j.usdPer1Pct });
    } else if (j.from === 0) {
      const span = j.to === 1 ? 0.5 : (j.to - 0.5);
      if (span > 0) {
        j.usdPer1Pct = segCost / span;
        if (j.to === 1) zeroToOneRate = j.usdPer1Pct;
        else fullJumpSamples.push({ cost: segCost, span, rate: j.usdPer1Pct });
      }
    }
  }

  let usdPer1Pct = null;
  if (fullJumpSamples.length > 0) {
    const recent = fullJumpSamples.slice(-3);
    const recentCost = recent.reduce((s, r) => s + r.cost, 0);
    const recentSpan = recent.reduce((s, r) => s + r.span, 0);
    if (recentCost > 0 && recentSpan > 0) usdPer1Pct = recentCost / recentSpan;
  } else if (zeroToOneRate && zeroToOneRate > 0) {
    usdPer1Pct = zeroToOneRate;
  } else if (typeof fallbackBudgetUsd === 'number' && Number.isFinite(fallbackBudgetUsd) && fallbackBudgetUsd > 0) {
    usdPer1Pct = fallbackBudgetUsd / 100;
  }

  const clampInRoundBucket = (val, n) => {
    const lo = n === 0 ? 0 : Math.max(0, n - 0.5);
    const hi = n === 0 ? 0.49 : Math.min(99.9, n + 0.49);
    return Math.max(lo, Math.min(hi, val));
  };

  let exactPct = nativeInt;
  let inBucketCostUsd = 0;

  const landingJump = [...jumps].reverse().find(j => j.to === nativeInt) || null;
  if (nativeInt === 0) {
    inBucketCostUsd = sumCostBetween(effStartMs, Infinity, true);
    if (usdPer1Pct && usdPer1Pct > 0 && inBucketCostUsd > 0) {
      exactPct = clampInRoundBucket(inBucketCostUsd / usdPer1Pct, 0);
    } else {
      exactPct = 0;
    }
  } else if (landingJump && landingJump.delta === 1) {
    inBucketCostUsd = sumCostBetween(landingJump.ts, Infinity, false);
    const baseAtJump = nativeInt - 0.5;
    exactPct = usdPer1Pct && usdPer1Pct > 0
      ? clampInRoundBucket(baseAtJump + inBucketCostUsd / usdPer1Pct, nativeInt)
      : baseAtJump;
  } else if (landingJump && landingJump.delta > 1) {
    inBucketCostUsd = sumCostBetween(landingJump.ts, Infinity, false);
    exactPct = usdPer1Pct && usdPer1Pct > 0 && inBucketCostUsd > 0
      ? clampInRoundBucket(nativeInt + inBucketCostUsd / usdPer1Pct, nativeInt)
      : nativeInt;
  } else if (Number.isFinite(latestObservedTsMs) && usdPer1Pct && usdPer1Pct > 0) {
    inBucketCostUsd = sumCostBetween(latestObservedTsMs, Infinity, false);
    exactPct = inBucketCostUsd > 0
      ? clampInRoundBucket(nativeInt + inBucketCostUsd / usdPer1Pct, nativeInt)
      : nativeInt;
  }

  const exactPoints = validPts.map(p => {
    const v = Math.round(p.usedPct);
    const j = jumps.find(x => x.to === v && x.delta === 1 && p.ts >= x.ts);
    const rate = j?.usdPer1Pct || usdPer1Pct;
    if (v === 0) {
      const c = sumCostBetween(effStartMs, p.ts, true);
      const est = rate && rate > 0 ? clampInRoundBucket(c / rate, 0) : 0;
      return { ...p, usedPct: Number(est.toFixed(2)) };
    }
    if (j) {
      const c = sumCostBetween(j.ts, p.ts, false);
      const est = rate && rate > 0
        ? clampInRoundBucket((v - 0.5) + c / rate, v)
        : (v - 0.5);
      return { ...p, usedPct: Number(est.toFixed(2)) };
    }
    return p;
  });

  const exactRounded2 = Number(exactPct.toFixed(2));
  const displayPct = Number(exactPct.toFixed(1));
  return {
    exactPct: exactRounded2,
    displayPct,
    nativeIntPct: nativeInt,
    usdPer1Pct: usdPer1Pct ? Number(usdPer1Pct.toFixed(2)) : null,
    inBucketCostUsd: Number(inBucketCostUsd.toFixed(2)),
    exactPoints
  };
}

function buildGptProfileWeek(profile, sortedTurns, historyRecords, sessionSamples, nowMs, weeklyQuotaPoints = []) {
  const window = profile.sevenDay;
  const resetsAtMs = parseResetTimestampMs(window?.resetsAt);
  if (!Number.isFinite(resetsAtMs)) return window;

  const cycleStartMs = resetsAtMs - (window.windowSeconds || 604800) * 1000;
  const officialHistory = historyRecords.filter(r => r.profileKey === profile.profileKey);
  if (profile.usageAttributed && profile.codexClient) {
    for (const sample of sessionSamples) {
      if (sample.planId !== profile.planId || sample.codexClient !== profile.codexClient) continue;
      officialHistory.push({ resetsAt: sample.resets_at, usedPercentage: sample.used_percent, source: 'Codex 会话记录' });
    }
  }
  const profileOfficialPoints = [];
  if (Array.isArray(weeklyQuotaPoints)) {
    for (const pt of weeklyQuotaPoints) {
      if (!pt || !Number.isFinite(pt.resetsAtMs) || Math.abs(pt.resetsAtMs - resetsAtMs) > 15 * 60_000) continue;
      if (pt.planId && profile.planId && pt.planId !== profile.planId) continue;
      profileOfficialPoints.push(pt);
    }
  }
  const winAsOfMs = parseResetTimestampMs(window.asOf);
  if (Number.isFinite(winAsOfMs) && typeof window.usedPercentage === 'number') {
    profileOfficialPoints.push({ ts: winAsOfMs, usedPct: window.usedPercentage, resetsAtMs, planId: profile.planId });
  }
  const { fiveHourBudgetUsd, sevenDayBudgetUsd } = profile;
  const stats = sumTurnMetrics(sortedTurns.filter(t => t.ts >= cycleStartMs - 45_000 && t.ts < resetsAtMs));
  return {
    ...stats,
    ...window,
    cycleStartAt: new Date(cycleStartMs).toISOString(),
    dailyBreakdown: profile.usageAttributed ? buildWeeklyDailyBreakdown({
      sortedTurns: sortedTurns.filter(t => t.ts < resetsAtMs),
      cycle7dStartMs: cycleStartMs,
      sevenDayResetsAtMs: resetsAtMs,
      sevenDayUsedPct: window.usedPercentage,
      sevenDayBudgetUsd,
      fiveHourBudgetUsd,
      nowMs,
      officialQuotaPoints: profileOfficialPoints
    }) : null,
    weeklyHistory: buildWeeklyHistoryCycles({
      sortedTurns,
      currentCycleStartMs: cycleStartMs,
      sevenDayBudgetUsd,
      fiveHourBudgetUsd,
      officialPastCycles: historyRecordsToOfficialPastCycles(officialHistory, 'Codex 官方周期记录'),
      nowMs
    })
  };
}

function computeGptQuota(allTurns, settings, liveQuotaEntry, codexAuthInfo, latestRolloutRateLimits = null, gptHistoryInputs = {}) {
  const nowMs = Date.now();
  const FIVE_H_MS = 5 * 3600 * 1000;
  const SEVEN_D_MS = 7 * 24 * 3600 * 1000;
  const THIRTY_D_MS = 30 * 24 * 3600 * 1000;

  const sortedTurns = [];
  for (let i = 0; i < allTurns.length; i++) {
    const t = allTurns[i];
    if (t.ts === undefined) t.ts = t._ts !== undefined ? t._ts : Date.parse(t.timestamp);
    if (!Number.isNaN(t.ts)) sortedTurns.push(t);
  }
  sortedTurns.sort((a, b) => a.ts - b.ts);

  const normLive = normalizeGptLiveQuotaEntry(liveQuotaEntry);
  const planCatalog = (activePricing.SUBSCRIPTION_PLANS || SUBSCRIPTION_PLANS).gpt;
  const rolloutPlanProfiles = gptHistoryInputs.rolloutPlanProfiles || {};
  const gptProfiles = gptHistoryInputs.gptProfiles || {};
  const sessionSamples = gptHistoryInputs.rolloutSecondaries || [];
  const savedProfiles = Object.values(normLive?.profileKey
    ? { ...gptProfiles, [normLive.profileKey]: normLive }
    : gptProfiles).filter(Boolean);

  // Auto-detect active GPT plan: live WHAM > Codex auth.json JWT > latest rollout > fallback
  const detectedRawPlanType =
    normLive?.planType ||
    codexAuthInfo?.planType ||
    latestRolloutRateLimits?.planType ||
    null;
  const detectedDisplayName = normLive?.planDisplayName || null;
  const detectedBillingPeriod = normLive?.billingPeriod || null;
  const autoPlanKey = resolveGptObservedPlanKey(detectedRawPlanType, detectedDisplayName);

  const isManualOverride = Boolean(
    settings.gptPlanManual === true &&
      settings.gptPlan &&
      settings.gptPlan !== 'auto' &&
      planCatalog[settings.gptPlan]
  );
  const selectedPlanKey = isManualOverride
    ? settings.gptPlan
    : autoPlanKey || (settings.gptPlan && settings.gptPlan !== 'auto' && planCatalog[settings.gptPlan] ? settings.gptPlan : 'plus');
  const plan = getGptPlanMeta(
    selectedPlanKey,
    isManualOverride ? null : detectedRawPlanType,
    isManualOverride ? null : detectedDisplayName,
    isManualOverride ? null : detectedBillingPeriod
  );
  const isAutoDetectedPlan = !isManualOverride;
  const activeAccountId = normLive?.accountId || codexAuthInfo?.accountId || null;
  const activeEmail = normLive?.email || codexAuthInfo?.email || null;
  const activeWorkspaceName = normLive?.workspaceName || null;
  const activeProfileKey =
    normLive?.profileKey ||
    (activeAccountId ? `${activeAccountId}:${plan.id}` : `${activeEmail || 'local'}:${plan.id}`);

  // Active-plan rollout limits (never let a different plan's rollout limits bleed into the current plan)
  const activeSample = normLive?.sevenDay?.resetsAt && matchGptSessionQuota(normLive, savedProfiles, sessionSamples);
  const activeRollout = normLive?.sevenDay?.resetsAt
    ? activeSample && {
        planId: activeSample.planId,
        planType: activeSample.planType,
        hasFiveHourWindow: activeSample.hasFiveHourWindow,
        sevenDay: activeSample,
        fiveHour: activeSample.fiveHour
      }
    : latestRolloutRateLimits && (!latestRolloutRateLimits.planId || latestRolloutRateLimits.planId === plan.id)
      ? latestRolloutRateLimits
      : rolloutPlanProfiles[plan.id]
      ? {
          fiveHour: rolloutPlanProfiles[plan.id].latestFiveHour,
          sevenDay: rolloutPlanProfiles[plan.id].latestSevenDay,
          planId: plan.id,
          planType: rolloutPlanProfiles[plan.id].planType,
          hasFiveHourWindow: rolloutPlanProfiles[plan.id].hasFiveHourWindow
        }
      : null;

  const isWhamApi = normLive?.source === 'codex_wham_api';
  const liveUpdatedAt = normLive?.updatedAt || '';

  // Determine whether the active plan enforces a 5H rolling window
  const hasFiveHourLimit =
    isWhamApi && normLive?.hasFiveHourWindow !== undefined
      ? Boolean(normLive.hasFiveHourWindow)
      : activeRollout && activeRollout.hasFiveHourWindow !== undefined
      ? Boolean(activeRollout.hasFiveHourWindow)
      : plan.hasFiveHourLimit !== false;

  let fiveHourBudgetUsd = settings.customGpt5hUsd || plan.fiveHourBudgetUsd;

  let isOfficialLiveQuota = false;
  let quotaSourceLabel = activeEmail
    ? `已识别 ${plan.name} (${activeEmail}) · ${hasFiveHourLimit ? '5h/7d' : '7d'} 周期测算`
    : `离散 ${hasFiveHourLimit ? '5h/7d' : '7d'} 周期测算 · Codex 本地日志`;

  let cycle5hStartMs = null;
  let fiveHourResetsAtMs = null;
  let fiveHourUsedPct = null;

  let base7dStartMs = null;
  let base7dResetsAtMs = null;
  let base7dUsedPct = null;
  let base7dAsOfMs = null;
  let base7dIsOfficial = false;
  let base7dWindowMs = SEVEN_D_MS;

  const applyActiveWindow = (usedPct, resetsAtVal, windowMs) => {
    const resetMs = parseResetTimestampMs(resetsAtVal);
    if (Number.isNaN(resetMs) || resetMs <= nowMs) return null;
    return {
      resetsAtMs: resetMs,
      cycleStartMs: resetMs - windowMs,
      usedPct: typeof usedPct === 'number' ? Number(usedPct) : null
    };
  };

  // Step A: Use active-plan rollout rate_limits (classified by actual window duration) if present & still active
  if (activeRollout) {
    const r5h = activeRollout.fiveHour || null;
    const r7d = activeRollout.sevenDay || null;
    if (hasFiveHourLimit && r5h) {
      const w5h = applyActiveWindow(
        r5h.used_percent,
        r5h.resets_at,
        r5h.window_minutes ? Number(r5h.window_minutes) * 60_000 : FIVE_H_MS
      );
      if (w5h && w5h.usedPct !== null) {
        fiveHourResetsAtMs = w5h.resetsAtMs;
        cycle5hStartMs = w5h.cycleStartMs;
        fiveHourUsedPct = w5h.usedPct;
        isOfficialLiveQuota = true;
        quotaSourceLabel = '已直连 Codex 官方实时配额与重置周期';
      }
    }
    if (r7d) {
      const secWinMs = r7d.window_minutes ? Number(r7d.window_minutes) * 60_000 : SEVEN_D_MS;
      const w7d = applyActiveWindow(r7d.used_percent, r7d.resets_at, secWinMs);
      if (w7d && w7d.usedPct !== null) {
        base7dResetsAtMs = w7d.resetsAtMs;
        base7dStartMs = w7d.cycleStartMs;
        base7dUsedPct = w7d.usedPct;
        base7dWindowMs = secWinMs;
        base7dAsOfMs = r7d._ts ? Date.parse(r7d._ts) : nowMs;
        base7dIsOfficial = true;
        isOfficialLiveQuota = true;
      }
    }
  }

  // Step B: Override with live_quota.json (`gpt`) from official Codex WHAM API or Hook if active & fresher
  const live5hAsOfMs = parseResetTimestampMs(normLive?.fiveHour?.asOf || normLive?.syncedAt || liveUpdatedAt);
  const rollout5hTsMs = parseResetTimestampMs(activeRollout?.fiveHour?._ts);
  const live5h =
    hasFiveHourLimit && normLive?.fiveHour
      ? applyActiveWindow(
          normLive.fiveHour.usedPercentage,
          normLive.fiveHour.resetsAt,
          normLive.fiveHour.windowSeconds
            ? Number(normLive.fiveHour.windowSeconds) * 1000
            : FIVE_H_MS
        )
      : null;
  let usedWham5h = false;
  if (hasFiveHourLimit) {
    const same5hWindow =
      live5h &&
      fiveHourResetsAtMs &&
      Math.abs(live5h.resetsAtMs - fiveHourResetsAtMs) <= 15 * 60_000;
    const live5hIsFresher =
      Number.isNaN(rollout5hTsMs) ||
      (!Number.isNaN(live5hAsOfMs) && live5hAsOfMs >= rollout5hTsMs - 2000);
    if (live5h && (fiveHourUsedPct === null || (!same5hWindow && isWhamApi && !activeSample) || live5hIsFresher)) {
      fiveHourResetsAtMs = live5h.resetsAtMs;
      cycle5hStartMs = live5h.cycleStartMs;
      if (live5h.usedPct !== null) {
        fiveHourUsedPct = live5h.usedPct;
        isOfficialLiveQuota = true;
        usedWham5h = isWhamApi;
      }
    } else if (isWhamApi && !live5h && normLive.allowed === true && live5hIsFresher) {
      fiveHourResetsAtMs = null;
      cycle5hStartMs = null;
      fiveHourUsedPct = 0;
      isOfficialLiveQuota = true;
      usedWham5h = true;
    }
  }

  const live7dAsOfMs = parseResetTimestampMs(normLive?.sevenDay?.asOf || normLive?.syncedAt || liveUpdatedAt);
  const rollout7dTsMs = parseResetTimestampMs(activeRollout?.sevenDay?._ts);
  const live7dWinMs = normLive?.sevenDay?.windowSeconds
    ? Number(normLive.sevenDay.windowSeconds) * 1000
    : SEVEN_D_MS;
  const live7d = normLive?.sevenDay
    ? applyActiveWindow(normLive.sevenDay.usedPercentage, normLive.sevenDay.resetsAt, live7dWinMs)
    : null;
  let usedWham7d = false;
  const same7dWindow =
    live7d &&
    base7dResetsAtMs &&
    Math.abs(live7d.resetsAtMs - base7dResetsAtMs) <= 15 * 60_000;
  const live7dIsFresher =
    Number.isNaN(rollout7dTsMs) ||
    (!Number.isNaN(live7dAsOfMs) && live7dAsOfMs >= rollout7dTsMs - 2000);
  if (live7d && (base7dUsedPct === null || (!same7dWindow && isWhamApi && !activeSample) || live7dIsFresher)) {
    base7dResetsAtMs = live7d.resetsAtMs;
    base7dStartMs = live7d.cycleStartMs;
    base7dWindowMs = live7dWinMs;
    if (live7d.usedPct !== null) {
      base7dUsedPct = live7d.usedPct;
      base7dAsOfMs = (!Number.isNaN(live7dAsOfMs) ? live7dAsOfMs : nowMs);
      base7dIsOfficial = true;
      isOfficialLiveQuota = true;
      usedWham7d = isWhamApi;
    }
  } else if (!live7d && !base7dResetsAtMs && normLive?.sevenDay?.resetsAt) {
    // Expired official natural reset time: keep natural weekly cadence aligned by stepping forward
    const rawRMs = parseResetTimestampMs(normLive.sevenDay.resetsAt);
    if (!Number.isNaN(rawRMs)) {
      let stepped = rawRMs;
      while (nowMs >= stepped) stepped += live7dWinMs;
      base7dResetsAtMs = stepped;
      base7dStartMs = stepped - live7dWinMs;
      base7dWindowMs = live7dWinMs;
    }
  }

  if (isWhamApi && (usedWham5h || usedWham7d)) {
    const syncTs = normLive.sevenDay?.asOf || normLive.updatedAt || new Date(nowMs).toISOString();
    quotaSourceLabel = `已直连 Codex 官方实时配额 (同步于 ${toLocalHMS(syncTs)} ${getTzLabel()}) · ${hasFiveHourLimit ? '周期已对齐' : '仅 7D 周限额'}`;
  } else if (base7dIsOfficial && !usedWham7d && activeRollout?.sevenDay?._ts) {
    quotaSourceLabel = `已直连 Codex 会话实时配额 (更新于 ${toLocalHMS(activeRollout.sevenDay._ts)} ${getTzLabel()}) · ${hasFiveHourLimit ? '周期已对齐' : '仅 7D 周限额'}`;
  } else if (!isWhamApi && (live5h || live7d)) {
    quotaSourceLabel = '已直连 Codex Hook 实时配额与重置周期';
  }

  // Filter turns belonging to active plan for current-cycle spend & calibration (isolates multi-plan switching)
  const hasAnyPlanTaggedTurns = sortedTurns.some(t => Boolean(t.planId));
  const activePlanIsAmbiguous = savedProfiles.filter(p => p.planId === plan.id).length > 1;
  const activePlanTurns = activePlanIsAmbiguous ? [] : hasAnyPlanTaggedTurns
    ? sortedTurns.filter(t => !t.planId || t.planId === plan.id)
    : sortedTurns;

  // Step C: Fallback to discrete 5h / 7d cycle windows
  if (!hasFiveHourLimit) {
    cycle5hStartMs = nowMs - FIVE_H_MS;
    fiveHourResetsAtMs = null;
    fiveHourUsedPct = 0;
  } else if (!cycle5hStartMs) {
    const discrete5h = findDiscreteCycleWindow(activePlanTurns, FIVE_H_MS, nowMs);
    cycle5hStartMs = discrete5h.cycleStartMs;
    fiveHourResetsAtMs = discrete5h.resetsAtMs;
  }
  if (!base7dStartMs) {
    const discrete7d = findDiscreteCycleWindow(activePlanTurns, base7dWindowMs, nowMs);
    base7dStartMs = discrete7d.cycleStartMs;
    base7dResetsAtMs = discrete7d.resetsAtMs;
  }

  const START_GRACE_MS = 45 * 1000;
  const turns5h = activePlanTurns.filter(t => t.ts >= cycle5hStartMs - START_GRACE_MS);
  const turns30d = sortedTurns.filter(t => t.ts >= nowMs - THIRTY_D_MS);
  const activePlanTurns30d = activePlanTurns.filter(t => t.ts >= nowMs - THIRTY_D_MS);
  const stats5h = sumTurnMetrics(turns5h);
  const stats30d = sumTurnMetrics(turns30d);

  const gptResetRec = gptHistoryInputs.quotaResetRecord || null;
  const gptProfileCal = gptResetRec?.byProfile?.[activeProfileKey] || null;
  const gptHist5hBudget = gptProfileCal?.lastCalibrated5hBudgetUsd || null;
  const gptHist7dBudget = gptProfileCal?.lastCalibrated7dBudgetUsd || null;
  let fiveHourBudgetSource = !hasFiveHourLimit
    ? 'no_limit'
    : settings.customGpt5hUsd
    ? 'custom'
    : 'offline_fallback';

  if (!hasFiveHourLimit) {
    fiveHourBudgetUsd = null;
    fiveHourBudgetSource = 'no_limit';
  } else if (settings.customGpt5hUsd) {
    fiveHourBudgetUsd = settings.customGpt5hUsd;
    fiveHourBudgetSource = 'custom';
  } else if (isOfficialLiveQuota && typeof fiveHourUsedPct === 'number') {
    const inferred5h = inferBudgetFromOfficial(stats5h.costUsd, fiveHourUsedPct);
    if (inferred5h) {
      fiveHourBudgetUsd = inferred5h;
      fiveHourBudgetSource = 'live_inferred';
    } else if (gptHist5hBudget) {
      fiveHourBudgetUsd = gptHist5hBudget;
      fiveHourBudgetSource = 'history_inferred';
    } else {
      fiveHourBudgetUsd = null;
      fiveHourBudgetSource = 'pending';
    }
  } else if (fiveHourUsedPct === null) {
    const est5h = gptHist5hBudget || plan.fiveHourBudgetUsd;
    fiveHourBudgetUsd = est5h;
    fiveHourBudgetSource = gptHist5hBudget ? 'history_inferred' : 'offline_fallback';
    fiveHourUsedPct = Math.min(100, (stats5h.costUsd / est5h) * 100);
  }

  // Pre-collect official 7D trajectory points for current cycle so we can interpolate exact 0.1% progress
  const preOv = gptResetRec?.activeOverride || null;
  const preOvResetMs = preOv?.source === 'auto' && preOv?.resetAt ? Date.parse(preOv.resetAt) : NaN;
  const preOvNatMs = preOv?.source === 'auto' && preOv?.naturalResetsAt ? Date.parse(preOv.naturalResetsAt) : NaN;
  const preEffStartMs =
    Number.isFinite(preOvResetMs) && Number.isFinite(preOvNatMs) && nowMs < preOvNatMs
      ? preOvResetMs
      : base7dStartMs;
  const preGraceMs =
    Number.isFinite(preOvResetMs) && Number.isFinite(preOvNatMs) && nowMs < preOvNatMs
      ? 1000
      : START_GRACE_MS;

  const rawCycleOfficialPoints = [];
  if (Number.isFinite(base7dResetsAtMs) && !activePlanIsAmbiguous) {
    for (const pt of gptHistoryInputs.rolloutWeeklyPoints || []) {
      if (!pt || !Number.isFinite(pt.resetsAtMs) || Math.abs(pt.resetsAtMs - base7dResetsAtMs) > 15 * 60_000) continue;
      if (pt.planId && pt.planId !== plan.id) continue;
      rawCycleOfficialPoints.push(pt);
    }
  }

  const gptExactEst =
    base7dIsOfficial && typeof base7dUsedPct === 'number' && !activePlanIsAmbiguous
      ? estimateExactGptWeeklyPct({
          officialIntPct: base7dUsedPct,
          turns7d: activePlanTurns.filter(t => t.ts >= preEffStartMs - preGraceMs),
          officialPoints: rawCycleOfficialPoints,
          cycleStartMs: preEffStartMs,
          startGraceMs: preGraceMs,
          fallbackBudgetUsd: gptHist7dBudget || plan.sevenDayBudgetUsd,
          latestObservedTsMs: base7dAsOfMs
        })
      : null;

  const officialInt7dPct = base7dIsOfficial && typeof base7dUsedPct === 'number' ? Math.round(base7dUsedPct) : null;

  // Step D: Resolve active reset overrides (in_cycle vs recalculate) and compute 7d metrics
  const gptResolved = resolveWeeklyCycleWithResets({
    poolKey: 'gpt',
    nowMs,
    windowMs: base7dWindowMs,
    baseCycleStartMs: base7dStartMs,
    baseResetsAtMs: base7dResetsAtMs,
    baseUsedPct: gptExactEst ? gptExactEst.displayPct : base7dUsedPct,
    baseUsedExact: gptExactEst ? gptExactEst.exactPct : null,
    baseNativeRemPct: officialInt7dPct !== null ? Math.round(Math.max(0, 100 - officialInt7dPct)) : null,
    baseAsOfMs: base7dAsOfMs,
    baseIsOfficial: base7dIsOfficial,
    baseSourceLabel: quotaSourceLabel,
    baseStartGraceMs: START_GRACE_MS,
    resetRecord: gptResetRec,
    sortedTurns: activePlanTurns,
    defaultBudgetUsd: plan.sevenDayBudgetUsd,
    historicalCalibratedBudgetUsd: gptHist7dBudget,
    minBudgetCost: 0.01,
    minBudgetPct: 0.01
  });

  const cycle7dStartMs = gptResolved.cycle7dStartMs;
  const sevenDayResetsAtMs = gptResolved.sevenDayResetsAtMs;
  const sevenDayUsedPct = gptResolved.sevenDayUsedPct;
  const sevenDayBudgetUsd = gptResolved.sevenDayBudgetUsd;
  const sevenDayBudgetSource = gptResolved.sevenDayBudgetSource;
  const stats7d = gptResolved.stats7d;
  quotaSourceLabel = gptResolved.quotaSourceLabel || quotaSourceLabel;

  rememberCalibratedBudget('gpt', {
    sevenDay: sevenDayBudgetSource === 'live_inferred' ? sevenDayBudgetUsd : null,
    fiveHour: fiveHourBudgetSource === 'live_inferred' ? fiveHourBudgetUsd : null,
    profileKey: activeProfileKey
  });

  const activeOfficialPoints = [];
  if (Number.isFinite(sevenDayResetsAtMs) && !activePlanIsAmbiguous) {
    const ptsSource = gptExactEst?.exactPoints || rawCycleOfficialPoints;
    for (const pt of ptsSource) {
      if (!pt || !Number.isFinite(pt.resetsAtMs) || Math.abs(pt.resetsAtMs - sevenDayResetsAtMs) > 15 * 60_000) continue;
      if (pt.planId && pt.planId !== plan.id) continue;
      activeOfficialPoints.push(pt);
    }
    if (gptResolved.isOfficialPctActive && typeof sevenDayUsedPct === 'number') {
      const latestPointTs = Number.isFinite(base7dAsOfMs) ? Math.max(base7dAsOfMs, stats7d.turns > 0 ? (gptResolved.turns7d.at(-1)?.ts || base7dAsOfMs) : base7dAsOfMs) : nowMs;
      activeOfficialPoints.push({ ts: latestPointTs, usedPct: sevenDayUsedPct, resetsAtMs: sevenDayResetsAtMs, planId: plan.id });
    }
  }

  const dailyBreakdown = buildWeeklyDailyBreakdown({
    sortedTurns: activePlanTurns,
    cycle7dStartMs,
    sevenDayResetsAtMs,
    sevenDayUsedPct,
    sevenDayBudgetUsd,
    fiveHourBudgetUsd,
    nowMs,
    startGraceMs: gptResolved.startGraceMs,
    resetInfo: gptResolved.resetInfo,
    officialQuotaPoints: activeOfficialPoints
  });

  const gptOfficialPastCycles = historyRecordsToOfficialPastCycles(
    gptHistoryInputs.quotaHistoryRecords || [],
    'Codex OAuth 官方记录'
  );
  if (normLive?.sevenDay?.resetsAt && typeof normLive.sevenDay.usedPercentage === 'number') {
    const grMs = parseResetTimestampMs(normLive.sevenDay.resetsAt);
    if (!Number.isNaN(grMs) && grMs <= cycle7dStartMs + 15 * 60_000) {
      const winMs = normLive.sevenDay.windowSeconds
        ? Number(normLive.sevenDay.windowSeconds) * 1000
        : SEVEN_D_MS;
      gptOfficialPastCycles.push({
        startMs: grMs - winMs,
        endMs: grMs,
        naturalResetsAtMs: grMs,
        usedPct: Number(normLive.sevenDay.usedPercentage),
        sourceLabel: 'Codex OAuth 官方记录',
        isResetArchive: false,
        resetMode: 'natural',
        resetSource: 'official',
      planId: normLive.planId || plan.id,
        planType: normLive.planType || null,
        planDisplayName: normLive.planDisplayName || null
      });
    }
  }
  for (const sec of gptHistoryInputs.rolloutSecondaries || []) {
    if (!sec || typeof sec.used_percent !== 'number' || !sec.resets_at) continue;
    const endMs = parseResetTimestampMs(sec.resets_at);
    if (Number.isNaN(endMs)) continue;
    if (endMs <= cycle7dStartMs + 15 * 60_000 && (!sevenDayResetsAtMs || endMs < sevenDayResetsAtMs - 3600_000)) {
      const winMs = sec.window_minutes ? Number(sec.window_minutes) * 60_000 : SEVEN_D_MS;
      gptOfficialPastCycles.push({
        startMs: endMs - winMs,
        endMs,
        naturalResetsAtMs: endMs,
        usedPct: Number(sec.used_percent),
        sourceLabel: 'Codex 会话官方配额记录',
        isResetArchive: false,
        resetMode: 'natural',
        resetSource: 'official',
        planId: sec.planId || resolveGptPlanKey(sec.planType) || null,
        planType: sec.planType || null
      });
    }
  }

  // Per-cycle plan resolver so historical Plus cycles keep Plus badge & ~$77 budget instead of inheriting Business Premium's ~$385 budget
  const resolveGptCyclePlan = (cycleTurns, winRecord) => {
    let cid = winRecord?.planId || resolveGptPlanKey(winRecord?.planType, winRecord?.planDisplayName) || null;
    if (!cid && Array.isArray(cycleTurns) && cycleTurns.length > 0) {
      const counts = new Map();
      for (const t of cycleTurns) {
        if (!t.planId) continue;
        counts.set(t.planId, (counts.get(t.planId) || 0) + 1);
      }
      if (counts.size > 0) {
        cid = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
      }
    }
    if (!cid) {
      // Legacy untagged cycle before Business Premium switch defaults to Plus if current plan is Business Premium
      cid = plan.id === 'business_premium' ? 'plus' : plan.id;
    }
    const meta = getGptPlanMeta(cid, winRecord?.planType, winRecord?.planDisplayName, null, winRecord?.endMs || nowMs);
    return {
      planId: meta.id,
      planName: meta.name,
      shortPlanName: formatGptShortPlanName(meta.name, meta.id),
      monthlyPriceUsd: meta.monthlyPriceUsd,
      sevenDayBudgetUsd: meta.sevenDayBudgetUsd,
      fiveHourBudgetUsd: meta.fiveHourBudgetUsd
    };
  };

  const weeklyHistory = buildWeeklyHistoryCycles({
    sortedTurns,
    currentCycleStartMs: cycle7dStartMs,
    sevenDayBudgetUsd,
    fiveHourBudgetUsd,
    officialPastCycles: gptOfficialPastCycles,
    nowMs,
    currentResetMode: gptResolved.resetInfo.mode,
    resolveCyclePlan: resolveGptCyclePlan
  });

  // Build detectedPlans catalog across live WHAM profiles, rollout profiles, and 30d turns
  const planMap = new Map();
  const ensurePlanEntry = (pid, rawType = null, dispName = null, extra = {}) => {
    const meta = getGptPlanMeta(pid, rawType, dispName, extra.billingPeriod || null);
    const key = extra.profileKey || (extra.accountId ? `${extra.accountId}:${meta.id}` : `plan:${meta.id}`);
    planMap.set(key, {
      profileKey: key,
      planId: meta.id,
      planName: meta.name,
      shortName: formatGptShortPlanName(meta.name, meta.id),
      rawPlanType: rawType || meta.id,
      planDisplayName: dispName || null,
      accountId: extra.accountId || null,
      email: extra.email || null,
      workspaceName: extra.workspaceName || null,
      isActive: Boolean(extra.isActive),
      codexClient: extra.codexClient || null,
      quotaSource: extra.quotaSource || 'snapshot',
      quotaObservedAt: extra.quotaObservedAt || null,
      hasFiveHourLimit: extra.hasFiveHourLimit !== undefined ? Boolean(extra.hasFiveHourLimit) : meta.hasFiveHourLimit !== false,
      monthlyPriceUsd: meta.monthlyPriceUsd,
      fiveHour: extra.fiveHour || null,
      sevenDay: extra.sevenDay || null,
      lastActiveAt: extra.lastActiveAt || null
    });
  };

  // 1) Active plan entry (live)
  ensurePlanEntry(plan.id, detectedRawPlanType, detectedDisplayName, {
    profileKey: activeProfileKey,
    accountId: activeAccountId,
    email: activeEmail,
    workspaceName: activeWorkspaceName,
    billingPeriod: detectedBillingPeriod,
    isActive: true,
    codexClient: activeSample?.codexClient,
    quotaSource: isOfficialLiveQuota ? 'official' : 'estimated',
    quotaObservedAt: Number.isFinite(base7dAsOfMs) ? new Date(base7dAsOfMs).toISOString() : null,
    hasFiveHourLimit,
    fiveHour: {
      supported: hasFiveHourLimit,
      usedPercentage: Number(fiveHourUsedPct.toFixed(1)),
      remainingPercentage: Number(Math.max(0, 100 - fiveHourUsedPct).toFixed(1)),
      resetsAt: fiveHourResetsAtMs ? new Date(fiveHourResetsAtMs).toISOString() : null,
      costUsd: Number(stats5h.costUsd.toFixed(2)),
      turns: stats5h.turns,
      totalTokens: stats5h.totalTokens
    },
    sevenDay: {
      usedPercentage: Number(sevenDayUsedPct.toFixed(1)),
      remainingPercentage: Number(Math.max(0, 100 - sevenDayUsedPct).toFixed(1)),
      windowSeconds: base7dWindowMs / 1000,
      resetsAt: sevenDayResetsAtMs ? new Date(sevenDayResetsAtMs).toISOString() : null,
      costUsd: Number(stats7d.costUsd.toFixed(2)),
      turns: stats7d.turns,
      totalTokens: stats7d.totalTokens
    },
    lastActiveAt: normLive?.syncedAt || normLive?.updatedAt || new Date(nowMs).toISOString()
  });

  // 2) Saved accounts, updated by matching rate limits from their Codex sessions.
  for (const prof of savedProfiles) {
    if (prof.profileKey === activeProfileKey) continue;
    const pid = prof.planId || resolveGptPlanKey(prof.planType, prof.planDisplayName);
    if (!pid) continue;
    const sample = matchGptSessionQuota({ ...prof, planId: pid }, savedProfiles, sessionSamples);
    const savedAt = prof.syncedAt || prof.updatedAt;
    const sevenDay = gptProfileWindow(prof.sevenDay, sample, savedAt);
    const observedInSession = Boolean(sample && sevenDay?.asOf === sample._ts &&
      parseResetTimestampMs(sevenDay.resetsAt) > nowMs);
    const profHas5h = Boolean(sample?.fiveHour) ||
      (prof.hasFiveHourWindow ?? (getGptPlanMeta(pid).hasFiveHourLimit !== false));
    ensurePlanEntry(pid, prof.planType, prof.planDisplayName, {
      profileKey: prof.profileKey,
      accountId: prof.accountId || null,
      email: prof.email || null,
      workspaceName: prof.workspaceName || null,
      billingPeriod: prof.billingPeriod || null,
      codexClient: sample?.codexClient,
      quotaSource: observedInSession ? 'session' : 'snapshot',
      quotaObservedAt: sevenDay?.asOf || savedAt,
      hasFiveHourLimit: profHas5h,
      fiveHour: profHas5h ? gptProfileWindow(prof.fiveHour, sample?.fiveHour, savedAt) : null,
      sevenDay,
      lastActiveAt: prof.syncedAt || prof.updatedAt || null
    });
  }

  // 3) Rollout-observed plans (e.g., historical Plus sessions before switching to Business Premium)
  for (const [pid, rp] of Object.entries(rolloutPlanProfiles)) {
    if (!pid || !rp) continue;
    if ([...planMap.values()].some(p => p.planId === pid)) continue;
    const r5h = rp.latestFiveHour;
    const r7d = rp.latestSevenDay;
    const r7dResetMs = r7d?.resets_at ? parseResetTimestampMs(r7d.resets_at) : NaN;
    ensurePlanEntry(pid, rp.planType, null, {
      codexClient: r7d?.codexClient,
      quotaSource: r7dResetMs > nowMs ? 'session' : 'snapshot',
      quotaObservedAt: r7d?._ts || r5h?._ts,
      hasFiveHourLimit: rp.hasFiveHourWindow,
      fiveHour: gptProfileWindow(null, r5h),
      sevenDay: gptProfileWindow(null, r7d),
      lastActiveAt: rp.lastActiveAt || null
    });
  }

  // Rollouts usually identify the plan, so only assign costs when that plan has one profile.
  const profilesByPlan = new Map();
  for (const profile of planMap.values()) {
    const profiles = profilesByPlan.get(profile.planId) || [];
    profiles.push(profile);
    profilesByPlan.set(profile.planId, profiles);
  }
  const turnsByPlan = new Map();
  for (const turn of sortedTurns) {
    const planId = turn.planId || (planMap.size === 1 ? plan.id : null);
    if (profilesByPlan.get(planId)?.length !== 1) continue;
    if (!turnsByPlan.has(planId)) turnsByPlan.set(planId, []);
    turnsByPlan.get(planId).push(turn);
  }

  // Populate each detected plan's empirical 7D budget from live inference or its own official historical cycles
  const empPlanBudgets = new Map();
  for (const c of weeklyHistory.cycles || []) {
    if (c.isEmpiricalBudget && c.budgetUsd > 0 && c.planId) {
      const acc = empPlanBudgets.get(c.planId) || { sum: 0, count: 0 };
      acc.sum += c.budgetUsd;
      acc.count += 1;
      empPlanBudgets.set(c.planId, acc);
    }
  }

  const detectedPlans = [...planMap.values()]
    .map(p => {
      let emp7d = null;
      if (p.isActive) {
        emp7d = typeof sevenDayBudgetUsd === 'number' ? Number(sevenDayBudgetUsd.toFixed(2)) : null;
      } else {
        const profSaved = gptResetRec?.byProfile?.[p.profileKey]?.lastCalibrated7dBudgetUsd;
        const histAcc = empPlanBudgets.get(p.planId);
        if (typeof profSaved === 'number' && profSaved > 0) {
          emp7d = Number(profSaved.toFixed(2));
        } else if (profilesByPlan.get(p.planId).length === 1 && histAcc && histAcc.count > 0) {
          emp7d = Number((histAcc.sum / histAcc.count).toFixed(2));
        }
      }
      const profileTurns = turnsByPlan.get(p.planId) || [];
      const usage = sumTurnMetrics(profileTurns.filter(t => t.ts >= nowMs - THIRTY_D_MS));
      const profile = {
        ...p,
        usageAttributed: profilesByPlan.get(p.planId).length === 1,
        fiveHourBudgetUsd: p.isActive
          ? (typeof fiveHourBudgetUsd === 'number' ? Number(fiveHourBudgetUsd.toFixed(2)) : null)
          : (gptResetRec?.byProfile?.[p.profileKey]?.lastCalibrated5hBudgetUsd || null),
        sevenDayBudgetUsd: emp7d,
        thirtyDayCostUsd: Number(usage.costUsd.toFixed(2)),
        thirtyDayTurns: usage.turns,
        thirtyDayTokens: usage.totalTokens
      };
      if (!p.isActive || planMap.size > 1) {
        const week = buildGptProfileWeek(
          profile,
          profileTurns,
          gptHistoryInputs.quotaHistoryRecords || [],
          sessionSamples,
          nowMs,
          gptHistoryInputs.rolloutWeeklyPoints || []
        );
        if (!p.isActive && profile.usageAttributed && typeof week?.usedPercentage === 'number' && week.usedPercentage > 0 && week.costUsd > 0) {
          const ownInferred = inferBudgetFromOfficial(week.costUsd, week.usedPercentage);
          if (ownInferred) profile.sevenDayBudgetUsd = Number(ownInferred.toFixed(2));
        }
        profile.sevenDay = p.isActive
          ? { ...profile.sevenDay, dailyBreakdown: profile.usageAttributed ? dailyBreakdown : null, weeklyHistory: week?.weeklyHistory, resetInfo: gptResolved.resetInfo }
          : week;
      }
      return profile;
    })
    .sort((a, b) => {
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
      return String(b.lastActiveAt || '').localeCompare(String(a.lastActiveAt || ''));
    });

  const combinedMonthlyPriceUsd = detectedPlans.reduce(
    (sum, p) => sum + (p.isActive || p.thirtyDayTurns > 0 ? Number(p.monthlyPriceUsd || 0) : 0),
    0
  );
  const roiMultiplier = plan.monthlyPriceUsd > 0 ? stats30d.costUsd / plan.monthlyPriceUsd : 0;
  const combinedRoiMultiplier =
    combinedMonthlyPriceUsd > 0 ? stats30d.costUsd / combinedMonthlyPriceUsd : roiMultiplier;

  return {
    platform: 'gpt',
    planId: plan.id,
    planName: plan.name,
    shortPlanName: formatGptShortPlanName(plan.name, plan.id),
    rawPlanType: detectedRawPlanType || plan.id,
    planDisplayName: detectedDisplayName || null,
    workspaceName: activeWorkspaceName,
    accountId: activeAccountId,
    profileKey: activeProfileKey,
    isAutoDetectedPlan,
    hasFiveHourLimit,
    promoNote: plan.promoNote || null,
    monthlyPriceUsd: plan.monthlyPriceUsd,
    combinedMonthlyPriceUsd,
    fiveHourBudgetUsd: typeof fiveHourBudgetUsd === 'number' ? Number(fiveHourBudgetUsd.toFixed(2)) : null,
    sevenDayBudgetUsd: typeof sevenDayBudgetUsd === 'number' ? Number(sevenDayBudgetUsd.toFixed(2)) : null,
    fiveHourBudgetSource,
    sevenDayBudgetSource,
    isOfficialLiveQuota: isOfficialLiveQuota || gptResolved.isOfficialPctActive,
    quotaSourceLabel,
    accountEmail: activeEmail,
    subscriptionUntil: codexAuthInfo?.subscriptionUntil || null,
    syncDiagnostic: quotaSyncDiagnostics.gpt,
    detectedPlans,
    fiveHour: {
      ...stats5h,
      supported: hasFiveHourLimit,
      usedPercentage: hasFiveHourLimit ? Number(fiveHourUsedPct.toFixed(1)) : 0,
      remainingPercentage: hasFiveHourLimit ? Number(Math.max(0, 100 - fiveHourUsedPct).toFixed(1)) : 100,
      cycleStartAt: new Date(cycle5hStartMs).toISOString(),
      resetsAt: hasFiveHourLimit && fiveHourResetsAtMs ? new Date(fiveHourResetsAtMs).toISOString() : null,
      resetSource: !hasFiveHourLimit
        ? 'no_limit'
        : live5h || activeRollout?.fiveHour
        ? 'official_live'
        : 'estimated',
      resetSourceLabel: !hasFiveHourLimit
        ? '当前套餐无 5H 滚动限制（仅 7D 周额度）'
        : live5h
        ? 'Codex 官方 WHAM API 实时直连'
        : activeRollout?.fiveHour
        ? 'Codex 会话官方 rate_limits 直连'
        : '本地 5H 离散窗口推算',
      syncedAt: normLive?.syncedAt || normLive?.fiveHour?.asOf || normLive?.updatedAt || null
    },
    sevenDay: {
      ...stats7d,
      usedPercentage: Number(sevenDayUsedPct.toFixed(1)),
      usedPercentageExact: gptExactEst ? gptExactEst.exactPct : Number(sevenDayUsedPct.toFixed(2)),
      officialUsedPct: officialInt7dPct,
      remainingPercentage: Number(Math.max(0, 100 - Number(sevenDayUsedPct.toFixed(1))).toFixed(1)),
      empiricalUsdPer1Pct: gptExactEst?.usdPer1Pct ?? null,
      cycleStartAt: new Date(cycle7dStartMs).toISOString(),
      resetsAt: sevenDayResetsAtMs ? new Date(sevenDayResetsAtMs).toISOString() : null,
      resetSource: gptResolved.isOfficialPctActive ? 'official_live' : normLive?.sevenDay?.resetsAt ? 'official_cached' : 'estimated',
      resetSourceLabel: gptResolved.isOfficialPctActive
        ? 'Codex 官方 WHAM API 实时直连'
        : normLive?.sevenDay?.resetsAt
        ? 'Codex 官方周期顺延对齐'
        : '本地 7D 离散周期推算',
      syncedAt: normLive?.syncedAt || normLive?.sevenDay?.asOf || normLive?.updatedAt || null,
      resetInfo: gptResolved.resetInfo,
      dailyBreakdown,
      weeklyHistory
    },
    thirtyDay: {
      ...stats30d,
      activePlanCostUsd: Number(sumTurnMetrics(activePlanTurns30d).costUsd.toFixed(2)),
      roiMultiplier: Number(roiMultiplier.toFixed(2)),
      roiPercentage: Math.round(roiMultiplier * 100),
      combinedRoiMultiplier: Number(combinedRoiMultiplier.toFixed(2)),
      combinedRoiPercentage: Math.round(combinedRoiMultiplier * 100)
    }
  };
}

export function getModelRegistrySummary() {
  return describeRegistry(
    Object.keys(activePricing.MODEL_PRICING || {}),
    activePricing.isKnownModel || (() => false),
    activePricing.normalizeModelKey
  );
}

const TIER_DEFINITIONS = [
  { key: 'default', label: '默认', shortLabel: '默认', rank: 0 },
  { key: 'minimal', label: 'Minimal', shortLabel: 'Min', rank: 1 },
  { key: 'low', label: 'Low', shortLabel: 'Low', rank: 2 },
  { key: 'medium', label: 'Medium', shortLabel: 'Med', rank: 3 },
  { key: 'high', label: 'High', shortLabel: 'High', rank: 4 },
  { key: 'xhigh', label: 'xHigh', shortLabel: 'xHigh', rank: 5 },
  { key: 'max', label: 'Max', shortLabel: 'Max', rank: 6 },
  { key: 'ultra', label: 'Ultra', shortLabel: 'Ultra', rank: 7 }
];
const TIER_META_MAP = new Map(TIER_DEFINITIONS.map(t => [t.key, t]));
const TRAILING_EFFORT_RE = /\s*\((minimal|low|medium|high|xhigh|max|ultra)\)\s*$/i;

function splitModelAndTier(rawLabel = '') {
  const label = String(rawLabel || 'Unknown').trim();
  const m = label.match(TRAILING_EFFORT_RE);
  if (m) {
    const tierKey = m[1].toLowerCase();
    const baseModel = label.slice(0, m.index).trim() || label;
    return { baseModel, tierKey };
  }
  return { baseModel: label, tierKey: 'default' };
}

function computeQuantiles(arr) {
  const n = arr ? arr.length : 0;
  if (n === 0) return { median: 0, min: 0, max: 0, p90: 0 };
  const sorted = new Float64Array(n);
  for (let i = 0; i < n; i++) sorted[i] = arr[i];
  sorted.sort();
  const mid = n >> 1;
  const median = (n & 1) === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) * 0.5;
  return {
    median,
    min: sorted[0],
    max: sorted[n - 1],
    p90: sorted[Math.min(n - 1, Math.floor(n * 0.9))]
  };
}

function summarizeTaskBucket(
  taskCosts,
  turnCosts,
  turnsCount,
  totalCostUsd,
  totalTokens,
  subagentTasksCount = 0
) {
  const tasksCount = taskCosts.length;
  const taskQ = computeQuantiles(taskCosts);
  const turnQ = computeQuantiles(turnCosts);

  return {
    tasksCount,
    subagentTasksCount,
    turnsCount,
    totalTokens,
    totalCostUsd: Number(totalCostUsd.toFixed(4)),
    avgCostPerTask: tasksCount > 0 ? Number((totalCostUsd / tasksCount).toFixed(4)) : 0,
    medianCostPerTask: Number(taskQ.median.toFixed(4)),
    minCostPerTask: Number(taskQ.min.toFixed(4)),
    maxCostPerTask: Number(taskQ.max.toFixed(4)),
    p90CostPerTask: Number(taskQ.p90.toFixed(4)),
    avgCostPerTurn: turnsCount > 0 ? Number((totalCostUsd / turnsCount).toFixed(5)) : 0,
    medianCostPerTurn: Number(turnQ.median.toFixed(5)),
    p90CostPerTurn: Number(turnQ.p90.toFixed(5)),
    avgTurnsPerTask: tasksCount > 0 ? Number((turnsCount / tasksCount).toFixed(1)) : 0,
    avgTokensPerTask: tasksCount > 0 ? Math.round(totalTokens / tasksCount) : 0
  };
}

function computeModelTierCostAnalysis(allSessions, { cutoffMs = 0, unit = 'session' } = {}) {
  const modelMap = new Map();
  const seenTiers = new Set();
  let totalTurns = 0;
  let totalCostUsd = 0;
  let totalTokens = 0;
  const globalTaskCosts = [];
  const globalTurnCosts = [];

  for (const session of allSessions) {
    if (!Array.isArray(session.turns) || session.turns.length === 0) continue;
    const turnsInWindow =
      cutoffMs > 0
        ? session.turns.filter(t => {
            const ts = t._ts !== undefined ? t._ts : Date.parse(t.timestamp);
            return Number.isNaN(ts) || ts >= cutoffMs;
          })
        : session.turns;
    if (turnsInWindow.length === 0) continue;

    // Group turns into logical task units: either whole session or individual user prompts
    // Note: unit === 'turn' keeps prompt-level unitBuckets so tasksCount still reflects prompt count
    const unitBuckets = new Map();
    for (const t of turnsInWindow) {
      const unitKey = unit === 'session' ? session.sessionId : `${session.sessionId}#p${t.promptSeq || 1}`;
      if (!unitBuckets.has(unitKey)) unitBuckets.set(unitKey, []);
      unitBuckets.get(unitKey).push(t);
    }

    for (const unitTurns of unitBuckets.values()) {
      let unitCost = 0;
      const unitModelAccum = new Map();

      let orchCombo = null;
      if (unit !== 'turn') {
        const hasPlanner = unitTurns.some(t => t.orchestratorRole === 'planner');
        const hasExecutor = unitTurns.some(t => t.orchestratorRole === 'executor');
        if (hasPlanner && hasExecutor) {
          const info = summarizeOrchestratorTurns(unitTurns);
          if (info.plannerLabel && info.executorLabel) {
            orchCombo = {
              mKey: `${session.platform}:orch:${info.plannerLabel}->${info.executorLabel}`,
              baseModel: `Orchestrator · ${info.plannerLabel} → ${info.executorLabel}`,
              family: 'Orchestrator',
              tierKey: 'default',
              isOrchestratorCombo: true
            };
          }
        }
      }

      for (const t of unitTurns) {
        const tokSum =
          (t.inputTokens || 0) +
          (t.cacheCreationTokens || 0) +
          (t.cacheReadTokens || 0) +
          (t.outputTokens || 0);
        const turnCost = t.totalCostUsd || 0;
        totalTurns += 1;
        totalCostUsd += turnCost;
        totalTokens += tokSum;
        unitCost += turnCost;
        globalTurnCosts.push(turnCost);

        const split = orchCombo ? null : splitModelAndTier(t.modelLabel || t.model);
        const baseModel = orchCombo ? orchCombo.baseModel : split.baseModel;
        const tierKey = orchCombo ? orchCombo.tierKey : split.tierKey;
        const mKey = orchCombo ? orchCombo.mKey : `${t.platform}:${baseModel}`;
        const family = orchCombo ? orchCombo.family : (t.modelFamily || baseModel);
        if (!unitModelAccum.has(mKey)) {
          unitModelAccum.set(mKey, {
            platform: t.platform,
            baseModel,
            family,
            isOrchestratorCombo: Boolean(orchCombo),
            hasExternalApi: false,
            costUsd: 0,
            turns: 0,
            tokens: 0,
            turnCosts: [],
            tiers: new Map()
          });
        }
        const sm = unitModelAccum.get(mKey);
        if (t.isExternalApi) sm.hasExternalApi = true;
        sm.costUsd += turnCost;
        sm.turns += 1;
        sm.tokens += tokSum;
        sm.turnCosts.push(turnCost);

        if (!sm.tiers.has(tierKey)) {
          sm.tiers.set(tierKey, { costUsd: 0, turns: 0, tokens: 0, turnCosts: [], hasExternalApi: false });
        }
        const st = sm.tiers.get(tierKey);
        if (t.isExternalApi) st.hasExternalApi = true;
        st.costUsd += turnCost;
        st.turns += 1;
        st.tokens += tokSum;
        st.turnCosts.push(turnCost);
      }

      globalTaskCosts.push(unitCost);

      for (const [mKey, sm] of unitModelAccum) {
        if (!modelMap.has(mKey)) {
          modelMap.set(mKey, {
            key: mKey,
            platform: sm.platform,
            baseModel: sm.baseModel,
            family: sm.family,
            isOrchestratorCombo: Boolean(sm.isOrchestratorCombo),
            hasExternalApi: false,
            taskCosts: [],
            turnCosts: [],
            subagentTasksCount: 0,
            turnsCount: 0,
            totalCostUsd: 0,
            totalTokens: 0,
            tierMap: new Map()
          });
        }
        const mEntry = modelMap.get(mKey);
        if (sm.hasExternalApi) mEntry.hasExternalApi = true;
        if (session.isSubagent) mEntry.subagentTasksCount += 1;
        mEntry.taskCosts.push(sm.costUsd);
        for (const tc of sm.turnCosts) mEntry.turnCosts.push(tc);
        mEntry.turnsCount += sm.turns;
        mEntry.totalCostUsd += sm.costUsd;
        mEntry.totalTokens += sm.tokens;

        for (const [tierKey, st] of sm.tiers) {
          seenTiers.add(tierKey);
          if (!mEntry.tierMap.has(tierKey)) {
            mEntry.tierMap.set(tierKey, {
              tierKey,
              hasExternalApi: false,
              taskCosts: [],
              turnCosts: [],
              subagentTasksCount: 0,
              turnsCount: 0,
              totalCostUsd: 0,
              totalTokens: 0
            });
          }
          const tEntry = mEntry.tierMap.get(tierKey);
          if (st.hasExternalApi) tEntry.hasExternalApi = true;
          if (session.isSubagent) tEntry.subagentTasksCount += 1;
          tEntry.taskCosts.push(st.costUsd);
          for (const tc of st.turnCosts) tEntry.turnCosts.push(tc);
          tEntry.turnsCount += st.turns;
          tEntry.totalCostUsd += st.costUsd;
          tEntry.totalTokens += st.tokens;
        }
      }
    }
  }

  const availableTiers = TIER_DEFINITIONS.filter(t => seenTiers.has(t.key));
  const models = Array.from(modelMap.values())
    .map(m => {
      const tiers = {};
      const explicitStats = [];
      const allTierStats = [];

      for (const [tierKey, tEntry] of m.tierMap) {
        const meta = TIER_META_MAP.get(tierKey) || { key: tierKey, label: tierKey, shortLabel: tierKey, rank: 99 };
        const summary = {
          tierKey,
          tierLabel: meta.label,
          tierRank: meta.rank,
          hasExternalApi: tEntry.hasExternalApi,
          ...summarizeTaskBucket(
            tEntry.taskCosts,
            tEntry.turnCosts,
            tEntry.turnsCount,
            tEntry.totalCostUsd,
            tEntry.totalTokens,
            tEntry.subagentTasksCount
          )
        };
        tiers[tierKey] = summary;
        allTierStats.push(summary);
        if (tierKey !== 'default') explicitStats.push(summary);
      }

      const spreadPool = explicitStats.length >= 2 ? explicitStats : allTierStats;
      const positiveAvgs = spreadPool.map(s => s.avgCostPerTask).filter(v => v > 0);
      const minAvg = positiveAvgs.length ? Math.min(...positiveAvgs) : 0;
      const maxAvg = positiveAvgs.length ? Math.max(...positiveAvgs) : 0;
      const spreadRatio =
        spreadPool.length >= 2 && minAvg > 0 ? Number((maxAvg / minAvg).toFixed(2)) : null;

      return {
        key: m.key,
        platform: m.platform,
        baseModel: m.baseModel,
        family: m.family,
        isOrchestratorCombo: Boolean(m.isOrchestratorCombo),
        hasExternalApi: m.hasExternalApi,
        tierCount: Object.keys(tiers).length,
        explicitTierCount: explicitStats.length,
        spreadRatio,
        overall: summarizeTaskBucket(
          m.taskCosts,
          m.turnCosts,
          m.turnsCount,
          m.totalCostUsd,
          m.totalTokens,
          m.subagentTasksCount
        ),
        tiers
      };
    })
    .sort((a, b) => b.overall.totalCostUsd - a.overall.totalCostUsd);

  return {
    availableTiers,
    summary: summarizeTaskBucket(globalTaskCosts, globalTurnCosts, totalTurns, totalCostUsd, totalTokens),
    models
  };
}

function computeOrchestratorStats(allSessions, { cutoffMs = 0 } = {}) {
  const comboMaps = {
    all: new Map(),
    custom: new Map(),
    legacy: new Map()
  };
  const recentSessions = [];

  const calcHitRate = (cacheRead, inputPool) =>
    inputPool > 0 ? Number(((cacheRead / inputPool) * 100).toFixed(1)) : 0;
  const calcNullableHitRate = (cacheRead, inputPool) =>
    inputPool > 0 ? Number(((cacheRead / inputPool) * 100).toFixed(1)) : null;

  const addSessionToComboMap = (map, pairKey, payload) => {
    if (!map.has(pairKey)) {
      map.set(pairKey, {
        key: pairKey,
        plannerModel: payload.plannerName,
        executorModel: payload.executorName,
        plannerPool: payload.plannerPool,
        executorPool: payload.executorPool,
        isCrossPool: payload.isCrossPool,
        isSameUnitPrice: payload.isSameUnitPrice,
        versions: new Set(),
        isExecutorOnly: payload.isExecutorOnly,
        isPlannerOnly: payload.isPlannerOnly,
        hasExternalApi: false,
        sessionsCount: 0,
        promptsCount: 0,
        totalTurns: 0,
        plannerTurns: 0,
        executorTurns: 0,
        totalTokens: 0,
        plannerTokens: 0,
        executorTokens: 0,
        inputTokens: 0,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        thinkingTokens: 0,
        cacheSavingsUsd: 0,
        plannerInputTokens: 0,
        plannerCacheWriteTokens: 0,
        plannerCacheReadTokens: 0,
        plannerOutputTokens: 0,
        plannerThinkingTokens: 0,
        plannerCacheSavingsUsd: 0,
        executorInputTokens: 0,
        executorCacheWriteTokens: 0,
        executorCacheReadTokens: 0,
        executorOutputTokens: 0,
        executorThinkingTokens: 0,
        executorCacheSavingsUsd: 0,
        totalCostUsd: 0,
        plannerCostUsd: 0,
        executorCostUsd: 0,
        hasComparableBaseline: false,
        baselineCostUsd: 0,
        comparableActualCostUsd: 0,
        estimatedSavingsUsd: 0,
        geminiCostUsd: 0,
        thirdPartyCostUsd: 0,
        plannerTpsTracker: createTpsTracker(),
        executorTpsTracker: createTpsTracker(),
        lastTimestamp: payload.lastTimestamp || ''
      });
    }
    const cEntry = map.get(pairKey);
    cEntry.versions.add(payload.sessionVersion);
    if (payload.sessHasExternalApi) cEntry.hasExternalApi = true;
    if (!payload.isSameUnitPrice) cEntry.isSameUnitPrice = false;
    cEntry.sessionsCount += 1;
    cEntry.promptsCount += payload.promptsCount;
    cEntry.totalTurns += payload.roleTurnsLength;
    cEntry.plannerTurns += payload.plannerTurns.length;
    cEntry.executorTurns += payload.executorTurns.length;
    cEntry.totalTokens += payload.sessTokens;
    cEntry.plannerTokens += payload.sessPlannerTokens;
    cEntry.executorTokens += payload.sessExecutorTokens;
    cEntry.inputTokens += payload.sessInputTokens;
    cEntry.cacheWriteTokens += payload.sessCacheWriteTokens;
    cEntry.cacheReadTokens += payload.sessCacheReadTokens;
    cEntry.outputTokens += payload.sessOutputTokens;
    cEntry.thinkingTokens += payload.sessThinkingTokens;
    cEntry.cacheSavingsUsd += payload.sessCacheSavingsUsd;
    cEntry.plannerInputTokens += payload.sessPlannerInput;
    cEntry.plannerCacheWriteTokens += payload.sessPlannerCacheWrite;
    cEntry.plannerCacheReadTokens += payload.sessPlannerCacheRead;
    cEntry.plannerOutputTokens += payload.sessPlannerOutput;
    cEntry.plannerThinkingTokens += payload.sessPlannerThinking;
    cEntry.plannerCacheSavingsUsd += payload.sessPlannerCacheSavingsUsd;
    cEntry.executorInputTokens += payload.sessExecutorInput;
    cEntry.executorCacheWriteTokens += payload.sessExecutorCacheWrite;
    cEntry.executorCacheReadTokens += payload.sessExecutorCacheRead;
    cEntry.executorOutputTokens += payload.sessExecutorOutput;
    cEntry.executorThinkingTokens += payload.sessExecutorThinking;
    cEntry.executorCacheSavingsUsd += payload.sessExecutorCacheSavingsUsd;
    cEntry.totalCostUsd += payload.sessCost;
    cEntry.plannerCostUsd += payload.sessPlannerCost;
    cEntry.executorCostUsd += payload.sessExecutorCost;
    cEntry.geminiCostUsd += payload.sessGeminiCost;
    cEntry.thirdPartyCostUsd += payload.sessThirdPartyCost;
    if (payload.baselineCostUsd !== null) {
      cEntry.hasComparableBaseline = true;
      cEntry.baselineCostUsd += payload.baselineCostUsd;
      cEntry.comparableActualCostUsd += payload.sessCost;
      cEntry.estimatedSavingsUsd += payload.estimatedSavingsUsd;
    }
    for (const t of payload.plannerTurns) addTurnToTpsTracker(cEntry.plannerTpsTracker, t);
    for (const t of payload.executorTurns) addTurnToTpsTracker(cEntry.executorTpsTracker, t);
    if ((payload.lastTimestamp || '') > cEntry.lastTimestamp) {
      cEntry.lastTimestamp = payload.lastTimestamp;
    }
  };

  const finalizeComboMap = map =>
    Array.from(map.values())
      .map(({ plannerTpsTracker, executorTpsTracker, versions, comparableActualCostUsd: _ca, hasComparableBaseline, ...c }) => {
        const pTps = finalizeTpsTracker(plannerTpsTracker);
        const eTps = finalizeTpsTracker(executorTpsTracker);
        const offloadRatePct = c.totalTurns > 0
          ? Number(((c.executorTurns / c.totalTurns) * 100).toFixed(1))
          : 0;
        const tokenOffloadRatePct = c.totalTokens > 0
          ? Number(((c.executorTokens / c.totalTokens) * 100).toFixed(1))
          : 0;
        const savingsPct =
          hasComparableBaseline && c.baselineCostUsd > 0
            ? Number(((c.estimatedSavingsUsd / c.baselineCostUsd) * 100).toFixed(1))
            : null;
        const totalPool = c.inputTokens + c.cacheWriteTokens + c.cacheReadTokens;
        const plannerPool = c.plannerInputTokens + c.plannerCacheWriteTokens + c.plannerCacheReadTokens;
        const executorPool = c.executorInputTokens + c.executorCacheWriteTokens + c.executorCacheReadTokens;
        const avgPlannerOutputPerTurn = c.plannerTurns > 0 ? Math.round(c.plannerOutputTokens / c.plannerTurns) : 0;
        const avgExecutorOutputPerTurn = c.executorTurns > 0 ? Math.round(c.executorOutputTokens / c.executorTurns) : 0;
        const outputPerTurnDeltaPct =
          avgPlannerOutputPerTurn > 0 && c.executorTurns > 0
            ? Number((((avgExecutorOutputPerTurn - avgPlannerOutputPerTurn) / avgPlannerOutputPerTurn) * 100).toFixed(1))
            : null;
        return {
          ...c,
          versions: Array.from(versions),
          isCustomSelectable: versions.has('custom'),
          offloadRatePct,
          tokenOffloadRatePct,
          cacheHitRate: calcHitRate(c.cacheReadTokens, totalPool),
          plannerCacheHitRate: calcNullableHitRate(c.plannerCacheReadTokens, plannerPool),
          executorCacheHitRate: calcNullableHitRate(c.executorCacheReadTokens, executorPool),
          cacheSavingsUsd: Number(c.cacheSavingsUsd.toFixed(4)),
          plannerCacheSavingsUsd: Number(c.plannerCacheSavingsUsd.toFixed(4)),
          executorCacheSavingsUsd: Number(c.executorCacheSavingsUsd.toFixed(4)),
          avgPlannerOutputPerTurn,
          avgExecutorOutputPerTurn,
          outputPerTurnDeltaPct,
          totalCostUsd: Number(c.totalCostUsd.toFixed(4)),
          plannerCostUsd: Number(c.plannerCostUsd.toFixed(4)),
          executorCostUsd: Number(c.executorCostUsd.toFixed(4)),
          baselineCostUsd: hasComparableBaseline ? Number(c.baselineCostUsd.toFixed(4)) : null,
          estimatedSavingsUsd: hasComparableBaseline ? Number(c.estimatedSavingsUsd.toFixed(4)) : null,
          savingsPct,
          avgCostPerSession: c.sessionsCount > 0 ? Number((c.totalCostUsd / c.sessionsCount).toFixed(4)) : 0,
          avgCostPerPrompt: c.promptsCount > 0 ? Number((c.totalCostUsd / c.promptsCount).toFixed(4)) : 0,
          avgCostPerTurn: c.totalTurns > 0 ? Number((c.totalCostUsd / c.totalTurns).toFixed(5)) : 0,
          geminiCostUsd: Number(c.geminiCostUsd.toFixed(4)),
          thirdPartyCostUsd: Number(c.thirdPartyCostUsd.toFixed(4)),
          avgPlannerTps: pTps.avgTps,
          avgExecutorTps: eTps.avgTps
        };
      })
      .sort((a, b) => b.totalCostUsd - a.totalCostUsd);

  let agyTotalCostUsd = 0;
  let totalSessions = 0;
  let customSessions = 0;
  let legacySessions = 0;
  let crossPoolSessionsCount = 0;
  let totalPrompts = 0;
  let totalTurns = 0;
  let plannerTurnsTotal = 0;
  let executorTurnsTotal = 0;
  let totalTokens = 0;
  let plannerTokensTotal = 0;
  let executorTokensTotal = 0;
  let totalInputTokens = 0;
  let totalCacheWriteTokens = 0;
  let totalCacheReadTokens = 0;
  let totalOutputTokens = 0;
  let totalThinkingTokens = 0;
  let totalCacheSavingsUsd = 0;
  let plannerInputTotal = 0;
  let plannerCacheWriteTotal = 0;
  let plannerCacheReadTotal = 0;
  let plannerOutputTotal = 0;
  let plannerThinkingTotal = 0;
  let plannerCacheSavingsTotal = 0;
  let executorInputTotal = 0;
  let executorCacheWriteTotal = 0;
  let executorCacheReadTotal = 0;
  let executorOutputTotal = 0;
  let executorThinkingTotal = 0;
  let executorCacheSavingsTotal = 0;
  let totalCostUsd = 0;
  let plannerCostTotal = 0;
  let executorCostTotal = 0;
  let comparableBaselineCostUsd = 0;
  let comparableActualCostUsd = 0;
  let totalSavingsUsd = 0;
  let geminiCostTotal = 0;
  let thirdPartyCostTotal = 0;

  for (const session of allSessions) {
    if (session.platform !== 'antigravity' || !Array.isArray(session.turns) || session.turns.length === 0) {
      continue;
    }
    const turnsInWindow =
      cutoffMs > 0
        ? session.turns.filter(t => {
            const ts = t._ts !== undefined ? t._ts : Date.parse(t.timestamp);
            return Number.isNaN(ts) || ts >= cutoffMs;
          })
        : session.turns;
    if (turnsInWindow.length === 0) continue;

    let sessCost = 0;
    for (const t of turnsInWindow) sessCost += Number(t.totalCostUsd || 0);
    agyTotalCostUsd += sessCost;

    const hasOrchTurn = turnsInWindow.some(t => Boolean(t.orchestratorRole));
    if (!session.isOrchestrator && !hasOrchTurn) continue;

    // Ensure every turn has a role inside an orchestrator session
    const roleTurns = hasOrchTurn
      ? turnsInWindow
      : turnsInWindow.map(t => ({ ...t, orchestratorRole: 'planner' }));
    const info = summarizeOrchestratorTurns(roleTurns);
    if (!info.pair) continue;

    const isExecutorOnly = info.plannerTurns.length === 0 && info.executorTurns.length > 0;
    const isPlannerOnly = info.plannerTurns.length > 0 && info.executorTurns.length === 0;
    const plannerName = info.plannerLabel || '子代理委派';
    const executorName = info.executorLabel || '(未委派)';
    const plannerPool = info.plannerDom
      ? (isThirdPartyAgyModel(info.plannerModelKey || info.plannerLabel) ? 'third-party' : 'gemini')
      : null;
    const executorPool = info.executorDom
      ? (isThirdPartyAgyModel(info.executorModelKey || info.executorLabel) ? 'third-party' : 'gemini')
      : null;

    const sessionVersion =
      session.orchestratorVersion ||
      turnsInWindow.find(t => t.orchestratorVersion)?.orchestratorVersion ||
      'custom';

    const promptSet = new Set();
    let sessTokens = 0;
    let sessInputTokens = 0;
    let sessCacheWriteTokens = 0;
    let sessCacheReadTokens = 0;
    let sessOutputTokens = 0;
    let sessThinkingTokens = 0;
    let sessCacheSavingsUsd = 0;
    let sessPlannerCost = 0;
    let sessPlannerTokens = 0;
    let sessPlannerInput = 0;
    let sessPlannerCacheWrite = 0;
    let sessPlannerCacheRead = 0;
    let sessPlannerOutput = 0;
    let sessPlannerThinking = 0;
    let sessPlannerCacheSavingsUsd = 0;
    let sessExecutorCost = 0;
    let sessExecutorTokens = 0;
    let sessExecutorInput = 0;
    let sessExecutorCacheWrite = 0;
    let sessExecutorCacheRead = 0;
    let sessExecutorOutput = 0;
    let sessExecutorThinking = 0;
    let sessExecutorCacheSavingsUsd = 0;
    let sessGeminiCost = 0;
    let sessThirdPartyCost = 0;
    let sessHasExternalApi = false;

    for (const t of roleTurns) {
      promptSet.add(t.promptSeq || 1);
      const inT = t.inputTokens || 0;
      const cwT = t.cacheCreationTokens || 0;
      const crT = t.cacheReadTokens || 0;
      const outT = t.outputTokens || 0;
      const thT = t.thinkingTokens || 0;
      const tokSum = inT + cwT + crT + outT;
      const c = Number(t.totalCostUsd || 0);
      const cSav = Number(t.cacheSavingsUsd || 0);
      sessTokens += tokSum;
      sessInputTokens += inT;
      sessCacheWriteTokens += cwT;
      sessCacheReadTokens += crT;
      sessOutputTokens += outT;
      sessThinkingTokens += thT;
      sessCacheSavingsUsd += cSav;
      if (t.isExternalApi) sessHasExternalApi = true;
      if (isThirdPartyAgyModel(t.model)) sessThirdPartyCost += c;
      else sessGeminiCost += c;

      if (t.orchestratorRole === 'executor') {
        sessExecutorCost += c;
        sessExecutorTokens += tokSum;
        sessExecutorInput += inT;
        sessExecutorCacheWrite += cwT;
        sessExecutorCacheRead += crT;
        sessExecutorOutput += outT;
        sessExecutorThinking += thT;
        sessExecutorCacheSavingsUsd += cSav;
      } else {
        sessPlannerCost += c;
        sessPlannerTokens += tokSum;
        sessPlannerInput += inT;
        sessPlannerCacheWrite += cwT;
        sessPlannerCacheRead += crT;
        sessPlannerOutput += outT;
        sessPlannerThinking += thT;
        sessPlannerCacheSavingsUsd += cSav;
      }
    }

    let isSameUnitPrice = false;
    if (!isExecutorOnly && !isPlannerOnly && info.plannerModelKey && info.executorModelKey) {
      const refTs = info.executorTurns[0]?.timestamp || session.lastTimestamp || null;
      const pSpec = activePricing.getModelSpec(info.plannerModelKey, refTs, activeOverrides);
      const eSpec = activePricing.getModelSpec(info.executorModelKey, refTs, activeOverrides);
      isSameUnitPrice = Boolean(
        pSpec &&
          eSpec &&
          pSpec.inputPer1M === eSpec.inputPer1M &&
          pSpec.outputPer1M === eSpec.outputPer1M &&
          pSpec.cacheReadPer1M === eSpec.cacheReadPer1M &&
          pSpec.cacheWritePer1M === eSpec.cacheWritePer1M
      );
    }

    let baselineCostUsd = null;
    let estimatedSavingsUsd = null;
    if (!isExecutorOnly && !isPlannerOnly && info.plannerModelKey) {
      let hypoExecCost = 0;
      for (const t of info.executorTurns) {
        hypoExecCost +=
          calculateTurnCost({
            model: info.plannerModelKey,
            inputTokens: t.inputTokens || 0,
            cacheCreationTokens: t.cacheCreationTokens || 0,
            cacheReadTokens: t.cacheReadTokens || 0,
            outputTokens: t.outputTokens || 0,
            thinkingTokens: t.thinkingTokens || 0,
            timestamp: t.timestamp
          }).totalCostUsd || 0;
      }
      baselineCostUsd = sessPlannerCost + hypoExecCost;
      estimatedSavingsUsd = baselineCostUsd - sessCost;
    } else if (isPlannerOnly) {
      baselineCostUsd = sessCost;
      estimatedSavingsUsd = 0;
    }

    const promptsCount = Math.max(1, promptSet.size);
    totalSessions += 1;
    if (sessionVersion === 'legacy') legacySessions += 1;
    else customSessions += 1;
    if (info.isCrossPool) crossPoolSessionsCount += 1;
    totalPrompts += promptsCount;
    totalTurns += roleTurns.length;
    plannerTurnsTotal += info.plannerTurns.length;
    executorTurnsTotal += info.executorTurns.length;
    totalTokens += sessTokens;
    plannerTokensTotal += sessPlannerTokens;
    executorTokensTotal += sessExecutorTokens;
    totalInputTokens += sessInputTokens;
    totalCacheWriteTokens += sessCacheWriteTokens;
    totalCacheReadTokens += sessCacheReadTokens;
    totalOutputTokens += sessOutputTokens;
    totalThinkingTokens += sessThinkingTokens;
    totalCacheSavingsUsd += sessCacheSavingsUsd;
    plannerInputTotal += sessPlannerInput;
    plannerCacheWriteTotal += sessPlannerCacheWrite;
    plannerCacheReadTotal += sessPlannerCacheRead;
    plannerOutputTotal += sessPlannerOutput;
    plannerThinkingTotal += sessPlannerThinking;
    plannerCacheSavingsTotal += sessPlannerCacheSavingsUsd;
    executorInputTotal += sessExecutorInput;
    executorCacheWriteTotal += sessExecutorCacheWrite;
    executorCacheReadTotal += sessExecutorCacheRead;
    executorOutputTotal += sessExecutorOutput;
    executorThinkingTotal += sessExecutorThinking;
    executorCacheSavingsTotal += sessExecutorCacheSavingsUsd;
    totalCostUsd += sessCost;
    plannerCostTotal += sessPlannerCost;
    executorCostTotal += sessExecutorCost;
    geminiCostTotal += sessGeminiCost;
    thirdPartyCostTotal += sessThirdPartyCost;

    if (baselineCostUsd !== null) {
      comparableBaselineCostUsd += baselineCostUsd;
      comparableActualCostUsd += sessCost;
      totalSavingsUsd += estimatedSavingsUsd;
    }

    const comboPayload = {
      plannerName,
      executorName,
      plannerPool,
      executorPool,
      isCrossPool: info.isCrossPool,
      isSameUnitPrice,
      isExecutorOnly,
      isPlannerOnly,
      sessionVersion,
      sessHasExternalApi,
      promptsCount,
      roleTurnsLength: roleTurns.length,
      plannerTurns: info.plannerTurns,
      executorTurns: info.executorTurns,
      sessTokens,
      sessPlannerTokens,
      sessExecutorTokens,
      sessInputTokens,
      sessCacheWriteTokens,
      sessCacheReadTokens,
      sessOutputTokens,
      sessThinkingTokens,
      sessCacheSavingsUsd,
      sessPlannerInput,
      sessPlannerCacheWrite,
      sessPlannerCacheRead,
      sessPlannerOutput,
      sessPlannerThinking,
      sessPlannerCacheSavingsUsd,
      sessExecutorInput,
      sessExecutorCacheWrite,
      sessExecutorCacheRead,
      sessExecutorOutput,
      sessExecutorThinking,
      sessExecutorCacheSavingsUsd,
      sessCost,
      sessPlannerCost,
      sessExecutorCost,
      sessGeminiCost,
      sessThirdPartyCost,
      baselineCostUsd,
      estimatedSavingsUsd,
      lastTimestamp: session.lastTimestamp || ''
    };
    addSessionToComboMap(comboMaps.all, info.pair, comboPayload);
    addSessionToComboMap(
      comboMaps[sessionVersion === 'legacy' ? 'legacy' : 'custom'],
      info.pair,
      comboPayload
    );

    const sessOffloadPct = roleTurns.length > 0
      ? Number(((info.executorTurns.length / roleTurns.length) * 100).toFixed(1))
      : 0;
    const sessSavingsPct = baselineCostUsd !== null && baselineCostUsd > 0
      ? Number(((estimatedSavingsUsd / baselineCostUsd) * 100).toFixed(1))
      : null;
    const sessInputPool = sessInputTokens + sessCacheWriteTokens + sessCacheReadTokens;
    const sessPlannerPool = sessPlannerInput + sessPlannerCacheWrite + sessPlannerCacheRead;
    const sessExecutorPool = sessExecutorInput + sessExecutorCacheWrite + sessExecutorCacheRead;
    const sessAvgPlannerOut = info.plannerTurns.length > 0 ? Math.round(sessPlannerOutput / info.plannerTurns.length) : 0;
    const sessAvgExecutorOut = info.executorTurns.length > 0 ? Math.round(sessExecutorOutput / info.executorTurns.length) : 0;
    const sessOutDeltaPct =
      sessAvgPlannerOut > 0 && info.executorTurns.length > 0
        ? Number((((sessAvgExecutorOut - sessAvgPlannerOut) / sessAvgPlannerOut) * 100).toFixed(1))
        : null;

    recentSessions.push({
      sessionId: session.sessionId,
      title: session.title,
      projectLabel: session.projectLabel,
      pair: info.pair,
      plannerModel: plannerName,
      executorModel: executorName,
      version: sessionVersion,
      isCrossPool: info.isCrossPool,
      isSameUnitPrice,
      isExecutorOnly,
      isPlannerOnly,
      promptsCount,
      totalTurns: roleTurns.length,
      plannerTurns: info.plannerTurns.length,
      executorTurns: info.executorTurns.length,
      offloadRatePct: sessOffloadPct,
      totalTokens: sessTokens,
      plannerTokens: sessPlannerTokens,
      executorTokens: sessExecutorTokens,
      inputTokens: sessInputTokens,
      cacheWriteTokens: sessCacheWriteTokens,
      cacheReadTokens: sessCacheReadTokens,
      outputTokens: sessOutputTokens,
      thinkingTokens: sessThinkingTokens,
      plannerOutputTokens: sessPlannerOutput,
      executorOutputTokens: sessExecutorOutput,
      avgPlannerOutputPerTurn: sessAvgPlannerOut,
      avgExecutorOutputPerTurn: sessAvgExecutorOut,
      outputPerTurnDeltaPct: sessOutDeltaPct,
      cacheHitRate: calcHitRate(sessCacheReadTokens, sessInputPool),
      plannerCacheHitRate: calcNullableHitRate(sessPlannerCacheRead, sessPlannerPool),
      executorCacheHitRate: calcNullableHitRate(sessExecutorCacheRead, sessExecutorPool),
      cacheSavingsUsd: Number(sessCacheSavingsUsd.toFixed(4)),
      costUsd: Number(sessCost.toFixed(4)),
      plannerCostUsd: Number(sessPlannerCost.toFixed(4)),
      executorCostUsd: Number(sessExecutorCost.toFixed(4)),
      baselineCostUsd: baselineCostUsd !== null ? Number(baselineCostUsd.toFixed(4)) : null,
      estimatedSavingsUsd: estimatedSavingsUsd !== null ? Number(estimatedSavingsUsd.toFixed(4)) : null,
      savingsPct: sessSavingsPct,
      lastTimestamp: session.lastTimestamp
    });
  }

  const combos = finalizeComboMap(comboMaps.all);
  const combosCustom = finalizeComboMap(comboMaps.custom);
  const combosLegacy = finalizeComboMap(comboMaps.legacy);

  recentSessions.sort((a, b) => String(b.lastTimestamp || '').localeCompare(String(a.lastTimestamp || '')));

  const offloadRatePct = totalTurns > 0 ? Number(((executorTurnsTotal / totalTurns) * 100).toFixed(1)) : 0;
  const tokenOffloadRatePct = totalTokens > 0 ? Number(((executorTokensTotal / totalTokens) * 100).toFixed(1)) : 0;
  const savingsPct =
    comparableBaselineCostUsd > 0
      ? Number(((totalSavingsUsd / comparableBaselineCostUsd) * 100).toFixed(1))
      : 0;
  const summaryInputPool = totalInputTokens + totalCacheWriteTokens + totalCacheReadTokens;
  const summaryPlannerPool = plannerInputTotal + plannerCacheWriteTotal + plannerCacheReadTotal;
  const summaryExecutorPool = executorInputTotal + executorCacheWriteTotal + executorCacheReadTotal;

  return {
    summary: {
      totalSessions,
      customSessions,
      legacySessions,
      combosCount: combos.length,
      crossPoolCombosCount: combos.filter(c => c.isCrossPool).length,
      crossPoolSessionsCount,
      totalPrompts,
      totalTurns,
      plannerTurns: plannerTurnsTotal,
      executorTurns: executorTurnsTotal,
      offloadRatePct,
      tokenOffloadRatePct,
      totalTokens,
      plannerTokens: plannerTokensTotal,
      executorTokens: executorTokensTotal,
      totalInputTokens,
      totalCacheWriteTokens,
      totalCacheReadTokens,
      totalOutputTokens,
      totalThinkingTokens,
      cacheHitRate: calcHitRate(totalCacheReadTokens, summaryInputPool),
      plannerCacheHitRate: calcNullableHitRate(plannerCacheReadTotal, summaryPlannerPool),
      executorCacheHitRate: calcNullableHitRate(executorCacheReadTotal, summaryExecutorPool),
      cacheSavingsUsd: Number(totalCacheSavingsUsd.toFixed(4)),
      plannerCacheSavingsUsd: Number(plannerCacheSavingsTotal.toFixed(4)),
      executorCacheSavingsUsd: Number(executorCacheSavingsTotal.toFixed(4)),
      totalCostUsd: Number(totalCostUsd.toFixed(4)),
      plannerCostUsd: Number(plannerCostTotal.toFixed(4)),
      executorCostUsd: Number(executorCostTotal.toFixed(4)),
      comparableActualCostUsd: Number(comparableActualCostUsd.toFixed(4)),
      comparableBaselineCostUsd: Number(comparableBaselineCostUsd.toFixed(4)),
      estimatedSavingsUsd: Number(totalSavingsUsd.toFixed(4)),
      savingsPct,
      geminiCostUsd: Number(geminiCostTotal.toFixed(4)),
      thirdPartyCostUsd: Number(thirdPartyCostTotal.toFixed(4)),
      agyTotalCostUsd: Number(agyTotalCostUsd.toFixed(4)),
      shareOfAgyCostPct: agyTotalCostUsd > 0 ? Number(((totalCostUsd / agyTotalCostUsd) * 100).toFixed(1)) : 0
    },
    combos,
    combosByVersion: {
      all: combos,
      custom: combosCustom,
      legacy: combosLegacy
    },
    recentSessions: recentSessions.slice(0, 100)
  };
}

function buildTurnsByPoolMap(allClaudeTurns, allAgyTurns, allGptTurns) {
  const toSorted = arr => {
    const out = [];
    for (let i = 0; i < arr.length; i++) {
      const t = arr[i];
      if (t.ts === undefined) t.ts = t._ts !== undefined ? t._ts : Date.parse(t.timestamp);
      if (!Number.isNaN(t.ts)) out.push(t);
    }
    out.sort((a, b) => a.ts - b.ts);
    return out;
  };
  const agySub = allAgyTurns.filter(t => !t.isExternalApi && !t.isGeminiExtraSub);
  return {
    claude: toSorted(allClaudeTurns),
    gpt: toSorted(allGptTurns),
    'agy-gemini': toSorted(agySub.filter(t => !isThirdPartyAgyModel(t.model))),
    'agy-tp': toSorted(agySub.filter(t => isThirdPartyAgyModel(t.model)))
  };
}

function extractGptRolloutRateLimits(gptSessions, activePlanId = null) {
  const planBuckets = new Map();
  const gptSecondarySnapshots = [];
  const gptWeeklyQuotaPoints = [];

  for (const s of gptSessions) {
    if (Array.isArray(s.weeklyQuotaPoints) && s.weeklyQuotaPoints.length > 0) {
      for (const pt of s.weeklyQuotaPoints) {
        if (!pt || !Number.isFinite(pt.ts) || !Number.isFinite(pt.usedPct) || !Number.isFinite(pt.resetsAtMs)) continue;
        gptWeeklyQuotaPoints.push({
          ...pt,
          planId: pt.planId || s.planId || null,
          codexClient: s.codexClient || null
        });
      }
    }
    const rl = s.latestRateLimits;
    if (!rl) continue;
    const rlPlanType = rl.planType || (rl.plan_type ? String(rl.plan_type).toLowerCase() : null) || s.planType || null;
    const rlPlanId = rl.planId || (rlPlanType ? (resolveGptPlanKey(rlPlanType) || rlPlanType) : null) || s.planId || 'plus';
    const classified =
      rl.fiveHour !== undefined || rl.sevenDay !== undefined
        ? { fiveHour: rl.fiveHour || null, sevenDay: rl.sevenDay || null }
        : classifyCodexRateLimitWindows(rl.primary, rl.secondary, true);

    if (!planBuckets.has(rlPlanId)) {
      planBuckets.set(rlPlanId, {
        planId: rlPlanId,
        planType: rlPlanType || rlPlanId,
        latestFiveHour: null,
        latestSevenDay: null,
        hasFiveHourWindow: rlPlanId !== 'business_premium',
        lastActiveAt: ''
      });
    }
    const bucket = planBuckets.get(rlPlanId);
    if (rlPlanType && (!bucket.planType || bucket.planType === bucket.planId)) {
      bucket.planType = rlPlanType;
    }

    if (classified.fiveHour && typeof classified.fiveHour.used_percent === 'number') {
      const fTs = classified.fiveHour._ts || rl.timestamp || s.lastTimestamp || '';
      if (!bucket.latestFiveHour || fTs > (bucket.latestFiveHour._ts || '')) {
        bucket.latestFiveHour = { ...classified.fiveHour, _ts: fTs, planType: rlPlanType, planId: rlPlanId };
        bucket.hasFiveHourWindow = true;
      }
      if (fTs > bucket.lastActiveAt) bucket.lastActiveAt = fTs;
    }
    if (classified.sevenDay && typeof classified.sevenDay.used_percent === 'number') {
      const sTs = classified.sevenDay._ts || rl.timestamp || s.lastTimestamp || '';
      const entry = {
        ...classified.sevenDay,
        _ts: sTs,
        planType: rlPlanType,
        planId: rlPlanId,
        codexClient: s.codexClient || null,
        fiveHour: classified.fiveHour,
        hasFiveHourWindow: rl.hasFiveHourWindow
      };
      gptSecondarySnapshots.push(entry);
      if (!Array.isArray(s.weeklyQuotaPoints) || s.weeklyQuotaPoints.length === 0) {
        const ptTs = Date.parse(sTs);
        const ptReset = parseResetTimestampMs(classified.sevenDay.resets_at);
        if (Number.isFinite(ptTs) && Number.isFinite(ptReset)) {
          gptWeeklyQuotaPoints.push({
            ts: ptTs,
            usedPct: Number(classified.sevenDay.used_percent),
            resetsAtMs: ptReset,
            planId: rlPlanId,
            codexClient: s.codexClient || null
          });
        }
      }
      if (!bucket.latestSevenDay || sTs > (bucket.latestSevenDay._ts || '')) {
        bucket.latestSevenDay = entry;
      }
      if (sTs > bucket.lastActiveAt) bucket.lastActiveAt = sTs;
      if (!classified.fiveHour && rl.hasFiveHourWindow === false) {
        bucket.hasFiveHourWindow = false;
      }
    }
  }

  const rolloutPlanProfiles = Object.fromEntries(planBuckets.entries());

  // Pick active plan's rollout limits ONLY (prevents old Plus rollouts from overwriting Business Premium)
  let targetBucket = activePlanId ? planBuckets.get(activePlanId) || null : null;
  if (!targetBucket && !activePlanId && planBuckets.size > 0) {
    targetBucket = [...planBuckets.values()].sort((a, b) =>
      String(b.lastActiveAt || '').localeCompare(String(a.lastActiveAt || ''))
    )[0];
  }

  const latestGptRateLimits =
    targetBucket && (targetBucket.latestFiveHour || targetBucket.latestSevenDay)
      ? {
          planId: targetBucket.planId,
          planType: targetBucket.planType,
          hasFiveHourWindow: targetBucket.hasFiveHourWindow,
          fiveHour: targetBucket.latestFiveHour,
          sevenDay: targetBucket.latestSevenDay,
          primary: targetBucket.latestFiveHour,
          secondary: targetBucket.latestSevenDay,
          timestamp: targetBucket.lastActiveAt
        }
      : null;

  return { latestGptRateLimits, gptSecondarySnapshots, gptWeeklyQuotaPoints, rolloutPlanProfiles };
}

function refreshSessionsTurnCosts(sessions) {
  for (const session of sessions) {
    if (!Array.isArray(session.turns)) continue;
    for (const t of session.turns) {
      const cost = calculateTurnCost(t);
      Object.assign(t, cost);
    }
  }
}

export function getQuotaResetsState() {
  const rs = loadQuotaResets();
  const out = {};
  for (const k of WEEKLY_POOL_KEYS) {
    const p = rs.pools[k] || {
      activeOverride: null,
      events: [],
      observed: null,
      fiveHourObserved: null,
      fiveHourEvents: [],
      lastAnchorResetsAt: null
    };
    const combinedEvents = [
      ...(p.events || []).map(e => ({ ...e, window: e.window || '7d' })),
      ...(p.fiveHourEvents || []).map(e => ({ ...e, window: '5h' }))
    ]
      .sort((a, b) => String(b.resetAt || b.createdAt || '').localeCompare(String(a.resetAt || a.createdAt || '')))
      .slice(0, 20);
    out[k] = {
      activeOverride: p.activeOverride || null,
      lastAnchorResetsAt: p.lastAnchorResetsAt || null,
      observed: p.observed || null,
      fiveHourObserved: p.fiveHourObserved || null,
      events: combinedEvents
    };
  }
  return out;
}

export async function syncOfficialQuotasNow({ pool = 'all' } = {}) {
  const tasks = [];
  const syncAgy = pool === 'all' || pool === 'antigravity' || pool === 'agy-gemini' || pool === 'agy-tp';
  const syncClaude = pool === 'all' || pool === 'claude';
  const syncGpt = pool === 'all' || pool === 'gpt';

  if (syncAgy) tasks.push(fetchAntigravityOfficialQuota({ force: true }));
  if (syncClaude) tasks.push(fetchClaudeOfficialOAuthQuota({ force: true }));
  if (syncGpt) tasks.push(fetchCodexOfficialQuota({ force: true }));

  await Promise.all(tasks);

  const liveQuota = loadLiveQuota();
  archiveLiveQuotaSnapshot(liveQuota);

  return {
    ok: true,
    pool,
    syncedAt: new Date().toISOString(),
    diagnostics: { ...quotaSyncDiagnostics },
    liveQuota,
    quotaResets: getQuotaResetsState()
  };
}

export async function warmUpCollector() {
  try {
    ensureDiskCacheLoaded();
    await getDashboardSnapshot({ days: 30, view: 'overview' });
  } catch {}
}

function raceWithBudget(promise, budgetMs) {
  if (!budgetMs || budgetMs <= 0) return promise;
  let timer;
  return Promise.race([
    promise.catch(() => null),
    new Promise(resolve => { timer = setTimeout(() => resolve(null), budgetMs); })
  ]).finally(() => clearTimeout(timer));
}

export function normalizeDashboardDays(value) {
  if (value === 'all' || value === 'today') return value;
  const days = Number(value);
  return Number.isSafeInteger(days) && days > 0 && days <= 100000 ? days : 30;
}

export async function getDashboardSnapshot({ days = 30, tz = null, force = false, fast = false, view = 'full' } = {}) {
  if (view !== 'overview' && view !== 'monitor') view = 'full';
  if (view === 'monitor') days = 'today';
  days = normalizeDashboardDays(days);
  const useFast = Boolean(fast && !force);
  const settings = loadUserSettings();
  const normTz = normalizeTimezoneId(tz || settings.timezone || 'Asia/Shanghai');
  const inflightKey = `${view}|${JSON.stringify(settings)}|${days}|${normTz}|${force ? '1' : '0'}|${useFast ? 'f' : 's'}`;
  if (inFlightSnapshots.has(inflightKey)) {
    return inFlightSnapshots.get(inflightKey);
  }
  const job = computeDashboardSnapshotInternal({ days, tz: normTz, force, fast: useFast, settings, view });
  inFlightSnapshots.set(inflightKey, job);
  try {
    return await job;
  } finally {
    inFlightSnapshots.delete(inflightKey);
  }
}

function monitorQuota(pool) {
  const { planName, shortPlanName, fiveHourBudgetUsd, sevenDayBudgetUsd, fiveHour,
    sevenDay, thirtyDay, thirdParty, isOfficialLiveQuota, syncDiagnostic } = pool;
  const { weeklyHistory, dailyBreakdown, ...week } = sevenDay;
  // The widget displays the active plan, so its ROI must not include other accounts.
  const active = pool.detectedPlans?.length > 1 && pool.detectedPlans.find(plan => plan.isActive);
  const activeUsage = active && active.usageAttributed && pool.monthlyPriceUsd > 0 ? {
    costUsd: active.thirtyDayCostUsd,
    turns: active.thirtyDayTurns,
    totalTokens: active.thirtyDayTokens,
    roiMultiplier: Number((active.thirtyDayCostUsd / pool.monthlyPriceUsd).toFixed(2)),
    roiPercentage: Math.round(100 * active.thirtyDayCostUsd / pool.monthlyPriceUsd)
  } : null;
  return {
    planName, shortPlanName, fiveHourBudgetUsd, sevenDayBudgetUsd, fiveHour, sevenDay: week,
    thirtyDay: active ? activeUsage : thirtyDay, isOfficialLiveQuota, syncDiagnostic,
    ...(thirdParty && { thirdParty: monitorQuota(thirdParty) })
  };
}

function computeQuotaCacheExpiryMs(quotaStatus, nowMs, ttlMs = 15_000) {
  let expiry = nowMs + ttlMs;
  const resetCandidates = [
    quotaStatus?.claude?.fiveHour?.resetsAt,
    quotaStatus?.claude?.sevenDay?.resetsAt,
    quotaStatus?.antigravity?.fiveHour?.resetsAt,
    quotaStatus?.antigravity?.sevenDay?.resetsAt,
    quotaStatus?.antigravity?.thirdParty?.fiveHour?.resetsAt,
    quotaStatus?.antigravity?.thirdParty?.sevenDay?.resetsAt,
    quotaStatus?.gpt?.fiveHour?.resetsAt,
    quotaStatus?.gpt?.sevenDay?.resetsAt
  ];
  for (const iso of resetCandidates) {
    if (!iso) continue;
    const ms = Date.parse(iso);
    if (!Number.isNaN(ms) && ms > nowMs && ms < expiry) expiry = ms;
  }
  return expiry;
}

function cacheSnapshot(key, dataSig, snapshot, nowMs = Date.now(), expiresAt = nowMs + 15_000) {
  const cache = memoizedHeavyAgg.lastSnapshots;
  cache.delete(key);
  cache.set(key, { createdAt: nowMs, expiresAt, dataSig, snapshot });
  if (cache.size > 16) cache.delete(cache.keys().next().value);
  return snapshot;
}

async function computeDashboardSnapshotInternal({ days, tz, force, fast = false, settings, view }) {
  const startPerf = performance.now();
  const scanMaxAgeMs = fast && !force ? 60_000 : 6000;
  if (!fast || force) {
    await refreshPricingModule();
    refreshPricingOverrides();
  }

  // Fetch live official quotas (Antigravity LS RPC + Claude OAuth + Codex WHAM):
  // - When `force` is true: await full fresh responses (with Antigravity forceRefresh=true)
  // - When `fast` is true (interactive date-range switch): reuse warm in-memory scan & quota state without blocking on remote RPCs
  // - On normal loads: run in parallel with session scans using a tight budget so remote network latency never stalls UI!
  const cachedLiveOnDisk = loadLiveQuota();
  const agyQuotaPromise = fast && !force ? null : fetchAntigravityOfficialQuota({ force });
  const claudeQuotaPromise = fast && !force ? null : fetchClaudeOfficialOAuthQuota({ force });
  const codexQuotaPromise = fast && !force ? null : fetchCodexOfficialQuota({ force });

  const agySessionsPromise = scanAllAntigravitySessionsAsync({ force, maxAgeMs: scanMaxAgeMs });
  const ompSessions = scanAllOmpSessions({ force, maxAgeMs: scanMaxAgeMs });
  const claudeSessions = [...scanAllClaudeSessions({ force, maxAgeMs: scanMaxAgeMs }), ...ompSessions.claude];
  const gptSessions = [...scanAllGptSessions({ force, maxAgeMs: scanMaxAgeMs }), ...ompSessions.gpt];
  const agySessions = [...(await agySessionsPromise), ...ompSessions.antigravity];
  if (!fast || force) flushDiskCache();

  if (force) {
    await Promise.all([agyQuotaPromise, claudeQuotaPromise, codexQuotaPromise]);
  } else if (!fast) {
    // Give local Antigravity RPC up to 600ms (usually 50-300ms) and remote APIs up to 350ms if cached on disk (otherwise 800ms);
    // any slower remote call still finishes in background and persists to live_quota.json.
    const agyBudget = cachedLiveOnDisk.antigravity ? 550 : 1200;
    const claudeBudget = cachedLiveOnDisk.claude ? 300 : 700;
    const gptBudget = cachedLiveOnDisk.gpt ? 350 : 900;
    await Promise.all([
      raceWithBudget(agyQuotaPromise, agyBudget),
      raceWithBudget(claudeQuotaPromise, claudeBudget),
      raceWithBudget(codexQuotaPromise, gptBudget)
    ]);
  }

  // The remaining aggregation is synchronous and uses this request's timezone.
  activeTimezoneId = tz;
  if (!fast || force) refreshPricingOverrides();
  const liveQuota = fast && !force ? cachedLiveOnDisk : loadLiveQuota();
  let quotaHistory = fast && !force ? loadQuotaHistory() : archiveLiveQuotaSnapshot(liveQuota);
  const claudeOfficialHistory = loadClaudeOfficialPlanUsage();
  const codexAuthInfo = loadCodexAuthInfo();

  const nowMs = Date.now();
  // Do not let a malformed or future event enter only some of the aggregates.
  // Never truncate the parsed cache, a future event can become valid on a later scan.
  let hasFutureTurns = false;
  const allSessions = [...claudeSessions, ...agySessions, ...gptSessions].map(session => {
    if (session._maxTs !== undefined && !session._hasNanTs && session._maxTs <= nowMs) {
      return session;
    }
    const valid = t => (t._ts ?? Date.parse(t.timestamp)) <= nowMs;
    if (session.turns.every(valid)) return session;
    hasFutureTurns = true;
    const turns = session.turns.filter(valid);
    return { ...session, turns, lastTimestamp: turns.at(-1)?.timestamp || '' };
  });

  const activeGptPlanHint =
    (settings.gptPlanManual && settings.gptPlan && settings.gptPlan !== 'auto' ? settings.gptPlan : null) ||
    resolveGptPlanKey(liveQuota.gpt?.planType, liveQuota.gpt?.planDisplayName) ||
    resolveGptPlanKey(codexAuthInfo?.planType) ||
    null;
  const activeGptSubStartMs = codexAuthInfo?.subscriptionStart
    ? Date.parse(codexAuthInfo.subscriptionStart)
    : NaN;

  let claudeTurnCount = 0;
  let agyTurnCount = 0;
  let gptTurnCount = 0;
  let maxLastTs = '';
  for (let i = 0; i < allSessions.length; i++) {
    const session = allSessions[i];
    const len = Array.isArray(session.turns) ? session.turns.length : 0;
    if (session.platform === 'claude') claudeTurnCount += len;
    else if (session.platform === 'gpt') gptTurnCount += len;
    else agyTurnCount += len;
    const lt = session.lastTimestamp || '';
    if (lt > maxLastTs) maxLastTs = lt;
  }

  const todayDateStr = toLocalDateStr(nowMs);
  const sessionsSig = `${ENGINE_VERSION}|${parsedDataRevision}|${activeOverrideSig || ''}|${activeGptPlanHint || ''}|${activeGptSubStartMs}|${Boolean(settings.gptPlanManual)}|${allSessions.length}|${claudeTurnCount}|${agyTurnCount}|${gptTurnCount}|${maxLastTs}`;

  // Dynamically refresh turn pricing & model labels only when sessions/pricing inputs changed (or force)
  if (force || hasFutureTurns || memoizedHeavyAgg.repriceSig !== sessionsSig) {
    const seenModelNames = new Set();
    for (const session of allSessions) {
      if (!Array.isArray(session.turns)) continue;
      let sMaxTs = -Infinity;
      let sHasNanTs = false;
      for (const t of session.turns) {
        if (t._ts === undefined) {
          t._ts = Date.parse(t.timestamp);
        }
        if (Number.isNaN(t._ts)) sHasNanTs = true;
        else if (t._ts > sMaxTs) sMaxTs = t._ts;
        let effectivePlanId = t.planId || null;
        if (t.platform === 'gpt' && !effectivePlanId && !t.planType && activeGptPlanHint) {
          if (
            settings.gptPlanManual ||
            Number.isNaN(activeGptSubStartMs) ||
            Number.isNaN(t._ts) ||
            t._ts >= activeGptSubStartMs
          ) {
            effectivePlanId = activeGptPlanHint;
          }
        }
        const needsReprice =
          t._pricedVer !== ENGINE_VERSION ||
          typeof t.totalCostUsd !== 'number' ||
          (t._pricedOverrideSig ?? null) !== activeOverrideSig ||
          (t.platform === 'gpt' && t._pricedPlanId !== effectivePlanId);
        if (needsReprice) {
          const pricingInput =
            effectivePlanId && !t.planId ? { ...t, planId: effectivePlanId } : t;
          const cost = calculateTurnCost(pricingInput);
          Object.assign(t, cost);
          t._pricedVer = ENGINE_VERSION;
          if (t.platform === 'gpt') t._pricedPlanId = effectivePlanId;
        }
        if (t.model) seenModelNames.add(t.model);
      }
      session._maxTs = sMaxTs;
      session._hasNanTs = sHasNanTs;
    }
    // Record models that are not in the static pricing table so they show up in `cli models`
    try {
      if (typeof activePricing.isKnownModel === 'function') {
        noteSeenModels(seenModelNames, activePricing.isKnownModel);
      }
    } catch {}
    if (!hasFutureTurns) memoizedHeavyAgg.repriceSig = sessionsSig;
  }

  const liveSig = `${liveQuota.antigravity?.updatedAt || ''}|${liveQuota.claude?.updatedAt || ''}|${liveQuota.gpt?.updatedAt || ''}|${liveQuota.gpt?.profileKey || ''}`;
  const settingsSig = JSON.stringify(settings);
  const fullDataSig = `${sessionsSig}|${liveSig}|${settingsSig}|${todayDateStr}`;
  const snapCacheKey = `${view}|${days}|${activeTimezoneId}`;
  const cachedSnap = memoizedHeavyAgg.lastSnapshots.get(snapCacheKey);
  const snapReuseUntil = cachedSnap ? (fast ? cachedSnap.createdAt + 60_000 : cachedSnap.expiresAt) : 0;
  if (
    !force &&
    cachedSnap &&
    cachedSnap.dataSig === fullDataSig &&
    nowMs >= cachedSnap.createdAt &&
    nowMs < snapReuseUntil
  ) {
    return {
      ...cachedSnap.snapshot,
      generatedAt: new Date().toISOString(),
      scanDurationMs: Number((performance.now() - startPerf).toFixed(1)),
      quotaSyncDiagnostics: { ...quotaSyncDiagnostics }
    };
  }

  // Quota calculations are independent of `days` filter: reuse across date-range switches
  const quotaSig = `${fullDataSig}|${activeTimezoneId}`;
  let quotaStatus;
  let quotaResetsState;
  let quotaExpiresAt;
  const quotaReuseUntil = fast
    ? Math.max(memoizedHeavyAgg.quotaBase.expiresAt, memoizedHeavyAgg.quotaBase.createdAt + 60_000)
    : memoizedHeavyAgg.quotaBase.expiresAt;
  if (
    !force &&
    memoizedHeavyAgg.quotaBase.sig === quotaSig &&
    memoizedHeavyAgg.quotaBase.quotaStatus &&
    nowMs >= memoizedHeavyAgg.quotaBase.createdAt &&
    nowMs < quotaReuseUntil
  ) {
    quotaStatus = memoizedHeavyAgg.quotaBase.quotaStatus;
    quotaResetsState = memoizedHeavyAgg.quotaBase.quotaResetsState;
    quotaExpiresAt = memoizedHeavyAgg.quotaBase.expiresAt;
  } else {
    const allClaudeTurns = [];
    const allAgyTurns = [];
    const allGptTurns = [];
    const byPlatform = { claude: allClaudeTurns, gpt: allGptTurns, antigravity: allAgyTurns };
    for (const session of allSessions) {
      const target = byPlatform[session.platform];
      for (const turn of session.turns) target.push(turn);
    }

    const turnsByPool = buildTurnsByPoolMap(allClaudeTurns, allAgyTurns, allGptTurns);
    const reconciled = reconcileExpiredQuotaResets(nowMs, turnsByPool, settings, liveQuota);
    const quotaResets = reconciled.quotaResets;
    quotaHistory = reconciled.quotaHistory;

    const { latestGptRateLimits, gptSecondarySnapshots, gptWeeklyQuotaPoints, rolloutPlanProfiles } = extractGptRolloutRateLimits(
      gptSessions,
      activeGptPlanHint
    );

    // Quota calculations with exact cycle alignment, quota resets & official quota calibration
    quotaStatus = {
      claude: computeClaudeQuota(
        allClaudeTurns,
        settings,
        liveQuota.claude,
        claudeOfficialHistory,
        quotaHistory.claude,
        quotaResets.pools.claude
      ),
      antigravity: computeAntigravityQuota(
        allAgyTurns,
        settings,
        liveQuota.antigravity,
        quotaHistory,
        quotaResets.pools
      ),
      gpt: computeGptQuota(
        allGptTurns,
        settings,
        liveQuota.gpt,
        codexAuthInfo,
        latestGptRateLimits,
        {
          rolloutSecondaries: gptSecondarySnapshots,
          rolloutWeeklyPoints: gptWeeklyQuotaPoints,
          rolloutPlanProfiles,
          gptProfiles: liveQuota.gptProfiles || {},
          quotaHistoryRecords: quotaHistory.gpt,
          quotaResetRecord: quotaResets.pools.gpt
        }
      )
    };
    quotaResetsState = getQuotaResetsState();
    quotaExpiresAt = computeQuotaCacheExpiryMs(quotaStatus, nowMs, 15_000);
    memoizedHeavyAgg.quotaBase = {
      sig: quotaSig,
      createdAt: nowMs,
      expiresAt: quotaExpiresAt,
      quotaStatus,
      quotaResetsState
    };
  }

  // Date range filter for dashboard charts & tables (using activeTimezoneId)
  const todayStartMs = getTzDayStartMs(nowMs);

  // Anchor at local noon so that DST changes cannot shift the first calendar date.
  const cutoffMs = days === 'all' ? 0 : days === 'today' ? todayStartMs
    : getTzDayStartMs(todayStartMs + DAY_MS / 2 - (days - 1) * DAY_MS);

  const totals = {
    claude: { turns: 0, sessions: 0, inputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, cacheSavingsUsd: 0 },
    antigravity: { turns: 0, sessions: 0, inputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, cacheSavingsUsd: 0 },
    gpt: { turns: 0, sessions: 0, inputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, cacheSavingsUsd: 0 },
    combined: { turns: 0, sessions: 0, inputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, cacheSavingsUsd: 0 }
  };
  const totalsTpsTrackers = {
    claude: createTpsTracker(),
    antigravity: createTpsTracker(),
    gpt: createTpsTracker(),
    combined: createTpsTracker()
  };

  // Dedicated Today's real-time statistics (independent of `days` filter; reuse across date switches)
  const todaySig = `${sessionsSig}|${activeTimezoneId}|${todayDateStr}`;
  const needTodayModels = view !== 'monitor';
  let todayTotals;
  const cachedToday = memoizedHeavyAgg.todayBase;
  if (
    !force &&
    cachedToday.sig === todaySig &&
    (needTodayModels ? cachedToday.todayTotalsWithModels : (cachedToday.todayTotals || cachedToday.todayTotalsWithModels))
  ) {
    if (needTodayModels) {
      todayTotals = cachedToday.todayTotalsWithModels;
    } else if (cachedToday.todayTotals) {
      todayTotals = cachedToday.todayTotals;
    } else {
      const { models: _dropModels, ...withoutModels } = cachedToday.todayTotalsWithModels;
      todayTotals = withoutModels;
      cachedToday.todayTotals = todayTotals;
    }
  } else {
    todayTotals = {
      date: todayDateStr,
      claude: { turns: 0, sessions: 0, inputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, cacheSavingsUsd: 0 },
      antigravity: { turns: 0, sessions: 0, inputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, cacheSavingsUsd: 0, geminiTurns: 0, geminiCostUsd: 0, thirdPartyTurns: 0, thirdPartyCostUsd: 0, externalApiTurns: 0, externalApiCostUsd: 0, geminiExtraSubTurns: 0, geminiExtraSubCostUsd: 0 },
      gpt: { turns: 0, sessions: 0, inputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, cacheSavingsUsd: 0 },
      combined: { turns: 0, sessions: 0, inputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0, cacheSavingsUsd: 0 }
    };
    const todayTpsTrackers = {
      claude: createTpsTracker(),
      antigravity: createTpsTracker(),
      gpt: createTpsTracker(),
      combined: createTpsTracker()
    };
    const todayModelMap = new Map();

    for (const session of allSessions) {
      if (session._maxTs !== undefined && !session._hasNanTs && session._maxTs < todayStartMs) continue;
      const todayTurns = session.turns.filter(t => {
        const ts = t._ts !== undefined ? t._ts : Date.parse(t.timestamp);
        return !Number.isNaN(ts) && ts >= todayStartMs;
      });
      if (todayTurns.length > 0) {
        todayTotals[session.platform].sessions += 1;
        todayTotals.combined.sessions += 1;
        for (const t of todayTurns) {
          const tokSum = t.inputTokens + t.cacheCreationTokens + t.cacheReadTokens + t.outputTokens;
          const pT = todayTotals[t.platform];
          pT.turns += 1;
          pT.inputTokens += t.inputTokens;
          pT.cacheWriteTokens += t.cacheCreationTokens;
          pT.cacheReadTokens += t.cacheReadTokens;
          pT.outputTokens += t.outputTokens;
          pT.totalTokens += tokSum;
          pT.costUsd += t.totalCostUsd;
          pT.cacheSavingsUsd += t.cacheSavingsUsd;
          addTurnToTpsTracker(todayTpsTrackers[t.platform], t);

          if (t.platform === 'antigravity') {
            if (t.isExternalApi) {
              pT.externalApiTurns += 1;
              pT.externalApiCostUsd += t.totalCostUsd;
            } else if (t.isGeminiExtraSub) {
              pT.geminiExtraSubTurns += 1;
              pT.geminiExtraSubCostUsd += t.totalCostUsd;
            } else if (isThirdPartyAgyModel(t.model)) {
              pT.thirdPartyTurns += 1;
              pT.thirdPartyCostUsd += t.totalCostUsd;
            } else {
              pT.geminiTurns += 1;
              pT.geminiCostUsd += t.totalCostUsd;
            }
          }

          todayTotals.combined.turns += 1;
          todayTotals.combined.inputTokens += t.inputTokens;
          todayTotals.combined.cacheWriteTokens += t.cacheCreationTokens;
          todayTotals.combined.cacheReadTokens += t.cacheReadTokens;
          todayTotals.combined.outputTokens += t.outputTokens;
          todayTotals.combined.totalTokens += tokSum;
          todayTotals.combined.costUsd += t.totalCostUsd;
          todayTotals.combined.cacheSavingsUsd += t.cacheSavingsUsd;
          addTurnToTpsTracker(todayTpsTrackers.combined, t);

          if (!needTodayModels) continue;
          const mKey = `${t.platform}:${t.isExternalApi ? 'api:' : t.isGeminiExtraSub ? 'extra:' : ''}${t.modelLabel}`;
          if (!todayModelMap.has(mKey)) {
            todayModelMap.set(mKey, {
              key: mKey,
              platform: t.platform,
              model: t.modelLabel,
              isExternalApi: Boolean(t.isExternalApi),
              isGeminiExtraSub: Boolean(t.isGeminiExtraSub),
              billingSource: t.billingSource || (t.isExternalApi ? 'vertex-ai' : t.isGeminiExtraSub ? 'gemini-extra-sub' : 'subscription'),
              turns: 0,
              orchPlannerTurns: 0,
              orchExecutorTurns: 0,
              inputTokens: 0,
              cacheWriteTokens: 0,
              cacheReadTokens: 0,
              outputTokens: 0,
              totalTokens: 0,
              costUsd: 0,
              cacheSavingsUsd: 0,
              tpsTracker: createTpsTracker(true)
            });
          }
          const mE = todayModelMap.get(mKey);
          mE.turns += 1;
          if (t.orchestratorRole === 'planner') mE.orchPlannerTurns += 1;
          else if (t.orchestratorRole === 'executor') mE.orchExecutorTurns += 1;
          mE.inputTokens += t.inputTokens;
          mE.cacheWriteTokens += t.cacheCreationTokens;
          mE.cacheReadTokens += t.cacheReadTokens;
          mE.outputTokens += t.outputTokens;
          mE.totalTokens += tokSum;
          mE.costUsd += t.totalCostUsd;
          mE.cacheSavingsUsd += t.cacheSavingsUsd;
          addTurnToTpsTracker(mE.tpsTracker, t);
        }
      }
    }
    Object.assign(todayTotals.claude, finalizeTpsTracker(todayTpsTrackers.claude));
    Object.assign(todayTotals.antigravity, finalizeTpsTracker(todayTpsTrackers.antigravity));
    Object.assign(todayTotals.gpt, finalizeTpsTracker(todayTpsTrackers.gpt));
    Object.assign(todayTotals.combined, finalizeTpsTracker(todayTpsTrackers.combined));
    if (needTodayModels) {
      todayTotals.models = Array.from(todayModelMap.values())
        .map(({ tpsTracker, ...m }) => {
          const pool = m.inputTokens + m.cacheWriteTokens + m.cacheReadTokens;
          return {
            ...m,
            ...finalizeTpsTracker(tpsTracker, { includeTrend: true }),
            cacheHitRate: pool > 0 ? Number(((m.cacheReadTokens / pool) * 100).toFixed(1)) : 0,
            sharePct:
              todayTotals.combined.costUsd > 0
                ? Number(((m.costUsd / todayTotals.combined.costUsd) * 100).toFixed(1))
                : 0
          };
        })
        .sort((a, b) => b.costUsd - a.costUsd);
      memoizedHeavyAgg.todayBase = {
        sig: todaySig,
        todayTotals: null,
        todayTotalsWithModels: todayTotals
      };
    } else {
      memoizedHeavyAgg.todayBase = {
        sig: todaySig,
        todayTotals,
        todayTotalsWithModels: null
      };
    }
  }
  if (view === 'monitor') {
    return cacheSnapshot(snapCacheKey, fullDataSig, {
      engineVersion: ENGINE_VERSION, generatedAt: new Date().toISOString(),
      timezone: activeTimezoneId, settings, todayStats: todayTotals,
      quotaStatus: Object.fromEntries(Object.entries(quotaStatus).map(([key, pool]) => [key, monitorQuota(pool)])),
      scanDurationMs: Number((performance.now() - startPerf).toFixed(1))
    }, nowMs, quotaExpiresAt);
  }

  const dailyMap = new Map();
  const annualSig = `${sessionsSig}|${activeTimezoneId}|${todayDateStr}`;
  let annualDailySeries;
  if (memoizedHeavyAgg.annualSig === annualSig && memoizedHeavyAgg.annualSeries) {
    annualDailySeries = memoizedHeavyAgg.annualSeries;
  } else {
    const annualDailyMap = new Map();
    const annualCutoffMs = Date.now() - 370 * 86400_000;
    for (const session of allSessions) {
      for (const t of session.turns) {
        const ts = t._ts !== undefined ? t._ts : Date.parse(t.timestamp);
        if (Number.isNaN(ts) || ts < annualCutoffMs) continue;
        const dayKey = toLocalDateStr(ts);
        if (!dayKey) continue;
        if (!annualDailyMap.has(dayKey)) {
          annualDailyMap.set(dayKey, {
            date: dayKey,
            claudeTokens: 0,
            agyTokens: 0,
            gptTokens: 0,
            apiTokens: 0,
            claudeCostUsd: 0,
            agyCostUsd: 0,
            gptCostUsd: 0,
            apiCostUsd: 0,
            claudeTurns: 0,
            agyTurns: 0,
            gptTurns: 0,
            apiTurns: 0
          });
        }
        const entry = annualDailyMap.get(dayKey);
        const tokSum = t.inputTokens + t.cacheCreationTokens + t.cacheReadTokens + t.outputTokens;
        if (t.isExternalApi) {
          entry.apiTokens += tokSum;
          entry.apiCostUsd += t.totalCostUsd;
          entry.apiTurns += 1;
        } else if (t.platform === 'claude') {
          entry.claudeTokens += tokSum;
          entry.claudeCostUsd += t.totalCostUsd;
          entry.claudeTurns += 1;
        } else if (t.platform === 'gpt') {
          entry.gptTokens += tokSum;
          entry.gptCostUsd += t.totalCostUsd;
          entry.gptTurns += 1;
        } else {
          entry.agyTokens += tokSum;
          entry.agyCostUsd += t.totalCostUsd;
          entry.agyTurns += 1;
        }
      }
    }
    annualDailySeries = Array.from(annualDailyMap.values()).sort((a, b) => a.date.localeCompare(b.date));
    memoizedHeavyAgg.annualSig = annualSig;
    memoizedHeavyAgg.annualSeries = annualDailySeries;
  }

  const modelMap = new Map();
  const projectMap = new Map();
  const hourlyCounts = Array.from({ length: 24 }, (_, h) => ({ hour: h, claudeTurns: 0, agyTurns: 0, gptTurns: 0, tokens: 0 }));
  const filteredSessions = [];
  const platformProjects = { claude: new Map(), antigravity: new Map(), gpt: new Map() };

  for (const session of allSessions) {
    if (cutoffMs > 0 && session._maxTs !== undefined && !session._hasNanTs && session._maxTs < cutoffMs) {
      continue;
    }
    const turnsInWindow = cutoffMs <= 0
      ? session.turns
      : session.turns.filter(t => {
          const ts = t._ts !== undefined ? t._ts : Date.parse(t.timestamp);
          return Number.isNaN(ts) || ts >= cutoffMs;
        });
    if (turnsInWindow.length === 0) continue;

    let sInput = 0, sCacheWrite = 0, sCacheRead = 0, sOutput = 0, sCost = 0, sSavings = 0;
    let sExternalTurns = 0, sSubTurns = 0, sGeminiExtraSubTurns = 0;
    let sOrchPlannerTurns = 0, sOrchExecutorTurns = 0;
    const sessionModels = new Set();
    const sessionTpsTracker = createTpsTracker();

    for (const t of turnsInWindow) {
      if (t.estimatedSplit) {
        for (const bucket of [totals[t.platform], totals.combined]) {
          bucket.estimatedSplitTurns = (bucket.estimatedSplitTurns || 0) + 1;
        }
      }
      if (t.isExternalApi) sExternalTurns += 1;
      else if (t.isGeminiExtraSub) sGeminiExtraSubTurns += 1;
      else sSubTurns += 1;
      if (t.orchestratorRole === 'planner') sOrchPlannerTurns += 1;
      else if (t.orchestratorRole === 'executor') sOrchExecutorTurns += 1;
      const pTarget = totals[t.platform];
      const tokSum = t.inputTokens + t.cacheCreationTokens + t.cacheReadTokens + t.outputTokens;

      pTarget.turns += 1;
      pTarget.inputTokens += t.inputTokens;
      pTarget.cacheWriteTokens += t.cacheCreationTokens;
      pTarget.cacheReadTokens += t.cacheReadTokens;
      pTarget.outputTokens += t.outputTokens;
      pTarget.totalTokens += tokSum;
      pTarget.costUsd += t.totalCostUsd;
      pTarget.cacheSavingsUsd += t.cacheSavingsUsd;
      addTurnToTpsTracker(totalsTpsTrackers[t.platform], t);

      totals.combined.turns += 1;
      totals.combined.inputTokens += t.inputTokens;
      totals.combined.cacheWriteTokens += t.cacheCreationTokens;
      totals.combined.cacheReadTokens += t.cacheReadTokens;
      totals.combined.outputTokens += t.outputTokens;
      totals.combined.totalTokens += tokSum;
      totals.combined.costUsd += t.totalCostUsd;
      totals.combined.cacheSavingsUsd += t.cacheSavingsUsd;
      addTurnToTpsTracker(totalsTpsTrackers.combined, t);

      sInput += t.inputTokens;
      sCacheWrite += t.cacheCreationTokens;
      sCacheRead += t.cacheReadTokens;
      sOutput += t.outputTokens;
      sCost += t.totalCostUsd;
      sSavings += t.cacheSavingsUsd;
      sessionModels.add(t.modelLabel || t.model);
      addTurnToTpsTracker(sessionTpsTracker, t);

      // Daily aggregation in active timezone (single lookup for both YYYY-MM-DD and local hour)
      const ts = t._ts !== undefined ? t._ts : Date.parse(t.timestamp);
      if (!Number.isNaN(ts)) {
        const { dayKey, hour: hr } = getLocalDateAndHour(ts);
        if (!dailyMap.has(dayKey)) {
          dailyMap.set(dayKey, {
            date: dayKey,
            claudeTokens: 0,
            agyTokens: 0,
            gptTokens: 0,
            apiTokens: 0,
            claudeCostUsd: 0,
            agyCostUsd: 0,
            gptCostUsd: 0,
            apiCostUsd: 0,
            claudeTurns: 0,
            agyTurns: 0,
            gptTurns: 0,
            apiTurns: 0,
            claudeTpsTracker: createTpsTracker(),
            agyTpsTracker: createTpsTracker(),
            gptTpsTracker: createTpsTracker(),
            apiTpsTracker: createTpsTracker()
          });
        }
        const dayEntry = dailyMap.get(dayKey);
        if (t.isExternalApi) {
          dayEntry.apiTokens += tokSum;
          dayEntry.apiCostUsd += t.totalCostUsd;
          dayEntry.apiTurns += 1;
          addTurnToTpsTracker(dayEntry.apiTpsTracker, t);
        } else if (t.platform === 'claude') {
          dayEntry.claudeTokens += tokSum;
          dayEntry.claudeCostUsd += t.totalCostUsd;
          dayEntry.claudeTurns += 1;
          addTurnToTpsTracker(dayEntry.claudeTpsTracker, t);
        } else if (t.platform === 'gpt') {
          dayEntry.gptTokens += tokSum;
          dayEntry.gptCostUsd += t.totalCostUsd;
          dayEntry.gptTurns += 1;
          addTurnToTpsTracker(dayEntry.gptTpsTracker, t);
        } else {
          dayEntry.agyTokens += tokSum;
          dayEntry.agyCostUsd += t.totalCostUsd;
          dayEntry.agyTurns += 1;
          addTurnToTpsTracker(dayEntry.agyTpsTracker, t);
        }

        if (t.platform === 'claude') hourlyCounts[hr].claudeTurns += 1;
        else if (t.platform === 'gpt') hourlyCounts[hr].gptTurns += 1;
        else hourlyCounts[hr].agyTurns += 1;
        hourlyCounts[hr].tokens += tokSum;
      }

      // Model aggregation
      const mKey = `${t.platform}:${t.isExternalApi ? 'api:' : t.isGeminiExtraSub ? 'extra:' : ''}${t.modelLabel}`;
      if (!modelMap.has(mKey)) {
        modelMap.set(mKey, {
          key: mKey,
          platform: t.platform,
          model: t.modelLabel,
          family: t.modelFamily,
          isExternalApi: Boolean(t.isExternalApi),
          isGeminiExtraSub: Boolean(t.isGeminiExtraSub),
          billingSource: t.billingSource || (t.isExternalApi ? 'vertex-ai' : t.isGeminiExtraSub ? 'gemini-extra-sub' : 'subscription'),
          turns: 0,
          orchPlannerTurns: 0,
          orchExecutorTurns: 0,
          inputTokens: 0,
          cacheWriteTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          costUsd: 0,
          cacheSavingsUsd: 0,
          tpsTracker: createTpsTracker(true)
        });
      }
      const mEntry = modelMap.get(mKey);
      mEntry.turns += 1;
      if (t.orchestratorRole === 'planner') mEntry.orchPlannerTurns += 1;
      else if (t.orchestratorRole === 'executor') mEntry.orchExecutorTurns += 1;
      mEntry.inputTokens += t.inputTokens;
      mEntry.cacheWriteTokens += t.cacheCreationTokens;
      mEntry.cacheReadTokens += t.cacheReadTokens;
      mEntry.outputTokens += t.outputTokens;
      mEntry.totalTokens += tokSum;
      mEntry.costUsd += t.totalCostUsd;
      mEntry.cacheSavingsUsd += t.cacheSavingsUsd;
      addTurnToTpsTracker(mEntry.tpsTracker, t);
    }

    totals[session.platform].sessions += 1;
    totals.combined.sessions += 1;

    // Project aggregation
    const projectLabel = session.projectLabel || '未指定工作区 (Global)';
    const projKey = session.projectPath || projectLabel;
    for (const projects of [projectMap, platformProjects[session.platform]]) {
      if (!projects.has(projKey)) {
        projects.set(projKey, {
          projectLabel,
          projectPath: session.projectPath || '',
          platforms: new Set(),
          platformKeys: new Set(),
          sessionsCount: 0,
          turns: 0,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          costUsd: 0,
          cacheSavingsUsd: 0,
          lastActive: session.lastTimestamp
        });
      }
      const pEntry = projects.get(projKey);
      pEntry.platforms.add(session.surface);
      pEntry.platformKeys.add(session.platform);
      pEntry.sessionsCount += 1;
      pEntry.turns += turnsInWindow.length;
      pEntry.inputTokens += sInput + sCacheWrite;
      pEntry.cacheReadTokens += sCacheRead;
      pEntry.outputTokens += sOutput;
      pEntry.totalTokens += sInput + sCacheWrite + sCacheRead + sOutput;
      pEntry.costUsd += sCost;
      pEntry.cacheSavingsUsd += sSavings;
      if (session.lastTimestamp > pEntry.lastActive) {
        pEntry.lastActive = session.lastTimestamp;
      }
    }

    const totalInputPool = sInput + sCacheWrite + sCacheRead;
    const cacheHitRate = totalInputPool > 0 ? (sCacheRead / totalInputPool) * 100 : 0;

    const billingMode =
      sExternalTurns > 0
        ? (sSubTurns > 0 || sGeminiExtraSubTurns > 0 ? 'mixed' : 'external_api')
        : sGeminiExtraSubTurns > 0
        ? 'gemini_extra_sub'
        : 'subscription';
    const sOrchTurns = sOrchPlannerTurns + sOrchExecutorTurns;
    const sOrchInfo = session.isOrchestrator || sOrchTurns > 0 ? summarizeOrchestratorTurns(turnsInWindow) : null;

    filteredSessions.push({
      sessionId: session.sessionId,
      platform: session.platform,
      surface: session.surface,
      billingMode,
      isExternalApi: billingMode === 'external_api',
      isGeminiExtraSub: billingMode === 'gemini_extra_sub',
      externalApiTurns: sExternalTurns,
      billingSource: session.billingSource || (billingMode === 'external_api' ? 'vertex-ai' : billingMode === 'gemini_extra_sub' ? 'gemini-extra-sub' : 'subscription'),
      title: session.title,
      projectLabel: session.projectLabel,
      projectPath: session.projectPath,
      isSubagent: Boolean(session.isSubagent),
      isOrchestrator: Boolean(session.isOrchestrator || sOrchTurns > 0),
      orchestratorVersion: session.orchestratorVersion || null,
      orchestratorPair: sOrchInfo?.pair || session.orchestratorPair || null,
      orchestratorPlannerTurns: sOrchPlannerTurns,
      orchestratorExecutorTurns: sOrchExecutorTurns,
      orchestratorOffloadPct: sOrchTurns > 0 ? Number(((sOrchExecutorTurns / sOrchTurns) * 100).toFixed(1)) : 0,
      orchestratorCrossPool: Boolean(sOrchInfo?.isCrossPool ?? session.orchestratorCrossPool),
      models: Array.from(sessionModels),
      turnsCount: turnsInWindow.length,
      inputTokens: sInput,
      cacheWriteTokens: sCacheWrite,
      cacheReadTokens: sCacheRead,
      outputTokens: sOutput,
      totalTokens: sInput + sCacheWrite + sCacheRead + sOutput,
      cacheHitRate: Number(cacheHitRate.toFixed(1)),
      costUsd: Number(sCost.toFixed(4)),
      cacheSavingsUsd: Number(sSavings.toFixed(4)),
      ...finalizeTpsTracker(sessionTpsTracker),
      firstTimestamp: session.firstTimestamp,
      lastTimestamp: session.lastTimestamp
    });
  }

  Object.assign(totals.claude, finalizeTpsTracker(totalsTpsTrackers.claude));
  Object.assign(totals.antigravity, finalizeTpsTracker(totalsTpsTrackers.antigravity));
  Object.assign(totals.gpt, finalizeTpsTracker(totalsTpsTrackers.gpt));
  Object.assign(totals.combined, finalizeTpsTracker(totalsTpsTrackers.combined));

  const dailySeries = Array.from(dailyMap.values())
    .map(({ claudeTpsTracker, agyTpsTracker, gptTpsTracker, apiTpsTracker, ...d }) => {
      const cTps = finalizeTpsTracker(claudeTpsTracker);
      const aTps = finalizeTpsTracker(agyTpsTracker);
      const gTps = finalizeTpsTracker(gptTpsTracker);
      const xTps = finalizeTpsTracker(apiTpsTracker);
      return {
        ...d,
        claudeAvgTps: cTps.avgTps,
        claudePeakTps: cTps.peakTps,
        agyAvgTps: aTps.avgTps,
        agyPeakTps: aTps.peakTps,
        gptAvgTps: gTps.avgTps,
        gptPeakTps: gTps.peakTps,
        apiAvgTps: xTps.avgTps,
        apiPeakTps: xTps.peakTps
      };
    })
    .sort((a, b) => a.date.localeCompare(b.date));
  const models = Array.from(modelMap.values())
    .map(({ tpsTracker, ...m }) => {
      const pool = m.inputTokens + m.cacheWriteTokens + m.cacheReadTokens;
      return {
        ...m,
        ...finalizeTpsTracker(tpsTracker, { includeTrend: true }),
        cacheHitRate: pool > 0 ? Number(((m.cacheReadTokens / pool) * 100).toFixed(1)) : 0,
        sharePct: totals.combined.costUsd > 0 ? Number(((m.costUsd / totals.combined.costUsd) * 100).toFixed(1)) : 0
      };
    })
    .sort((a, b) => b.costUsd - a.costUsd);

  const rankProjects = map => Array.from(map.values())
    .map(p => {
      const pool = p.inputTokens + p.cacheReadTokens;
      return {
        ...p,
        platforms: Array.from(p.platforms),
        platformKeys: Array.from(p.platformKeys),
        cacheHitRate: pool > 0 ? Number(((p.cacheReadTokens / pool) * 100).toFixed(1)) : 0
      };
    })
    .sort((a, b) => b.costUsd - a.costUsd);

  const projects = rankProjects(projectMap);
  filteredSessions.sort((a, b) => Date.parse(b.lastTimestamp) - Date.parse(a.lastTimestamp));

  // Expensive historical analyses are only requested by the details dialog and CLI.
  const analysis = {};
  if (view === 'full') {
    let tierCostAll;
    if (memoizedHeavyAgg.tierAllSig === sessionsSig && memoizedHeavyAgg.tierAll) {
      tierCostAll = memoizedHeavyAgg.tierAll;
    } else {
      tierCostAll = {
        turn: computeModelTierCostAnalysis(allSessions, { cutoffMs: 0, unit: 'turn' }),
        prompt: computeModelTierCostAnalysis(allSessions, { cutoffMs: 0, unit: 'prompt' }),
        session: computeModelTierCostAnalysis(allSessions, { cutoffMs: 0, unit: 'session' })
      };
      memoizedHeavyAgg.tierAllSig = sessionsSig;
      memoizedHeavyAgg.tierAll = tierCostAll;
    }
    const tierCostPeriod =
      cutoffMs > 0
        ? {
            turn: computeModelTierCostAnalysis(allSessions, { cutoffMs, unit: 'turn' }),
            prompt: computeModelTierCostAnalysis(allSessions, { cutoffMs, unit: 'prompt' }),
            session: computeModelTierCostAnalysis(allSessions, { cutoffMs, unit: 'session' })
          }
        : tierCostAll;

    let orchStatsAll;
    if (memoizedHeavyAgg.orchAllSig === sessionsSig && memoizedHeavyAgg.orchAll) {
      orchStatsAll = memoizedHeavyAgg.orchAll;
    } else {
      orchStatsAll = computeOrchestratorStats(allSessions, { cutoffMs: 0 });
      memoizedHeavyAgg.orchAllSig = sessionsSig;
      memoizedHeavyAgg.orchAll = orchStatsAll;
    }
    const orchStatsPeriod =
      cutoffMs > 0 ? computeOrchestratorStats(allSessions, { cutoffMs }) : orchStatsAll;
    analysis.tierCostStats = { all: tierCostAll, period: tierCostPeriod };
    analysis.orchestratorStats = { all: orchStatsAll, period: orchStatsPeriod };
  }

  const scanDurationMs = Number((performance.now() - startPerf).toFixed(1));

  const snapshotResult = {
    engineVersion: ENGINE_VERSION,
    generatedAt: new Date().toISOString(),
    timezone: activeTimezoneId,
    timezoneLabel: getTzLabel(activeTimezoneId),
    scanDurationMs,
    daysFilter: days,
    settings,
    plansCatalog: activePricing.SUBSCRIPTION_PLANS || SUBSCRIPTION_PLANS,
    quotaStatus,
    quotaResets: quotaResetsState,
    quotaSyncDiagnostics: { ...quotaSyncDiagnostics },
    todayStats: todayTotals,
    totals,
    dailySeries,
    annualDailySeries,
    hourlyCounts,
    models,
    ...analysis,
    modelRegistry: getModelRegistrySummary(),
    projects: projects.slice(0, 50),
    projectsByPlatform: Object.fromEntries(Object.entries(platformProjects).map(([key, map]) => [
      key, rankProjects(map).slice(0, 50)
    ])),
    recentSessions: filteredSessions.slice(0, 100)
  };
  return cacheSnapshot(snapCacheKey, fullDataSig, snapshotResult, nowMs, quotaExpiresAt);
}
