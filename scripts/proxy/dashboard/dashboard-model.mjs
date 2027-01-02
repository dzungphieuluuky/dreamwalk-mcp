export const DEFAULT_THRESHOLDS = {
  minErrorSample: 5,
  minSlowSample: 5,
  minTtftSample: 1,
  globalErrorWarnRate: 0.01,
  globalErrorErrorRate: 0.05,
  toolErrorRate: 0.1,
  toolSlowP95Ms: 2000,
  slowTtftMs: 1500,
  stalledInFlightMs: 10_000,
  smallBaseDenominator: 5,
};

function formatCompactWithUnit(value, divisor, unit) {
  const tenths = Math.floor(value / (divisor / 10));
  const whole = Math.floor(tenths / 10);
  const rem = tenths % 10;
  return rem === 0 ? `${whole}${unit}` : `${whole}.${rem}${unit}`;
}

export function formatTruncatedCompact(value) {
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (value < 1000) return String(Math.floor(value));
  if (value < 1_000_000) return formatCompactWithUnit(value, 1000, 'k');
  return formatCompactWithUnit(value, 1_000_000, 'M');
}

export function formatHonestMs(ms, count) {
  if (!Number.isFinite(count) || count <= 0) return '—';
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1) return '<1 ms';
  if (ms >= 1000) return `${Number((ms / 1000).toFixed(2))} s`;
  if (ms >= 100) return `${Math.round(ms)} ms`;
  return `${Number(ms.toFixed(1))} ms`;
}

export function formatHonestPercent(errors, total) {
  const safeTotal = Number.isFinite(total) && total > 0 ? total : 0;
  const safeErrors = Number.isFinite(errors) && errors > 0 ? Math.min(errors, safeTotal || errors) : 0;

  if (safeTotal === 0) {
    return { text: '—', compact: '—', rate: null, tone: 'muted', smallBase: false };
  }
  if (safeErrors === 0) {
    return { text: '0%', compact: '0%', rate: 0, tone: 'muted', smallBase: false };
  }

  const rate = safeErrors / safeTotal;
  if (safeTotal < DEFAULT_THRESHOLDS.smallBaseDenominator) {
    const compact = `${safeErrors}/${safeTotal}`;
    return {
      text: `${compact} (${(rate * 100).toFixed(1)}%)`,
      compact,
      rate,
      tone: 'muted',
      smallBase: true,
    };
  }
  if (rate < 0.001) {
    return { text: '<0.1%', compact: '<0.1%', rate, tone: 'muted', smallBase: false };
  }

  const text = `${(rate * 100).toFixed(1)}%`;
  const tone =
    rate >= DEFAULT_THRESHOLDS.globalErrorErrorRate
      ? 'error'
      : rate >= DEFAULT_THRESHOLDS.globalErrorWarnRate
        ? 'warn'
        : 'muted';

  return { text, compact: text, rate, tone, smallBase: false };
}

export function modelCallStats(totals) {
  const calls = totals?.modelCalls ?? 0;
  const invalid = totals?.modelCallErrors ?? 0;
  const { rate, tone, text, smallBase } = formatHonestPercent(invalid, calls);
  return {
    tone,
    text: smallBase ? (rate * 100).toFixed(1) + '%' : text,
    count: calls ? `${invalid} of ${calls} invalid` : 'No model calls',
    title: 'Malformed blocks, unknown tools and invalid arguments among checked model calls. Execution failures and reruns are excluded.',
  };
}

export function toolErrorStats(totals) {
  const calls = totals?.toolCalls ?? 0;
  const failed = (totals?.toolErrors ?? 0) + (totals?.toolRpcErrors ?? 0);
  return { calls, failed, ...formatHonestPercent(failed, calls) };
}

export function toolErrorProblem(totals, thresholds = DEFAULT_THRESHOLDS) {
  const { calls, failed, rate, text } = toolErrorStats(totals);
  if (rate === null || calls < thresholds.minErrorSample || rate < thresholds.globalErrorWarnRate) return null;
  return /** @type {const} */ ({
    id: 'global-error-rate',
    severity: rate >= thresholds.globalErrorErrorRate ? 'error' : 'warn',
    title: `Tool error rate ${text}`,
    detail: `${failed} of ${calls} tool calls failed`,
    action: { label: 'View errors', filterType: 'errors' },
  });
}

