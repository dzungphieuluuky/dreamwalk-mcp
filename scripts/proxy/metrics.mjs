import { isLocalBrowserTool } from './tool-args-gate.mjs';
import { extractAdapter, extractSite, parseObservation, redactString, summarizeToolCall } from './tool-log.mjs';

const MAX_TRACKED_TOOLS = 512;
const OTHER_TOOLS = '(other tools)';
const DEFAULT_MAX_EVENTS = 200;
const DEFAULT_MAX_BUCKETS = 600; // Current and previous five-minute windows at one bucket per second.
const DEFAULT_MAX_SAMPLES_PER_TOOL = 200;
const DEFAULT_TICK_MS = 1000;
const MAX_UPTIME_HISTORY = 12;
const UPTIME_TICK_INTERVAL_MS = 10_000;
const MAX_PREVIEW_CHARS = 160;
const MAX_REASON_CHARS = 200;
const SAFE_PREVIEW_TOOL_RE =
  /(?:^|\.)(?:sh|bash|shell|execute_command|start_process|read|edit|write|write_file|edit_file|read_file)$/i;

const round2 = value => (Number.isFinite(value) ? Math.round(value * 100) / 100 : 0);

const sanitizeText = (value, maxLen) =>
  redactString(String(value ?? ''))
    .replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, ' ')
    .trim()
    .slice(0, maxLen);

function safeToolPreview(name, args) {
  if (!args || typeof args !== 'object') return '';
  if (SAFE_PREVIEW_TOOL_RE.test(name)) return sanitizeText(summarizeToolCall(name, args), MAX_PREVIEW_CHARS);
  return '';
}

const finiteNonNegative = value => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);

function measureChars(value) {
  if (value === undefined || value === null) return 0;
  if (typeof value === 'string') return value.length;
  try {
    const json = JSON.stringify(value);
    return typeof json === 'string' ? json.length : 0;
  } catch {
    return 0;
  }
}

function measureResponseChars(response) {
  if (!response) return 0;
  if (response.error) return String(response.error.message ?? '').length;
  const content = response.result?.content;
  if (Array.isArray(content)) {
    let total = 0;
    for (const item of content) {
      if (item && typeof item.text === 'string') total += item.text.length;
      else total += measureChars(item);
    }
    return total;
  }
  return measureChars(response.result);
}

class SampleRing {
  constructor(capacity) {
    this.capacity = Math.max(0, capacity);
    this.buf = this.capacity > 0 ? new Float64Array(this.capacity) : null;
    this.head = 0;
    this.size = 0;
  }
  push(value) {
    if (this.capacity === 0) return;
    this.stats = null;
    this.buf[this.head] = value;
    this.head = (this.head + 1) % this.capacity;
    if (this.size < this.capacity) this.size += 1;
  }
  percentiles() {
    // Sorting ignores ring order. Reuse the summary until the next sample or reset.
    return (this.stats ??= computePercentiles(this.size ? Array.from(this.buf.subarray(0, this.size)) : []));
  }
  clear() {
    this.stats = null;
    this.head = 0;
    this.size = 0;
  }
}

function pushBounded(list, item, max) {
  if (max <= 0) return;
  list.push(item);
  if (list.length > max) list.splice(0, list.length - max);
}

function providerFromName(name) {
  if (typeof name !== 'string' || !name) return 'proxy';
  const dot = name.indexOf('.');
  return dot > 0 ? name.slice(0, dot) : 'proxy';
}

function createEmptyTotals() {
  return {
    requests: 0,
    modelCalls: 0,
    modelCallErrors: 0,
    toolCalls: 0,
    errors: 0,
    toolErrors: 0,
    toolRpcErrors: 0,
    rpcErrors: 0,
    httpErrors: 0,
    inputChars: 0,
    outputChars: 0,
    inputTokensEst: 0,
    outputTokensEst: 0,
    llmOutputTokensEst: 0,
    deliveredTokensEst: 0,
    deliveryCount: 0,
    tokensSavedEst: 0,
    policyBlocks: 0,
    errorClasses: Object.create(null),
  };
}

