import './stdio-guard.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema
} from '@modelcontextprotocol/sdk/types.js';
import { readConversationTelemetry, resolveAppDataDir } from './context-reader.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_RESOURCE_URI = 'ui://agy-usage/panel.html';
const UI_MIME_TYPE = 'text/html;profile=mcp-app';

let collectorPromise = null;
let pricingPromise = null;

function resolveCoreDir() {
  const candidates = [
    process.env.AGY_USAGE_CORE_DIR,
    path.resolve(__dirname, '..', '..', 'src'),
    path.resolve(__dirname, '..', 'src')
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'collector.mjs'))) {
      return dir;
    }
  }
  return null;
}

async function getCollector() {
  if (!collectorPromise) {
    const coreDir = resolveCoreDir();
    if (!coreDir) return null;
    collectorPromise = import(pathToFileURL(path.join(coreDir, 'collector.mjs')).href).catch(err => {
      console.error('[agy-usage-panel] Failed to load collector.mjs:', err?.message || err);
      return null;
    });
  }
  return collectorPromise;
}

async function getPricing() {
  if (!pricingPromise) {
    const coreDir = resolveCoreDir();
    if (!coreDir) return null;
    const pricingPath = path.join(coreDir, 'pricing.mjs');
    if (!fs.existsSync(pricingPath)) return null;
    pricingPromise = import(pathToFileURL(pricingPath).href).catch(() => null);
  }
  return pricingPromise;
}

