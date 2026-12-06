import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const dbCache = new Map();
const titleCache = new Map();

/**
 * Resolve Antigravity app data directory (defaults to ~/.gemini/antigravity).
 */
export function resolveAppDataDir() {
  const explicit = process.env.ANTIGRAVITY_APP_DATA_DIR;
  if (explicit && fs.existsSync(explicit)) {
    return explicit;
  }
  const execDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (execDataDir) {
    let cur = execDataDir;
    while (cur && cur !== path.dirname(cur)) {
      if (path.basename(cur) === 'sidecar_data') {
        const candidate = path.dirname(cur);
        if (fs.existsSync(candidate)) return candidate;
      }
      cur = path.dirname(cur);
    }
  }
  return path.join(os.homedir(), '.gemini', 'antigravity');
}

// --- Minimal Protobuf Decoder ------------------------------------------------

function pbFields(buf) {
  const map = new Map();
  if (!buf || !buf.length) return map;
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
    return Number(v);
  };
  while (i < buf.length) {
    const tag = varint();
    const fn = tag >>> 3;
    const wt = tag & 7;
    let val;
    if (wt === 0) val = varint();
    else if (wt === 1) {
      i += 8;
      continue;
    } else if (wt === 5) {
      i += 4;
      continue;
    } else if (wt === 2) {
      const len = varint();
      if (i + len > buf.length) throw new Error('len');
      val = buf.subarray(i, i + len);
      i += len;
    } else {
      break;
    }
    if (!map.has(fn)) map.set(fn, []);
    map.get(fn).push(val);
  }
  return map;
}

const pbFirst = (map, fn, fallback = 0) => map?.get(fn)?.[0] ?? fallback;

function pbNested(map, fn) {
  const b = map?.get(fn)?.[0];
  return b instanceof Uint8Array ? pbFields(b) : new Map();
}

function pbStr(map, fn) {
  const b = map?.get(fn)?.[0];
  return b instanceof Uint8Array ? Buffer.from(b).toString('utf8') : '';
}

function pbMs(b) {
  if (!(b instanceof Uint8Array)) return null;
  try {
    const m = pbFields(b);
    const sec = pbFirst(m, 1, 0);
    const nanos = pbFirst(m, 2, 0);
    if (!sec && !nanos) return null;
    return sec * 1000 + Math.round(nanos / 1e6);
  } catch {
    return null;
  }
}

function pbUnpackVarints(arr) {
  if (!Array.isArray(arr) || !arr.length) return [];
  const out = [];
  for (const val of arr) {
    if (typeof val === 'number') {
      out.push(val);
      continue;
    }
    if (val instanceof Uint8Array) {
      let n = 0;
      let shift = 0;
      for (const b of val) {
        n |= (b & 0x7f) << shift;
        if (b & 0x80) shift += 7;
        else {
          out.push(n);
          n = 0;
          shift = 0;
        }
      }
    }
  }
  return out;
}

function estimateTextTokens(text = '') {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++;
    }
  }
  const other = text.length - cjk;
  return Math.ceil(cjk * 1.15 + other / 3.8);
}

function decodeCheckpointTokens(stepPayload) {
  if (!stepPayload || !stepPayload.length) return 0;
  try {
    const payload = pbFields(Buffer.from(stepPayload));
    const cp = pbNested(payload, 30);
    if (!cp || !cp.size) return 0;
    let tokens = estimateTextTokens(pbStr(cp, 5));
    for (const reqBuf of cp.get(30) || []) {
      if (reqBuf instanceof Uint8Array) {
        tokens += estimateTextTokens(pbStr(pbFields(reqBuf), 1));
      }
    }
    const artifactCount = (cp.get(14) || []).length;
    tokens += Math.min(artifactCount, 200) * 35;
    return tokens > 0 ? Math.max(500, tokens) : 0;
  } catch {
    return 0;
  }
}

