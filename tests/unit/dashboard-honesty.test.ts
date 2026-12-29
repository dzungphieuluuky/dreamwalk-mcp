import http from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  EXPECTED_QA_ANSWERS,
  QA_NOW,
  createKnownTotalsFixture,
  type QaMetricsSnapshot,
  type QaToolRow,
} from '../fixtures/dashboard-qa-fixture';

interface HonestPercentResult {
  text: string;
  compact?: string;
  rate: number | null;
  tone: 'muted' | 'warn' | 'error' | string;
  smallBase: boolean;
}

interface DeltaResult {
  text: string;
  tone: 'good' | 'bad' | 'muted' | string;
  smallBase: boolean;
}

interface ProblemAction {
  label?: string;
  filterType?: string;
  filterValue?: string;
  [key: string]: unknown;
}

interface ProblemItem {
  id?: string;
  severity: 'error' | 'warn' | 'info' | string;
  title?: string;
  message?: string;
  detail?: string;
  action?: ProblemAction;
  [key: string]: unknown;
}

interface WindowTotals {
  requests: number;
  errors: number;
  inputTokensEst?: number;
  outputTokensEst?: number;
  llmOutputTokensEst?: number;
  totalTokensEst: number;
  [key: string]: unknown;
}

interface WindowSelection {
  window?: string;
  current: WindowTotals;
  previous?: WindowTotals | null;
  combinedMaxLatencyMs?: number;
  [key: string]: unknown;
}

interface ToolShareEntry {
  name: string;
  calls?: number;
  shareOfTotal: number;
  barRatio: number;
  [key: string]: unknown;
}

interface FormattersModule {
  formatTruncatedCompact(value: number): string;
  formatHonestMs(ms: number | null | undefined, count: number): string;
  formatHonestPercent(errors: number, total: number): HonestPercentResult;
}

interface DashboardModelModule extends FormattersModule {
  formatDelta(current: number, previous: number, opts?: { lowerIsBetter?: boolean; neutral?: boolean }): DeltaResult;
  evaluateProblems(snapshot: QaMetricsSnapshot, thresholds?: Record<string, number>): ProblemItem[];
  selectWindow(snapshot: QaMetricsSnapshot, windowKey: '1m' | '5m' | 'session'): WindowSelection;
  computeToolShares(tools: QaToolRow[]): ToolShareEntry[];
  dedupeActivityText(event: { name?: string; preview?: string; site?: string | null; adapter?: string | null }): string;
}

interface MetricsCollector {
  onClientMetrics(payload: Record<string, unknown>): void;
  snapshot(): {
    totals: Record<string, number>;
    latency: Record<string, number>;
    ttft: Record<string, number>;
    buckets: Array<Record<string, number>>;
    [key: string]: unknown;
  };
  reset(): void;
  close(): void;
}

interface MetricsModule {
  createMetricsCollector(opts?: { now?: () => number }): MetricsCollector;
}

interface ProxyServerInstance {
  start(): Promise<{ host: string; port: number; endpoint: string; dashboardUrl?: string }>;
  close(): Promise<void>;
}

interface TransportsModule {
  createProxyServer(opts: {
    manager: { servers: Map<string, unknown>; handleRequest(req: Record<string, unknown>): Promise<unknown> };
    metrics?: MetricsCollector | null;
    host?: string;
    port?: number;
    outputTransport?: 'sse' | 'streamableHttp' | 'ws';
    dashboard?: boolean;
  }): ProxyServerInstance;
}

const DASHBOARD_MODEL_SPEC = pathToFileURL(resolve('scripts/proxy/dashboard/dashboard-model.mjs')).href;
const SIDEPANEL_METRICS_SPEC = '../../apps/extension/src/sidepanel/metrics-stream.ts';
const PROXY_METRICS_SPEC = pathToFileURL(resolve('scripts/proxy/metrics.mjs')).href;
const PROXY_TRANSPORTS_SPEC = pathToFileURL(resolve('scripts/proxy/transports.mjs')).href;

