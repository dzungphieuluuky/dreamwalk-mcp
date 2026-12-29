import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  EXPECTED_QA_ANSWERS,
  QA_NOW,
  createKnownTotalsFixture,
  type QaMetricsSnapshot,
  type QaToolRow,
} from '../fixtures/dashboard-qa-fixture';

interface WindowSelection {
  window?: string;
  current: {
    requests: number;
    errors: number;
    inputTokensEst?: number;
    outputTokensEst?: number;
    llmOutputTokensEst?: number;
    totalTokensEst: number;
    tokensSavedEst?: number;
  };
  previous?: Record<string, unknown> | null;
  buckets?: Array<Record<string, unknown>>;
  combinedMaxLatencyMs?: number;
}

interface RequestsSeriesPoint {
  ts: number;
  total: number;
  errors: number;
  incomplete: boolean;
}

interface LatencySeriesPoint {
  ts: number;
  toolMs: number;
  ttftMs: number;
}

interface TokensSeriesPoint {
  ts: number;
  total: number;
  saved: number;
}

interface RequestsChartSeries {
  tab: 'requests';
  kind: 'bars';
  points: RequestsSeriesPoint[];
  maxVal: number;
  yTicks: number[];
  xLabels: string[];
  hasErrors: boolean;
}

interface LatencyChartSeries {
  tab: 'latency';
  kind: 'lines';
  points: LatencySeriesPoint[];
  maxVal: number;
  yTicks: number[];
  xLabels: string[];
  targetMs: number;
}

interface TokensChartSeries {
  tab: 'tokens';
  kind: 'bars';
  points: TokensSeriesPoint[];
  maxVal: number;
  yTicks: number[];
  xLabels: string[];
  hasSaved: boolean;
}

interface ProblemItem {
  id?: string;
  severity: 'error' | 'warn' | 'info' | string;
  subject?: string;
  title?: string;
  detail?: string;
  action?: {
    label?: string;
    target?: string;
    subject?: string;
    filterType?: string;
    filterValue?: string;
  };
}

interface ToolShareEntry {
  name: string;
  calls?: number;
  shareOfTotal: number;
  barRatio: number;
}

interface DashboardModelModule {
  selectWindow(snapshot: QaMetricsSnapshot, windowKey: '1m' | '5m' | 'session'): WindowSelection;
  buildChartSeries(windowed: WindowSelection, tab: 'requests'): RequestsChartSeries;
  buildChartSeries(windowed: WindowSelection, tab: 'latency'): LatencyChartSeries;
  buildChartSeries(windowed: WindowSelection, tab: 'tokens'): TokensChartSeries;
  buildChartSeries(
    windowed: WindowSelection,
    tab: 'requests' | 'latency' | 'tokens',
  ): RequestsChartSeries | LatencyChartSeries | TokensChartSeries;
}

interface SidepanelMetricsModule {
  evaluateSidepanelProblems(snapshot: QaMetricsSnapshot, thresholds?: Record<string, number>): ProblemItem[];
  computeToolShares(tools: QaToolRow[]): ToolShareEntry[];
  dedupeActivityText(event: {
    name?: string;
    preview?: string;
    site?: string | null;
    adapter?: string | null;
    reason?: string;
  }): string;
}

const DASHBOARD_MODEL_SPEC = pathToFileURL(resolve('scripts/proxy/dashboard/dashboard-model.mjs')).href;
const SIDEPANEL_METRICS_SPEC = '../../apps/extension/src/sidepanel/metrics-stream.ts';

async function loadDashboardModel(): Promise<DashboardModelModule> {
  return (await import(/* @vite-ignore */ DASHBOARD_MODEL_SPEC)) as DashboardModelModule;
}

async function loadSidepanelMetrics(): Promise<SidepanelMetricsModule> {
  return (await import(/* @vite-ignore */ SIDEPANEL_METRICS_SPEC)) as SidepanelMetricsModule;
}

function problemText(problem: ProblemItem): string {
  return JSON.stringify(problem);
}