function resolvePanelHtmlPath() {
  const candidates = [
    process.env.AGY_PANEL_HTML,
    path.resolve(__dirname, 'panel.html'),
    path.resolve(__dirname, '..', 'dist', 'panel.html')
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function withTimeout(promise, ms, fallback = null) {
  let timer;
  return Promise.race([
    promise,
    new Promise(resolve => {
      timer = setTimeout(() => resolve(fallback), ms);
    })
  ]).finally(() => clearTimeout(timer));
}

// --- Antigravity Official Quota ----------------------------------------------

let quotaCache = { fetchedAt: 0, payload: null };

function normalizeBucket(bucket, fallbackLabel) {
  if (!bucket) return null;
  const remainingPercentage =
    typeof bucket.remainingPercentage === 'number'
      ? Number(bucket.remainingPercentage.toFixed(1))
      : typeof bucket.remainingFraction === 'number'
      ? Number((bucket.remainingFraction * 100).toFixed(1))
      : null;
  const usedPercentage =
    typeof bucket.usedPercentage === 'number'
      ? Number(bucket.usedPercentage.toFixed(1))
      : remainingPercentage != null
      ? Number((100 - remainingPercentage).toFixed(1))
      : null;
  return {
    displayName: bucket.displayName || fallbackLabel,
    window: bucket.window || '',
    remainingPercentage,
    usedPercentage,
    nativeRemainingPct:
      typeof bucket.nativeRemainingPct === 'number'
        ? bucket.nativeRemainingPct
        : remainingPercentage != null
        ? Math.round(remainingPercentage)
        : null,
    resetsAt: bucket.resetsAt || null
  };
}

function shapeQuota(raw) {
  if (!raw) {
    return {
      available: false,
      userTierName: null,
      email: null,
      syncedAt: null,
      gemini5h: null,
      geminiWeekly: null,
      thirdParty5h: null,
      thirdPartyWeekly: null
    };
  }
  const pools = raw.pools || {};
  const gemini5h = normalizeBucket(pools.gemini || raw.fiveHour, 'Gemini 5h');
  const geminiWeekly = normalizeBucket(pools.geminiWeekly, 'Gemini 7d');
  const thirdParty5h = normalizeBucket(pools.claude, 'Claude / GPT 5h');
  const thirdPartyWeekly = normalizeBucket(pools.claudeWeekly, 'Claude / GPT 7d');
  return {
    available: Boolean(gemini5h || geminiWeekly || thirdParty5h || thirdPartyWeekly),
    userTierName: raw.userTierName || null,
    email: raw.email || null,
    syncedAt: raw.syncedAt || raw.updatedAt || null,
    gemini5h,
    geminiWeekly,
    thirdParty5h,
    thirdPartyWeekly
  };
}

async function getAgyQuota(force = false) {
  const collector = await getCollector();
  if (!collector) return shapeQuota(null);

  const now = Date.now();
  if (!force && quotaCache.payload && now - quotaCache.fetchedAt < 30_000) {
    return quotaCache.payload;
  }

  let raw = null;
  if (force) {
    raw = await withTimeout(
      collector.fetchAntigravityOfficialQuota({ force: true }).catch(() => null),
      5000,
      null
    );
  } else {
    raw = await withTimeout(
      collector.fetchAntigravityOfficialQuota({ force: false }).catch(() => null),
      800,
      null
    );
  }

  if (!raw && typeof collector.loadLiveQuota === 'function') {
    try {
      raw = collector.loadLiveQuota()?.antigravity || null;
    } catch {}
  }

  const shaped = shapeQuota(raw);
  if (shaped.available || force) {
    quotaCache = { fetchedAt: now, payload: shaped };
  }
  return shaped;
}

// --- Antigravity-only Usage Aggregator ---------------------------------------

const usageCache = new Map();

async function getAgyUsageSummary(range = 'today') {
  const normRange = range === '7d' || range === '30d' ? range : 'today';
  const now = Date.now();
  const cached = usageCache.get(normRange);
  if (cached && now - cached.createdAt < 15_000) {
    return cached.data;
  }

  const collector = await getCollector();
  if (!collector || typeof collector.scanAllAntigravitySessionsAsync !== 'function') {
    return {
      range: normRange,
      totalTokens: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      totalCostUsd: 0,
      cacheSavedUsd: 0,
      turns: 0,
      sessions: 0,
      topModels: []
    };
  }

  const pricing = await getPricing();
  const sessions = await collector.scanAllAntigravitySessionsAsync({ force: false });

  let cutoffMs = 0;
  if (normRange === 'today') {
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    cutoffMs = start.getTime();
  } else if (normRange === '7d') {
    cutoffMs = now - 7 * 24 * 3600 * 1000;
  } else {
    cutoffMs = now - 30 * 24 * 3600 * 1000;
  }

  let totalTokens = 0;
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let totalCostUsd = 0;
  let cacheSavedUsd = 0;
  let turns = 0;
  let sessionCount = 0;
  const modelMap = new Map();

  for (const sess of sessions || []) {
    if (!Array.isArray(sess?.turns)) continue;
    let matchedSession = false;

    for (const t of sess.turns) {
      const ts = Number.isFinite(t._ts) ? t._ts : Date.parse(t.timestamp);
      if (Number.isNaN(ts) || ts < cutoffMs) continue;
      matchedSession = true;

      let costUsd = t.totalCostUsd;
      let savedUsd = t.cacheSavingsUsd;
      let modelLabel = t.modelLabel;
      if (
        (typeof costUsd !== 'number' || typeof savedUsd !== 'number' || !modelLabel) &&
        typeof pricing?.calculateTurnCost === 'function'
      ) {
        const priced = pricing.calculateTurnCost(t);
        costUsd = priced.totalCostUsd;
        savedUsd = priced.cacheSavingsUsd;
        modelLabel = priced.modelLabel;
      }

      const inT = Number(t.inputTokens) || 0;
      const cwT = Number(t.cacheCreationTokens) || 0;
      const crT = Number(t.cacheReadTokens) || 0;
      const outT = Number(t.outputTokens) || 0;
      const tokSum = inT + cwT + crT + outT;

      turns += 1;
      inputTokens += inT;
      cacheReadTokens += crT;
      outputTokens += outT;
      totalTokens += tokSum;
      totalCostUsd += Number(costUsd) || 0;
      cacheSavedUsd += Number(savedUsd) || 0;

      const label = modelLabel || t.model || 'Unknown';
      const prev = modelMap.get(label) || { label, tokens: 0, costUsd: 0, turns: 0 };
      prev.tokens += tokSum;
      prev.costUsd += Number(costUsd) || 0;
      prev.turns += 1;
      modelMap.set(label, prev);
    }

    if (matchedSession) sessionCount += 1;
  }

  const topModels = [...modelMap.values()]
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 6)
    .map(item => ({
      label: item.label,
      tokens: item.tokens,
      costUsd: Number(item.costUsd.toFixed(4)),
      turns: item.turns,
      sharePct: totalTokens > 0 ? Number(((item.tokens / totalTokens) * 100).toFixed(1)) : 0
    }));

  const data = {
    range: normRange,
    totalTokens,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    totalCostUsd: Number(totalCostUsd.toFixed(4)),
    cacheSavedUsd: Number(cacheSavedUsd.toFixed(4)),
    turns,
    sessions: sessionCount,
    topModels
  };

  usageCache.set(normRange, { createdAt: now, data });
  return data;
}

// --- Combined Live Payload ---------------------------------------------------

async function buildLiveStatus({ conversationId = '', range = 'today', forceQuota = false } = {}) {
  const appDataDir = resolveAppDataDir();
  const [telemetryData, quota, usage] = await Promise.all([
    Promise.resolve().then(() => readConversationTelemetry(conversationId, appDataDir)),
    getAgyQuota(Boolean(forceQuota)),
    getAgyUsageSummary(range)
  ]);

  return {
    updatedAt: Date.now(),
    mode: !conversationId || conversationId === 'auto' ? 'auto' : 'manual',
    ...telemetryData,
    quota,
    usage
  };
}

function formatCompactTokens(n) {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function summarizeStatusText(status) {
  const ctx = status.context || {};
  const quota = status.quota || {};
  const usage = status.usage || {};
  const ctxStr = ctx.maxTokens
    ? `${formatCompactTokens(ctx.usedTokens)} / ${formatCompactTokens(ctx.maxTokens)} (${ctx.usedPercent ?? 0}%)`
    : `${formatCompactTokens(ctx.usedTokens)} tokens`;
  const gem5h = quota.gemini5h?.remainingPercentage != null ? `${quota.gemini5h.remainingPercentage}%` : 'N/A';
  const tp5h = quota.thirdParty5h?.remainingPercentage != null ? `${quota.thirdParty5h.remainingPercentage}%` : 'N/A';
  return [
    `会话: ${status.activeConversationTitle || status.activeConversationId || '无'}`,
    `上下文(${ctx.shortModelName || '-'}): ${ctxStr}`,
    `缓存命中(会话): ${status.cache?.sessionHitPercent ?? 0}%`,
    `额度 5h: Gemini ${gem5h} | Claude/GPT ${tp5h}`,
    `用量(${usage.range}): ${formatCompactTokens(usage.totalTokens)} tokens ($${(usage.totalCostUsd || 0).toFixed(2)})`
  ].join('\n');
}

// --- MCP Server Registration -------------------------------------------------

const server = new Server(
  { name: 'agy-usage-panel', version: '1.0.0' },
  {
    capabilities: {
      tools: {},
      resources: {}
    }
  }
);

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: UI_RESOURCE_URI,
      name: 'AGY Context & Usage Panel',
      description: 'Interactive Antigravity context structure, cache countdown, quota, and usage panel.',
      mimeType: UI_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false
        }
      }
    }
  ]
}));