async function loadDashboardModel(): Promise<DashboardModelModule> {
  return (await import(/* @vite-ignore */ DASHBOARD_MODEL_SPEC)) as DashboardModelModule;
}

async function loadSidepanelMetrics(): Promise<FormattersModule> {
  return (await import(/* @vite-ignore */ SIDEPANEL_METRICS_SPEC)) as FormattersModule;
}

async function loadProxyMetrics(): Promise<MetricsModule> {
  return (await import(/* @vite-ignore */ PROXY_METRICS_SPEC)) as MetricsModule;
}

async function loadProxyTransports(): Promise<TransportsModule> {
  return (await import(/* @vite-ignore */ PROXY_TRANSPORTS_SPEC)) as TransportsModule;
}

function httpGet(
  port: number,
  path: string,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method: 'GET',
        path,
        headers: { Host: `127.0.0.1:${port}` },
      },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          resolveReq({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', rejectReq);
    req.end();
  });
}

function problemText(problem: ProblemItem): string {
  return JSON.stringify(problem);
}

const servers: ProxyServerInstance[] = [];
const collectors: MetricsCollector[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    await servers.pop()?.close();
  }
  while (collectors.length > 0) {
    collectors.pop()?.close();
  }
});

describe.each([
  { label: 'dashboard-model.mjs', load: loadDashboardModel },
  { label: 'metrics-stream.ts', load: loadSidepanelMetrics },
])('honest formatters ($label)', ({ load }) => {
  it('formatTruncatedCompact truncates without ever rounding up', async () => {
    const mod = await load();
    expect(typeof mod.formatTruncatedCompact).toBe('function');
    expect(mod.formatTruncatedCompact(999)).toBe('999');
    expect(mod.formatTruncatedCompact(1_000)).toBe('1k');
    expect(mod.formatTruncatedCompact(1_299)).toBe('1.2k');
    expect(mod.formatTruncatedCompact(999_999)).toBe('999.9k');
    expect(mod.formatTruncatedCompact(1_000_000)).toBe('1M');
    expect(mod.formatTruncatedCompact(1_999_999)).toBe('1.9M');
    expect(mod.formatTruncatedCompact(0)).toBe('0');
    expect(mod.formatTruncatedCompact(-5)).toBe('0');
    expect(mod.formatTruncatedCompact(Number.NaN)).toBe('0');
  });

  it('formatHonestMs returns em-dash for empty/invalid values and formats valid durations', async () => {
    const mod = await load();
    expect(typeof mod.formatHonestMs).toBe('function');
    expect(mod.formatHonestMs(100, 0)).toBe('—');
    expect(mod.formatHonestMs(0, 0)).toBe('—');
    expect(mod.formatHonestMs(null, 2)).toBe('—');
    expect(mod.formatHonestMs(undefined, 2)).toBe('—');
    expect(mod.formatHonestMs(Number.NaN, 1)).toBe('—');
    expect(mod.formatHonestMs(-10, 1)).toBe('—');
    expect(mod.formatHonestMs(42.5, 1)).toBe('42.5 ms');
    expect(mod.formatHonestMs(156, 1)).toBe('156 ms');
    expect(mod.formatHonestMs(1850, 2)).toBe('1.85 s');
  });

  it('formatHonestPercent surfaces sample size and honesty tones', async () => {
    const mod = await load();
    expect(typeof mod.formatHonestPercent).toBe('function');
    expect(mod.formatHonestPercent(0, 0)).toMatchObject({
      text: '—',
      rate: null,
      tone: 'muted',
      smallBase: false,
    });
    expect(mod.formatHonestPercent(0, 10)).toMatchObject({
      text: '0%',
      rate: 0,
      tone: 'muted',
      smallBase: false,
    });
    expect(mod.formatHonestPercent(1, 2)).toMatchObject({
      text: '1/2 (50.0%)',
      compact: '1/2',
      rate: 0.5,
      tone: 'muted',
      smallBase: true,
    });
    expect(mod.formatHonestPercent(1, 2000)).toMatchObject({
      text: '<0.1%',
      rate: 0.0005,
      tone: 'muted',
      smallBase: false,
    });
    expect(mod.formatHonestPercent(2, 100)).toMatchObject({
      text: '2.0%',
      rate: 0.02,
      tone: 'warn',
      smallBase: false,
    });
    expect(mod.formatHonestPercent(3, 20)).toMatchObject({
      text: '15.0%',
      rate: 0.15,
      tone: 'error',
      smallBase: false,
    });
  });
});

