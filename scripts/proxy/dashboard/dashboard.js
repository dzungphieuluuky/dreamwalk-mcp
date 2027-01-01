import {
  DEFAULT_THRESHOLDS,
  buildChartSeries,
  buildUpstreamTicks,
  computeToolShares,
  dedupeActivityText,
  evaluateProblems,
  formatActivityDuration,
  formatChartTooltipData,
  formatDeliverySaved,
  formatDelta,
  formatHonestMs,
  formatHonestPercent,
  formatKpiTooltip,
  formatTruncatedCompact,
  selectWindow,
} from './dashboard-model.mjs';

const TOKEN_STORAGE_KEY = 'dreamwalk.dashboard.token';
const THEME_STORAGE_KEY = 'dreamwalk.dashboard.theme';
const SVG_NS = 'http://www.w3.org/2000/svg';
const MAX_UI_EVENTS = 200;
const RECONNECT_MIN_MS = 800;
const RECONNECT_MAX_MS = 8000;
const TARGET_ERROR_RATE = 0.01;
const TARGET_LATENCY_MS = 500;
const TARGET_TTFT_MS = 1500;
const SLOW_EVENT_MS = 2000;

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

const state = {
  snapshot: null,
  events: [],
  paused: false,
  range: 'session',
  chartTab: 'requests',
  filter: 'all',
  toolFilter: '',
  search: '',
  sortKey: 'calls',
  sortDir: 'descending',
  abortController: null,
  reconnectTimer: null,
  reconnectDelay: RECONNECT_MIN_MS,
  needsAuth: false,
  connected: false,
  lastTickAt: 0,
  chartSeries: null,
  chartRenderCtx: null,
  chartScrubIndex: -1,
  chartViewWidth: 440,
  chartLastSize: { width: 0, height: 0 },
  expandedEventKey: null,
  highlightedInFlight: null,
  lastLoadingMessage: '',
};

const el = id => document.getElementById(id);

function prefersReducedMotion() {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
}

function scrollBehavior() {
  return prefersReducedMotion() ? 'auto' : 'smooth';
}

function readStorage(store, key) {
  try {
    return store.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(store, key, value) {
  try {
    if (value === null) store.removeItem(key);
    else store.setItem(key, value);
  } catch {
    // Ignore storage quota / privacy mode failures.
  }
}

function getToken() {
  return readStorage(window.sessionStorage, TOKEN_STORAGE_KEY) || '';
}

function setToken(token) {
  writeStorage(window.sessionStorage, TOKEN_STORAGE_KEY, token || null);
}

function buildAuthHeaders(extra = {}) {
  const token = getToken();
  return token ? { ...extra, Authorization: `Bearer ${token}` } : { ...extra };
}

function formatNumber(value) {
  if (!Number.isFinite(value)) return '0';
  return Math.round(value).toLocaleString();
}

function formatTime(ts) {
  const d = new Date(Number.isFinite(ts) ? ts : Date.now());
  return d.toTimeString().slice(0, 8);
}

function formatUptime(startedAt, nowTs) {
  if (!Number.isFinite(startedAt)) return '0s';
  const ref = Number.isFinite(nowTs) ? nowTs : Date.now();
  const secs = Math.max(0, Math.floor((ref - startedAt) / 1000));
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function setLiveStatus(mode, label, titleText = '') {
  const pill = el('live-status');
  const text = el('live-status-text');
  if (pill) {
    pill.dataset.state = mode;
    if (titleText) pill.title = titleText;
    else pill.removeAttribute('title');
  }
  if (text) text.textContent = label;
}

function lastUpdateTitle() {
  return state.lastTickAt ? `Last update: ${formatTime(state.lastTickAt)}` : '';
}

function clearLoadingState() {
  const main = el('main-content');
  if (main) {
    main.removeAttribute('data-loading');
    main.removeAttribute('aria-busy');
  }
  const loadingStatus = el('loading-status');
  if (loadingStatus) loadingStatus.textContent = '';
}

function showErrorBanner(message) {
  const banner = el('error-banner');
  const text = el('error-banner-text');
  if (text) text.textContent = message;
  if (banner) banner.hidden = false;
  const retryBtn = el('btn-retry');
  if (retryBtn) retryBtn.hidden = false;
}

function hideErrorBanner() {
  const banner = el('error-banner');
  const text = el('error-banner-text');
  if (banner) banner.hidden = true;
  if (text) text.textContent = '';
  const retryBtn = el('btn-retry');
  if (retryBtn) retryBtn.hidden = true;
}

function setRetryVisible(visible) {
  const retryBtn = el('btn-retry');
  if (retryBtn) retryBtn.hidden = !visible;
}

function clearChildren(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function createEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v));
  }
  return node;
}

function createBadge(text, variant) {
  const badge = createEl('span', `badge ${variant}`);
  badge.appendChild(createEl('span', 'badge-dot'));
  badge.appendChild(document.createTextNode(text));
  return badge;
}

function isErrorEvent(ev) {
  if (!ev) return false;
  if (ev.kind === 'http_error') return true;
  return ev.status === 'tool_error' || ev.status === 'rpc_error' || (typeof ev.status === 'number' && ev.status >= 400);
}

function renderTargetBar(container, ratio, targetRatio, toneClass) {
  clearChildren(container);
  const clamped = Number.isFinite(ratio) ? Math.max(0, Math.min(1, ratio)) : 0;
  const target = Number.isFinite(targetRatio) ? Math.max(0, Math.min(1, targetRatio)) : 0;
  const svg = svgEl('svg', { viewBox: '0 0 100 4', preserveAspectRatio: 'none' });
  svg.appendChild(svgEl('rect', { x: 0, y: 0.5, width: 100, height: 3, rx: 0, fill: 'var(--ma-border)' }));
  if (clamped > 0) {
    svg.appendChild(
      svgEl('rect', {
        x: 0,
        y: 0.5,
        width: (clamped * 100).toFixed(1),
        height: 3,
        rx: 0,
        fill: toneClass,
      }),
    );
  }
  if (target > 0) {
    const tx = (target * 100).toFixed(1);
    svg.appendChild(
      svgEl('line', {
        x1: tx,
        x2: tx,
        y1: 0,
        y2: 4,
        stroke: 'var(--ma-foreground)',
        'stroke-width': 1,
        opacity: 0.55,
      }),
    );
  }
  container.appendChild(svg);
}

function renderSavedBar(container, savedTokens, totalTokens) {
  clearChildren(container);
  const denom = Math.max(0, totalTokens) + Math.max(0, savedTokens);
  const ratio = denom > 0 ? Math.min(1, Math.max(0, savedTokens) / denom) : 0;
  const svg = svgEl('svg', { viewBox: '0 0 100 4', preserveAspectRatio: 'none' });
  svg.appendChild(svgEl('rect', { x: 0, y: 0.5, width: 100, height: 3, rx: 0, fill: 'var(--ma-border)' }));
  if (savedTokens > 0 && ratio > 0) {
    svg.appendChild(
      svgEl('rect', {
        x: 0,
        y: 0.5,
        width: Math.max(2, ratio * 100).toFixed(1),
        height: 3,
        rx: 0,
        fill: 'var(--ma-success-solid)',
      }),
    );
  }
  container.appendChild(svg);
}

function updateFilterChips() {
  for (const btn of document.querySelectorAll('.chip-btn[data-filter]')) {
    const active = btn.dataset.filter === state.filter;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  }
  const errCard = el('card-error-rate');
  const ttftCard = el('card-ttft');
  errCard.setAttribute('aria-pressed', String(state.filter === 'errors'));
  ttftCard.setAttribute('aria-pressed', String(state.filter === 'llm'));

  const toolChip = el('active-tool-chip');
  if (toolChip) {
    if (state.toolFilter) {
      toolChip.hidden = false;
      toolChip.textContent = `${state.toolFilter} ×`;
      toolChip.setAttribute('aria-label', `Clear filter ${state.toolFilter}`);
    } else {
      toolChip.hidden = true;
      toolChip.textContent = '';
    }
  }
}

function applyFilterState({ filter, toolFilter }) {
  if (filter !== undefined) state.filter = filter;
  if (toolFilter !== undefined) state.toolFilter = toolFilter;
  updateFilterChips();
  if (state.snapshot) renderToolsTable(state.snapshot.tools);
  renderActivity();
}

