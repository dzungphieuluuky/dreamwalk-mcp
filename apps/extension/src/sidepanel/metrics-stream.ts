import { metricsOriginFor } from '../../../../packages/shared/lib/dashboard-url';

export interface SseEvent {
  event: string;
  data: unknown;
}

export interface StoredProxyAuth {
  uri?: string;
  token?: string;
}

export interface MetricsTotals {
  requests: number;
  toolCalls: number;
  errors: number;
  toolErrors: number;
  rpcErrors: number;
  httpErrors: number;
  inputChars: number;
  outputChars: number;
  inputTokensEst: number;
  outputTokensEst: number;
  llmOutputTokensEst?: number;
  deliveredTokensEst?: number;
  totalTokensEst?: number;
  tokensSavedEst: number;
  policyBlocks: number;
  errorRate: number;
}

export interface MetricsPercentiles {
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms?: number;
  maxMs: number;
  combinedMaxMs?: number;
  count: number;
}

export interface MetricsTtft extends MetricsPercentiles {
  latestMs: number;
  latestTokensPerSec: number;
  latestContextTokens: number;
}

export interface MetricsToolRow {
  name: string;
  provider: string;
  builtin?: boolean;
  calls: number;
  ok: number;
  toolErrors: number;
  rpcErrors: number;
  errorRate: number;
  totalDurationMs: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms?: number;
  maxMs: number;
  inputChars: number;
  outputChars: number;
  inputTokensEst: number;
  outputTokensEst: number;
}

export interface MetricsUpstreamRow {
  name: string;
  connected: boolean;
  tools: number;
  pending: number;
  reconnectAttempts?: number;
  builtin?: boolean;
  status: string;
  uptimeHistory?: Array<{ ts: number; up: boolean; status: string }>;
}

export interface MetricEvent {
  ts: number;
  kind: string;
  id?: string | number | null;
  method: string;
  name: string;
  provider: string;
  builtin?: boolean;
  status: string | number;
  errorCode?: string | null;
  exitCode?: number | null;
  durationMs: number;
  ttfbMs?: number;
  inputChars?: number;
  outputChars?: number;
  inputTokensEst?: number;
  outputTokensEst?: number;
  deliveredTokensEst?: number;
  tokensSavedEst?: number;
  site?: string | null;
  adapter?: string | null;
  preview?: string;
  reason?: string;
  subReason?: string;
}

export interface MetricsInFlight {
  token: number;
  id: string | number | null;
  method: string;
  name: string;
  site?: string | null;
  adapter?: string | null;
  preview?: string;
  startedAt: number;
}

export interface MetricsSnapshot {
  startedAt: number;
  now: number;
  totals: MetricsTotals;
  latency: MetricsPercentiles;
  ttft: MetricsTtft;
  inFlight: MetricsInFlight[];
  tools: MetricsToolRow[];
  upstreams: MetricsUpstreamRow[];
  buckets?: Array<Record<string, number>>;
  events: MetricEvent[];
}

const FRAME_SEPARATOR = /\r?\n\r?\n/;

function parseFrame(rawFrame: string): SseEvent | null {
  const lines = rawFrame.split(/\r?\n/);
  let event = 'message';
  const dataLines: string[] = [];

  for (const line of lines) {
    if (!line || line.startsWith(':')) continue;
    const colonIdx = line.indexOf(':');
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    const rawValue = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
    const value = rawValue.startsWith(' ') ? rawValue.slice(1) : rawValue;

    if (field === 'event' && value) event = value;
    else if (field === 'data') dataLines.push(value);
  }

  if (dataLines.length === 0) return null;
  try {
    return { event, data: JSON.parse(dataLines.join('\n')) };
  } catch {
    return null;
  }
}

