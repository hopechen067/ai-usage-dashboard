import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables
} from '@modelcontextprotocol/ext-apps';

const CAT_COLORS = {
  system: 'var(--cat-system)',
  skills: 'var(--cat-skills)',
  tools: 'var(--cat-tools)',
  mcp: 'var(--cat-mcp)',
  plugins: 'var(--cat-plugins)',
  rules: 'var(--cat-rules)',
  subagents: 'var(--cat-subagents)',
  messages: 'var(--cat-messages)',
  other: 'var(--cat-other)',
  free: 'var(--cat-free)'
};

const state = {
  data: null,
  selectedConvId: 'auto',
  range: 'today',
  ttlPreset: 'auto',
  expandedGroups: new Set(),
  hoveredKey: null,
  isPolling: false,
  isRefreshingQuota: false
};

const el = id => document.getElementById(id);

function fmtTokens(n) {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function fmtUsd(n) {
  if (!Number.isFinite(n) || n <= 0) return '$0.00';
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

function fmtMmSs(totalSec) {
  const s = Math.max(0, Math.floor(totalSec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  const pad = v => String(v).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(rem)}` : `${pad(m)}:${pad(rem)}`;
}

function fmtResetCountdown(isoStr) {
  if (!isoStr) return '重置时间未知';
  const target = Date.parse(isoStr);
  if (Number.isNaN(target)) return '重置时间未知';
  const diffSec = Math.max(0, Math.floor((target - Date.now()) / 1000));
  if (diffSec === 0) return '即将重置';
  const d = Math.floor(diffSec / 86400);
  const h = Math.floor((diffSec % 86400) / 3600);
  const m = Math.floor((diffSec % 3600) / 60);
  if (d > 0) return `${d}d ${h}h 后重置`;
  if (h > 0) return `${h}h ${m}m 后重置`;
  return `${Math.max(1, m)}m 后重置`;
}

function fmtClock(ms) {
  if (!ms) return '--:--:--';
  const d = new Date(ms);
  const p = v => String(v).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function pctToneClass(pct) {
  if (pct == null) return '';
  if (pct >= 85) return 'danger';
  if (pct >= 65) return 'warn';
  return 'ok';
}

function quotaFillClass(remPct) {
  if (remPct == null) return 'fill-muted';
  if (remPct <= 15) return 'fill-danger';
  if (remPct <= 35) return 'fill-warn';
  return 'fill-ok';
}

// --- Matrix Allocation (100 cells = 10x10) -----------------------------------

function buildMatrixCells(context) {
  const cats = context?.categories || [];
  const nonFree = cats.filter(c => c.key !== 'free' && c.tokens > 0);
  const totalCap =
    context?.maxTokens > 0
      ? context.maxTokens
      : Math.max(1, context?.usedTokens || 0);
  const usedRatio = Math.min(1, Math.max(0, (context?.usedTokens || 0) / totalCap));
  const usedCells = Math.min(100, Math.round(usedRatio * 100));

  const cells = [];
  if (usedCells > 0 && nonFree.length > 0) {
    const rawSum = nonFree.reduce((s, c) => s + c.tokens, 0) || 1;
    const exact = nonFree.map(c => (usedCells * c.tokens) / rawSum);
    const counts = exact.map(Math.floor);
    const rems = exact
      .map((val, idx) => ({ idx, rem: val - counts[idx] }))
      .sort((a, b) => b.rem - a.rem);
    let left = usedCells - counts.reduce((s, n) => s + n, 0);
    for (let i = 0; i < left; i++) {
      counts[rems[i % rems.length].idx]++;
    }
    nonFree.forEach((cat, idx) => {
      for (let k = 0; k < counts[idx]; k++) {
        cells.push(cat);
      }
    });
  }

  const freeCat = cats.find(c => c.key === 'free') || {
    key: 'free',
    colorKey: 'free',
    label: '剩余可用空间',
    tokens: context?.freeTokens ?? 0,
    percent: context?.freePercent ?? 100
  };
  while (cells.length < 100) {
    cells.push(freeCat);
  }
  return cells.slice(0, 100);
}

// --- Renderers ---------------------------------------------------------------

function renderTopBar(data) {
  const dot = el('live-dot');
  const ageMs = data?.updatedAt ? Date.now() - data.updatedAt : 0;
  dot.classList.toggle('stale', ageMs > 20_000);
  el('sync-time').textContent = fmtClock(data?.updatedAt);

  const select = el('conv-select');
  const convs = data?.conversations || [];
  const prevValue = state.selectedConvId;

  select.textContent = '';
  const autoOpt = document.createElement('option');
  autoOpt.value = 'auto';
  autoOpt.textContent = '自动追踪当前会话';
  select.appendChild(autoOpt);

  for (const c of convs) {
    const opt = document.createElement('option');
    opt.value = c.id;
    const t = new Date(c.updatedAtMs);
    const timeStr = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
    opt.textContent = `${c.title} (${timeStr})`;
    select.appendChild(opt);
  }
  select.value = convs.some(c => c.id === prevValue) ? prevValue : 'auto';

  const banner = el('active-session-bar');
  if (data?.activeConversationTitle) {
    banner.classList.remove('hidden');
    el('active-session-title').textContent = data.activeConversationTitle;
    const modePill = el('active-session-mode');
    modePill.textContent = state.selectedConvId === 'auto' ? '自动追踪' : '手动锁定';
  } else {
    banner.classList.add('hidden');
  }
}

function setHoverHighlight(catKey, catObj = null, mouseEvt = null) {
  state.hoveredKey = catKey;
  const cells = el('ctx-matrix').children;
  for (const cell of cells) {
    const k = cell.dataset.key;
    cell.classList.toggle('active', Boolean(catKey && k === catKey));
    cell.classList.toggle('dimmed', Boolean(catKey && k !== catKey));
  }
  for (const item of el('ctx-legend').children) {
    item.classList.toggle('highlighted', Boolean(catKey && item.dataset.key === catKey));
  }
  const readout = el('ctx-hover-readout');
  const tip = el('tooltip');
  if (catKey && catObj) {
    const pctStr = catObj.percent != null ? `${catObj.percent}%` : '-';
    const estMark = catObj.estimated ? ' (估算)' : '';
    const text = `${catObj.label} · ${fmtTokens(catObj.tokens)} tokens · ${pctStr}${estMark}`;
    readout.textContent = text;
    if (mouseEvt) {
      tip.textContent = text;
      tip.classList.remove('hidden');
      const x = Math.min(window.innerWidth - 220, Math.max(8, mouseEvt.clientX + 10));
      const y = Math.max(8, mouseEvt.clientY - 28);
      tip.style.left = `${x}px`;
      tip.style.top = `${y}px`;
    }
  } else {
    readout.textContent = '悬停格子查看分类详情 · 每格 ≈ 1% 窗口';
    tip.classList.add('hidden');
  }
}

function renderContext(data) {
  const ctx = data?.context || {};
  el('ctx-model-badge').textContent = ctx.shortModelName || '-';
  el('ctx-tokens').textContent = `${fmtTokens(ctx.usedTokens)} / ${
    ctx.maxTokens ? fmtTokens(ctx.maxTokens) : '-'
  }`;

  const pctEl = el('ctx-percent');
  pctEl.textContent = ctx.usedPercent != null ? `${ctx.usedPercent}%` : '-';
  pctEl.className = `ctx-pct mono-strong ${pctToneClass(ctx.usedPercent)}`;

  const notice = el('ctx-notice');
  if (ctx.compactedPending) {
    notice.className = 'notice-banner';
    notice.textContent = `已触发上下文压缩 · 压缩前 ${fmtTokens(ctx.preCompactUsedTokens)} (${
      ctx.preCompactPercent ?? '-'
    }%) → 估算 ${fmtTokens(ctx.usedTokens)}`;
  } else if (ctx.categoriesEstimated && ctx.usedTokens > 0) {
    notice.className = 'notice-banner info';
    notice.textContent = '当前轮次无细分快照，结构按最近一轮比例估算';
  } else {
    notice.className = 'notice-banner hidden';
    notice.textContent = '';
  }

  // Matrix
  const matrixEl = el('ctx-matrix');
  matrixEl.textContent = '';
  const cells = buildMatrixCells(ctx);
  for (const cat of cells) {
    const cell = document.createElement('div');
    cell.className = `matrix-cell${cat.key === 'free' ? ' is-free' : ''}`;
    cell.dataset.key = cat.key;
    if (cat.key !== 'free') {
      cell.style.background = CAT_COLORS[cat.colorKey] || CAT_COLORS.other;
    }
    cell.addEventListener('mouseenter', e => setHoverHighlight(cat.key, cat, e));
    cell.addEventListener('mousemove', e => setHoverHighlight(cat.key, cat, e));
    cell.addEventListener('mouseleave', () => setHoverHighlight(null));
    matrixEl.appendChild(cell);
  }

  // Legend
  const legendEl = el('ctx-legend');
  legendEl.textContent = '';
  const cats = ctx.categories || [];
  if (!cats.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-hint';
    empty.textContent = '当前会话尚无上下文明细';
    legendEl.appendChild(empty);
  } else {
    for (const cat of cats) {
      const hasChildren = Array.isArray(cat.children) && cat.children.length > 0;
      const expanded = state.expandedGroups.has(cat.key);
      const wrap = document.createElement('div');
      wrap.className = `legend-item${expanded ? ' expanded' : ''}`;
      wrap.dataset.key = cat.key;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `legend-row${hasChildren ? '' : ' static'}`;

      const swatch = document.createElement('span');
      swatch.className = 'swatch';
      swatch.style.background = CAT_COLORS[cat.colorKey] || CAT_COLORS.other;

      const name = document.createElement('span');
      name.className = 'legend-name';
      name.textContent = cat.label;

      const tok = document.createElement('span');
      tok.className = 'legend-tok mono';
      tok.textContent = fmtTokens(cat.tokens);

      const pct = document.createElement('span');
      pct.className = 'legend-pct mono';
      pct.textContent = cat.percent != null ? `${cat.percent}%` : '-';

      btn.append(swatch, name, tok, pct);
      if (hasChildren) {
        const chev = document.createElement('span');
        chev.className = 'chevron';
        chev.textContent = '▸';
        btn.appendChild(chev);
        btn.addEventListener('click', () => {
          if (state.expandedGroups.has(cat.key)) state.expandedGroups.delete(cat.key);
          else state.expandedGroups.add(cat.key);
          wrap.classList.toggle('expanded', state.expandedGroups.has(cat.key));
          const childBox = wrap.querySelector('.legend-children');
          if (childBox) childBox.classList.toggle('hidden', !state.expandedGroups.has(cat.key));
        });
      }
      wrap.addEventListener('mouseenter', () => setHoverHighlight(cat.key, cat));
      wrap.addEventListener('mouseleave', () => setHoverHighlight(null));
      wrap.appendChild(btn);

      if (hasChildren) {
        const childrenEl = document.createElement('div');
        childrenEl.className = `legend-children${expanded ? '' : ' hidden'}`;
        for (const ch of cat.children) {
          const row = document.createElement('div');
          row.className = 'child-row';
          const cn = document.createElement('span');
          cn.className = 'child-name';
          cn.textContent = ch.label;
          const ct = document.createElement('span');
          ct.className = 'mono';
          ct.textContent = fmtTokens(ch.tokens);
          row.append(cn, ct);
          childrenEl.appendChild(row);
        }
        wrap.appendChild(childrenEl);
      }

      legendEl.appendChild(wrap);
    }
  }

  // Orchestrator dual-model bars
  const models = data?.models || [];
  const orchSec = el('orch-section');
  if (models.length > 1 || data?.hasOrchestrator) {
    orchSec.classList.remove('hidden');
    const compPill = el('orch-compactions');
    if (data?.compactions > 0) {
      compPill.classList.remove('hidden');
      compPill.textContent = `压缩 ${data.compactions} 次`;
    } else {
      compPill.classList.add('hidden');
    }
    const barsEl = el('orch-bars');
    barsEl.textContent = '';
    for (const m of models) {
      const block = document.createElement('div');
      block.className = 'bar-block';

      const meta = document.createElement('div');
      meta.className = 'bar-meta';
      const left = document.createElement('span');
      left.className = 'bar-label';
      left.textContent = m.roleLabel ? `${m.roleLabel} · ${m.shortName}` : m.shortName;
      if (m.isCurrent) {
        const tag = document.createElement('span');
        tag.className = 'pill pill-accent';
        tag.textContent = '当前';
        left.appendChild(tag);
      }
      const right = document.createElement('span');
      right.className = 'mono';
      right.textContent = `${fmtTokens(m.usedTokens)}${
        m.maxTokens ? ` / ${fmtTokens(m.maxTokens)}` : ''
      } (${m.usedPercent ?? '-'}%)`;
      meta.append(left, right);

      const track = document.createElement('div');
      track.className = 'progress-track';
      const fill = document.createElement('div');
      const tone = pctToneClass(m.usedPercent);
      fill.className = `progress-fill ${tone ? `fill-${tone}` : 'fill-accent'}`;
      fill.style.width = `${Math.min(100, Math.max(0, m.usedPercent || 0))}%`;
      track.appendChild(fill);

      block.append(meta, track);
      barsEl.appendChild(block);
    }
  } else {
    orchSec.classList.add('hidden');
  }
}

function renderCacheTick() {
  const cache = state.data?.cache;
  const tel = state.data?.telemetry;

  el('stat-last-hit').textContent = cache ? `${cache.lastHitPercent}%` : '-';
  el('stat-sess-hit').textContent = cache ? `${cache.sessionHitPercent}%` : '-';
  el('stat-tps').textContent = tel?.latestTps != null ? `${tel.latestTps}/s` : '-';
  el('stat-ttft').textContent =
    tel?.latestTtftMs != null ? `${(tel.latestTtftMs / 1000).toFixed(1)}s` : '-';

  const statusPill = el('cache-status-pill');
  const countdownEl = el('cache-countdown');
  const silenceEl = el('cache-silence');
  const winTag = el('cache-window-tag');
  const barEl = el('cache-progress-bar');
  const noteEl = el('cache-ttl-note');

  if (!cache || !cache.lastRequestAtMs) {
    statusPill.className = 'pill pill-muted';
    statusPill.textContent = '无记录';
    countdownEl.textContent = '--:--';
    silenceEl.textContent = '已静默 --:--';
    winTag.textContent = '参考窗口 -';
    barEl.style.width = '0%';
    barEl.className = 'progress-fill fill-muted';
    noteEl.textContent = '当前会话尚无带缓存统计的请求';
    return;
  }

  const windowSec =
    state.ttlPreset === 'auto' ? cache.defaultWindowSec : Number(state.ttlPreset);
  const elapsedSec = Math.max(0, Math.floor((Date.now() - cache.lastRequestAtMs) / 1000));
  const remainSec = Math.max(0, windowSec - elapsedSec);
  const remainPct = Math.min(100, Math.max(0, (remainSec / windowSec) * 100));

  silenceEl.textContent = `已静默 ${fmtMmSs(elapsedSec)}`;
  winTag.textContent = `${cache.shortModel || ''} · ${Math.round(windowSec / 60)}m 窗口`;

  if (remainSec === 0) {
    statusPill.className = 'pill pill-muted';
    statusPill.textContent = '可能已过期';
    countdownEl.textContent = '00:00';
    barEl.className = 'progress-fill fill-muted';
  } else if (remainSec < 60) {
    statusPill.className = 'pill pill-warn';
    statusPill.textContent = '即将过期';
    countdownEl.textContent = fmtMmSs(remainSec);
    barEl.className = 'progress-fill fill-warn';
  } else {
    statusPill.className = 'pill pill-ok';
    statusPill.textContent = '缓存活跃';
    countdownEl.textContent = fmtMmSs(remainSec);
    barEl.className = 'progress-fill fill-ok';
  }
  barEl.style.width = `${remainPct.toFixed(1)}%`;

  noteEl.textContent =
    state.ttlPreset === 'auto'
      ? cache.ttlNote
      : `手动参考窗口 ${Math.round(windowSec / 60)} 分钟（服务端隐式缓存实际过期由平台动态调度）`;
}

function makeQuotaRow(label, bucket) {
  const row = document.createElement('div');
  row.className = 'bar-block';

  const meta = document.createElement('div');
  meta.className = 'bar-meta';

  const left = document.createElement('span');
  left.className = 'bar-label';
  left.textContent = label;

  const right = document.createElement('span');
  right.className = 'mono';
  if (bucket && bucket.remainingPercentage != null) {
    const resetSpan = document.createElement('span');
    resetSpan.className = 'quota-reset';
    resetSpan.textContent = ` · ${fmtResetCountdown(bucket.resetsAt)}`;
    right.textContent = `剩余 ${bucket.remainingPercentage}%`;
    right.appendChild(resetSpan);
  } else {
    right.textContent = '暂无数据';
  }
  meta.append(left, right);

  const track = document.createElement('div');
  track.className = 'progress-track';
  const fill = document.createElement('div');
  const rem = bucket?.remainingPercentage;
  fill.className = `progress-fill ${quotaFillClass(rem)}`;
  fill.style.width = `${Math.min(100, Math.max(0, rem ?? 0))}%`;
  track.appendChild(fill);

  row.append(meta, track);
  return row;
}

function renderQuota() {
  const q = state.data?.quota;
  const tierPill = el('quota-tier-pill');
  if (q?.userTierName) {
    tierPill.classList.remove('hidden');
    tierPill.textContent = q.userTierName;
  } else {
    tierPill.classList.add('hidden');
  }

  const body = el('quota-body');
  body.textContent = '';

  if (!q || !q.available) {
    const empty = document.createElement('div');
    empty.className = 'empty-hint';
    empty.textContent = '暂未检测到本地 Antigravity language_server 配额，请确认客户端运行中后点击刷新。';
    body.appendChild(empty);
    return;
  }

  const gemGroup = document.createElement('div');
  gemGroup.className = 'quota-group';
  const gemTitle = document.createElement('div');
  gemTitle.className = 'quota-group-title';
  gemTitle.textContent = 'Gemini 模型池';
  gemGroup.append(gemTitle, makeQuotaRow('5 小时窗口', q.gemini5h), makeQuotaRow('7 天周期', q.geminiWeekly));

  const tpGroup = document.createElement('div');
  tpGroup.className = 'quota-group';
  const tpTitle = document.createElement('div');
  tpTitle.className = 'quota-group-title';
  tpTitle.textContent = '第三方池（Claude / GPT）';
  tpGroup.append(tpTitle, makeQuotaRow('5 小时窗口', q.thirdParty5h), makeQuotaRow('7 天周期', q.thirdPartyWeekly));

  body.append(gemGroup, tpGroup);
}

function renderUsage(data) {
  const u = data?.usage || {};
  el('usage-total-tok').textContent = fmtTokens(u.totalTokens || 0);
  el('usage-cost').textContent = fmtUsd(u.totalCostUsd || 0);
  el('usage-saved').textContent = fmtUsd(u.cacheSavedUsd || 0);
  el('usage-turns').textContent = `${u.turns || 0} / ${u.sessions || 0}`;

  const list = el('usage-models');
  list.textContent = '';
  const models = u.topModels || [];
  if (!models.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-hint';
    empty.textContent = '该周期内暂无 Antigravity 用量记录';
    list.appendChild(empty);
    return;
  }

  for (const m of models) {
    const block = document.createElement('div');
    block.className = 'bar-block';

    const meta = document.createElement('div');
    meta.className = 'bar-meta';
    const left = document.createElement('span');
    left.className = 'bar-label';
    left.textContent = m.label;
    const right = document.createElement('span');
    right.className = 'mono bar-sub';
    right.textContent = `${fmtTokens(m.tokens)} · ${fmtUsd(m.costUsd)} (${m.sharePct}%)`;
    meta.append(left, right);

    const track = document.createElement('div');
    track.className = 'progress-track';
    const fill = document.createElement('div');
    fill.className = 'progress-fill fill-accent';
    fill.style.width = `${Math.min(100, Math.max(2, m.sharePct || 0))}%`;
    track.appendChild(fill);

    block.append(meta, track);
    list.appendChild(block);
  }
}

function renderAll(data) {
  if (!data) return;
  state.data = data;
  renderTopBar(data);
  renderContext(data);
  renderCacheTick();
  renderQuota();
  renderUsage(data);
}

// --- MCP App Bridge & Lifecycle ----------------------------------------------

const app = new App({ name: 'AGY Context & Usage', version: '1.0.0' }, {});

function applyHostCtx(ctx) {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
}

app.ontoolinput = () => {};
app.ontoolresult = result => {
  if (result?.structuredContent) {
    renderAll(result.structuredContent);
  }
};
app.onhostcontextchanged = ctx => applyHostCtx(ctx);

async function fetchStatus({ forceQuota = false } = {}) {
  if (state.isPolling) return;
  state.isPolling = true;
  el('refresh-btn').classList.add('spinning');
  try {
    const res = await app.callServerTool({
      name: 'get_live_status',
      arguments: {
        conversationId: state.selectedConvId,
        range: state.range,
        forceQuota
      }
    });
    if (res?.structuredContent) {
      renderAll(res.structuredContent);
    }
  } catch {
    el('live-dot').classList.add('stale');
  } finally {
    state.isPolling = false;
    el('refresh-btn').classList.remove('spinning');
  }
}

async function refreshQuotaNow() {
  if (state.isRefreshingQuota) return;
  state.isRefreshingQuota = true;
  const btn = el('refresh-quota-btn');
  btn.textContent = '刷新中...';
  try {
    const res = await app.callServerTool({ name: 'refresh_quota', arguments: {} });
    if (res?.structuredContent?.quota && state.data) {
      state.data.quota = res.structuredContent.quota;
      state.data.updatedAt = res.structuredContent.updatedAt || Date.now();
      renderQuota();
      renderTopBar(state.data);
    }
  } catch {
    // Ignore transient RPC error; next poll recovers
  } finally {
    state.isRefreshingQuota = false;
    btn.textContent = '刷新额度';
  }
}

// UI event bindings
el('conv-select').addEventListener('change', e => {
  state.selectedConvId = e.target.value || 'auto';
  fetchStatus();
});

el('refresh-btn').addEventListener('click', () => fetchStatus({ forceQuota: true }));
el('refresh-quota-btn').addEventListener('click', () => refreshQuotaNow());

el('ttl-presets').addEventListener('click', e => {
  const btn = e.target.closest('button[data-ttl]');
  if (!btn) return;
  state.ttlPreset = btn.dataset.ttl;
  for (const b of el('ttl-presets').querySelectorAll('button')) {
    b.classList.toggle('active', b === btn);
  }
  renderCacheTick();
});

el('range-presets').addEventListener('click', e => {
  const btn = e.target.closest('button[data-range]');
  if (!btn) return;
  state.range = btn.dataset.range;
  for (const b of el('range-presets').querySelectorAll('button')) {
    b.classList.toggle('active', b === btn);
  }
  fetchStatus();
});

// Connect & start timers
async function boot() {
  try {
    await app.connect();
    applyHostCtx(app.getHostContext());
    if (!state.data) {
      await fetchStatus();
    }
  } catch (err) {
    el('live-dot').classList.add('stale');
    el('cache-ttl-note').textContent = `连接宿主失败: ${err?.message || err}`;
  }

  setInterval(() => {
    if (!state.data) return;
    renderCacheTick();
    renderQuota();
  }, 1000);

  setInterval(() => {
    if (document.visibilityState === 'hidden') return;
    fetchStatus();
  }, 5000);
}

boot();