function showActivity(filter, toolFilter = '') {
  applyFilterState({ filter, toolFilter });
  const controls = document.querySelector('.activity-controls');
  controls.closest('.panel').scrollIntoView({ behavior: scrollBehavior(), block: 'nearest' });
  controls.querySelector('[aria-pressed="true"]').focus({ preventScroll: true });
}

function renderAttentionStrip(snap) {
  const strip = el('attention-strip');
  if (!strip) return;
  const problems = evaluateProblems(snap);
  clearChildren(strip);
  if (!problems.length) {
    strip.hidden = true;
    return;
  }
  strip.hidden = false;

  for (const problem of problems) {
    const chip = createEl('span', 'attention-chip');
    chip.dataset.severity = problem.severity;
    chip.appendChild(createEl('span', 'attention-dot'));
    chip.appendChild(createEl('span', 'attention-text', problem.title));

    if (problem.action?.label) {
      const actionBtn = createEl('button', 'attention-action', problem.action.label);
      actionBtn.type = 'button';
      actionBtn.addEventListener('click', () => {
        const act = problem.action;
        if (act.filterType === 'errors' || act.filterType === 'llm') {
          showActivity(act.filterType);
        } else if (act.filterType === 'tool' && act.filterValue) {
          showActivity('all', act.filterValue);
        } else if (act.target === 'upstreams') {
          el('upstreams-section')?.scrollIntoView({ behavior: scrollBehavior(), block: 'nearest' });
        } else if (act.target === 'inFlight' && act.subject) {
          focusInFlight(act.subject);
        }
      });
      chip.appendChild(actionBtn);
    }
    strip.appendChild(chip);
  }
}

function clearInFlightHighlight() {
  state.highlightedInFlight = null;
  const strip = el('inflight-strip');
  if (!strip) return;
  delete strip.dataset.highlighted;
  for (const item of strip.querySelectorAll('[data-highlighted]')) {
    delete item.dataset.highlighted;
  }
}

function focusInFlight(subject) {
  state.highlightedInFlight = subject || '__all__';
  if (state.snapshot) renderInFlightStrip(state.snapshot);
  const strip = el('inflight-strip');
  if (!strip || strip.hidden) return;
  strip.scrollIntoView({ behavior: scrollBehavior(), block: 'nearest' });
  strip.focus({ preventScroll: true });
}

function renderInFlightStrip(snap) {
  const strip = el('inflight-strip');
  if (!strip) return;
  const items = Array.isArray(snap?.inFlight) ? snap.inFlight : [];
  clearChildren(strip);
  if (!items.length) {
    state.highlightedInFlight = null;
    delete strip.dataset.highlighted;
    strip.hidden = true;
    return;
  }
  strip.hidden = false;
  const refNow = Number.isFinite(snap?.now) ? snap.now : Date.now();
  const stalledThreshold = DEFAULT_THRESHOLDS.stalledInFlightMs;

  if (state.highlightedInFlight) strip.dataset.highlighted = 'true';
  else delete strip.dataset.highlighted;

  strip.appendChild(createEl('span', 'inflight-label', 'In-flight'));

  for (const item of items) {
    const ageMs = Math.max(0, refNow - (item.startedAt ?? refNow));
    const stalled = ageMs >= stalledThreshold;
    const chip = createEl('span', 'inflight-item');
    chip.dataset.testid = 'inflight-item';
    chip.dataset.name = item.name || item.method || 'call';
    if (stalled) chip.dataset.stalled = 'true';
    if (
      state.highlightedInFlight === '__all__' ||
      (state.highlightedInFlight && state.highlightedInFlight === item.name)
    ) {
      chip.dataset.highlighted = 'true';
    }

    chip.appendChild(createEl('span', 'inflight-name', item.name || item.method || 'call'));
    if (stalled) chip.appendChild(createBadge('stalled', 'badge-warn'));
    chip.appendChild(createEl('span', 'inflight-age tabular', formatHonestMs(ageMs, 1)));
    const source = item.adapter || item.site;
    if (source) chip.appendChild(createEl('span', 'inflight-meta', source));
    strip.appendChild(chip);
  }
}

function renderKpis(snap, windowed) {
  const totals = snap.totals || {};
  const current = windowed.current;
  const previous = windowed.previous;
  const isSession = windowed.window === 'session';
  const inFlightCount = Array.isArray(snap.inFlight) ? snap.inFlight.length : 0;

  // Requests
  el('kpi-requests').textContent = formatNumber(current.requests ?? 0);
  const reqSub = isSession
    ? `${formatNumber(totals.toolCalls ?? 0)} tool · ${inFlightCount} in-flight`
    : `${windowed.window} · ${inFlightCount} in-flight`;
  el('kpi-requests-meta').textContent = reqSub;

  const deltaEl = el('kpi-requests-delta');
  if (!isSession && previous) {
    const delta = formatDelta(current.requests, previous.requests, { neutral: true });
    deltaEl.textContent = delta.text;
    deltaEl.dataset.tone = delta.tone;
    deltaEl.hidden = delta.text === '—';
  } else {
    deltaEl.hidden = true;
  }

  // Error rate (session headline uses toolCalls denominator so pings never dilute it)
  const toolCallsCount = totals.toolCalls ?? 0;
  const toolErrCount = (totals.toolErrors ?? 0) + (totals.toolRpcErrors ?? 0);
  const useToolDenom = isSession && toolCallsCount > 0;
  const errInfo = useToolDenom
    ? formatHonestPercent(toolErrCount, toolCallsCount)
    : formatHonestPercent(current.errors ?? 0, current.requests ?? 0);
  const errRateEl = el('kpi-error-rate');
  errRateEl.textContent = errInfo.text;
  errRateEl.dataset.tone = errInfo.tone;
  const policyBlocks = totals.policyBlocks ?? 0;
  const blockText = policyBlocks > 0 ? ` · ${formatNumber(policyBlocks)} blk` : '';
  const reqPctText = useToolDenom
    ? ` (${formatHonestPercent(current.errors ?? 0, current.requests ?? 0).text} req)`
    : '';
  el('kpi-error-meta').textContent = isSession
    ? `${formatNumber(totals.toolErrors ?? 0)} tool · ${formatNumber(totals.rpcErrors ?? 0)} rpc · ${formatNumber(totals.httpErrors ?? 0)} http${blockText}${reqPctText}`
    : `${formatNumber(current.errors ?? 0)}/${formatNumber(current.requests ?? 0)} failed`;
  const errRatio = errInfo.rate !== null ? Math.min(1, errInfo.rate / 0.1) : 0;
  const errFill =
    errInfo.tone === 'error'
      ? 'var(--ma-error-solid)'
      : errInfo.tone === 'warn'
        ? 'var(--ma-warning-solid)'
        : 'var(--chart-bar)';
  renderTargetBar(el('bar-error-target'), errRatio, TARGET_ERROR_RATE / 0.1, errFill);

  // Execution time (headline = p95)
  const lat = snap.latency || {};
  const latCount = lat.count ?? 0;
  el('kpi-latency').textContent = formatHonestMs(lat.p95Ms, latCount);
  el('kpi-latency-meta').textContent =
    `p50 ${formatHonestMs(lat.p50Ms, latCount)} · avg ${formatHonestMs(lat.avgMs, latCount)}`;
  const latScale = Math.max(TARGET_LATENCY_MS * 2, lat.p95Ms ?? 0);
  const latTone = (lat.p95Ms ?? 0) >= 2000 ? 'var(--ma-warning-solid)' : 'var(--chart-bar)';
  renderTargetBar(
    el('bar-latency-target'),
    latCount > 0 ? (lat.p95Ms ?? 0) / latScale : 0,
    TARGET_LATENCY_MS / latScale,
    latTone,
  );

  // TTFT
  const ttft = snap.ttft || {};
  const ttftVal = ttft.latestMs || ttft.avgMs || 0;
  const ttftCount = ttft.count ?? 0;
  if (ttftCount > 0) {
    el('kpi-ttft').textContent = formatHonestMs(ttftVal, ttftCount);
    const ctxText =
      (ttft.latestContextTokens ?? 0) > 0 ? ` · ${formatTruncatedCompact(ttft.latestContextTokens)} ctx` : '';
    el('kpi-ttft-meta').textContent =
      `p50 ${formatHonestMs(ttft.p50Ms, ttftCount)} · ${Math.round(ttft.latestTokensPerSec ?? 0)} tok/s${ctxText}`;
  } else {
    el('kpi-ttft').textContent = '—';
    el('kpi-ttft-meta').textContent = 'No LLM turns';
  }
  const ttftScale = Math.max(TARGET_TTFT_MS * 2, ttftVal);
  const ttftTone = ttftVal >= TARGET_TTFT_MS ? 'var(--ma-warning-solid)' : 'var(--chart-bar)';
  renderTargetBar(el('bar-ttft-target'), ttftCount > 0 ? ttftVal / ttftScale : 0, TARGET_TTFT_MS / ttftScale, ttftTone);

  // Tokens
  const llmOut = current.llmOutputTokensEst ?? 0;
  const delCount = current.deliveryCount ?? 0;
  const delTokens = current.deliveredTokensEst ?? 0;
  const totalTokens =
    current.totalTokensEst ??
    (delCount > 0 ? delTokens : Math.max(0, (current.outputTokensEst ?? 0) - (current.tokensSavedEst ?? 0))) + llmOut;
  const savedTokens = current.tokensSavedEst ?? 0;
  el('kpi-tokens').textContent = totalTokens > 0 ? `~${formatTruncatedCompact(totalTokens)}` : '0';
  const llmPart = llmOut > 0 ? ` · llm ${formatTruncatedCompact(llmOut)}` : '';
  el('kpi-tokens-meta').textContent =
    delCount > 0
      ? `del ${formatTruncatedCompact(delTokens)}${llmPart} · ${formatTruncatedCompact(savedTokens)} saved`
      : `in ${formatTruncatedCompact(current.inputTokensEst ?? 0)} · out ${formatTruncatedCompact(current.outputTokensEst ?? 0)}${llmPart} · ${formatTruncatedCompact(savedTokens)} saved`;
  renderSavedBar(el('bar-tokens-saved'), savedTokens, totalTokens);

  // Exact raw breakdown tooltips
  el('card-requests')?.setAttribute('title', formatKpiTooltip('requests', snap, windowed));
  el('card-error-rate')?.setAttribute('title', formatKpiTooltip('errorRate', snap, windowed));
  el('card-latency')?.setAttribute('title', formatKpiTooltip('latency', snap, windowed));
  el('card-ttft')?.setAttribute('title', formatKpiTooltip('ttft', snap, windowed));
  el('card-tokens')?.setAttribute('title', formatKpiTooltip('tokens', snap, windowed));
}