function createHealthySnapshot(): QaMetricsSnapshot {
  return {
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
}

describe('dashboard-model.mjs buildChartSeries', () => {
  it('builds requests bar series with incomplete tail bucket, hasErrors, and 3 yTicks', async () => {
    const mod = await loadDashboardModel();
    expect(typeof mod.buildChartSeries).toBe('function');

    const fixture = createKnownTotalsFixture();
    const sessionWindow = mod.selectWindow(fixture, 'session');
    const series = mod.buildChartSeries(sessionWindow, 'requests');

    expect(series.tab).toBe('requests');
    expect(series.kind).toBe('bars');
    expect(series.points).toHaveLength(fixture.buckets.length);
    expect(series.hasErrors).toBe(true);
    expect(series.yTicks).toHaveLength(3);
    expect(series.yTicks[0]).toBe(0);
    expect(series.yTicks[2]).toBe(series.maxVal);
    expect(series.yTicks[1]).toBeGreaterThanOrEqual(0);
    expect(series.yTicks[1]).toBeLessThanOrEqual(series.maxVal);
    expect(series.xLabels.length).toBeGreaterThan(0);

    for (const [idx, point] of series.points.entries()) {
      expect(Number.isFinite(point.ts)).toBe(true);
      expect(Number.isFinite(point.total)).toBe(true);
      expect(Number.isFinite(point.errors)).toBe(true);
      expect(point.incomplete).toBe(idx === series.points.length - 1);
    }

    const oneMinSeries = mod.buildChartSeries(mod.selectWindow(fixture, '1m'), 'requests');
    expect(oneMinSeries.hasErrors).toBe(true);
    expect(oneMinSeries.points.length).toBeGreaterThan(0);
    expect(oneMinSeries.points[oneMinSeries.points.length - 1]?.incomplete).toBe(true);

    const noErrorFixture = createKnownTotalsFixture();
    noErrorFixture.buckets = noErrorFixture.buckets.map(b => ({ ...b, errors: 0 }));
    const noErrorSeries = mod.buildChartSeries(mod.selectWindow(noErrorFixture, 'session'), 'requests');
    expect(noErrorSeries.hasErrors).toBe(false);
  });

  it('builds latency line series with maxVal >= combinedMaxLatencyMs and positive targetMs', async () => {
    const mod = await loadDashboardModel();
    expect(typeof mod.buildChartSeries).toBe('function');

    const fixture = createKnownTotalsFixture();
    const windowed = mod.selectWindow(fixture, 'session');
    const series = mod.buildChartSeries(windowed, 'latency');

    expect(series.tab).toBe('latency');
    expect(series.kind).toBe('lines');
    expect(series.points).toHaveLength(fixture.buckets.length);
    expect(series.maxVal).toBeGreaterThanOrEqual(windowed.combinedMaxLatencyMs ?? 0);
    expect(series.targetMs).toBeGreaterThan(0);
    expect(series.yTicks).toHaveLength(3);
    expect(series.yTicks[0]).toBe(0);
    expect(series.yTicks[2]).toBe(series.maxVal);
    expect(series.xLabels.length).toBeGreaterThan(0);

    for (const point of series.points) {
      expect(Number.isFinite(point.ts)).toBe(true);
      expect(Number.isFinite(point.toolMs)).toBe(true);
      expect(Number.isFinite(point.ttftMs)).toBe(true);
    }
  });

  it('builds tokens bar series with hasSaved flag and 3 yTicks', async () => {
    const mod = await loadDashboardModel();
    expect(typeof mod.buildChartSeries).toBe('function');

    const fixture = createKnownTotalsFixture();
    const series = mod.buildChartSeries(mod.selectWindow(fixture, 'session'), 'tokens');

    expect(series.tab).toBe('tokens');
    expect(series.kind).toBe('bars');
    expect(series.points).toHaveLength(fixture.buckets.length);
    expect(series.hasSaved).toBe(true);
    expect(series.yTicks).toHaveLength(3);
    expect(series.yTicks[0]).toBe(0);
    expect(series.yTicks[2]).toBe(series.maxVal);
    expect(series.xLabels.length).toBeGreaterThan(0);

    for (const point of series.points) {
      expect(Number.isFinite(point.ts)).toBe(true);
      expect(Number.isFinite(point.total)).toBe(true);
      expect(Number.isFinite(point.saved)).toBe(true);
    }

    const noSavedFixture = createKnownTotalsFixture();
    noSavedFixture.buckets = noSavedFixture.buckets.map(b => ({ ...b, tokensSavedEst: 0 }));
    const noSavedSeries = mod.buildChartSeries(mod.selectWindow(noSavedFixture, 'session'), 'tokens');
    expect(noSavedSeries.hasSaved).toBe(false);
  });

  it('handles empty bucket arrays cleanly without NaN or negative values', async () => {
    const mod = await loadDashboardModel();
    expect(typeof mod.buildChartSeries).toBe('function');

    const emptyWindow: WindowSelection = {
      window: 'session',
      current: {
        requests: 0,
        errors: 0,
        inputTokensEst: 0,
        outputTokensEst: 0,
        llmOutputTokensEst: 0,
        totalTokensEst: 0,
        tokensSavedEst: 0,
      },
      previous: null,
      buckets: [],
      combinedMaxLatencyMs: 0,
    };

    const req = mod.buildChartSeries(emptyWindow, 'requests');
    expect(req.points).toEqual([]);
    expect(req.hasErrors).toBe(false);
    expect(req.maxVal).toBeGreaterThanOrEqual(0);
    expect(Number.isNaN(req.maxVal)).toBe(false);
    expect(req.yTicks).toHaveLength(3);
    for (const tick of req.yTicks) {
      expect(Number.isFinite(tick)).toBe(true);
      expect(tick).toBeGreaterThanOrEqual(0);
    }

    const lat = mod.buildChartSeries(emptyWindow, 'latency');
    expect(lat.points).toEqual([]);
    expect(lat.maxVal).toBeGreaterThanOrEqual(0);
    expect(Number.isNaN(lat.maxVal)).toBe(false);
    expect(lat.yTicks).toHaveLength(3);
    for (const tick of lat.yTicks) {
      expect(Number.isFinite(tick)).toBe(true);
      expect(tick).toBeGreaterThanOrEqual(0);
    }

    const tok = mod.buildChartSeries(emptyWindow, 'tokens');
    expect(tok.points).toEqual([]);
    expect(tok.hasSaved).toBe(false);
    expect(tok.maxVal).toBeGreaterThanOrEqual(0);
    expect(Number.isNaN(tok.maxVal)).toBe(false);
    expect(tok.yTicks).toHaveLength(3);
    for (const tick of tok.yTicks) {
      expect(Number.isFinite(tick)).toBe(true);
      expect(tick).toBeGreaterThanOrEqual(0);
    }
  });
});

describe('sidepanel metrics-stream.ts redesign helpers', () => {
  it('evaluateSidepanelProblems flags known QA issues and skips healthy/small-base rows', async () => {
    const mod = await loadSidepanelMetrics();
    expect(typeof mod.evaluateSidepanelProblems).toBe('function');

    const problems = mod.evaluateSidepanelProblems(createKnownTotalsFixture());

    expect(problems.find(p => p.severity === 'error' && problemText(p).includes('broken-mcp'))).toBeDefined();

    const globalError = problems.find(p => p.severity === 'error' && problemText(p).includes('15.0%'));
    expect(globalError).toBeDefined();

    expect(
      problems.find(
        p =>
          p.severity === 'error' &&
          problemText(p).includes('sample.flaky') &&
          (p.action?.filterType === 'tool' || /error/i.test(p.id ?? p.title ?? '')),
      ),
    ).toBeDefined();

    expect(
      problems.find(
        p =>
          p.severity === 'warn' &&
          problemText(p).includes('sample.flaky') &&
          (p.action?.filterType === 'tool' || /p95|slow/i.test(p.id ?? p.title ?? '')),
      ),
    ).toBeDefined();

    expect(problems.find(p => p.severity === 'warn' && /ttft/i.test(problemText(p)))).toBeDefined();

    expect(problems.find(p => p.severity === 'warn' && problemText(p).includes('sample.slow'))).toBeDefined();

    expect(problems.find(p => problemText(p).includes('sample.tiny'))).toBeUndefined();
    expect(problems.find(p => problemText(p).includes('dreamwalk'))).toBeUndefined();
    expect(problems.find(p => problemText(p).includes('sample.fast'))).toBeUndefined();
  });

  it('evaluateSidepanelProblems returns [] on an empty / all-healthy snapshot', async () => {
    const mod = await loadSidepanelMetrics();
    expect(typeof mod.evaluateSidepanelProblems).toBe('function');

    expect(mod.evaluateSidepanelProblems(createHealthySnapshot())).toEqual([]);
  });

  it('computeToolShares returns barRatio=1 for top tool and shareOfTotal summing to 1', async () => {
    const mod = await loadSidepanelMetrics();
    expect(typeof mod.computeToolShares).toBe('function');

    const shares = mod.computeToolShares(createKnownTotalsFixture().tools);
    expect(shares).toHaveLength(3);

    const sum = shares.reduce((acc, row) => acc + row.shareOfTotal, 0);
    expect(sum).toBeCloseTo(1, 6);

    const byName = new Map(shares.map(row => [row.name, row]));
    expect(byName.get('sample.fast')?.barRatio).toBe(1);
    expect(byName.get('sample.fast')?.shareOfTotal).toBeCloseTo(
      EXPECTED_QA_ANSWERS.toolShares['sample.fast'].shareOfTotal,
      6,
    );
    expect(byName.get('sample.flaky')?.barRatio).toBeCloseTo(
      EXPECTED_QA_ANSWERS.toolShares['sample.flaky'].barRatio,
      6,
    );
    expect(byName.get('sample.tiny')?.barRatio).toBeCloseTo(EXPECTED_QA_ANSWERS.toolShares['sample.tiny'].barRatio, 6);
  });

  it('dedupeActivityText removes repeated name prefix', async () => {
    const mod = await loadSidepanelMetrics();
    expect(typeof mod.dedupeActivityText).toBe('function');

    expect(
      mod.dedupeActivityText({
        name: 'ChatGPTAdapter',
        preview: 'ChatGPTAdapter · chatgpt.com',
        site: 'chatgpt.com',
      }),
    ).toBe('chatgpt.com');
  });
});