describe('dashboard-model.mjs honesty helpers', () => {
  it('formatDelta handles small base, lowerIsBetter, and neutral options honestly', async () => {
    const mod = await loadDashboardModel();
    expect(mod.formatDelta(0, 3)).toMatchObject({
      text: 'was 3',
      smallBase: true,
      tone: 'muted',
    });
    expect(mod.formatDelta(5, 2, { lowerIsBetter: true })).toMatchObject({
      text: 'was 2',
      smallBase: true,
      tone: 'muted',
    });

    const improved = mod.formatDelta(5, 10, { lowerIsBetter: true });
    expect(improved.smallBase).toBe(false);
    expect(improved.tone).toBe('good');

    const regressed = mod.formatDelta(15, 10, { lowerIsBetter: true });
    expect(regressed.smallBase).toBe(false);
    expect(regressed.tone).toBe('bad');

    const neutral = mod.formatDelta(20, 10, { neutral: true });
    expect(neutral.smallBase).toBe(false);
    expect(neutral.tone).toBe('muted');
  });

  it('evaluateProblems flags every known issue in QA fixture and skips healthy/small-base rows', async () => {
    const mod = await loadDashboardModel();
    const problems = mod.evaluateProblems(createKnownTotalsFixture());

    const disconnected = problems.find(p => p.severity === 'error' && problemText(p).includes('broken-mcp'));
    expect(disconnected).toBeDefined();
    expect(disconnected?.action).toBeDefined();

    const healthyDreamwalk = problems.find(p => problemText(p).includes('dreamwalk'));
    expect(healthyDreamwalk).toBeUndefined();

    const globalError = problems.find(p => p.severity === 'error' && p.action?.filterType === 'errors');
    expect(globalError).toBeDefined();
    expect(problemText(globalError ?? { severity: '' })).toContain('15.0%');

    const flakyError = problems.find(
      p => p.severity === 'error' && p.action?.filterType === 'tool' && p.action?.filterValue === 'sample.flaky',
    );
    expect(flakyError).toBeDefined();

    const flakySlow = problems.find(
      p => p.severity === 'warn' && p.action?.filterType === 'tool' && p.action?.filterValue === 'sample.flaky',
    );
    expect(flakySlow).toBeDefined();

    expect(problems.find(p => problemText(p).includes('sample.tiny'))).toBeUndefined();
    expect(problems.find(p => problemText(p).includes('sample.fast'))).toBeUndefined();

    const slowTtft = problems.find(p => p.severity === 'warn' && p.action?.filterType === 'llm');
    expect(slowTtft).toBeDefined();
    expect(problemText(slowTtft ?? { severity: '' })).toMatch(/1\.85\s*s|1850/);

    const stalled = problems.find(p => p.severity === 'warn' && problemText(p).includes('sample.slow'));
    expect(stalled).toBeDefined();
  });

  it('evaluateProblems returns [] on an empty / all-healthy snapshot', async () => {
    const mod = await loadDashboardModel();
    const healthy: QaMetricsSnapshot = {
      startedAt: QA_NOW - 60_000,
      now: QA_NOW,
      upstreams: [
        {
          name: 'dreamwalk',
          connected: true,
          tools: 4,
          pending: 0,
          reconnectAttempts: 0,
          builtin: true,
          status: 'connected',
        },
      ],
      tools: [
        {
          name: 'sample.fast',
          provider: 'sample',
          builtin: false,
          calls: 10,
          ok: 10,
          toolErrors: 0,
          rpcErrors: 0,
          errorRate: 0,
          totalDurationMs: 400,
          avgMs: 40,
          p50Ms: 38,
          p95Ms: 80,
          p99Ms: 90,
          maxMs: 95,
          inputChars: 300,
          outputChars: 600,
          inputTokensEst: 100,
          outputTokensEst: 200,
        },
      ],
      totals: {
        requests: 10,
        toolCalls: 10,
        errors: 0,
        toolErrors: 0,
        rpcErrors: 0,
        httpErrors: 0,
        policyBlocks: 0,
        errorRate: 0,
        inputChars: 300,
        outputChars: 600,
        inputTokensEst: 100,
        outputTokensEst: 200,
        llmOutputTokensEst: 0,
        totalTokensEst: 300,
        tokensSavedEst: 0,
      },
      latency: { avgMs: 40, p50Ms: 38, p95Ms: 80, p99Ms: 90, maxMs: 95, combinedMaxMs: 95, count: 10 },
      ttft: {
        avgMs: 0,
        p50Ms: 0,
        p95Ms: 0,
        maxMs: 0,
        count: 0,
        latestMs: 0,
        latestTokensPerSec: 0,
        latestContextTokens: 0,
      },
      inFlight: [],
      buckets: [],
      events: [],
    };
    expect(mod.evaluateProblems(healthy)).toEqual([]);
  });

  it('selectWindow slices 1m, 5m, and session windows and reconciles combinedMaxLatencyMs and totalTokensEst', async () => {
    const mod = await loadDashboardModel();
    const fixture = createKnownTotalsFixture();

    const w1m = mod.selectWindow(fixture, '1m');
    expect(w1m.current).toMatchObject(EXPECTED_QA_ANSWERS.windows['1m'].current);
    expect(w1m.previous).toMatchObject(EXPECTED_QA_ANSWERS.windows['1m'].previous);

    const w5m = mod.selectWindow(fixture, '5m');
    expect(w5m.current).toMatchObject(EXPECTED_QA_ANSWERS.windows['5m'].current);
    expect(w5m.previous).toMatchObject(EXPECTED_QA_ANSWERS.windows['5m'].previous);

    const wSession = mod.selectWindow(fixture, 'session');
    expect(wSession.current).toMatchObject(EXPECTED_QA_ANSWERS.windows.session.current);
    expect(wSession.combinedMaxLatencyMs).toBe(EXPECTED_QA_ANSWERS.combinedMaxLatencyMs);

    const llmOnly = createKnownTotalsFixture();
    llmOnly.totals.inputTokensEst = 0;
    llmOnly.totals.outputTokensEst = 0;
    llmOnly.totals.llmOutputTokensEst = 40;
    llmOnly.totals.totalTokensEst = 40;
    llmOnly.latency.maxMs = 0;
    llmOnly.latency.combinedMaxMs = 0;
    llmOnly.ttft.maxMs = 156;
    llmOnly.buckets = [
      {
        ts: QA_NOW - 10_000,
        requests: 0,
        toolCalls: 0,
        errors: 0,
        httpErrors: 0,
        latencySumMs: 0,
        latencyCount: 0,
        inputTokensEst: 0,
        outputTokensEst: 0,
        llmOutputTokensEst: 40,
        tokensSavedEst: 0,
        ttftSumMs: 156,
        ttftCount: 1,
      },
    ];

    const llmWindow = mod.selectWindow(llmOnly, 'session');
    expect(llmWindow.combinedMaxLatencyMs).toBe(156);
    expect(llmWindow.current.totalTokensEst).toBe(40);
  });

  it('computeToolShares returns shareOfTotal summing to 1 and barRatio relative to top tool', async () => {
    const mod = await loadDashboardModel();
    const shares = mod.computeToolShares(createKnownTotalsFixture().tools);

    expect(shares).toHaveLength(3);
    const totalShare = shares.reduce((sum, item) => sum + item.shareOfTotal, 0);
    expect(totalShare).toBeCloseTo(1, 6);

    const byName = new Map(shares.map(item => [item.name, item]));
    expect(byName.get('sample.fast')?.shareOfTotal).toBeCloseTo(
      EXPECTED_QA_ANSWERS.toolShares['sample.fast'].shareOfTotal,
      6,
    );
    expect(byName.get('sample.fast')?.barRatio).toBe(1);
    expect(byName.get('sample.flaky')?.barRatio).toBeCloseTo(
      EXPECTED_QA_ANSWERS.toolShares['sample.flaky'].barRatio,
      6,
    );
    expect(byName.get('sample.tiny')?.barRatio).toBeCloseTo(EXPECTED_QA_ANSWERS.toolShares['sample.tiny'].barRatio, 6);
  });

  it('dedupeActivityText removes repeated name prefix while preserving informative previews', async () => {
    const mod = await loadDashboardModel();
    expect(
      mod.dedupeActivityText({
        name: 'ChatGPTAdapter',
        preview: 'ChatGPTAdapter · chatgpt.com',
        site: 'chatgpt.com',
      }),
    ).toBe(EXPECTED_QA_ANSWERS.dedupedLlmPreview);

    expect(
      mod.dedupeActivityText({
        name: 'dreamwalk.sh',
        preview: 'ls -la',
        site: 'chatgpt.com',
      }),
    ).toContain('ls -la');
  });
});