function decodeGeneration(data) {
  const gen = pbFields(Buffer.from(data));
  const chat = pbNested(gen, 1);
  const plannerConfig = pbNested(gen, 3);
  const planExecute = pbNested(plannerConfig, 60);
  const usage = pbNested(chat, 4);
  const start = pbNested(chat, 9);
  const ctx = pbNested(start, 10);
  const breakdown = pbNested(ctx, 3);

  const modelEnum = pbFirst(chat, 3, 0) || null;
  const executionModelEnum = pbFirst(planExecute, 1, 0) || null;
  const hasUsage = usage.has(2) || usage.has(5);
  const inputTokens = pbFirst(usage, 2, 0);
  const outputTokens = pbFirst(usage, 3, 0);
  const cacheReadTokens = pbFirst(usage, 5, 0);
  const thinkingTokens = pbFirst(usage, 9, 0);
  const responseTokens = pbFirst(usage, 10, 0);
  const usedTokens = pbFirst(ctx, 1, 0);
  const maxTokens = pbFirst(ctx, 4, 0);

  const categories = (breakdown.get(1) || []).map((bytes, index) => {
    const group = pbFields(bytes);
    const children = (group.get(5) || []).map(childBytes => {
      const child = pbFields(childBytes);
      return {
        label: pbStr(child, 1),
        tokens: pbFirst(child, 3, 0)
      };
    });
    return {
      key: `group-${index}`,
      label: pbStr(group, 1),
      tokens: pbFirst(group, 4, 0),
      children
    };
  });

  return {
    stepIndices: pbUnpackVarints(gen.get(2)),
    error: pbStr(gen, 5),
    modelName: pbStr(chat, 21) || pbStr(chat, 19),
    modelEnum,
    executionModelEnum,
    role: executionModelEnum ? (modelEnum === executionModelEnum ? 'execution' : 'planner') : '',
    providerInputTokens: hasUsage ? inputTokens + cacheReadTokens : null,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    thinkingTokens,
    responseTokens,
    ttftMs: pbMs(pbFirst(chat, 11, null)),
    streamingMs: pbMs(pbFirst(chat, 12, null)),
    context:
      maxTokens > 0 || usedTokens > 0 || categories.length > 0
        ? { usedTokens, maxTokens, categories }
        : null
  };
}

function getDbStamp(dbPath) {
  let maxMtime = 0;
  const parts = [];
  for (const p of [dbPath, `${dbPath}-wal`]) {
    try {
      const st = fs.statSync(p);
      parts.push(`${st.mtimeMs}:${st.size}`);
      if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs;
    } catch {
      parts.push('-');
    }
  }
  return { stamp: parts.join('|'), mtimeMs: maxMtime };
}