function updateChartTabs() {
  for (const btn of document.querySelectorAll('.tab-btn[data-chart-tab]')) {
    const active = btn.dataset.chartTab === state.chartTab;
    btn.setAttribute('aria-selected', String(active));
    btn.tabIndex = active ? 0 : -1;
  }
  const panel = el('chart-tabpanel');
  if (panel) panel.setAttribute('aria-labelledby', `tab-${state.chartTab}`);
}

function hideTooltip() {
  state.chartScrubIndex = -1;
  const tip = el('chart-tooltip');
  if (tip) tip.hidden = true;
  const line = document.getElementById('chart-crosshair');
  if (line) line.setAttribute('visibility', 'hidden');
  const scrubStatus = el('chart-scrub-status');
  if (scrubStatus) scrubStatus.textContent = '';
}

function showTooltip(series, index, svgX, boxWidth, announce = false) {
  const tip = el('chart-tooltip');
  if (!tip || !series.points.length) return;
  const safeIdx = Math.max(0, Math.min(series.points.length - 1, index));
  state.chartScrubIndex = safeIdx;
  const tipData = formatChartTooltipData(series, safeIdx);

  clearChildren(tip);
  tip.appendChild(createEl('div', 'chart-tooltip-title', tipData.timeLabel));
  const headline = createEl('div', 'chart-tooltip-headline', tipData.headline);
  headline.dataset.testid = 'chart-tooltip-headline';
  tip.appendChild(headline);

  for (const rowData of tipData.rows) {
    const row = createEl('div', 'chart-tooltip-row');
    row.appendChild(createEl('span', '', rowData.label));
    row.appendChild(createEl('strong', '', rowData.value));
    tip.appendChild(row);
  }

  tip.hidden = false;
  const crosshair = document.getElementById('chart-crosshair');
  if (crosshair) {
    crosshair.setAttribute('x1', svgX.toFixed(1));
    crosshair.setAttribute('x2', svgX.toFixed(1));
    crosshair.setAttribute('visibility', 'visible');
  }

  if (announce) {
    const scrubStatus = el('chart-scrub-status');
    if (scrubStatus) {
      const details = tipData.rows.map(r => `${r.label} ${r.value}`).join(', ');
      scrubStatus.textContent = details
        ? `${tipData.timeLabel}: ${tipData.headline}, ${details}`
        : `${tipData.timeLabel}: ${tipData.headline}`;
    }
  }

  const tipWidth = tip.offsetWidth || 150;
  const pct = svgX / (state.chartViewWidth || 440);
  const desired = pct * boxWidth + 10;
  const left = desired + tipWidth > boxWidth - 8 ? Math.max(8, pct * boxWidth - tipWidth - 10) : Math.max(8, desired);
  tip.style.left = `${Math.round(left)}px`;
}

function renderLegend(series) {
  const legend = el('chart-legend');
  if (!legend) return;
  clearChildren(legend);
  const items = [];
  if (series.tab === 'requests') {
    items.push(['swatch-bar', 'Req / bucket']);
    if (series.hasErrors) items.push(['swatch-error', 'Errors']);
  } else if (series.tab === 'latency') {
    items.push(['swatch-info', 'Tool avg']);
    items.push(['swatch-warning', 'TTFT / 500 ms target']);
  } else {
    items.push(['swatch-bar', 'In + out + llm']);
    if (series.hasSaved) items.push(['swatch-success', 'Saved']);
  }
  if (Array.isArray(series.prevPoints) && series.prevPoints.length > 0) {
    items.push(['swatch-prev', 'Prev period']);
  }
  for (const [cls, label] of items) {
    const item = createEl('span', 'legend-item');
    item.appendChild(createEl('span', `legend-swatch ${cls}`));
    item.appendChild(document.createTextNode(label));
    legend.appendChild(item);
  }
}

function ensureChartSvg(container) {
  let svg = container.querySelector(':scope > svg.chart-svg');
  if (svg) return svg;

  clearChildren(container);
  svg = svgEl('svg', {
    preserveAspectRatio: 'xMidYMid meet',
    class: 'chart-svg',
    role: 'img',
    tabindex: '0',
  });

  const handleMove = event => {
    const ctx = state.chartRenderCtx;
    if (!ctx || !ctx.pts.length) return;
    const rect = svg.getBoundingClientRect();
    if (!rect.width) return;
    const ratioX = ((event.clientX - rect.left) / rect.width) * ctx.W;
    const clampedX = Math.max(ctx.padL, Math.min(ctx.W - ctx.padR, ratioX));
    const frac = ctx.innerW > 0 ? (clampedX - ctx.padL) / ctx.innerW : 0;
    const idx =
      ctx.series.kind === 'bars'
        ? Math.min(ctx.pts.length - 1, Math.max(0, Math.floor(frac * ctx.pts.length)))
        : Math.min(ctx.pts.length - 1, Math.max(0, Math.round(frac * (ctx.pts.length - 1))));
    showTooltip(ctx.series, idx, ctx.xForIndex(idx), rect.width);
  };

  svg.addEventListener('pointermove', handleMove);
  svg.addEventListener('mousemove', handleMove);
  svg.addEventListener('pointerleave', hideTooltip);
  svg.addEventListener('mouseleave', hideTooltip);

  svg.addEventListener('focus', () => {
    const ctx = state.chartRenderCtx;
    if (!ctx || !ctx.pts.length) return;
    const idx = state.chartScrubIndex >= 0 ? Math.min(ctx.pts.length - 1, state.chartScrubIndex) : ctx.pts.length - 1;
    const rect = svg.getBoundingClientRect();
    showTooltip(ctx.series, idx, ctx.xForIndex(idx), rect.width || ctx.W, true);
  });
  svg.addEventListener('blur', hideTooltip);
  svg.addEventListener('keydown', event => {
    const ctx = state.chartRenderCtx;
    if (!ctx || !ctx.pts.length) return;
    let nextIdx = -1;
    if (event.key === 'ArrowLeft') {
      nextIdx = state.chartScrubIndex < 0 ? ctx.pts.length - 1 : Math.max(0, state.chartScrubIndex - 1);
    } else if (event.key === 'ArrowRight') {
      nextIdx = state.chartScrubIndex < 0 ? 0 : Math.min(ctx.pts.length - 1, state.chartScrubIndex + 1);
    } else if (event.key === 'Home') {
      nextIdx = 0;
    } else if (event.key === 'End') {
      nextIdx = ctx.pts.length - 1;
    } else if (event.key === 'Escape') {
      const tip = el('chart-tooltip');
      if (tip && !tip.hidden) {
        event.preventDefault();
        event.stopPropagation();
        hideTooltip();
      }
      return;
    }
    if (nextIdx >= 0) {
      event.preventDefault();
      const rect = svg.getBoundingClientRect();
      showTooltip(ctx.series, nextIdx, ctx.xForIndex(nextIdx), rect.width || ctx.W, true);
    }
  });

  container.appendChild(svg);
  return svg;
}