describe('proxy metrics reconciliation and dashboard-model.mjs HTTP serving', () => {
  it('reconciles llm_turn output tokens and combined max latency, and clears them on reset()', async () => {
    const { createMetricsCollector } = await loadProxyMetrics();
    const collector = createMetricsCollector({ now: () => QA_NOW });
    collectors.push(collector);

    collector.onClientMetrics({
      kind: 'llm_turn',
      site: 'chatgpt.com',
      adapter: 'ChatGPTAdapter',
      ttftMs: 156,
      estOutputTokens: 40,
    });

    const snap = collector.snapshot();
    expect(snap.totals.llmOutputTokensEst).toBe(40);
    expect(snap.totals.totalTokensEst).toBe(40);
    expect(snap.buckets[snap.buckets.length - 1]?.llmOutputTokensEst).toBe(40);
    expect(snap.latency.combinedMaxMs).toBe(156);

    collector.reset();
    const afterReset = collector.snapshot();
    expect(afterReset.totals.llmOutputTokensEst).toBe(0);
    expect(afterReset.totals.totalTokensEst).toBe(0);
  });

  it('serves GET /dashboard-model.mjs with security headers when dashboard is enabled', async () => {
    const { createMetricsCollector } = await loadProxyMetrics();
    const { createProxyServer } = await loadProxyTransports();
    const metrics = createMetricsCollector({ now: () => QA_NOW });
    collectors.push(metrics);

    const proxy = createProxyServer({
      manager: {
        servers: new Map(),
        async handleRequest() {
          return undefined;
        },
      },
      metrics,
      host: '127.0.0.1',
      port: 0,
      outputTransport: 'sse',
      dashboard: true,
    });
    servers.push(proxy);
    const { port } = await proxy.start();

    const res = await httpGet(port, '/dashboard-model.mjs');
    expect(res.status).toBe(200);
    expect(String(res.headers['content-type'] ?? '')).toMatch(/javascript/i);
    expect(String(res.headers['content-security-policy'] ?? '')).toContain("script-src 'self'");
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it('returns 404 for GET /dashboard-model.mjs when dashboard is disabled', async () => {
    const { createMetricsCollector } = await loadProxyMetrics();
    const { createProxyServer } = await loadProxyTransports();
    const metrics = createMetricsCollector({ now: () => QA_NOW });
    collectors.push(metrics);

    const proxy = createProxyServer({
      manager: {
        servers: new Map(),
        async handleRequest() {
          return undefined;
        },
      },
      metrics,
      host: '127.0.0.1',
      port: 0,
      outputTransport: 'sse',
      dashboard: false,
    });
    servers.push(proxy);
    const { port } = await proxy.start();

    const res = await httpGet(port, '/dashboard-model.mjs');
    expect(res.status).toBe(404);
  });
});