export function formatDelta(current, previous, opts = {}) {
  const { lowerIsBetter = false, neutral = false } = opts;
  if (!Number.isFinite(previous) || previous < DEFAULT_THRESHOLDS.smallBaseDenominator) {
    return {
      text: Number.isFinite(previous) && previous > 0 ? `was ${formatTruncatedCompact(previous)}` : '—',
      tone: 'muted',
      smallBase: true,
    };
  }

  const safeCurrent = Number.isFinite(current) ? current : 0;
  const diff = safeCurrent - previous;
  if (diff === 0) {
    return { text: '0%', tone: 'muted', smallBase: false };
  }

  const pct = (diff / previous) * 100;
  const text = `${diff > 0 ? '+' : ''}${pct.toFixed(0)}%`;
  let tone = 'muted';
  if (!neutral) {
    tone = lowerIsBetter ? (diff < 0 ? 'good' : 'bad') : diff > 0 ? 'good' : 'bad';
  }
  return { text, tone, smallBase: false };
}

function sumBuckets(buckets) {
  let requests = 0;
  let errors = 0;
  let modelCalls = 0;
  let modelCallErrors = 0;
  let toolCalls = 0;
  let toolErrors = 0;
  let toolRpcErrors = 0;
  let inputTokensEst = 0;
  let outputTokensEst = 0;
  let llmOutputTokensEst = 0;
  let deliveredTokensEst = 0;
  let deliveryCount = 0;
  let tokensSavedEst = 0;
  let combinedMaxLatencyMs = 0;

  for (const b of buckets) {
    requests += b.requests ?? 0;
    errors += b.errors ?? 0;
    modelCalls += b.modelCalls ?? 0;
    modelCallErrors += b.modelCallErrors ?? 0;
    toolCalls += b.toolCalls ?? 0;
    toolErrors += b.toolErrors ?? 0;
    toolRpcErrors += b.toolRpcErrors ?? 0;
    inputTokensEst += b.inputTokensEst ?? 0;
    outputTokensEst += b.outputTokensEst ?? 0;
    llmOutputTokensEst += b.llmOutputTokensEst ?? 0;
    deliveredTokensEst += b.deliveredTokensEst ?? 0;
    deliveryCount += b.deliveryCount ?? 0;
    tokensSavedEst += b.tokensSavedEst ?? 0;
    if ((b.latencyCount ?? 0) > 0) {
      const avg = (b.latencySumMs ?? 0) / b.latencyCount;
      if (avg > combinedMaxLatencyMs) combinedMaxLatencyMs = avg;
    }
    if ((b.ttftCount ?? 0) > 0) {
      const avgTtft = (b.ttftSumMs ?? 0) / b.ttftCount;
      if (avgTtft > combinedMaxLatencyMs) combinedMaxLatencyMs = avgTtft;
    }
  }

  return {
    requests,
    errors,
    modelCalls,
    modelCallErrors,
    toolCalls,
    toolErrors,
    toolRpcErrors,
    inputTokensEst,
    outputTokensEst,
    llmOutputTokensEst,
    deliveredTokensEst,
    deliveryCount,
    totalTokensEst: deliveredTokensEst + llmOutputTokensEst,
    tokensSavedEst,
    combinedMaxLatencyMs,
  };
}