function renderChart(windowed) {
  const container = el('chart-container');
  const meta = el('chart-meta');
  if (!container) return;

  const series = buildChartSeries(windowed, state.chartTab);
  state.chartSeries = series;
  renderLegend(series);

  if (meta) {
    if (series.tab === 'requests') {
      meta.textContent = `${formatNumber(windowed.current.requests)} req`;
    } else if (series.tab === 'latency') {
      meta.textContent = series.maxVal > 0 ? `max ${formatHonestMs(series.maxVal, 1)}` : 'max —';
    } else {
      meta.textContent = `${formatTruncatedCompact(windowed.current.tokensSavedEst ?? 0)} saved`;
    }
  }

  hideTooltip();

  const measuredW = Math.round(container.clientWidth || 0);
  const measuredH = Math.round(container.clientHeight || 0);
  const W = measuredW >= 240 ? measuredW : 440;
  const H = measuredH >= 140 ? measuredH : 200;
  state.chartViewWidth = W;
  state.chartLastSize = { width: measuredW, height: measuredH };
  const padL = 42;
  const padR = 12;
  const padT = 16;
  const padB = 26;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;
  const maxVal = series.maxVal > 0 ? series.maxVal : 1;

  const svg = ensureChartSvg(container);
  clearChildren(svg);
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('aria-label', `${state.chartTab} chart — use arrow keys to inspect buckets`);

  // Grid lines & Y-axis ticks
  const ticks = series.yTicks;
  for (let i = 0; i < 3; i += 1) {
    const y = padT + innerH - (i / 2) * innerH;
    svg.appendChild(
      svgEl('line', { x1: padL, x2: W - padR, y1: y.toFixed(1), y2: y.toFixed(1), class: 'chart-grid-line' }),
    );
    const rawTick = ticks[i] ?? 0;
    const tickLabel =
      series.tab === 'latency'
        ? series.points.length && rawTick > 0
          ? formatHonestMs(rawTick, 1)
          : '0'
        : formatTruncatedCompact(rawTick);
    const label = svgEl('text', {
      x: padL - 6,
      y: (y + 3).toFixed(1),
      'text-anchor': 'end',
      class: 'chart-axis-text',
    });
    label.textContent = tickLabel;
    svg.appendChild(label);
  }

  const pts = series.points;
  const slotW = pts.length > 0 ? innerW / pts.length : innerW;
  const barW = Math.max(4, Math.min(34, slotW * 0.62));
  const xForIndex = idx =>
    series.kind === 'bars'
      ? padL + slotW * idx + slotW / 2
      : pts.length > 1
        ? padL + (innerW * idx) / (pts.length - 1)
        : padL + innerW / 2;

  if (!pts.length) {
    const emptyText = svgEl('text', {
      x: (padL + innerW / 2).toFixed(1),
      y: (padT + innerH / 2).toFixed(1),
      'text-anchor': 'middle',
      class: 'chart-axis-text',
    });
    emptyText.textContent = 'No buckets in range';
    svg.appendChild(emptyText);
  } else if (series.tab === 'requests') {
    pts.forEach((pt, idx) => {
      const cx = xForIndex(idx);
      const x = cx - barW / 2;
      const totalH = (pt.total / maxVal) * innerH;
      const errH = series.hasErrors ? Math.min(totalH, (pt.errors / maxVal) * innerH) : 0;
      const okH = Math.max(0, totalH - errH);
      const baseY = padT + innerH;
      if (okH > 0) {
        svg.appendChild(
          svgEl('rect', {
            x: x.toFixed(1),
            y: (baseY - okH).toFixed(1),
            width: barW.toFixed(1),
            height: okH.toFixed(1),
            rx: 0,
            class: pt.incomplete ? 'chart-bar-incomplete' : 'chart-bar-primary',
          }),
        );
      }
      if (errH > 0) {
        svg.appendChild(
          svgEl('rect', {
            x: x.toFixed(1),
            y: (baseY - totalH).toFixed(1),
            width: barW.toFixed(1),
            height: Math.max(2, errH).toFixed(1),
            rx: 0,
            class: 'chart-bar-error',
          }),
        );
      }
    });
  } else if (series.tab === 'tokens') {
    pts.forEach((pt, idx) => {
      const cx = xForIndex(idx);
      const x = cx - barW / 2;
      const baseY = padT + innerH;
      const tokH = (pt.total / maxVal) * innerH;
      const savedH = series.hasSaved ? (pt.saved / maxVal) * innerH : 0;
      if (tokH > 0) {
        svg.appendChild(
          svgEl('rect', {
            x: x.toFixed(1),
            y: (baseY - tokH).toFixed(1),
            width: barW.toFixed(1),
            height: Math.max(2, tokH).toFixed(1),
            rx: 0,
            class: 'chart-bar-primary',
          }),
        );
      }
      if (savedH > 0) {
        svg.appendChild(
          svgEl('rect', {
            x: x.toFixed(1),
            y: (baseY - tokH - savedH).toFixed(1),
            width: barW.toFixed(1),
            height: Math.max(2, savedH).toFixed(1),
            rx: 0,
            class: 'chart-bar-saved',
          }),
        );
      }
    });
  } else if (series.tab === 'latency') {
    const targetY = padT + innerH - Math.min(1, series.targetMs / maxVal) * innerH;
    svg.appendChild(
      svgEl('line', {
        x1: padL,
        x2: W - padR,
        y1: targetY.toFixed(1),
        y2: targetY.toFixed(1),
        class: 'chart-target-line',
      }),
    );

    const toolPts = pts.map(
      (pt, i) => `${xForIndex(i).toFixed(1)},${(padT + innerH - (pt.toolMs / maxVal) * innerH).toFixed(1)}`,
    );
    svg.appendChild(svgEl('polyline', { points: toolPts.join(' '), class: 'chart-line-info' }));
    if (pts.some(p => p.ttftMs > 0)) {
      const ttftPts = pts.map(
        (pt, i) => `${xForIndex(i).toFixed(1)},${(padT + innerH - (pt.ttftMs / maxVal) * innerH).toFixed(1)}`,
      );
      svg.appendChild(svgEl('polyline', { points: ttftPts.join(' '), class: 'chart-line-warning' }));
    }
  }

  // Previous-period dashed comparison line (1m / 5m windows)
  const prevPts = Array.isArray(series.prevPoints) ? series.prevPoints : [];
  if (prevPts.length > 0) {
    const prevValue = pp => {
      if (series.tab === 'latency') return pp.toolMs > 0 ? pp.toolMs : pp.ttftMs || 0;
      if (series.tab === 'tokens') return (pp.total || 0) + (series.hasSaved ? pp.saved || 0 : 0);
      return pp.total || 0;
    };
    const prevGroup = svgEl('g', {
      class: 'chart-prev-group',
      'data-testid': 'chart-prev-line',
    });
    const prevNodes =
      prevPts.length === 1
        ? (() => {
            const y = padT + innerH - (prevValue(prevPts[0]) / maxVal) * innerH;
            return [
              { x: padL, y },
              { x: W - padR, y },
            ];
          })()
        : prevPts.map((pp, i) => ({
            x: padL + (innerW * i) / (prevPts.length - 1),
            y: padT + innerH - (prevValue(pp) / maxVal) * innerH,
          }));
    prevGroup.appendChild(
      svgEl('polyline', {
        points: prevNodes.map(n => `${n.x.toFixed(1)},${n.y.toFixed(1)}`).join(' '),
        class: 'chart-line-prev',
      }),
    );
    for (const n of prevNodes) {
      prevGroup.appendChild(
        svgEl('circle', {
          cx: n.x.toFixed(1),
          cy: n.y.toFixed(1),
          r: '2.2',
          class: 'chart-prev-dot',
        }),
      );
    }
    svg.appendChild(prevGroup);
  }

  // X-axis labels
  const xLabels = series.xLabels;
  if (xLabels.length) {
    xLabels.forEach((lbl, i) => {
      const x = xLabels.length === 1 ? padL + innerW / 2 : padL + (innerW * i) / (xLabels.length - 1);
      const anchor = xLabels.length === 1 ? 'middle' : i === 0 ? 'start' : i === xLabels.length - 1 ? 'end' : 'middle';
      const t = svgEl('text', {
        x: x.toFixed(1),
        y: (H - 8).toFixed(1),
        'text-anchor': anchor,
        class: 'chart-axis-text',
      });
      t.textContent = lbl;
      svg.appendChild(t);
    });
  }

  // Pointer scrub crosshair
  svg.appendChild(
    svgEl('line', {
      id: 'chart-crosshair',
      x1: padL,
      x2: padL,
      y1: padT,
      y2: padT + innerH,
      class: 'chart-crosshair',
      visibility: 'hidden',
    }),
  );

  state.chartRenderCtx = { series, pts, xForIndex, W, H, padL, padR, innerW };
}