function createEmptyBucket(ts) {
  return {
    ts,
    requests: 0,
    modelCalls: 0,
    modelCallErrors: 0,
    toolCalls: 0,
    errors: 0,
    toolErrors: 0,
    toolRpcErrors: 0,
    httpErrors: 0,
    latencySumMs: 0,
    latencyCount: 0,
    inputTokensEst: 0,
    outputTokensEst: 0,
    llmOutputTokensEst: 0,
    deliveredTokensEst: 0,
    deliveryCount: 0,
    tokensSavedEst: 0,
    ttftSumMs: 0,
    ttftCount: 0,
  };
}

export function estimateTokens(chars) {
  return typeof chars === 'number' && Number.isFinite(chars) && chars > 0 ? Math.ceil(chars / 3) : 0;
}

export function computePercentiles(input) {
  const valid = [];
  if (Array.isArray(input)) {
    for (const sample of input) {
      if (typeof sample === 'number' && Number.isFinite(sample) && sample >= 0) valid.push(sample);
    }
  }
  const count = valid.length;
  if (count === 0) {
    return { avgMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0, count: 0 };
  }
  valid.sort((a, b) => a - b);
  let sum = 0;
  for (let i = 0; i < count; i += 1) sum += valid[i];
  const at = p => valid[Math.min(count - 1, Math.max(0, Math.ceil((p / 100) * count) - 1))];
  return {
    avgMs: round2(sum / count),
    p50Ms: round2(at(50)),
    p95Ms: round2(at(95)),
    p99Ms: round2(at(99)),
    maxMs: round2(valid[count - 1]),
    count,
  };
}