export function selectWindow(snapshot, range = 'session') {
  const safeSnap = snapshot || {};
  const totals = safeSnap.totals || {};
  const latency = safeSnap.latency || {};
  const ttft = safeSnap.ttft || {};
  const buckets = Array.isArray(safeSnap.buckets) ? safeSnap.buckets : [];
  const now = Number.isFinite(safeSnap.now) ? safeSnap.now : Date.now();
  const snapshotCombinedMax = Math.max(latency.combinedMaxMs ?? 0, latency.maxMs ?? 0, ttft.maxMs ?? 0);

  if (range === '1m' || range === '5m') {
    const windowMs = range === '1m' ? 60_000 : 300_000;
    const currentStart = now - windowMs;
    const prevStart = currentStart - windowMs;
    const currentBuckets = buckets.filter(b => b.ts > currentStart && b.ts <= now);
    const prevBuckets = buckets.filter(b => b.ts > prevStart && b.ts <= currentStart);
    const current = sumBuckets(currentBuckets);
    const previous = sumBuckets(prevBuckets);
    return {
      window: range,
      current,
      previous,
      buckets: currentBuckets,
      prevBuckets,
      combinedMaxLatencyMs: current.combinedMaxLatencyMs,
    };
  }

  const inputTokensEst = totals.inputTokensEst ?? 0;
  const outputTokensEst = totals.outputTokensEst ?? 0;
  const llmOutputTokensEst = totals.llmOutputTokensEst ?? 0;
  const deliveredTokensEst = totals.deliveredTokensEst ?? 0;
  const deliveryCount = totals.deliveryCount ?? 0;
  const tokensSavedEst = totals.tokensSavedEst ?? 0;
  const totalTokensEst =
    totals.totalTokensEst ?? deliveredTokensEst + llmOutputTokensEst;

  return {
    window: 'session',
    current: {
      requests: totals.requests ?? 0,
      errors: totals.errors ?? 0,
      modelCalls: totals.modelCalls ?? 0,
      modelCallErrors: totals.modelCallErrors ?? 0,
      toolCalls: totals.toolCalls ?? 0,
      toolErrors: totals.toolErrors ?? 0,
      toolRpcErrors: totals.toolRpcErrors ?? 0,
      inputTokensEst,
      outputTokensEst,
      llmOutputTokensEst,
      deliveredTokensEst,
      deliveryCount,
      totalTokensEst,
      tokensSavedEst,
    },
    previous: null,
    buckets,
    prevBuckets: [],
    combinedMaxLatencyMs: snapshotCombinedMax,
  };
}

export function evaluateProblems(snapshot, thresholds = {}) {
  const t = { ...DEFAULT_THRESHOLDS, ...thresholds };
  const safeSnap = snapshot || {};
  const now = Number.isFinite(safeSnap.now) ? safeSnap.now : Date.now();
  const problems = [];

  for (const u of Array.isArray(safeSnap.upstreams) ? safeSnap.upstreams : []) {
    if (!u.connected) {
      problems.push({
        id: `upstream-disconnected:${u.name}`,
        severity: 'error',
        subject: u.name,
        title: `Upstream disconnected: ${u.name}`,
        detail: u.reconnectAttempts
          ? `Reconnecting (${u.reconnectAttempts} attempt${u.reconnectAttempts === 1 ? '' : 's'})`
          : u.status || 'disconnected',
        action: { label: 'View upstreams', target: 'upstreams', subject: u.name },
      });
    }
  }

  const totals = safeSnap.totals || {};
  const problem = toolErrorProblem(totals, t);
  if (problem) problems.push(problem);

  for (const tool of Array.isArray(safeSnap.tools) ? safeSnap.tools : []) {
    const calls = tool.calls ?? 0;
    const toolErrs = (tool.toolErrors ?? 0) + (tool.rpcErrors ?? 0);
    const errRate = calls > 0 ? (Number.isFinite(tool.errorRate) ? tool.errorRate : toolErrs / calls) : 0;
    if (calls >= t.minErrorSample && errRate >= t.toolErrorRate) {
      const pct = formatHonestPercent(toolErrs, calls);
      problems.push({
        id: `tool-error-rate:${tool.name}`,
        severity: 'error',
        subject: tool.name,
        title: `${tool.name} error rate ${pct.text}`,
        detail: `${toolErrs} of ${calls} calls failed`,
        action: { label: 'Filter tool', filterType: 'tool', filterValue: tool.name },
      });
    }
    if (calls >= t.minSlowSample && (tool.p95Ms ?? 0) >= t.toolSlowP95Ms) {
      problems.push({
        id: `tool-slow-p95:${tool.name}`,
        severity: 'warn',
        subject: tool.name,
        title: `${tool.name} slow p95 (${formatHonestMs(tool.p95Ms, calls)})`,
        detail: `p95 latency exceeds ${formatHonestMs(t.toolSlowP95Ms, 1)}`,
        action: { label: 'Filter tool', filterType: 'tool', filterValue: tool.name },
      });
    }
  }

  const ttft = safeSnap.ttft || {};
  const ttftMs = ttft.latestMs || ttft.p95Ms || ttft.avgMs || 0;
  if ((ttft.count ?? 0) >= t.minTtftSample && ttftMs >= t.slowTtftMs) {
    problems.push({
      id: 'slow-ttft',
      severity: 'warn',
      title: `Slow TTFT (${formatHonestMs(ttftMs, ttft.count)})`,
      detail: `Latest time to first token exceeds ${formatHonestMs(t.slowTtftMs, 1)}`,
      action: { label: 'View LLM turns', filterType: 'llm' },
    });
  }

  for (const item of Array.isArray(safeSnap.inFlight) ? safeSnap.inFlight : []) {
    const ageMs = now - (item.startedAt ?? now);
    if (ageMs >= t.stalledInFlightMs) {
      problems.push({
        id: `stalled-inflight:${item.name}`,
        severity: 'warn',
        subject: item.name,
        title: `Stalled call: ${item.name}`,
        detail: `In-flight for ${formatHonestMs(ageMs, 1)}`,
        action: { label: 'View in-flight', target: 'inFlight', subject: item.name },
      });
    }
  }

  const rank = { error: 0, warn: 1, info: 2 };
  problems.sort((a, b) => (rank[a.severity] ?? 3) - (rank[b.severity] ?? 3));
  return problems;
}