function renderUpstreams(upstreams) {
  const list = el('upstreams-list');
  const items = Array.isArray(upstreams) ? upstreams : [];
  const connectedCount = items.filter(u => u.connected).length;
  el('upstreams-summary').textContent = `${connectedCount}/${items.length} up`;

  clearChildren(list);
  if (!items.length) {
    list.appendChild(createEl('p', 'empty-state', 'No upstream servers configured.'));
    return;
  }

  for (const u of items) {
    const row = createEl('article', 'upstream-row');
    const info = createEl('div', 'upstream-info');
    const nameLine = createEl('div', 'upstream-name-line');
    nameLine.appendChild(createEl('span', 'upstream-name', u.name));

    const statusText = u.status || (u.connected ? 'connected' : 'disconnected');
    const badgeVariant = u.connected
      ? 'badge-neutral'
      : statusText === 'reconnecting' || statusText === 'connecting'
        ? 'badge-warn'
        : 'badge-err';
    nameLine.appendChild(createBadge(statusText, badgeVariant));
    info.appendChild(nameLine);

    const details = [
      `${u.tools ?? 0} tool${u.tools === 1 ? '' : 's'}`,
      u.pending ? `${u.pending} pending` : null,
      u.reconnectAttempts ? `retry ${u.reconnectAttempts}` : null,
    ].filter(Boolean);
    info.appendChild(createEl('span', 'upstream-meta tabular', details.join(' · ')));
    row.appendChild(info);

    // 12-segment uptime tick strip backed by real uptimeHistory
    const ticksSvg = svgEl('svg', {
      viewBox: '0 0 66 12',
      class: 'upstream-ticks',
      'aria-hidden': 'true',
    });
    const tickStates = buildUpstreamTicks(u, 12);
    tickStates.forEach((tickState, i) => {
      ticksSvg.appendChild(
        svgEl('rect', {
          x: i * 5.5,
          y: 1,
          width: 3.8,
          height: 10,
          rx: 0,
          class: `tick-${tickState}`,
          'data-state': tickState,
        }),
      );
    });
    row.appendChild(ticksSvg);
    list.appendChild(row);
  }
}

function getToolSortValue(tool, key) {
  if (key === 'totalTokens') return (tool.inputTokensEst || 0) + (tool.outputTokensEst || 0);
  return tool[key] ?? '';
}