export function createMetricsCollector({
  now = () => Date.now(),
  maxEvents = DEFAULT_MAX_EVENTS,
  maxBuckets = DEFAULT_MAX_BUCKETS,
  maxSamplesPerTool = DEFAULT_MAX_SAMPLES_PER_TOOL,
  tickMs = DEFAULT_TICK_MS,
} = {}) {
  const safeNow = () => Number(now());
  const startedAt = safeNow();
  const maxGlobalSamples = Math.max(maxSamplesPerTool, 1000);

  let totals = createEmptyTotals();
  let buckets = [];
  let events = [];
  let latencySamples = new SampleRing(maxGlobalSamples);
  let ttftSamples = new SampleRing(maxGlobalSamples);
  let latestTtftMs = 0;
  let latestTokensPerSec = 0;
  let latestContextTokens = 0;
  let nextCallToken = 0;
  let tickTimer = null;
  let closed = false;

  const toolsMap = new Map();
  const inFlight = new Map();
  const upstreams = new Map();
  const subscribers = new Set();

  function emit(event) {
    if (subscribers.size === 0) return;
    for (const listener of Array.from(subscribers)) {
      try {
        listener(event);
      } catch {
        // Isolate failing subscribers so one broken listener cannot affect others.
      }
    }
  }

  function stopTickTimer() {
    if (tickTimer !== null) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  }

  function ensureTickTimer() {
    if (closed || tickTimer !== null || subscribers.size === 0 || !Number.isFinite(tickMs) || tickMs <= 0) return;
    tickTimer = setInterval(() => {
      if (closed || subscribers.size === 0) {
        stopTickTimer();
        return;
      }
      const nowTs = safeNow();
      for (const entry of upstreams.values()) {
        const last = entry.uptimeHistory[entry.uptimeHistory.length - 1];
        if (!last || nowTs - last.ts >= UPTIME_TICK_INTERVAL_MS) {
          pushBounded(
            entry.uptimeHistory,
            { ts: nowTs, up: entry.status === 'connected', status: entry.status },
            MAX_UPTIME_HISTORY,
          );
        }
      }
      emit({ type: 'tick', data: snapshot() });
    }, tickMs);
    tickTimer.unref?.();
  }

  function getBucket(tsMs) {
    const bucketTs = Math.floor(tsMs / 1000) * 1000;
    const last = buckets[buckets.length - 1];
    if (last && last.ts === bucketTs) return last;
    const created = createEmptyBucket(bucketTs);
    if (maxBuckets > 0) {
      if (last && bucketTs < last.ts) {
        const index = buckets.findIndex(b => b.ts >= bucketTs);
        if (buckets[index].ts === bucketTs) return buckets[index];
        buckets.splice(index, 0, created);
      } else {
        buckets.push(created);
      }
      if (buckets.length > maxBuckets) buckets.splice(0, buckets.length - maxBuckets);
    }
    return created;
  }

  function onRpcStart({ id, method, name, args, meta } = {}) {
    const token = ++nextCallToken;
    const safeMethod = typeof method === 'string' && method ? method : 'unknown';
    const isTool = safeMethod === 'tools/call';
    const label = typeof name === 'string' && name ? name : safeMethod;
    const preview = isTool ? safeToolPreview(label, args) : '';
    inFlight.set(token, {
      token,
      id: id ?? null,
      method: safeMethod,
      name: label,
      site: extractSite(meta) ?? null,
      adapter: extractAdapter(meta) ?? null,
      preview,
      startedAt: safeNow(),
    });
    return token;
  }

  function recordRequest(event, durationMs, known) {
    const { ts, status, errorClass, inputChars, outputChars, inputTokensEst, outputTokensEst } = event;
    const isTool = event.kind === 'tool';
    totals.requests += 1;
    if (isTool) totals.toolCalls += 1;
    if (status === 'tool_error') {
      totals.toolErrors += 1;
      totals.errors += 1;
    } else if (status === 'rpc_error') {
      totals.rpcErrors += 1;
      if (isTool) totals.toolRpcErrors += 1;
      totals.errors += 1;
    }
    if (isTool && errorClass && errorClass !== 'ok') {
      const safeClass =
        Object.prototype.hasOwnProperty.call(totals.errorClasses, errorClass) ||
        Object.keys(totals.errorClasses).length < 64
          ? errorClass
          : 'other';
      totals.errorClasses[safeClass] = (totals.errorClasses[safeClass] ?? 0) + 1;
    }
    totals.inputChars += inputChars;
    totals.outputChars += outputChars;
    totals.inputTokensEst += inputTokensEst;
    totals.outputTokensEst += outputTokensEst;

    latencySamples.push(durationMs);

    const bucket = getBucket(ts);
    bucket.requests += 1;
    if (isTool) {
      bucket.toolCalls += 1;
      if (status === 'tool_error') bucket.toolErrors += 1;
      if (status === 'rpc_error') bucket.toolRpcErrors += 1;
    }
    if (status !== 'ok') bucket.errors += 1;
    bucket.latencySumMs += durationMs;
    bucket.latencyCount += 1;
    bucket.inputTokensEst += inputTokensEst;
    bucket.outputTokensEst += outputTokensEst;

    if (isTool) {
      // Preserve names in bounded activity history. Only routed tools get individual sample rings.
      const trackedCount = toolsMap.size - (toolsMap.has(OTHER_TOOLS) ? 1 : 0);
      const tracked = known && (trackedCount < MAX_TRACKED_TOOLS || toolsMap.has(event.name));
      const name = tracked ? event.name : OTHER_TOOLS;
      if (!tracked) event.toolGroup = name;
      const provider = tracked ? event.provider : 'proxy';
      const builtin = tracked && event.builtin;
      let entry = toolsMap.get(name);
      if (!entry) {
        entry = {
          name,
          provider,
          builtin,
          calls: 0,
          ok: 0,
          toolErrors: 0,
          rpcErrors: 0,
          totalDurationMs: 0,
          samples: new SampleRing(maxSamplesPerTool),
          inputChars: 0,
          outputChars: 0,
          inputTokensEst: 0,
          outputTokensEst: 0,
        };
        toolsMap.set(name, entry);
      } else if (!entry.provider || entry.provider === 'proxy') {
        entry.provider = provider;
      }
      if (builtin) entry.builtin = true;
      entry.calls += 1;
      if (status === 'ok') entry.ok += 1;
      else if (status === 'tool_error') entry.toolErrors += 1;
      else entry.rpcErrors += 1;
      entry.totalDurationMs += durationMs;
      entry.inputChars += inputChars;
      entry.outputChars += outputChars;
      entry.inputTokensEst += inputTokensEst;
      entry.outputTokensEst += outputTokensEst;
      entry.samples.push(durationMs);
    }
    pushBounded(events, event, maxEvents);
    emit({ type: 'metric', data: event });
  }

  function onRpcEnd({ callToken, id, method, name, provider, builtin, args, meta, response, durationMs, ttfbMs } = {}) {
    const started = callToken !== undefined ? inFlight.get(callToken) : undefined;
    if (callToken !== undefined) inFlight.delete(callToken);

    const safeMethod = typeof method === 'string' && method ? method : started?.method || 'unknown';
    const isTool = safeMethod === 'tools/call';
    const label = typeof name === 'string' && name ? name : started?.name || safeMethod;
    const safeDuration = finiteNonNegative(durationMs) ?? 0;
    const rawTtfb = finiteNonNegative(ttfbMs);
    const safeTtfb = rawTtfb !== null ? Math.min(rawTtfb, safeDuration) : null;

    const obs = parseObservation(response, 0);
    const isRpcError = Boolean(!response || response.error);
    const isToolError = isTool && !isRpcError && Boolean(response?.result?.isError);
    const status = isRpcError ? 'rpc_error' : isToolError ? 'tool_error' : 'ok';
    const rawErrorClass = response?.result?.structuredContent?.errorClass;
    const errorClass = typeof rawErrorClass === 'string' && rawErrorClass ? rawErrorClass : null;

    const inputChars = isTool ? measureChars(args) : 0;
    const outputChars = isTool ? measureResponseChars(response) : 0;
    const inputTokensEst = estimateTokens(inputChars);
    const outputTokensEst = estimateTokens(outputChars);

    const ts = safeNow();
    const resolvedProvider =
      typeof provider === 'string' && provider ? provider : isTool ? providerFromName(label) : 'proxy';
    const isBuiltin = Boolean(builtin);


    const preview = isTool ? safeToolPreview(label, args) || started?.preview || '' : '';
    const reason =
      status === 'rpc_error'
        ? sanitizeText(response?.error?.message ?? obs.error_code ?? 'RPC_ERROR', MAX_REASON_CHARS)
        : status === 'tool_error'
          ? obs.error_code || 'TOOL_ERROR'
          : undefined;

    const event = {
      ts,
      kind: isTool ? 'tool' : 'rpc',
      id: id ?? started?.id ?? null,
      method: safeMethod,
      name: label,
      provider: resolvedProvider,
      builtin: isBuiltin,
      status,
      errorCode: obs.error_code ?? null,
      exitCode: obs.exit_code ?? null,
      ...(errorClass ? { errorClass } : {}),
      durationMs: round2(safeDuration),
      ...(safeTtfb !== null ? { ttfbMs: round2(safeTtfb) } : {}),
      inputChars,
      outputChars,
      inputTokensEst,
      outputTokensEst,
      site: extractSite(meta) ?? started?.site ?? null,
      adapter: extractAdapter(meta) ?? started?.adapter ?? null,
      preview,
      ...(reason ? { reason } : {}),
    };

    recordRequest(event, safeDuration, provider !== null);
    const rawBytes = finiteNonNegative(response?.result?.structuredContent?.rawBytes);
    if (
      isTool &&
      response?.result?.structuredContent?.truncated === true &&
      rawBytes !== null &&
      rawBytes > outputChars
    ) {
      const saved = Math.max(0, Math.round(estimateTokens(rawBytes) - outputTokensEst));
      if (saved > 0) {
        totals.tokensSavedEst += saved;
        getBucket(ts).tokensSavedEst += saved;
      }
    }
    return event;
  }

  function onHttpError({ status, path, reason } = {}) {
    const safeStatus = Number.isInteger(status) ? status : Number(status) || 0;
    const safePath = sanitizeText(path ?? '/', MAX_PREVIEW_CHARS);
    const safeReason = sanitizeText(reason ?? '', MAX_REASON_CHARS);

    totals.requests += 1;
    totals.httpErrors += 1;
    totals.errors += 1;

    const ts = safeNow();
    const bucket = getBucket(ts);
    bucket.requests += 1;
    bucket.httpErrors += 1;
    bucket.errors += 1;

    const event = {
      ts,
      kind: 'http_error',
      id: null,
      method: 'HTTP',
      name: `${safeStatus} ${safePath}`.trim(),
      provider: 'proxy',
      builtin: false,
      status: safeStatus,
      durationMs: 0,
      preview: safePath,
      reason: safeReason,
    };

    pushBounded(events, event, maxEvents);
    emit({ type: 'metric', data: event });
    return event;
  }

  function onUpstreamState(name, state = {}) {
    if (typeof name !== 'string' || !name) return;
    const connected = Boolean(state?.connected);
    const status =
      typeof state?.status === 'string' && state.status
        ? sanitizeText(state.status, 40)
        : connected
          ? 'connected'
          : 'disconnected';
    const up = status === 'connected';
    const prev = upstreams.get(name);
    const uptimeHistory = Array.isArray(prev?.uptimeHistory) ? prev.uptimeHistory.slice() : [];
    const last = uptimeHistory[uptimeHistory.length - 1];
    if (!prev || uptimeHistory.length === 0 || last.status !== status || last.up !== up) {
      pushBounded(uptimeHistory, { ts: safeNow(), up, status }, MAX_UPTIME_HISTORY);
    }
    const entry = {
      name,
      connected,
      tools: finiteNonNegative(state?.tools) !== null ? Math.floor(state.tools) : 0,
      pending: finiteNonNegative(state?.pending) !== null ? Math.floor(state.pending) : 0,
      reconnectAttempts: finiteNonNegative(state?.reconnectAttempts) !== null ? Math.floor(state.reconnectAttempts) : 0,
      builtin: Boolean(state?.builtin),
      status,
      uptimeHistory,
    };
    upstreams.set(name, entry);
    emit({
      type: 'upstream',
      data: { ...entry, uptimeHistory: uptimeHistory.map(item => ({ ...item })) },
    });
  }

  function onClientMetrics(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;

    const kind = payload.kind;
    const site = extractSite({ 'dreamwalk/site': payload.site }) ?? null;
    const adapter = extractAdapter({ 'dreamwalk/adapter': payload.adapter }) ?? null;

    // Validation happens before dispatch. Never infer model mistakes from RPC or shell results.
    if (kind === 'model_call') {
      if (!['valid', 'invalid_args', 'unknown_tool', 'malformed'].includes(payload.outcome)) return;
      const bucket = getBucket(safeNow());
      totals.modelCalls++;
      bucket.modelCalls++;
      if (payload.outcome !== 'valid') {
        totals.modelCallErrors++;
        bucket.modelCallErrors++;
      }
      return;
    }

    if (kind === 'delivery') {
      const rawChars = finiteNonNegative(payload.rawChars) ?? 0;
      const deliveredChars = finiteNonNegative(payload.deliveredChars) ?? 0;
      const deliveredTokens = Math.round(finiteNonNegative(payload.estInputTokens) ?? estimateTokens(deliveredChars));
      const rawTokens = Math.round(finiteNonNegative(payload.estRawTokens) ?? estimateTokens(rawChars));
      const savedTokens = Math.max(0, rawTokens - deliveredTokens);
      const sessionEstTokens = finiteNonNegative(payload.sessionEstTokens);
      const deliveryMode =
        typeof payload.deliveryMode === 'string' && payload.deliveryMode
          ? sanitizeText(payload.deliveryMode, 32)
          : 'file';

      const ts = safeNow();
      const bucket = getBucket(ts);
      totals.deliveredTokensEst += deliveredTokens;
      totals.deliveryCount += 1;
      totals.tokensSavedEst += savedTokens;
      bucket.deliveredTokensEst += deliveredTokens;
      bucket.deliveryCount += 1;
      bucket.tokensSavedEst += savedTokens;

      const preview = sanitizeText(
        [deliveryMode, savedTokens > 0 ? `${savedTokens}t saved` : '', adapter || site].filter(Boolean).join(' · '),
        MAX_PREVIEW_CHARS,
      );
      const event = {
        ts,
        kind: 'delivery',
        id: null,
        method: 'delivery',
        name: deliveryMode,
        provider: adapter || 'client',
        builtin: false,
        status: 'ok',
        durationMs: 0,
        rawChars: Math.round(rawChars),
        deliveredChars: Math.round(deliveredChars),
        deliveredTokensEst: deliveredTokens,
        tokensSavedEst: savedTokens,
        ...(sessionEstTokens !== null ? { sessionEstTokens: Math.round(sessionEstTokens) } : {}),
        deliveryMode,
        site,
        adapter,
        preview,
      };
      pushBounded(events, event, maxEvents);
      emit({ type: 'metric', data: event });
      return;
    }

    if (kind === 'local_tool') {
      const name = typeof payload.name === 'string' ? sanitizeText(payload.name, MAX_PREVIEW_CHARS) : '';
      if (!name) return;
      const ok = payload.ok !== false;
      const status = ok ? 'ok' : 'tool_error';
      const durationMs = finiteNonNegative(payload.durationMs) ?? 0;
      const inputChars = finiteNonNegative(payload.inputChars) ?? 0;
      const outputChars = finiteNonNegative(payload.outputChars) ?? 0;
      const inputTokensEst = estimateTokens(inputChars);
      const outputTokensEst = estimateTokens(outputChars);
      const errorCode = !ok
        ? typeof payload.errorCode === 'string' && payload.errorCode
          ? sanitizeText(payload.errorCode, 64)
          : 'TOOL_ERROR'
        : null;

      const ts = safeNow();
      const preview = sanitizeText([adapter, site].filter(Boolean).join(' · ') || name, MAX_PREVIEW_CHARS);
      const event = {
        ts,
        kind: 'tool',
        id: null,
        method: 'tools/call',
        name,
        provider: 'browser',
        builtin: false,
        status,
        errorCode,
        exitCode: null,
        durationMs: round2(durationMs),
        inputChars,
        outputChars,
        inputTokensEst,
        outputTokensEst,
        site,
        adapter,
        preview,
        ...(!ok && errorCode ? { reason: errorCode } : {}),
      };
      recordRequest(event, durationMs, isLocalBrowserTool(name));
      return;
    }

    if (kind === 'policy_block') {
      const name = typeof payload.name === 'string' ? sanitizeText(payload.name, MAX_PREVIEW_CHARS) : '';
      if (!name) return;
      totals.policyBlocks += 1;
      const reason = sanitizeText(payload.reason || payload.subReason || 'blocked', MAX_REASON_CHARS);
      const subReason =
        typeof payload.subReason === 'string' && payload.subReason
          ? sanitizeText(payload.subReason, MAX_REASON_CHARS)
          : undefined;
      const ts = safeNow();
      const preview = sanitizeText([adapter, site].filter(Boolean).join(' · ') || name, MAX_PREVIEW_CHARS);
      const event = {
        ts,
        kind: 'policy_block',
        id: null,
        method: 'policy_block',
        name,
        provider: adapter || 'client',
        builtin: false,
        status: 'blocked',
        durationMs: 0,
        site,
        adapter,
        preview,
        reason,
        ...(subReason ? { subReason } : {}),
      };
      pushBounded(events, event, maxEvents);
      emit({ type: 'metric', data: event });
      return;
    }

    if (kind !== 'llm_turn') return;

    const ttftMs = finiteNonNegative(payload.ttftMs);
    const generationMs = finiteNonNegative(payload.generationMs);
    const estOutputTokens = finiteNonNegative(payload.estOutputTokens);
    const tokensPerSec = finiteNonNegative(payload.tokensPerSec);
    const contextTokens = finiteNonNegative(payload.contextTokens);
    const rawChars = finiteNonNegative(payload.rawChars) ?? 0;
    const deliveredChars = finiteNonNegative(payload.deliveredChars) ?? 0;
    const savedTokens = rawChars > deliveredChars ? Math.max(0, estimateTokens(rawChars) - estimateTokens(deliveredChars)) : 0;

    const ts = safeNow();
    const bucket = getBucket(ts);

    const roundedOutputTokens = estOutputTokens !== null ? Math.round(estOutputTokens) : 0;
    totals.tokensSavedEst += savedTokens;
    bucket.tokensSavedEst += savedTokens;
    if (estOutputTokens !== null) {
      totals.llmOutputTokensEst += roundedOutputTokens;
      bucket.llmOutputTokensEst += roundedOutputTokens;
    }

    if (ttftMs !== null) {
      ttftSamples.push(ttftMs);
      latestTtftMs = round2(ttftMs);
      bucket.ttftSumMs += ttftMs;
      bucket.ttftCount += 1;
    }
    if (tokensPerSec !== null) latestTokensPerSec = round2(tokensPerSec);
    if (contextTokens !== null) latestContextTokens = Math.round(contextTokens);

    const preview = sanitizeText([adapter, site].filter(Boolean).join(' · ') || 'llm_turn', MAX_PREVIEW_CHARS);
    const event = {
      ts,
      kind: 'llm_turn',
      id: null,
      method: 'llm_turn',
      name: adapter || site || 'LLM turn',
      provider: adapter || 'client',
      builtin: false,
      status: 'ok',
      durationMs: ttftMs !== null ? round2(ttftMs) : 0,
      ...(ttftMs !== null ? { ttfbMs: round2(ttftMs) } : {}),
      ...(generationMs !== null ? { generationMs: round2(generationMs) } : {}),
      outputTokensEst: roundedOutputTokens,
      tokensPerSec: tokensPerSec !== null ? round2(tokensPerSec) : 0,
      contextTokens: contextTokens !== null ? Math.round(contextTokens) : 0,
      tokensSavedEst: savedTokens,
      site,
      adapter,
      preview,
    };

    pushBounded(events, event, maxEvents);
    emit({ type: 'metric', data: event });
  }

  function snapshot(extra) {
    const latencyPct = latencySamples.percentiles();
    const ttftPct = ttftSamples.percentiles();
    const tools = Array.from(toolsMap.values())
      .map(t => {
        const pct = t.samples.percentiles();
        const toolErrs = t.toolErrors + t.rpcErrors;
        return {
          name: t.name,
          provider: t.provider,
          builtin: t.builtin,
          calls: t.calls,
          ok: t.ok,
          toolErrors: t.toolErrors,
          rpcErrors: t.rpcErrors,
          errorRate: t.calls > 0 ? toolErrs / t.calls : 0,
          totalDurationMs: round2(t.totalDurationMs),
          avgMs: pct.avgMs,
          p50Ms: pct.p50Ms,
          p95Ms: pct.p95Ms,
          p99Ms: pct.p99Ms,
          maxMs: pct.maxMs,
          inputChars: t.inputChars,
          outputChars: t.outputChars,
          inputTokensEst: t.inputTokensEst,
          outputTokensEst: t.outputTokensEst,
        };
      })
      .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name));

    const snap = {
      startedAt,
      now: safeNow(),
      totals: {
        ...totals,
        errorClasses: { ...totals.errorClasses },
        totalTokensEst: totals.deliveredTokensEst + totals.llmOutputTokensEst,
        errorRate: totals.requests > 0 ? Math.min(1, totals.errors / totals.requests) : 0,
        modelCallErrorRate: totals.modelCalls ? totals.modelCallErrors / totals.modelCalls : null,
        toolErrorRate: totals.toolCalls > 0 ? Math.min(1, (totals.toolErrors + totals.toolRpcErrors) / totals.toolCalls) : 0,
      },
      latency: {
        ...latencyPct,
        combinedMaxMs: round2(Math.max(latencyPct.maxMs, ttftPct.maxMs)),
      },
      ttft: {
        avgMs: ttftPct.avgMs,
        p50Ms: ttftPct.p50Ms,
        p95Ms: ttftPct.p95Ms,
        maxMs: ttftPct.maxMs,
        count: ttftPct.count,
        latestMs: latestTtftMs,
        latestTokensPerSec,
        latestContextTokens,
      },
      inFlight: Array.from(inFlight.values()).map(item => ({ ...item })),
      tools,
      upstreams: Array.from(upstreams.values()).map(u => ({
        ...u,
        uptimeHistory: Array.isArray(u.uptimeHistory) ? u.uptimeHistory.map(item => ({ ...item })) : [],
      })),
      buckets: buckets.map(b => ({ ...b })),
      events: events.map(e => ({ ...e })),
    };
    return extra && typeof extra === 'object' ? { ...snap, ...extra } : snap;
  }

  function reset() {
    totals = createEmptyTotals();
    buckets = [];
    events = [];
    latencySamples.clear();
    ttftSamples.clear();
    latestTtftMs = 0;
    latestTokensPerSec = 0;
    latestContextTokens = 0;
    toolsMap.clear();
    const nowTs = safeNow();
    for (const entry of upstreams.values()) {
      entry.uptimeHistory = [{ ts: nowTs, up: entry.status === 'connected', status: entry.status }];
    }
    emit({ type: 'reset', data: snapshot() });
  }

  function subscribe(listener) {
    if (typeof listener !== 'function' || closed) return () => {};
    subscribers.add(listener);
    ensureTickTimer();
    return () => {
      subscribers.delete(listener);
      if (subscribers.size === 0) stopTickTimer();
    };
  }

  function close() {
    closed = true;
    stopTickTimer();
    subscribers.clear();
  }

  return {
    onRpcStart,
    onRpcEnd,
    onHttpError,
    onUpstreamState,
    onClientMetrics,
    snapshot,
    reset,
    subscribe,
    close,
  };
}