export function computeToolShares(tools, key = 'calls') {
  const list = Array.isArray(tools) ? tools : [];
  const values = list.map(tool => {
    const raw =
      key === 'totalTokens'
        ? (tool.inputTokensEst ?? 0) + (tool.outputTokensEst ?? 0)
        : Number(tool[key] ?? 0);
    return Number.isFinite(raw) && raw > 0 ? raw : 0;
  });

  const total = values.reduce((sum, v) => sum + v, 0);
  const max = values.reduce((m, v) => (v > m ? v : m), 0);

  return list.map((tool, idx) => ({
    name: tool.name,
    calls: tool.calls ?? 0,
    value: values[idx],
    shareOfTotal: total > 0 ? values[idx] / total : 0,
    barRatio: max > 0 ? values[idx] / max : 0,
  }));
}

export function dedupeActivityText(event) {
  if (!event || typeof event !== 'object') return '';
  const name = String(event.name ?? '').trim();
  const nameLower = name.toLowerCase();
  const seen = new Set();
  if (nameLower) seen.add(nameLower);

  const kept = [];
  const rawParts = [
    ...String(event.preview ?? '')
      .split('·')
      .map(s => s.trim()),
    String(event.reason ?? '').trim(),
  ].filter(Boolean);

  for (const part of rawParts) {
    const key = part.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(part);
  }

  if (kept.length > 0) return kept.join(' · ');

  const site = String(event.site ?? '').trim();
  if (site && site.toLowerCase() !== nameLower) return site;
  return '';
}