export function parseSseChunk(buffer: string, chunk: string, onEvent: (ev: SseEvent) => void): string {
  let rest = buffer + chunk;

  while (true) {
    const match = FRAME_SEPARATOR.exec(rest);
    if (!match) break;

    const frame = rest.slice(0, match.index);
    rest = rest.slice(match.index + match[0].length);

    const parsed = parseFrame(frame);
    if (parsed) onEvent(parsed);
  }

  return rest;
}

export function formatCompactMs(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0 ms';
  if (value < 100) return `${Number(value.toFixed(1))} ms`;
  if (value < 1000) return `${Math.round(value)} ms`;
  return `${Number((value / 1000).toFixed(2))} s`;
}

export function formatCompactErrorRate(ratio: number): string {
  if (!Number.isFinite(ratio) || ratio <= 0) return '0.0%';
  const clamped = Math.min(1, ratio);
  return `${(clamped * 100).toFixed(1)}%`;
}

export interface HonestPercentResult {
  text: string;
  compact: string;
  rate: number | null;
  tone: 'muted' | 'warn' | 'error';
  smallBase: boolean;
}

function formatCompactWithUnit(value: number, divisor: number, unit: string): string {
  const tenths = Math.floor(value / (divisor / 10));
  const whole = Math.floor(tenths / 10);
  const rem = tenths % 10;
  return rem === 0 ? `${whole}${unit}` : `${whole}.${rem}${unit}`;
}

export function formatTruncatedCompact(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (value < 1000) return String(Math.floor(value));
  if (value < 1_000_000) return formatCompactWithUnit(value, 1000, 'k');
  return formatCompactWithUnit(value, 1_000_000, 'M');
}

export function formatHonestMs(ms: number | null | undefined, count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '—';
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1) return '<1 ms';
  if (ms >= 1000) return `${Number((ms / 1000).toFixed(2))} s`;
  if (ms >= 100) return `${Math.round(ms)} ms`;
  return `${Number(ms.toFixed(1))} ms`;
}