function renderToolsTable(tools) {
  const tbody = el('tools-tbody');
  const items = Array.isArray(tools) ? tools.slice() : [];
  el('tools-summary').textContent = `${items.length} tool${items.length === 1 ? '' : 's'}`;

  const table = el('tools-table');
  for (const th of table.tHead.rows[0].cells) {
    if (th.dataset.key === state.sortKey) th.setAttribute('aria-sort', state.sortDir);
    else th.removeAttribute('aria-sort');
  }

  clearChildren(tbody);
  if (!items.length) {
    const tr = createEl('tr', 'empty-row');
    const td = createEl('td', '', 'No tool calls recorded yet.');
    td.colSpan = 6;
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  const shares = new Map(computeToolShares(items, 'calls').map(s => [s.name, s]));
  const factor = state.sortDir === 'ascending' ? 1 : -1;
  const activeTh = table.tHead.querySelector(`th[data-key="${state.sortKey}"]`);
  const isNumber = activeTh?.dataset.type === 'number';
  items.sort((a, b) => {
    const av = getToolSortValue(a, state.sortKey);
    const bv = getToolSortValue(b, state.sortKey);
    if (isNumber) return factor * (Number(av) - Number(bv));
    return factor * collator.compare(String(av), String(bv));
  });

  for (const t of items) {
    const tr = document.createElement('tr');
    const selected = state.toolFilter === t.name;
    tr.dataset.selected = String(selected);
    tr.addEventListener('click', () => {
      applyFilterState({ toolFilter: selected ? '' : t.name, filter: selected ? state.filter : 'all' });
    });

    const tdName = createEl('td', 'tool-name-cell');
    const filterBtn = createEl('button', 'tool-filter-btn tool-name-text', t.name);
    filterBtn.type = 'button';
    filterBtn.setAttribute('aria-pressed', String(selected));
    filterBtn.addEventListener('click', event => {
      event.stopPropagation();
      applyFilterState({ toolFilter: selected ? '' : t.name, filter: selected ? state.filter : 'all' });
      requestAnimationFrame(() => {
        const updatedBtn = Array.from(el('tools-tbody')?.querySelectorAll('.tool-filter-btn') ?? []).find(
          btn => btn.textContent === t.name,
        );
        updatedBtn?.focus({ preventScroll: true });
      });
    });
    tdName.appendChild(filterBtn);

    const share = shares.get(t.name);
    const barPct = share ? Math.max(0, Math.min(100, share.barRatio * 100)) : 0;
    const errs = (t.toolErrors ?? 0) + (t.rpcErrors ?? 0);
    const errInfo = formatHonestPercent(errs, t.calls ?? 0);
    const isSlowP95 = (t.calls ?? 0) >= DEFAULT_THRESHOLDS.minSlowSample && (t.p95Ms ?? 0) >= SLOW_EVENT_MS;
    const shareTone =
      (t.calls ?? 0) >= DEFAULT_THRESHOLDS.minErrorSample && (errInfo.rate ?? 0) >= DEFAULT_THRESHOLDS.toolErrorRate
        ? 'error'
        : isSlowP95
          ? 'warn'
          : '';
    const shareSvg = svgEl('svg', {
      viewBox: '0 0 100 3',
      preserveAspectRatio: 'none',
      class: 'tool-share-svg',
      'aria-hidden': 'true',
    });
    shareSvg.appendChild(svgEl('rect', { x: 0, y: 0, width: 100, height: 3, rx: 0, class: 'share-track' }));
    const shareRectAttrs = {
      x: 0,
      y: 0,
      width: barPct > 0 ? Math.max(3, barPct).toFixed(1) : '0',
      height: 3,
      rx: 0,
      class: 'share-fill',
      'data-share-bar': '',
    };
    if (shareTone) shareRectAttrs['data-tone'] = shareTone;
    shareSvg.appendChild(svgEl('rect', shareRectAttrs));
    tdName.appendChild(shareSvg);

    const tdCalls = createEl('td', 'num tabular', formatNumber(t.calls ?? 0));
    const tdErr = createEl('td', 'num tabular', errInfo.text);
    if (errInfo.tone === 'error') {
      tdErr.classList.add('cell-error');
      tdErr.dataset.tone = 'error';
    } else if (errInfo.tone === 'warn') {
      tdErr.classList.add('cell-warn');
      tdErr.dataset.tone = 'warn';
    } else if (errInfo.smallBase || errInfo.rate === 0) {
      tdErr.classList.add('cell-muted');
      tdErr.dataset.tone = 'muted';
    }

    const tdAvg = createEl('td', 'num tabular', formatHonestMs(t.avgMs, t.calls ?? 0));
    const tdP95 = createEl('td', 'num tabular', formatHonestMs(t.p95Ms, t.calls ?? 0));
    if (isSlowP95) {
      tdP95.classList.add('cell-warn');
      tdP95.dataset.tone = 'warn';
    }
    const tdTok = createEl(
      'td',
      'num tabular',
      formatTruncatedCompact((t.inputTokensEst ?? 0) + (t.outputTokensEst ?? 0)),
    );

    tr.append(tdName, tdCalls, tdErr, tdAvg, tdP95, tdTok);
    tbody.appendChild(tr);
  }
}

function matchesActivityFilter(ev) {
  if (state.toolFilter && (ev.toolGroup ?? ev.name) !== state.toolFilter) return false;
  if (state.filter === 'tools' && ev.kind !== 'tool') return false;
  if (state.filter === 'errors' && !isErrorEvent(ev)) return false;
  if (state.filter === 'llm' && ev.kind !== 'llm_turn') return false;
  if (state.search) {
    const q = state.search.toLowerCase();
    const hay = [ev.name, ev.provider, ev.method, ev.preview, ev.reason, ev.site, ev.adapter, String(ev.status ?? '')]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    if (!hay.includes(q)) return false;
  }
  return true;
}

function formatEventKey(ev, idx) {
  return `${ev.ts ?? 0}|${ev.kind ?? ''}|${ev.id ?? ''}|${ev.name ?? ''}|${idx}`;
}

function normalizeEventForDisplay(ev) {
  if (!ev || ev.kind !== 'delivery') return ev;
  const savedLabel = formatDeliverySaved(ev.tokensSavedEst ?? 0);
  const rawPreview = String(ev.preview ?? '');
  const parts = rawPreview
    .split('·')
    .map(p => p.trim())
    .filter(Boolean)
    .map(part => {
      if (/^\d+t\s+saved$/i.test(part)) {
        const n = Number.parseInt(part, 10);
        return savedLabel || formatDeliverySaved(n);
      }
      return part;
    })
    .filter(Boolean);
  if (savedLabel && !parts.includes(savedLabel)) parts.unshift(savedLabel);
  return { ...ev, preview: parts.join(' · ') };
}

function buildActivityDetail(ev, durationText) {
  const detail = createEl('div', 'activity-detail');
  detail.dataset.testid = 'activity-detail';
  const grid = createEl('dl', 'activity-detail-grid');

  const addItem = (label, value) => {
    if (value === undefined || value === null || value === '') return;
    const wrap = createEl('div', 'activity-detail-item');
    wrap.appendChild(createEl('dt', '', label));
    wrap.appendChild(createEl('dd', '', String(value)));
    grid.appendChild(wrap);
  };

  const displayEv = normalizeEventForDisplay(ev);
  addItem('Name', ev.name || ev.method || 'event');
  addItem('Kind', ev.kind || ev.method);
  addItem('Status', ev.status);
  if (ev.errorCode) addItem('Error code', ev.errorCode);
  if (ev.exitCode !== undefined && ev.exitCode !== null) addItem('Exit code', ev.exitCode);
  addItem('Duration', durationText);
  if (Number.isFinite(ev.ttfbMs) && ev.ttfbMs > 0) addItem('TTFB', formatHonestMs(ev.ttfbMs, 1));
  if ((ev.inputTokensEst ?? 0) > 0 || (ev.outputTokensEst ?? 0) > 0) {
    addItem(
      'Est. tokens',
      `in ${formatExactNumber(ev.inputTokensEst ?? 0)} · out ${formatExactNumber(ev.outputTokensEst ?? 0)}`,
    );
  }
  const savedLabel = formatDeliverySaved(ev.tokensSavedEst ?? 0);
  if (savedLabel) addItem('Saved', savedLabel);
  if (ev.site) addItem('Site', ev.site);
  if (ev.adapter) addItem('Adapter', ev.adapter);
  if (ev.reason) addItem('Reason', ev.reason);
  if (displayEv.preview) addItem('Preview', displayEv.preview);

  detail.appendChild(grid);
  return detail;
}

function formatExactNumber(value) {
  return Number.isFinite(value) ? Math.round(value).toLocaleString('en-US') : '0';
}

function renderActivity() {
  const list = el('activity-list');
  const filtered = state.events.filter(matchesActivityFilter).slice().reverse();
  el('activity-count').textContent =
    filtered.length === state.events.length
      ? formatNumber(filtered.length)
      : `${formatNumber(filtered.length)} / ${formatNumber(state.events.length)}`;
  clearChildren(list);

  if (!filtered.length) {
    list.appendChild(
      createEl('p', 'empty-state', state.events.length ? 'No events match the current filter.' : 'No events yet.'),
    );
    return;
  }

  const maxDur = Math.max(100, ...filtered.map(ev => (Number.isFinite(ev.durationMs) ? ev.durationMs : 0)));

  filtered.forEach((ev, idx) => {
    const key = formatEventKey(ev, idx);
    const isExpanded = state.expandedEventKey === key;
    const displayEv = normalizeEventForDisplay(ev);
    const durationText = formatActivityDuration(ev);

    const row = createEl('button', 'activity-row');
    row.type = 'button';
    row.dataset.eventKey = key;
    row.setAttribute('aria-expanded', String(isExpanded));
    row.addEventListener('click', () => {
      state.expandedEventKey = isExpanded ? null : key;
      renderActivity();
      const target = Array.from(list.querySelectorAll('.activity-row')).find(btn => btn.dataset.eventKey === key);
      target?.focus({ preventScroll: true });
    });

    row.appendChild(createEl('span', 'activity-time tabular', formatTime(ev.ts)));

    let badgeVariant = 'badge-neutral';
    let statusLabel = String(ev.status ?? 'ok');
    let barCls = 'wf-bar-ok';
    if (ev.kind === 'http_error') {
      badgeVariant = 'badge-err';
      statusLabel = `HTTP ${ev.status}`;
      barCls = 'wf-bar-err';
    } else if (ev.kind === 'policy_block') {
      badgeVariant = 'badge-warn';
      statusLabel = 'blocked';
      barCls = 'wf-bar-warn';
    } else if (ev.kind === 'delivery') {
      badgeVariant = 'badge-neutral';
      statusLabel = 'delivery';
    } else if (ev.kind === 'llm_turn') {
      badgeVariant = 'badge-info';
      statusLabel = 'llm_turn';
      if ((ev.durationMs ?? 0) >= TARGET_TTFT_MS) barCls = 'wf-bar-warn';
    } else if (ev.status === 'tool_error') {
      badgeVariant = 'badge-err';
      statusLabel = 'tool_error';
      barCls = 'wf-bar-err';
    } else if (ev.status === 'rpc_error') {
      badgeVariant = 'badge-err';
      statusLabel = 'rpc_error';
      barCls = 'wf-bar-err';
    } else if ((ev.durationMs ?? 0) >= SLOW_EVENT_MS) {
      barCls = 'wf-bar-warn';
    }

    row.appendChild(createBadge(statusLabel, badgeVariant));
    row.appendChild(createEl('span', 'activity-name', ev.name || ev.method || 'event'));
    row.appendChild(createEl('span', 'activity-preview', dedupeActivityText(displayEv)));

    const noDur = ev.kind === 'http_error' || ev.kind === 'delivery' || ev.kind === 'policy_block';
    const durMs = !noDur && Number.isFinite(ev.durationMs) && ev.durationMs > 0 ? ev.durationMs : 0;
    const wf = createEl('span', 'activity-wf');
    const wfSvg = svgEl('svg', {
      viewBox: '0 0 100 4',
      preserveAspectRatio: 'none',
      class: 'activity-wf-svg',
      'aria-hidden': 'true',
    });
    wfSvg.appendChild(svgEl('rect', { x: 0, y: 0.5, width: 100, height: 3, rx: 0, class: 'wf-track' }));
    if (durMs > 0) {
      const pct = Math.max(4, Math.min(100, (durMs / maxDur) * 100));
      wfSvg.appendChild(svgEl('rect', { x: 0, y: 0.5, width: pct.toFixed(1), height: 3, rx: 0, class: barCls }));
    }
    wf.appendChild(wfSvg);
    row.appendChild(wf);

    row.appendChild(createEl('span', 'activity-num tabular', durationText));
    list.appendChild(row);
    if (isExpanded) {
      list.appendChild(buildActivityDetail(ev, durationText));
    }
  });
}

function renderHeaderAndFooter(snap) {
  el('footer-uptime').textContent = `Uptime ${formatUptime(snap.startedAt, snap.now)}`;
  const upstreams = Array.isArray(snap.upstreams) ? snap.upstreams : [];
  const upCount = upstreams.filter(u => u.connected).length;
  const c = snap.connections;
  const transport = c?.transport === 'streamableHttp' ? 'Streamable HTTP' : c?.transport || 'Proxy';
  el('connection-meta').textContent = `${transport} · ${upCount}/${upstreams.length} up`;
  el('footer-streams').textContent = c ? `${c.httpSessions ?? 0} HTTP · ${c.dashboardStreams ?? 0} dashboard` : '';
}

function renderSnapshot(snap) {
  state.snapshot = snap;
  clearLoadingState();
  hideErrorBanner();
  const main = el('main-content');
  if (main) delete main.dataset.stale;
  if (Array.isArray(snap.events)) state.events = snap.events.slice(-MAX_UI_EVENTS);
  const windowed = selectWindow(snap, state.range);
  renderAttentionStrip(snap);
  renderInFlightStrip(snap);
  renderKpis(snap, windowed);
  renderChart(windowed);
  renderUpstreams(snap.upstreams);
  renderToolsTable(snap.tools);
  renderActivity();
  renderHeaderAndFooter(snap);
}

function showAuthBanner(message, invalid = false) {
  state.needsAuth = true;
  clearLoadingState();
  hideErrorBanner();
  el('auth-banner').hidden = false;
  if (message) el('auth-error').textContent = message;
  const input = el('auth-token-input');
  if (input) {
    if (invalid) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  }
  setLiveStatus('auth', 'Auth required');
  input?.focus();
}

function hideAuthBanner() {
  state.needsAuth = false;
  el('auth-banner').hidden = true;
  el('auth-token-input')?.removeAttribute('aria-invalid');
}

function stopStream() {
  if (state.reconnectTimer !== null) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
  if (state.abortController) {
    state.abortController.abort();
    state.abortController = null;
  }
}

function markStaleIfLoaded() {
  const main = el('main-content');
  if (main && state.snapshot) {
    main.dataset.stale = 'true';
  }
}

function scheduleReconnect(preserveHttpError = false) {
  if (state.paused || state.needsAuth || state.reconnectTimer !== null) return;
  const delay = state.reconnectDelay;
  state.reconnectDelay = Math.min(RECONNECT_MAX_MS, Math.round(delay * 1.6));
  if (state.snapshot) {
    markStaleIfLoaded();
    setRetryVisible(true);
    setLiveStatus('reconnecting', 'Stale · Reconnecting', lastUpdateTitle());
  } else if (!preserveHttpError) {
    setLiveStatus('reconnecting', 'Reconnecting');
  }
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    void connectStream();
  }, delay);
}