function readConversationDb(appDataDir, conversationId) {
  const dbPath = path.join(appDataDir, 'conversations', `${conversationId}.db`);
  if (!fs.existsSync(dbPath)) return null;

  const { stamp, mtimeMs } = getDbStamp(dbPath);
  const cached = dbCache.get(dbPath);
  if (cached && cached.stamp === stamp) {
    return cached.value;
  }

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1000;');

    const generations = [];
    for (const row of db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx').all()) {
      try {
        generations.push({ index: row.idx, ...decodeGeneration(row.data) });
      } catch {
        // Ignore partial/in-flight protobuf row
      }
    }

    const cols = db.prepare('PRAGMA table_info(steps)').all().map(c => c.name);
    const hasStepType = cols.includes('step_type');
    const hasStatus = cols.includes('status');
    const hasPayload = cols.includes('step_payload');
    const stepSql = hasStepType
      ? `SELECT idx, step_type${hasStatus ? ', status' : ''}, metadata FROM steps ORDER BY idx`
      : 'SELECT idx, metadata FROM steps ORDER BY idx';

    const stepTimes = new Map();
    const checkpointSteps = [];
    let latestCompletedCpIdx = -1;
    let userStepCount = 0;

    for (const row of db.prepare(stepSql).all()) {
      if (hasStepType && row.step_type === 23) {
        checkpointSteps.push(row.idx);
        if (!hasStatus || row.status === 3) {
          latestCompletedCpIdx = row.idx;
        }
      }
      // Step type 1 is typically USER_INPUT in Antigravity steps table
      if (hasStepType && row.step_type === 1) {
        userStepCount++;
      }
      try {
        const meta = pbFields(Buffer.from(row.metadata));
        const ts =
          pbMs(pbFirst(meta, 7, null)) ||
          pbMs(pbFirst(meta, 8, null)) ||
          pbMs(pbFirst(meta, 1, null));
        if (ts) stepTimes.set(row.idx, ts);
      } catch {
        // Ignore malformed step metadata
      }
    }

    let latestCheckpoint = null;
    if (latestCompletedCpIdx >= 0) {
      let summaryTokens = 0;
      if (hasPayload) {
        try {
          const cpRow = db
            .prepare('SELECT step_payload FROM steps WHERE idx = ?')
            .get(latestCompletedCpIdx);
          summaryTokens = decodeCheckpointTokens(cpRow?.step_payload);
        } catch {}
      }
      latestCheckpoint = { stepIndex: latestCompletedCpIdx, summaryTokens };
    }

    const value = {
      conversationId,
      mtimeMs,
      generations,
      stepTimes,
      checkpointSteps,
      latestCheckpoint,
      userStepCount
    };

    dbCache.set(dbPath, { stamp, value });
    if (dbCache.size > 16) {
      dbCache.delete(dbCache.keys().next().value);
    }
    return value;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

// --- Conversation Title Discovery --------------------------------------------

function cleanPromptTitle(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const stripped = raw
    .replace(/<\/?USER_REQUEST>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return stripped.slice(0, 64);
}

function readConversationTitle(appDataDir, convId, mtimeMs) {
  const cacheKey = `${appDataDir}\0${convId}`;
  const cached = titleCache.get(cacheKey);
  if (cached && cached.mtimeMs === mtimeMs) {
    return cached.title;
  }

  let title = '';
  const transcriptPath = path.join(
    appDataDir,
    'brain',
    convId,
    '.system_generated',
    'logs',
    'transcript.jsonl'
  );
  try {
    if (fs.existsSync(transcriptPath)) {
      // Read only the first 16 KB to quickly find the initial USER_INPUT line
      const fd = fs.openSync(transcriptPath, 'r');
      try {
        const buf = Buffer.allocUnsafe(16384);
        const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
        const text = buf.subarray(0, bytesRead).toString('utf8');
        for (const line of text.split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            const step = JSON.parse(line);
            if (step?.type === 'USER_INPUT' && step.content) {
              title = cleanPromptTitle(step.content);
              if (title) break;
            }
          } catch {}
        }
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch {}

  const resolved = title || `会话 ${convId.slice(0, 8)}`;
  titleCache.set(cacheKey, { mtimeMs, title: resolved });
  if (titleCache.size > 48) {
    titleCache.delete(titleCache.keys().next().value);
  }
  return resolved;
}

export function listRecentConversations(limit = 12, appDataDir = resolveAppDataDir()) {
  const convDir = path.join(appDataDir, 'conversations');
  if (!fs.existsSync(convDir)) return [];

  let entries;
  try {
    entries = fs.readdirSync(convDir);
  } catch {
    return [];
  }

  const walMtimes = new Map();
  for (const name of entries) {
    if (name.endsWith('.db-wal')) {
      const id = name.slice(0, -7);
      try {
        walMtimes.set(id, fs.statSync(path.join(convDir, name)).mtimeMs);
      } catch {}
    }
  }

  const dbs = [];
  for (const name of entries) {
    if (!name.endsWith('.db')) continue;
    const id = name.slice(0, -3);
    try {
      const st = fs.statSync(path.join(convDir, name));
      const mtimeMs = Math.max(st.mtimeMs, walMtimes.get(id) || 0);
      dbs.push({ id, mtimeMs });
    } catch {}
  }

  dbs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return dbs.slice(0, limit).map(item => ({
    id: item.id,
    title: readConversationTitle(appDataDir, item.id, item.mtimeMs),
    updatedAtMs: Math.round(item.mtimeMs)
  }));
}

// --- Context Breakdown & Multi-Model Summary ---------------------------------

export function shortModelName(name) {
  const clean = String(name || '').replace(/\s*\([^)]*\)\s*/g, ' ').trim();
  if (!clean) return 'Unknown';
  const g4 = clean.match(/^gemini[\s-]+4[\s-]+([a-z0-9]+)/i);
  if (g4) return `G4 ${g4[1].charAt(0).toUpperCase()}${g4[1].slice(1).toLowerCase()}`;
  const gVer = clean.match(/^gemini[\s-]+(\d+(?:\.\d+)?)[\s-]+(pro|flash)/i);
  if (gVer) return `G${gVer[1]} ${gVer[2].charAt(0).toUpperCase()}${gVer[2].slice(1).toLowerCase()}`;
  return clean.replace(/-(?:high|xhigh|medium|low|trial|n)$/i, '');
}

const CATEGORY_META = [
  { match: /^system\s*prompt$/i, key: 'system', label: '系统提示词', colorKey: 'system' },
  { match: /^skills?$/i, key: 'skills', label: 'Skills 技能', colorKey: 'skills' },
  { match: /^tools?$/i, key: 'tools', label: '内置工具定义', colorKey: 'tools' },
  { match: /^mcp/i, key: 'mcp', label: 'MCP 工具', colorKey: 'mcp' },
  { match: /^plugins?$/i, key: 'plugins', label: '插件目录', colorKey: 'plugins' },
  { match: /^rules?$/i, key: 'rules', label: '用户规则', colorKey: 'rules' },
  { match: /^subagents?$/i, key: 'subagents', label: '子代理定义', colorKey: 'subagents' },
  { match: /^(?:chat\s+)?messages$/i, key: 'messages', label: '对话与工具消息', colorKey: 'messages' },
  { match: /^free$/i, key: 'free', label: '剩余可用空间', colorKey: 'free' }
];

function classifyGroup(rawLabel) {
  const label = String(rawLabel || '').trim();
  for (const spec of CATEGORY_META) {
    if (spec.match.test(label)) return spec;
  }
  return {
    key: label.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'other',
    label: label || '其他上下文',
    colorKey: 'other'
  };
}

function summarizeGroupChildren(rawLabel, children = []) {
  if (!Array.isArray(children) || !children.length) return [];
  const isMessages = /^(?:chat\s+)?messages$/i.test(String(rawLabel || '').trim());

  if (isMessages) {
    const typeBuckets = new Map();
    const bucketNames = {
      PLANNER_RESPONSE: '模型回复与思考 (PLANNER_RESPONSE)',
      USER_INPUT: '用户输入 (USER_INPUT)',
      SYSTEM_MESSAGE: '系统消息 (SYSTEM_MESSAGE)',
      CHECKPOINT: '上下文压缩摘要 (CHECKPOINT)',
      TOOL: '工具调用与输出 (TOOL / GENERIC)'
    };
    for (const ch of children) {
      const tok = Number(ch?.tokens) || 0;
      if (tok <= 0) continue;
      const lbl = String(ch?.label || '');
      const m = lbl.match(/^\d+:\s*([A-Z_]+)/);
      const rawType = m ? m[1] : lbl.toUpperCase();
      let bucketKey = 'TOOL';
      if (rawType.includes('PLANNER_RESPONSE')) bucketKey = 'PLANNER_RESPONSE';
      else if (rawType.includes('USER_INPUT')) bucketKey = 'USER_INPUT';
      else if (rawType.includes('SYSTEM_MESSAGE')) bucketKey = 'SYSTEM_MESSAGE';
      else if (rawType.includes('CHECKPOINT')) bucketKey = 'CHECKPOINT';

      const prev = typeBuckets.get(bucketKey) || { label: bucketNames[bucketKey], tokens: 0, count: 0 };
      prev.tokens += tok;
      prev.count += 1;
      typeBuckets.set(bucketKey, prev);
    }
    return [...typeBuckets.values()]
      .sort((a, b) => b.tokens - a.tokens)
      .map(item => ({
        label: `${item.label} × ${item.count}`,
        tokens: item.tokens
      }));
  }

  const valid = children
    .filter(c => Number(c?.tokens) > 0 && c?.label)
    .map(c => ({ label: String(c.label), tokens: Number(c.tokens) }))
    .sort((a, b) => b.tokens - a.tokens);

  if (valid.length <= 12) return valid;
  const top = valid.slice(0, 12);
  const restTokens = valid.slice(12).reduce((sum, c) => sum + c.tokens, 0);
  if (restTokens > 0) {
    top.push({ label: `其他 (${valid.length - 12} 项)`, tokens: restTokens });
  }
  return top;
}

function normalizeRawCategories(rawCategories = []) {
  const hasTopSkills = rawCategories.some(g => /^skills?$/i.test(String(g?.label || '').trim()));
  const out = [];
  for (const group of rawCategories) {
    if (!group || !Number.isFinite(group.tokens) || group.tokens <= 0) continue;
    const rawLabel = String(group.label || '').trim();
    const skillsChild =
      !hasTopSkills &&
      /^system\s*prompt$/i.test(rawLabel) &&
      Array.isArray(group.children) &&
      group.children.find(c => /^skills?$/i.test(String(c?.label || '').trim()) && c.tokens > 0);

    if (skillsChild) {
      const remTokens = Math.max(0, group.tokens - skillsChild.tokens);
      const remChildren = group.children.filter(c => c !== skillsChild);
      if (remTokens > 0) {
        out.push({ rawLabel, tokens: remTokens, children: remChildren });
      }
      out.push({ rawLabel: 'Skills', tokens: skillsChild.tokens, children: [skillsChild] });
    } else {
      out.push({ rawLabel, tokens: group.tokens, children: group.children || [] });
    }
  }
  return out;
}

function apportionTokens(groups, targetTotal) {
  if (!groups.length) return [];
  const rawTotal = groups.reduce((s, g) => s + Math.max(0, g.tokens), 0);
  if (rawTotal <= 0 || targetTotal <= 0) return groups.map(g => ({ ...g, tokens: 0 }));

  const exact = groups.map(g => (targetTotal * g.tokens) / rawTotal);
  const floors = exact.map(Math.floor);
  const remainders = exact
    .map((val, idx) => ({ idx, rem: val - floors[idx] }))
    .sort((a, b) => b.rem - a.rem);
  let diff = targetTotal - floors.reduce((s, n) => s + n, 0);
  for (let i = 0; i < diff; i++) {
    floors[remainders[i % remainders.length].idx]++;
  }
  return groups.map((g, idx) => ({ ...g, tokens: floors[idx] }));
}

function buildContextView(generations, latestCheckpoint) {
  const validGens = generations.filter(
    g => g && (g.context || (Number.isFinite(g.providerInputTokens) && g.providerInputTokens > 0))
  );
  const latestGen = validGens.at(-1) || null;
  if (!latestGen) {
    return {
      usedTokens: 0,
      maxTokens: null,
      usedPercent: null,
      freeTokens: null,
      freePercent: null,
      modelName: '暂无活跃对话',
      shortModelName: '-',
      categories: [],
      categoriesEstimated: false,
      compactedPending: false,
      preCompactUsedTokens: null,
      preCompactPercent: null,
      source: 'empty'
    };
  }

  const reportedMax = latestGen.context?.maxTokens > 0 ? latestGen.context.maxTokens : null;
  const hasActual = Number.isFinite(latestGen.providerInputTokens) && latestGen.providerInputTokens > 0;
  const clientEstUsed = latestGen.context?.usedTokens ?? 0;
  const baseUsed = hasActual ? latestGen.providerInputTokens : Math.max(0, clientEstUsed);

  let rawCats = normalizeRawCategories(latestGen.context?.categories || []);
  let categoriesEstimated = !hasActual;

  // Fallback: if latest gen lacks breakdown categories, borrow from most recent gen with categories
  if (!rawCats.length && baseUsed > 0) {
    const fallbackGen =
      [...validGens]
        .reverse()
        .find(g => g.modelName === latestGen.modelName && g.context?.categories?.length) ||
      [...validGens].reverse().find(g => g.context?.categories?.length);

    if (fallbackGen) {
      rawCats = normalizeRawCategories(fallbackGen.context.categories);
      categoriesEstimated = true;
    }
  }

  const genMaxStep =
    Array.isArray(latestGen.stepIndices) && latestGen.stepIndices.length
      ? Math.max(...latestGen.stepIndices)
      : -1;
  const isPostCompact = Boolean(
    latestCheckpoint &&
      Number.isFinite(latestCheckpoint.stepIndex) &&
      latestCheckpoint.stepIndex > genMaxStep &&
      genMaxStep >= 0 &&
      baseUsed > 0
  );

  let usedTokens = baseUsed;
  let compactedPending = false;
  let preCompactUsedTokens = null;
  let preCompactPercent = null;

  if (isPostCompact) {
    const summaryEst =
      Number(latestCheckpoint.summaryTokens) > 0
        ? Number(latestCheckpoint.summaryTokens)
        : Math.min(Math.round(baseUsed * 0.12), 12000);
    const nonMessages = rawCats.filter(g => !/^(?:chat\s+)?messages$/i.test(g.rawLabel));
    const fixedTokens = nonMessages.length
      ? nonMessages.reduce((sum, g) => sum + Math.max(0, g.tokens), 0)
      : Math.min(Math.round(baseUsed * 0.12), 18000);
    const estTotal = fixedTokens + summaryEst;
    if (estTotal < baseUsed) {
      compactedPending = true;
      categoriesEstimated = true;
      preCompactUsedTokens = baseUsed;
      const baseMax = reportedMax != null && baseUsed <= reportedMax ? reportedMax : null;
      preCompactPercent = baseMax ? Number(((baseUsed / baseMax) * 100).toFixed(1)) : null;
      usedTokens = estTotal;
      rawCats = nonMessages.length
        ? [
            ...nonMessages,
            {
              rawLabel: 'Chat Messages',
              tokens: summaryEst,
              children: [{ label: '上下文压缩摘要 (待下轮刷新实测)', tokens: summaryEst }]
            }
          ]
        : [];
    }
  }

  const maxTokens = reportedMax != null && usedTokens <= reportedMax ? reportedMax : reportedMax;
  const pct = tok => (maxTokens ? Number(((tok / maxTokens) * 100).toFixed(1)) : null);

  const apportioned = rawCats.length ? apportionTokens(rawCats, usedTokens) : [];
  if (!apportioned.length && usedTokens > 0) {
    apportioned.push({
      rawLabel: 'Chat Messages',
      tokens: usedTokens,
      children: []
    });
    categoriesEstimated = true;
  }

  const categories = apportioned.map(group => {
    const meta = classifyGroup(group.rawLabel);
    return {
      key: meta.key,
      colorKey: meta.colorKey,
      label: meta.label,
      rawLabel: group.rawLabel,
      tokens: group.tokens,
      percent: pct(group.tokens),
      estimated: categoriesEstimated,
      children: summarizeGroupChildren(group.rawLabel, group.children)
    };
  });

  const freeTokens = maxTokens != null ? Math.max(0, maxTokens - usedTokens) : null;
  if (freeTokens != null) {
    categories.push({
      key: 'free',
      colorKey: 'free',
      label: '剩余可用空间',
      rawLabel: 'Free',
      tokens: freeTokens,
      percent: pct(freeTokens),
      estimated: false,
      children: []
    });
  }

  return {
    usedTokens,
    maxTokens,
    usedPercent: pct(usedTokens),
    freeTokens,
    freePercent: freeTokens != null ? pct(freeTokens) : null,
    modelName: latestGen.modelName || '未知模型',
    shortModelName: shortModelName(latestGen.modelName),
    categories,
    categoriesEstimated,
    compactedPending,
    preCompactUsedTokens,
    preCompactPercent,
    source: compactedPending
      ? 'post-compact-estimate'
      : hasActual
      ? 'provider-usage'
      : 'client-estimate'
  };
}

function buildModelContexts(generations = [], checkpointSteps = [], contextView = null) {
  const valid = generations.filter(
    g =>
      g?.modelName &&
      ((Number.isFinite(g.providerInputTokens) && g.providerInputTokens > 0) ||
        (g.context?.usedTokens > 0))
  );
  const knownExecEnum = valid.find(g => g.executionModelEnum)?.executionModelEnum || null;
  const hasOrchestrator =
    Boolean(knownExecEnum) ||
    valid.some(
      g => g.role === 'execution' || g.role === 'planner' || /orchestrator/i.test(g.modelName || '')
    );

  const map = new Map();
  let lastKey = '';
  for (const g of valid) {
    const used =
      Number.isFinite(g.providerInputTokens) && g.providerInputTokens > 0
        ? g.providerInputTokens
        : g.context.usedTokens;
    const rawMax = g.context?.maxTokens > 0 ? g.context.maxTokens : null;
    const maxTokens = rawMax != null && used <= rawMax ? rawMax : rawMax;
    const inferredRole =
      g.role ||
      (knownExecEnum && g.modelEnum
        ? g.modelEnum === knownExecEnum
          ? 'execution'
          : 'planner'
        : '');
    const role = hasOrchestrator ? inferredRole || 'planner' : '';
    const shortName = shortModelName(g.modelName);
    const key = `${role}:${shortName.toLowerCase()}`;
    const prev = map.get(key);
    let compactions = prev?.compactions || 0;
    if (prev && prev.usedTokens > 0 && used < prev.usedTokens * 0.72 && prev.usedTokens - used > 30000) {
      compactions++;
    }
    const resolvedMax = maxTokens ?? prev?.maxTokens ?? null;
    map.set(key, {
      key,
      role,
      roleLabel: role === 'execution' ? '执行模型 (Execution)' : role === 'planner' ? '规划模型 (Planner)' : '',
      shortName,
      fullName: g.modelName,
      usedTokens: used,
      maxTokens: resolvedMax,
      usedPercent: resolvedMax ? Number(((used / resolvedMax) * 100).toFixed(1)) : null,
      compactions,
      isCurrent: false
    });
    lastKey = key;
  }

  const models = [...map.values()].map(entry => {
    const isCurrent = entry.key === lastKey;
    if (isCurrent && contextView?.compactedPending && contextView.usedTokens > 0) {
      const resolvedMax = contextView.maxTokens ?? entry.maxTokens;
      return {
        ...entry,
        isCurrent,
        usedTokens: contextView.usedTokens,
        maxTokens: resolvedMax,
        usedPercent: resolvedMax
          ? Number(((contextView.usedTokens / resolvedMax) * 100).toFixed(1))
          : entry.usedPercent
      };
    }
    return { ...entry, isCurrent };
  });

  const detectedCompactions = models.reduce((s, m) => s + m.compactions, 0);
  const compactions = Math.max(Array.isArray(checkpointSteps) ? checkpointSteps.length : 0, detectedCompactions);
  if (models.length === 1 && compactions > models[0].compactions) {
    models[0].compactions = compactions;
  }
  return { models, hasOrchestrator, compactions };
}

// --- Cache Observation & Telemetry -------------------------------------------

function resolveGenerationTimestamp(gen, stepTimes, fallbackMs) {
  if (!gen) return fallbackMs || null;
  if (Array.isArray(gen.stepIndices)) {
    for (let i = gen.stepIndices.length - 1; i >= 0; i--) {
      const t = stepTimes.get(gen.stepIndices[i]);
      if (t) return t;
    }
  }
  return fallbackMs || null;
}

function buildCacheObservation(generations, stepTimes, dbMtimeMs, now = Date.now()) {
  const valid = generations.filter(
    g => g && !g.error && (g.inputTokens || 0) + (g.cacheReadTokens || 0) > 0
  );
  const latest = valid.at(-1) || null;
  if (!latest) return null;

  const lastRequestAtMs = resolveGenerationTimestamp(latest, stepTimes, dbMtimeMs);
  const elapsedMs = lastRequestAtMs ? Math.max(0, now - lastRequestAtMs) : 0;

  let sessionInputTokens = 0;
  let sessionCacheReadTokens = 0;
  for (const g of valid) {
    sessionInputTokens += g.inputTokens || 0;
    sessionCacheReadTokens += g.cacheReadTokens || 0;
  }

  const lastInputTokens = latest.inputTokens || 0;
  const lastCacheReadTokens = latest.cacheReadTokens || 0;
  const lastDenom = lastInputTokens + lastCacheReadTokens;
  const sessionDenom = sessionInputTokens + sessionCacheReadTokens;

  const model = latest.modelName || '';
  const isClaude = /claude/i.test(model);
  const isGemini = /gemini/i.test(model);
  const family = isClaude ? 'claude' : isGemini ? 'gemini' : 'other';
  const defaultWindowSec = isClaude ? 300 : isGemini ? 3600 : 300;
  const ttlNote = isClaude
    ? 'Claude 标准 5 分钟缓存窗口（命中后滑动续期）'
    : isGemini
    ? 'Gemini 动态隐式缓存（无官方固定 TTL，60 分钟为本机实测参考窗口）'
    : '默认 5 分钟缓存参考窗口';

  return {
    model,
    shortModel: shortModelName(model),
    family,
    lastRequestAtMs,
    elapsedMs,
    defaultWindowSec,
    ttlNote,
    lastHitPercent: lastDenom > 0 ? Number(((lastCacheReadTokens / lastDenom) * 100).toFixed(1)) : 0,
    lastCacheReadTokens,
    lastInputTokens,
    sessionHitPercent:
      sessionDenom > 0 ? Number(((sessionCacheReadTokens / sessionDenom) * 100).toFixed(1)) : 0,
    sessionCacheReadTokens,
    sessionInputTokens,
    estimated: true
  };
}

function buildSessionTelemetry(generations, userStepCount) {
  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalOutputTokens = 0;
  const tpsList = [];
  const ttftList = [];

  for (const g of generations) {
    totalInputTokens += g.inputTokens || 0;
    totalCacheReadTokens += g.cacheReadTokens || 0;
    totalOutputTokens += g.outputTokens || 0;
    if (g.outputTokens > 0 && g.streamingMs > 0) {
      tpsList.push(Number((g.outputTokens / (g.streamingMs / 1000)).toFixed(1)));
    }
    if (Number.isFinite(g.ttftMs) && g.ttftMs > 0) {
      ttftList.push(Math.round(g.ttftMs));
    }
  }

  const avgTps =
    tpsList.length > 0
      ? Number((tpsList.reduce((s, v) => s + v, 0) / tpsList.length).toFixed(1))
      : null;
  const latestTps = tpsList.at(-1) ?? null;

  let medianTtftMs = null;
  if (ttftList.length > 0) {
    const sorted = [...ttftList].sort((a, b) => a - b);
    medianTtftMs = sorted[Math.floor(sorted.length / 2)];
  }

  return {
    generationCount: generations.length,
    turnCount: userStepCount || generations.length,
    totalInputTokens,
    totalCacheReadTokens,
    totalOutputTokens,
    latestTps,
    avgTps,
    latestTtftMs: ttftList.at(-1) ?? null,
    medianTtftMs
  };
}

export function readConversationTelemetry(conversationId = '', appDataDir = resolveAppDataDir()) {
  const conversations = listRecentConversations(12, appDataDir);
  const targetId =
    !conversationId || conversationId === 'auto'
      ? conversations[0]?.id || ''
      : conversationId;

  const targetMeta = conversations.find(c => c.id === targetId) || null;
  const dbData = targetId ? readConversationDb(appDataDir, targetId) : null;

  if (!dbData) {
    return {
      activeConversationId: targetId,
      activeConversationTitle: targetMeta?.title || '未检测到 Antigravity 会话',
      conversations,
      context: buildContextView([], null),
      models: [],
      hasOrchestrator: false,
      compactions: 0,
      cache: null,
      telemetry: buildSessionTelemetry([], 0)
    };
  }

  const context = buildContextView(dbData.generations, dbData.latestCheckpoint);
  const multiModel = buildModelContexts(dbData.generations, dbData.checkpointSteps, context);
  const cache = buildCacheObservation(dbData.generations, dbData.stepTimes, dbData.mtimeMs);
  const telemetry = buildSessionTelemetry(dbData.generations, dbData.userStepCount);

  return {
    activeConversationId: targetId,
    activeConversationTitle:
      targetMeta?.title || readConversationTitle(appDataDir, targetId, dbData.mtimeMs),
    conversations,
    context,
    models: multiModel.models,
    hasOrchestrator: multiModel.hasOrchestrator,
    compactions: multiModel.compactions,
    cache,
    telemetry
  };
}