server.setRequestHandler(ReadResourceRequestSchema, async request => {
  const uri = request.params?.uri;
  if (uri !== UI_RESOURCE_URI) {
    throw new Error(`Unknown resource: ${uri}`);
  }
  const htmlPath = resolvePanelHtmlPath();
  if (!htmlPath) {
    throw new Error('Built panel.html not found. Run npm run build in plugin directory.');
  }
  const html = fs.readFileSync(htmlPath, 'utf8');
  return {
    contents: [
      {
        uri: UI_RESOURCE_URI,
        mimeType: UI_MIME_TYPE,
        text: html,
        _meta: {
          ui: {
            prefersBorder: false
          }
        }
      }
    ]
  };
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'open_usage_panel',
      title: 'AGY Usage',
      description:
        'Open the Antigravity Context & Usage interactive panel showing Claude-style context breakdown, prompt cache countdown, official Antigravity quota pools, and Antigravity token usage.',
      inputSchema: {
        type: 'object',
        properties: {
          conversationId: {
            type: 'string',
            description: 'Optional conversation ID to inspect. Defaults to the latest active conversation.'
          },
          range: {
            type: 'string',
            enum: ['today', '7d', '30d'],
            description: 'Optional Antigravity usage time range.'
          }
        }
      },
      _meta: {
        ui: {
          resourceUri: UI_RESOURCE_URI
        },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'AGY Usage' },
            { type: 'global', title: 'AGY Usage' }
          ]
        }
      }
    },
    {
      name: 'get_live_status',
      title: 'Get Live Antigravity Status',
      description: 'App-only polling endpoint returning live Antigravity context, cache, quota, and usage data.',
      inputSchema: {
        type: 'object',
        properties: {
          conversationId: { type: 'string' },
          range: { type: 'string', enum: ['today', '7d', '30d'] },
          forceQuota: { type: 'boolean' }
        }
      },
      _meta: {
        ui: {
          visibility: ['app']
        }
      }
    },
    {
      name: 'refresh_quota',
      title: 'Refresh Antigravity Quota',
      description: 'App-only tool that forces a fresh Antigravity language_server quota RPC sync.',
      inputSchema: {
        type: 'object',
        properties: {}
      },
      _meta: {
        ui: {
          visibility: ['app']
        }
      }
    }
  ]
}));

server.setRequestHandler(CallToolRequestSchema, async request => {
  const name = request.params?.name;
  const args = request.params?.arguments || {};

  if (name === 'open_usage_panel') {
    const status = await buildLiveStatus({
      conversationId: typeof args.conversationId === 'string' ? args.conversationId : '',
      range: args.range,
      forceQuota: false
    });
    return {
      content: [{ type: 'text', text: summarizeStatusText(status) }],
      structuredContent: status
    };
  }

  if (name === 'get_live_status') {
    const status = await buildLiveStatus({
      conversationId: typeof args.conversationId === 'string' ? args.conversationId : '',
      range: args.range,
      forceQuota: Boolean(args.forceQuota)
    });
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: status
    };
  }

  if (name === 'refresh_quota') {
    const quota = await getAgyQuota(true);
    return {
      content: [{ type: 'text', text: 'quota refreshed' }],
      structuredContent: { quota, updatedAt: Date.now() }
    };
  }

  throw new Error(`Unknown tool: ${name}`);
});

const transport = new StdioServerTransport();
await server.connect(transport);