function retryStreamNow() {
  state.reconnectDelay = RECONNECT_MIN_MS;
  state.paused = false;
  const pauseBtn = el('btn-pause');
  if (pauseBtn) pauseBtn.textContent = 'Pause';
  if (state.reconnectTimer !== null) {
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
  hideErrorBanner();
  void connectStream();
}

function handleSseEvent(eventName, rawData) {
  if (!rawData) return;
  let data;
  try {
    data = JSON.parse(rawData);
  } catch {
    return;
  }
  if (eventName === 'snapshot' || eventName === 'tick' || eventName === 'reset') {
    state.lastTickAt = Date.now();
    renderSnapshot(data);
  } else if (eventName === 'metric') {
    state.events.push(data);
    if (state.events.length > MAX_UI_EVENTS) state.events.splice(0, state.events.length - MAX_UI_EVENTS);
    renderActivity();
  } else if (eventName === 'upstream' && state.snapshot) {
    const upstreams = Array.isArray(state.snapshot.upstreams) ? state.snapshot.upstreams.slice() : [];
    const idx = upstreams.findIndex(u => u.name === data.name);
    if (idx >= 0) upstreams[idx] = data;
    else upstreams.push(data);
    state.snapshot.upstreams = upstreams;
    renderAttentionStrip(state.snapshot);
    renderUpstreams(upstreams);
    renderHeaderAndFooter(state.snapshot);
  }
}

async function connectStream() {
  stopStream();
  if (state.paused) return;

  const controller = new AbortController();
  state.abortController = controller;
  setLiveStatus('connecting', 'Connecting');
  if (!state.snapshot) {
    const loadingStatus = el('loading-status');
    if (loadingStatus) {
      let msg = 'Loading dashboard metrics';
      if (msg === state.lastLoadingMessage) msg += '\u00A0';
      state.lastLoadingMessage = msg;
      loadingStatus.textContent = msg;
    }
  }

  try {
    const response = await fetch('/metrics/stream', {
      method: 'GET',
      headers: buildAuthHeaders({ Accept: 'text/event-stream' }),
      signal: controller.signal,
      cache: 'no-store',
    });

    if (response.status === 401) {
      const hasToken = Boolean(getToken());
      showAuthBanner(
        hasToken
          ? 'The saved token was rejected. Enter a valid Bearer token.'
          : 'Enter your proxy token to view metrics. It stays in this tab until you close it.',
        hasToken,
      );
      return;
    }
    if (!response.ok || !response.body) {
      showErrorBanner(`Metrics stream unavailable (HTTP ${response.status}).`);
      if (state.snapshot) {
        markStaleIfLoaded();
        setLiveStatus('reconnecting', 'Stale · Reconnecting', lastUpdateTitle());
      } else {
        clearLoadingState();
        setLiveStatus('error', `HTTP ${response.status}`);
      }
      scheduleReconnect(true);
      return;
    }

    hideAuthBanner();
    hideErrorBanner();
    state.connected = true;
    state.reconnectDelay = RECONNECT_MIN_MS;
    setLiveStatus('live', 'Live');

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() ?? '';
      for (const block of blocks) {
        let eventName = 'message';
        const dataLines = [];
        for (const line of block.split(/\r?\n/)) {
          if (!line || line.startsWith(':')) continue;
          if (line.startsWith('event:')) eventName = line.slice(6).trimStart();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
        }
        if (dataLines.length > 0) handleSseEvent(eventName, dataLines.join('\n'));
      }
    }

    if (!controller.signal.aborted && !state.paused) {
      state.connected = false;
      if (state.snapshot) {
        markStaleIfLoaded();
        setRetryVisible(true);
        setLiveStatus('reconnecting', 'Stale · Reconnecting', lastUpdateTitle());
      } else {
        clearLoadingState();
        showErrorBanner('Metrics stream disconnected.');
      }
      scheduleReconnect();
    }
  } catch (err) {
    if (controller.signal.aborted || err?.name === 'AbortError') return;
    state.connected = false;
    if (state.snapshot) {
      markStaleIfLoaded();
      setRetryVisible(true);
      setLiveStatus('reconnecting', 'Stale · Reconnecting', lastUpdateTitle());
    } else {
      clearLoadingState();
      showErrorBanner('Unable to reach the metrics stream.');
    }
    scheduleReconnect();
  }
}

/* Theme toggle */
function getMetaColorScheme() {
  return document.querySelector('meta[name="color-scheme"]');
}