export function formatHonestPercent(errors: number, total: number): HonestPercentResult {
  const safeTotal = Number.isFinite(total) && total > 0 ? total : 0;
  const safeErrors = Number.isFinite(errors) && errors > 0 ? Math.min(errors, safeTotal || errors) : 0;

  if (safeTotal === 0) {
    return { text: '—', compact: '—', rate: null, tone: 'muted', smallBase: false };
  }
  if (safeErrors === 0) {
    return { text: '0%', compact: '0%', rate: 0, tone: 'muted', smallBase: false };
  }

  const rate = safeErrors / safeTotal;
  if (safeTotal < 5) {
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
  const tone = rate >= 0.05 ? 'error' : rate >= 0.01 ? 'warn' : 'muted';
  return { text, compact: text, rate, tone, smallBase: false };
}

export function resolveMetricsAuthHeader(
  serverUri: string | null | undefined,
  storedAuth?: StoredProxyAuth | null,
): Record<string, string> {
  const token = typeof storedAuth?.token === 'string' ? storedAuth.token.trim() : '';
  if (!token) return {};

  const targetOrigin = metricsOriginFor(serverUri, { metricsSupported: true });
  const authOrigin = metricsOriginFor(storedAuth?.uri, { metricsSupported: true });
  if (!targetOrigin || !authOrigin || targetOrigin !== authOrigin) return {};

  return { Authorization: `Bearer ${token}` };
}

export const DEFAULT_SIDEPANEL_THRESHOLDS = {
  minErrorSample: 5,
  minSlowSample: 5,
  minTtftSample: 1,
  globalErrorWarnRate: 0.01,
  globalErrorErrorRate: 0.05,
  toolErrorRate: 0.1,
  toolSlowP95Ms: 2000,
  slowTtftMs: 1500,
  stalledInFlightMs: 10_000,
};

export interface SidepanelProblemAction {
  label: string;
  target?: 'upstreams' | 'inFlight';
  subject?: string;
  filterType?: 'errors' | 'tool' | 'llm';
  filterValue?: string;
}

export interface SidepanelProblem {
  id: string;
  severity: 'error' | 'warn' | 'info';
  subject?: string;
  title: string;
  detail: string;
  action: SidepanelProblemAction;
}

export interface ToolShareEntry {
  name: string;
  calls: number;
  value: number;
  shareOfTotal: number;
  barRatio: number;
}

export function evaluateSidepanelProblems(
  snapshot: MetricsSnapshot | null | undefined,
  thresholds: Partial<typeof DEFAULT_SIDEPANEL_THRESHOLDS> = {},
): SidepanelProblem[] {
  const t = { ...DEFAULT_SIDEPANEL_THRESHOLDS, ...thresholds };
  if (!snapshot) return [];
  const now = Number.isFinite(snapshot.now) ? snapshot.now : Date.now();
  const problems: SidepanelProblem[] = [];

  for (const u of Array.isArray(snapshot.upstreams) ? snapshot.upstreams : []) {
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

  const totals = snapshot.totals;
  const totalReq = totals?.requests ?? 0;
  const totalErr = totals?.errors ?? 0;
  const globalRate = totalReq > 0 ? totalErr / totalReq : 0;
  if (totalReq >= t.minErrorSample && globalRate >= t.globalErrorWarnRate) {
    const pct = formatHonestPercent(totalErr, totalReq);
    problems.push({
      id: 'global-error-rate',
      severity: globalRate >= t.globalErrorErrorRate ? 'error' : 'warn',
      title: `Global error rate ${pct.text}`,
      detail: `${totalErr} of ${totalReq} requests failed`,
      action: { label: 'View errors', filterType: 'errors' },
    });
  }

  for (const tool of Array.isArray(snapshot.tools) ? snapshot.tools : []) {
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

  const ttft = snapshot.ttft;
  const ttftMs = ttft?.latestMs || ttft?.p95Ms || ttft?.avgMs || 0;
  if ((ttft?.count ?? 0) >= t.minTtftSample && ttftMs >= t.slowTtftMs) {
    problems.push({
      id: 'slow-ttft',
      severity: 'warn',
      title: `Slow TTFT (${formatHonestMs(ttftMs, ttft.count)})`,
      detail: `Latest time to first token exceeds ${formatHonestMs(t.slowTtftMs, 1)}`,
      action: { label: 'View LLM turns', filterType: 'llm' },
    });
  }

  for (const item of Array.isArray(snapshot.inFlight) ? snapshot.inFlight : []) {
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

  const rank: Record<SidepanelProblem['severity'], number> = { error: 0, warn: 1, info: 2 };
  problems.sort((a, b) => rank[a.severity] - rank[b.severity]);
  return problems;
}

export function computeToolShares(
  tools: MetricsToolRow[] | null | undefined,
  key: 'calls' | 'totalTokens' = 'calls',
): ToolShareEntry[] {
  const list = Array.isArray(tools) ? tools : [];
  const values = list.map(tool => {
    const raw =
      key === 'totalTokens' ? (tool.inputTokensEst ?? 0) + (tool.outputTokensEst ?? 0) : Number(tool.calls ?? 0);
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

export function dedupeActivityText(event: {
  name?: string;
  preview?: string;
  site?: string | null;
  adapter?: string | null;
  reason?: string;
}): string {
  if (!event || typeof event !== 'object') return '';
  const name = String(event.name ?? '').trim();
  const nameLower = name.toLowerCase();
  const seen = new Set<string>();
  if (nameLower) seen.add(nameLower);

  const kept: string[] = [];
  const rawParts = [
    ...String(event.preview ?? '')
      .split('·')
      .map(s => s.trim()),
    String(event.reason ?? '').trim(),
  ].filter(Boolean);

  for (const part of rawParts) {
    const k = part.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    kept.push(part);
  }

  if (kept.length > 0) return kept.join(' · ');

  const site = String(event.site ?? '').trim();
  if (site && site.toLowerCase() !== nameLower) return site;
  return '';
}