function safeNonNegative(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function formatAxisTime(ts) {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  return new Date(ts).toTimeString().slice(0, 8);
}

function buildXLabels(points) {
  if (!points.length) return [];
  if (points.length === 1) return [formatAxisTime(points[0].ts)];
  const midIdx = Math.floor((points.length - 1) / 2);
  const idxs = points.length === 2 ? [0, 1] : [0, midIdx, points.length - 1];
  return idxs.map(i => formatAxisTime(points[i].ts));
}

function buildYTicks(maxVal) {
  const safeMax = safeNonNegative(maxVal);
  if (safeMax === 0) return [0, 0, 0];
  const mid = Math.round((safeMax / 2) * 10) / 10;
  return [0, mid, safeMax];
}

export function buildChartSeries(windowed, tab = 'requests') {
  const buckets = Array.isArray(windowed?.buckets) ? windowed.buckets : [];
  const rawPrevBuckets =
    (windowed?.window === '1m' || windowed?.window === '5m') && Array.isArray(windowed?.prevBuckets)
      ? windowed.prevBuckets
      : [];
  const lastIdx = buckets.length - 1;

  if (tab === 'latency') {
    const targetMs = 500;
    const points = buckets.map(b => {
      const latCount = safeNonNegative(b?.latencyCount);
      const ttftCount = safeNonNegative(b?.ttftCount);
      return {
        ts: Number.isFinite(Number(b?.ts)) ? Number(b.ts) : 0,
        toolMs: latCount > 0 ? safeNonNegative(b?.latencySumMs) / latCount : 0,
        ttftMs: ttftCount > 0 ? safeNonNegative(b?.ttftSumMs) / ttftCount : 0,
      };
    });
    const prevPoints = rawPrevBuckets.map(b => {
      const latCount = safeNonNegative(b?.latencyCount);
      const ttftCount = safeNonNegative(b?.ttftCount);
      return {
        ts: Number.isFinite(Number(b?.ts)) ? Number(b.ts) : 0,
        toolMs: latCount > 0 ? safeNonNegative(b?.latencySumMs) / latCount : 0,
        ttftMs: ttftCount > 0 ? safeNonNegative(b?.ttftSumMs) / ttftCount : 0,
      };
    });
    const combinedMax = safeNonNegative(windowed?.combinedMaxLatencyMs);
    const pointMax = points.reduce((m, p) => Math.max(m, p.toolMs, p.ttftMs), 0);
    const prevMax = prevPoints.reduce((m, p) => Math.max(m, p.toolMs, p.ttftMs), 0);
    const maxVal =
      points.length > 0 || prevPoints.length > 0
        ? Math.ceil(Math.max(combinedMax, pointMax, prevMax, targetMs))
        : safeNonNegative(combinedMax);
    return {
      tab: 'latency',
      kind: 'lines',
      points,
      prevPoints,
      maxVal,
      yTicks: buildYTicks(maxVal),
      xLabels: buildXLabels(points),
      targetMs,
    };
  }

  if (tab === 'tokens') {
    const toPoint = b => ({
      ts: Number.isFinite(Number(b?.ts)) ? Number(b.ts) : 0,
      total: safeNonNegative(b?.deliveredTokensEst) + safeNonNegative(b?.llmOutputTokensEst),
      saved: safeNonNegative(b?.tokensSavedEst),
    });
    const points = buckets.map(toPoint);
    const prevPoints = rawPrevBuckets.map(toPoint);
    const hasSaved = points.some(p => p.saved > 0);
    const rawMax = points.reduce((m, p) => Math.max(m, hasSaved ? p.total + p.saved : p.total), 0);
    const prevMax = prevPoints.reduce((m, p) => Math.max(m, p.total + p.saved), 0);
    const maxVal = Math.ceil(Math.max(rawMax, prevMax));
    return {
      tab: 'tokens',
      kind: 'bars',
      points,
      prevPoints,
      maxVal,
      yTicks: buildYTicks(maxVal),
      xLabels: buildXLabels(points),
      hasSaved,
    };
  }

  const points = buckets.map((b, idx) => ({
    ts: Number.isFinite(Number(b?.ts)) ? Number(b.ts) : 0,
    total: safeNonNegative(b?.requests),
    errors: safeNonNegative(b?.errors),
    incomplete: idx === lastIdx,
  }));
  const prevPoints = rawPrevBuckets.map(b => ({
    ts: Number.isFinite(Number(b?.ts)) ? Number(b.ts) : 0,
    total: safeNonNegative(b?.requests),
    errors: safeNonNegative(b?.errors),
  }));
  const hasErrors = points.some(p => p.errors > 0);
  const rawMax = points.reduce((m, p) => Math.max(m, p.total, p.errors), 0);
  const prevMax = prevPoints.reduce((m, p) => Math.max(m, p.total, p.errors), 0);
  const maxVal = Math.ceil(Math.max(rawMax, prevMax));
  return {
    tab: 'requests',
    kind: 'bars',
    points,
    prevPoints,
    maxVal,
    yTicks: buildYTicks(maxVal),
    xLabels: buildXLabels(points),
    hasErrors,
  };
}

export function formatChartTooltipData(series, index = 0) {
  const points = Array.isArray(series?.points) ? series.points : [];
  if (!points.length) {
    return { timeLabel: '', headline: '—', rows: [] };
  }
  const safeIdx = Math.max(0, Math.min(points.length - 1, Math.floor(Number.isFinite(index) ? index : 0)));
  const pt = points[safeIdx] || {};
  const prevPoints = Array.isArray(series?.prevPoints) ? series.prevPoints : [];
  const prevPt = safeIdx < prevPoints.length ? prevPoints[safeIdx] : null;
  const timeLabel = formatAxisTime(pt.ts);
  const rows = [];

  if (series?.tab === 'latency') {
    const toolMs = safeNonNegative(pt.toolMs);
    const ttftMs = safeNonNegative(pt.ttftMs);
    const primaryMs = toolMs > 0 ? toolMs : ttftMs;
    const headline = primaryMs > 0 ? `${formatExactInt(primaryMs)} ms` : '—';
    rows.push({ label: 'Tool avg', value: toolMs > 0 ? formatHonestMs(toolMs, 1) : '—' });
    rows.push({ label: 'TTFT avg', value: ttftMs > 0 ? formatHonestMs(ttftMs, 1) : '—' });
    if (prevPt) {
      const prevMs = safeNonNegative(prevPt.toolMs) || safeNonNegative(prevPt.ttftMs);
      rows.push({ label: 'Prev period', value: prevMs > 0 ? formatHonestMs(prevMs, 1) : '—' });
    }
    return { timeLabel, headline, rows };
  }

  if (series?.tab === 'tokens') {
    const total = safeNonNegative(pt.total);
    const saved = safeNonNegative(pt.saved);
    const headline = `~${formatExactInt(total)} tok`;
    if (saved > 0) rows.push({ label: 'Saved', value: formatExactInt(saved) });
    if (prevPt) {
      rows.push({ label: 'Prev period', value: `~${formatExactInt(safeNonNegative(prevPt.total))} tok` });
    }
    return { timeLabel, headline, rows };
  }

  const total = safeNonNegative(pt.total);
  const errors = safeNonNegative(pt.errors);
  const headline = `${formatExactInt(total)} req`;
  if (errors > 0) rows.push({ label: 'Errors', value: formatExactInt(errors) });
  if (pt.incomplete) rows.push({ label: 'Bucket', value: 'in progress' });
  if (prevPt) {
    rows.push({ label: 'Prev period', value: `${formatExactInt(safeNonNegative(prevPt.total))} req` });
  }
  return { timeLabel, headline, rows };
}

const NON_TIMED_EVENT_KINDS = new Set(['delivery', 'policy_block', 'http_error']);
const WARN_UPTIME_STATUSES = new Set(['reconnecting', 'connecting', 'degraded']);

export function formatActivityDuration(ev) {
  if (!ev || typeof ev !== 'object') return '—';
  if (NON_TIMED_EVENT_KINDS.has(ev.kind)) return '—';
  const ms = ev.durationMs;
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
  if ((ev.kind === 'rpc' || ev.kind === 'tool') && ms < 1) return '<1 ms';
  return formatHonestMs(ms, 1);
}

export function formatDeliverySaved(tokensSavedEst) {
  if (!Number.isFinite(tokensSavedEst) || tokensSavedEst <= 0) return '';
  return `${formatTruncatedCompact(tokensSavedEst)} saved`;
}

function formatExactInt(value) {
  return Math.round(Number.isFinite(value) ? value : 0).toLocaleString('en-US');
}

export function formatKpiTooltip(key, snapshot, windowed) {
  const safeSnap = snapshot || {};
  const totals = safeSnap.totals || {};
  const current = windowed?.current || {};
  const isSession = !windowed?.window || windowed.window === 'session';
  const lat = safeSnap.latency || {};
  const ttft = safeSnap.ttft || {};

  if (key === 'requests') {
    const reqs = current.requests ?? totals.requests ?? 0;
    const toolCalls = totals.toolCalls ?? 0;
    const inFlight = Array.isArray(safeSnap.inFlight) ? safeSnap.inFlight.length : 0;
    return isSession
      ? `${formatExactInt(reqs)} requests (${formatExactInt(toolCalls)} tool calls, ${formatExactInt(inFlight)} in-flight)`
      : `${formatExactInt(reqs)} requests in ${windowed.window} (${formatExactInt(inFlight)} in-flight)`;
  }

  if (key === 'errorRate') {
    const reqs = current.requests ?? totals.requests ?? 0;
    const errs = current.errors ?? totals.errors ?? 0;
    const { calls, failed, text } = toolErrorStats(isSession ? totals : current);
    const summary = calls
      ? `${formatExactInt(failed)} of ${formatExactInt(calls)} tool calls (${text})`
      : 'No tool calls';
    const range = isSession ? '' : ` in ${windowed.window}`;
    const allRequests = `${formatExactInt(errs)}/${formatExactInt(reqs)} all requests (${formatHonestPercent(errs, reqs).text})`;
    if (!isSession) return `${summary}${range} · ${allRequests}`;
    const breakdown = `${formatExactInt(totals.toolErrors)} tool, ${formatExactInt(totals.rpcErrors)} rpc, ${formatExactInt(totals.httpErrors)} http`;
    const blocks = totals.policyBlocks > 0 ? ` · ${formatExactInt(totals.policyBlocks)} blocked` : '';
    return `${summary} · ${allRequests} · ${breakdown}${blocks}`;
  }

  if (key === 'latency') {
    const count = lat.count ?? 0;
    if (count <= 0) return 'No completed calls yet · target 500 ms';
    return `p95 ${formatExactInt(lat.p95Ms)} ms · p50 ${formatExactInt(lat.p50Ms)} ms · avg ${formatExactInt(lat.avgMs)} ms · max ${formatExactInt(lat.maxMs)} ms (${formatExactInt(count)} calls) · target 500 ms`;
  }

  if (key === 'ttft') {
    const count = ttft.count ?? 0;
    if (count <= 0) return 'No LLM turns recorded · target 1.5 s';
    return `latest ${formatExactInt(ttft.latestMs)} ms · p50 ${formatExactInt(ttft.p50Ms)} ms · p95 ${formatExactInt(ttft.p95Ms)} ms (${formatExactInt(count)} turns) · target 1.5 s`;
  }

  if (key === 'tokens') {
    const inp = current.inputTokensEst ?? totals.inputTokensEst ?? 0;
    const out = current.outputTokensEst ?? totals.outputTokensEst ?? 0;
    const llm = current.llmOutputTokensEst ?? totals.llmOutputTokensEst ?? 0;
    const del = current.deliveredTokensEst ?? totals.deliveredTokensEst ?? 0;
    const delCount = current.deliveryCount ?? totals.deliveryCount ?? 0;
    const saved = current.tokensSavedEst ?? totals.tokensSavedEst ?? 0;
    const total =
      current.totalTokensEst ??
      totals.totalTokensEst ??
      del + llm;
    if (totals.deliveredTokensEst !== undefined)
      return `~${formatExactInt(total)} est. tokens (input ${formatExactInt(del)} · output ${formatExactInt(llm)}) · ${formatExactInt(saved)} saved`;
    const delPart = delCount > 0 ? ` · del ${formatExactInt(del)}` : '';
    return `~${formatExactInt(total)} est. tokens (in ${formatExactInt(inp)} · out ${formatExactInt(out)}${delPart} · llm ${formatExactInt(llm)}) · ${formatExactInt(saved)} saved`;
  }

  return '';
}

function mapUptimeEntryToTick(entry) {
  const status = String(entry?.status ?? '').toLowerCase();
  if (entry?.up === true || status === 'connected') return 'up';
  if (WARN_UPTIME_STATUSES.has(status)) return 'warn';
  return 'down';
}

export function buildUpstreamTicks(upstream, slots = 12) {
  const totalSlots = Math.max(1, Math.floor(Number.isFinite(slots) ? slots : 12));
  const history = Array.isArray(upstream?.uptimeHistory) ? upstream.uptimeHistory : [];
  if (history.length > 0) {
    const recent = history.slice(-totalSlots).map(mapUptimeEntryToTick);
    const padCount = Math.max(0, totalSlots - recent.length);
    return [...Array(padCount).fill('empty'), ...recent];
  }
  const status = String(upstream?.status ?? (upstream?.connected ? 'connected' : 'disconnected')).toLowerCase();
  const fallback =
    upstream?.connected || status === 'connected' ? 'up' : WARN_UPTIME_STATUSES.has(status) ? 'warn' : 'down';
  return [...Array(totalSlots - 1).fill('empty'), fallback];
}