function applyStoredTheme() {
  const stored = readStorage(window.localStorage, THEME_STORAGE_KEY);
  const meta = getMetaColorScheme();
  if (meta) meta.content = stored === 'light' || stored === 'dark' ? stored : 'light dark';
  updateThemeButton();
}

function effectiveTheme() {
  const meta = getMetaColorScheme();
  if (meta?.content === 'dark') return 'dark';
  if (meta?.content === 'light') return 'light';
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function updateThemeButton() {
  const btn = el('btn-theme');
  if (!btn) return;
  const current = effectiveTheme();
  btn.textContent = current === 'dark' ? 'Light' : 'Dark';
  btn.setAttribute('aria-label', current === 'dark' ? 'Switch to light theme' : 'Switch to dark theme');
}

function toggleTheme() {
  const current = effectiveTheme();
  const target = current === 'dark' ? 'light' : 'dark';
  const systemScheme = window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  const meta = getMetaColorScheme();
  if (target === systemScheme) {
    writeStorage(window.localStorage, THEME_STORAGE_KEY, null);
    if (meta) meta.content = 'light dark';
  } else {
    writeStorage(window.localStorage, THEME_STORAGE_KEY, target);
    if (meta) meta.content = target;
  }
  updateThemeButton();
}

/* Controls */
function wireControls() {
  // Range pills
  for (const btn of document.querySelectorAll('.range-btn[data-range]')) {
    btn.addEventListener('click', () => {
      state.range = btn.dataset.range || 'session';
      for (const other of document.querySelectorAll('.range-btn[data-range]')) {
        const active = other === btn;
        other.classList.toggle('active', active);
        other.setAttribute('aria-pressed', String(active));
      }
      if (state.snapshot) {
        const windowed = selectWindow(state.snapshot, state.range);
        renderKpis(state.snapshot, windowed);
        renderChart(windowed);
      }
    });
  }

  // Interactive chart tabs + keyboard navigation
  const chartTabs = Array.from(document.querySelectorAll('.tab-btn[data-chart-tab]'));
  chartTabs.forEach((btn, idx) => {
    btn.addEventListener('click', () => {
      state.chartTab = btn.dataset.chartTab || 'requests';
      updateChartTabs();
      if (state.snapshot) renderChart(selectWindow(state.snapshot, state.range));
    });
    btn.addEventListener('keydown', event => {
      let nextIdx = -1;
      if (event.key === 'ArrowRight') nextIdx = (idx + 1) % chartTabs.length;
      else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + chartTabs.length) % chartTabs.length;
      else if (event.key === 'Home') nextIdx = 0;
      else if (event.key === 'End') nextIdx = chartTabs.length - 1;
      if (nextIdx >= 0) {
        event.preventDefault();
        const nextBtn = chartTabs[nextIdx];
        nextBtn.focus();
        nextBtn.click();
      }
    });
  });

  // KPI card drill-through clicks
  const wireKpiCard = (id, filterName) => {
    const card = el(id);
    if (!card) return;
    const toggle = () => {
      showActivity(state.filter === filterName ? 'all' : filterName);
    };
    card.addEventListener('click', toggle);
    card.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        toggle();
      }
    });
  };
  wireKpiCard('card-error-rate', 'errors');
  wireKpiCard('card-ttft', 'llm');

  // Active tool filter clear chip
  el('active-tool-chip')?.addEventListener('click', () => {
    applyFilterState({ toolFilter: '' });
  });

  el('btn-retry')?.addEventListener('click', retryStreamNow);
  el('btn-error-retry')?.addEventListener('click', retryStreamNow);

  el('btn-pause').addEventListener('click', () => {
    state.paused = !state.paused;
    const btn = el('btn-pause');
    btn.textContent = state.paused ? 'Resume' : 'Pause';
    if (state.paused) {
      stopStream();
      const main = el('main-content');
      if (main) delete main.dataset.stale;
      setRetryVisible(false);
      setLiveStatus('paused', 'Paused');
    } else {
      void connectStream();
    }
  });

  el('btn-reset').addEventListener('click', async () => {
    try {
      const res = await fetch('/metrics/reset', {
        method: 'POST',
        headers: buildAuthHeaders(),
        cache: 'no-store',
      });
      if (res.status === 401) {
        showAuthBanner('Enter the proxy Bearer token to reset metrics.');
        return;
      }
      if (res.ok) {
        const snapRes = await fetch('/metrics', { headers: buildAuthHeaders(), cache: 'no-store' });
        if (snapRes.ok) renderSnapshot(await snapRes.json());
      }
    } catch {
      setLiveStatus('error', 'Reset failed');
    }
  });

  el('btn-export').addEventListener('click', () => {
    if (!state.snapshot) return;
    const blob = new Blob([JSON.stringify(state.snapshot, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `dreamwalk-metrics-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  });

  el('btn-theme').addEventListener('click', toggleTheme);
  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', updateThemeButton);
  window.addEventListener('storage', event => {
    if (event.key === THEME_STORAGE_KEY) applyStoredTheme();
  });

  el('auth-form').addEventListener('submit', event => {
    event.preventDefault();
    const input = el('auth-token-input');
    const token = input.value.trim();
    if (!token) return;
    input.removeAttribute('aria-invalid');
    setToken(token);
    input.value = '';
    hideAuthBanner();
    void connectStream();
  });

  el('btn-auth-clear').addEventListener('click', () => {
    setToken(null);
    const input = el('auth-token-input');
    input.value = '';
    input.removeAttribute('aria-invalid');
    showAuthBanner('Token cleared. Enter the proxy Bearer token to view metrics.', false);
  });

  for (const btn of document.querySelectorAll('.chip-btn[data-filter]')) {
    btn.addEventListener('click', () => {
      applyFilterState({ filter: btn.dataset.filter || 'all' });
    });
  }

  el('activity-search').addEventListener('input', event => {
    state.search = event.target.value.trim();
    renderActivity();
  });

  const table = el('tools-table');
  for (const btn of table.tHead.querySelectorAll('.sort-btn')) {
    btn.addEventListener('click', () => {
      const th = btn.closest('th');
      const key = th?.dataset.key;
      if (!key) return;
      if (state.sortKey === key) {
        state.sortDir = state.sortDir === 'ascending' ? 'descending' : 'ascending';
      } else {
        state.sortKey = key;
        state.sortDir = th.dataset.type === 'number' ? 'descending' : 'ascending';
      }
      if (state.snapshot) renderToolsTable(state.snapshot.tools);
      const count = state.snapshot?.tools?.length ?? 0;
      el('sort-status').textContent = `Sorted by ${btn.textContent.trim()}, ${state.sortDir}, ${count} rows`;
    });
  }

  // Global Escape handler: collapse expanded activity detail, clear tooltip & highlight, and clear active filter if idle.
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    let handled = false;
    if (state.expandedEventKey !== null) {
      const prevKey = state.expandedEventKey;
      state.expandedEventKey = null;
      renderActivity();
      const prevRow = Array.from(el('activity-list')?.querySelectorAll('.activity-row') ?? []).find(
        btn => btn.dataset.eventKey === prevKey,
      );
      prevRow?.focus({ preventScroll: true });
      handled = true;
    }
    const tip = el('chart-tooltip');
    if (tip && !tip.hidden) {
      hideTooltip();
      handled = true;
    }
    if (state.highlightedInFlight) {
      clearInFlightHighlight();
      handled = true;
    }
    if (!handled && (state.toolFilter || state.filter !== 'all')) {
      applyFilterState({ filter: 'all', toolFilter: '' });
    }
  });

  // Dynamically match SVG viewBox width to container size on resize.
  const chartContainer = el('chart-container');
  if (chartContainer && typeof ResizeObserver === 'function') {
    let rafId = 0;
    const ro = new ResizeObserver(() => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        const w = Math.round(chartContainer.clientWidth || 0);
        const h = Math.round(chartContainer.clientHeight || 0);
        if (w <= 0 || h <= 0) return;
        if (w === state.chartLastSize.width && h === state.chartLastSize.height) return;
        if (state.snapshot) renderChart(selectWindow(state.snapshot, state.range));
      });
    });
    ro.observe(chartContainer);
  }
}

applyStoredTheme();
wireControls();
void connectStream();
