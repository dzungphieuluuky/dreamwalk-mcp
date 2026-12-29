import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  QA_NOW,
  createKnownTotalsFixture,
  type QaBucketRow,
  type QaMetricsSnapshot,
} from '../fixtures/dashboard-qa-fixture';

interface WindowSummary {
  requests: number;
  errors: number;
  inputTokensEst?: number;
  outputTokensEst?: number;
  llmOutputTokensEst?: number;
  totalTokensEst: number;
  tokensSavedEst?: number;
  combinedMaxLatencyMs?: number;
}

interface WindowSelection {
  window: '1m' | '5m' | 'session';
  current: WindowSummary;
  previous: WindowSummary | null;
  buckets: QaBucketRow[];
  prevBuckets?: QaBucketRow[];
  combinedMaxLatencyMs: number;
}

interface ChartPointLike {
  ts: number;
  total?: number;
  errors?: number;
  incomplete?: boolean;
  toolMs?: number;
  ttftMs?: number;
  saved?: number;
}

interface ChartSeries {
  tab: 'requests' | 'latency' | 'tokens';
  kind: 'bars' | 'lines';
  points: ChartPointLike[];
  prevPoints?: ChartPointLike[];
  maxVal: number;
  yTicks: number[];
  xLabels: string[];
  hasErrors?: boolean;
  hasSaved?: boolean;
  targetMs?: number;
}

interface ChartTooltipRow {
  label: string;
  value: string;
}

interface ChartTooltipData {
  timeLabel: string;
  headline: string;
  rows: ChartTooltipRow[];
}

interface DashboardModelStep46Module {
  selectWindow(snapshot: QaMetricsSnapshot, range: '1m' | '5m' | 'session'): WindowSelection;
  buildChartSeries(windowed: WindowSelection, tab: 'requests' | 'latency' | 'tokens'): ChartSeries;
  formatChartTooltipData?: (series: ChartSeries, index: number) => ChartTooltipData;
}

const DASHBOARD_MODEL_SPEC = pathToFileURL(resolve('scripts/proxy/dashboard/dashboard-model.mjs')).href;
const DASHBOARD_CSS_PATH = resolve('scripts/proxy/dashboard/dashboard.css');
const DASHBOARD_HTML_PATH = resolve('scripts/proxy/dashboard/index.html');
const TRACE_HTML_PATH = resolve('pages/options/trace.html');

async function loadDashboardModel(): Promise<DashboardModelStep46Module> {
  return (await import(/* @vite-ignore */ DASHBOARD_MODEL_SPEC)) as DashboardModelStep46Module;
}

function makeBucket(overrides: Partial<QaBucketRow> & { ts: number }): QaBucketRow {
  return {
    requests: 0,
    toolCalls: 0,
    errors: 0,
    httpErrors: 0,
    latencySumMs: 0,
    latencyCount: 0,
    inputTokensEst: 0,
    outputTokensEst: 0,
    llmOutputTokensEst: 0,
    tokensSavedEst: 0,
    ttftSumMs: 0,
    ttftCount: 0,
    ...overrides,
  };
}

function extractMediaBlock(css: string, mediaQuery: string): string | null {
  const startIdx = css.indexOf(mediaQuery);
  if (startIdx < 0) return null;
  const openBrace = css.indexOf('{', startIdx);
  if (openBrace < 0) return null;
  let depth = 0;
  for (let i = openBrace; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    else if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(openBrace + 1, i);
    }
  }
  return null;
}

function maxPrevPointMetric(tab: 'requests' | 'latency' | 'tokens', prevPoints: ChartPointLike[]): number {
  return prevPoints.reduce((max, pt) => {
    const val =
      tab === 'latency'
        ? Math.max(pt.toolMs ?? 0, pt.ttftMs ?? 0)
        : tab === 'tokens'
          ? (pt.total ?? 0) + (pt.saved ?? 0)
          : (pt.total ?? 0);
    return Math.max(max, val);
  }, 0);
}

describe('dashboard-model.mjs Step 4-6 window & comparison series', () => {
  it('selectWindow returns prevBuckets while preserving existing fields across 1m, 5m, and session', async () => {
    const { selectWindow } = await loadDashboardModel();
    const fixture = createKnownTotalsFixture();

    const w1m = selectWindow(fixture, '1m');
    expect(w1m.window).toBe('1m');
    expect(w1m.current.requests).toBe(12);
    expect(w1m.current.errors).toBe(3);
    expect(w1m.current.totalTokensEst).toBe(1600);
    expect(w1m.previous?.requests).toBe(8);
    expect(w1m.previous?.totalTokensEst).toBe(400);
    expect(w1m.buckets).toHaveLength(3);
    expect(Array.isArray(w1m.prevBuckets)).toBe(true);
    expect(w1m.prevBuckets).toHaveLength(2);
    expect(w1m.prevBuckets?.map(b => b.ts)).toEqual([QA_NOW - 110_000, QA_NOW - 90_000]);

    const w5m = selectWindow(fixture, '5m');
    expect(w5m.window).toBe('5m');
    expect(w5m.current.requests).toBe(20);
    expect(w5m.previous?.requests).toBe(0);
    expect(w5m.buckets).toHaveLength(5);
    expect(Array.isArray(w5m.prevBuckets)).toBe(true);
    expect(w5m.prevBuckets).toEqual([]);

    const wSession = selectWindow(fixture, 'session');
    expect(wSession.window).toBe('session');
    expect(wSession.current.requests).toBe(20);
    expect(wSession.current.errors).toBe(3);
    expect(wSession.current.totalTokensEst).toBe(2000);
    expect(wSession.previous).toBeNull();
    expect(wSession.buckets).toHaveLength(5);
    expect(wSession.combinedMaxLatencyMs).toBe(2500);
    expect(wSession.prevBuckets).toEqual([]);
  });

  it('buildChartSeries emits prevPoints on 1m, keeps maxVal >= max(prevPoints), and returns [] on session', async () => {
    const { selectWindow, buildChartSeries } = await loadDashboardModel();
    const fixture = createKnownTotalsFixture();
    const w1m = selectWindow(fixture, '1m');
    const wSession = selectWindow(fixture, 'session');

    for (const tab of ['requests', 'latency', 'tokens'] as const) {
      const s1m = buildChartSeries(w1m, tab);
      expect(Array.isArray(s1m.prevPoints)).toBe(true);
      expect(s1m.prevPoints).toHaveLength(2);
      expect(s1m.maxVal).toBeGreaterThanOrEqual(maxPrevPointMetric(tab, s1m.prevPoints ?? []));

      const sSession = buildChartSeries(wSession, tab);
      expect(sSession.prevPoints).toEqual([]);
    }

    // Synthetic snapshot where previous 1m bucket exceeds current 1m peak across all three tabs.
    const spikeFixture: QaMetricsSnapshot = {
      ...fixture,
      buckets: [
        makeBucket({
          ts: QA_NOW - 90_000,
          requests: 25,
          toolCalls: 25,
          errors: 1,
          latencySumMs: 6_000,
          latencyCount: 2,
          inputTokensEst: 1_500,
          outputTokensEst: 1_500,
          tokensSavedEst: 500,
        }),
        makeBucket({
          ts: QA_NOW - 30_000,
          requests: 4,
          toolCalls: 4,
          errors: 0,
          latencySumMs: 200,
          latencyCount: 2,
          inputTokensEst: 100,
          outputTokensEst: 100,
          tokensSavedEst: 0,
        }),
      ],
    };
    const spike1m = selectWindow(spikeFixture, '1m');

    const reqSeries = buildChartSeries(spike1m, 'requests');
    expect(reqSeries.prevPoints).toHaveLength(1);
    expect(reqSeries.maxVal).toBeGreaterThanOrEqual(25);

    const latSeries = buildChartSeries(spike1m, 'latency');
    expect(latSeries.prevPoints).toHaveLength(1);
    expect(latSeries.maxVal).toBeGreaterThanOrEqual(3_000);

    const tokSeries = buildChartSeries(spike1m, 'tokens');
    expect(tokSeries.prevPoints).toHaveLength(1);
    expect(tokSeries.maxVal).toBeGreaterThanOrEqual(3_000);
  });

  it('formatChartTooltipData returns exact comma-formatted headlines, breakdown rows, and Prev period comparison', async () => {
    const mod = await loadDashboardModel();
    expect(typeof mod.formatChartTooltipData).toBe('function');
    const formatChartTooltipData = mod.formatChartTooltipData!;

    const ts = QA_NOW - 30_000;
    const expectedTimeLabel = new Date(ts).toTimeString().slice(0, 8);

    // Requests with prev period
    const reqSeries: ChartSeries = {
      tab: 'requests',
      kind: 'bars',
      points: [{ ts, total: 12, errors: 3, incomplete: true }],
      prevPoints: [{ ts: QA_NOW - 90_000, total: 8, errors: 1 }],
      maxVal: 12,
      yTicks: [0, 6, 12],
      xLabels: [expectedTimeLabel],
      hasErrors: true,
    };
    const reqTip = formatChartTooltipData(reqSeries, 0);
    expect(reqTip.timeLabel).toBe(expectedTimeLabel);
    expect(reqTip.headline).toBe('12 req');
    expect(reqTip.rows).toContainEqual({ label: 'Errors', value: '3' });
    expect(reqTip.rows).toContainEqual({ label: 'Bucket', value: 'in progress' });
    expect(reqTip.rows).toContainEqual({ label: 'Prev period', value: '8 req' });

    // Large comma-formatted requests without prev period
    const reqNoPrev: ChartSeries = {
      ...reqSeries,
      points: [{ ts, total: 1234, errors: 0, incomplete: false }],
      prevPoints: [],
      hasErrors: false,
    };
    const reqLargeTip = formatChartTooltipData(reqNoPrev, 0);
    expect(reqLargeTip.headline).toBe('1,234 req');
    expect(reqLargeTip.rows.some(r => r.label === 'Prev period')).toBe(false);

    // Latency with prev period
    const latSeries: ChartSeries = {
      tab: 'latency',
      kind: 'lines',
      points: [{ ts, toolMs: 2400, ttftMs: 1850 }],
      prevPoints: [{ ts: QA_NOW - 90_000, toolMs: 450, ttftMs: 0 }],
      maxVal: 2400,
      yTicks: [0, 1200, 2400],
      xLabels: [expectedTimeLabel],
      targetMs: 500,
    };
    const latTip = formatChartTooltipData(latSeries, 0);
    expect(latTip.timeLabel).toBe(expectedTimeLabel);
    expect(latTip.headline).toBe('2,400 ms');
    expect(latTip.rows).toContainEqual({ label: 'Tool avg', value: '2.4 s' });
    expect(latTip.rows).toContainEqual({ label: 'TTFT avg', value: '1.85 s' });
    const latPrevRow = latTip.rows.find(r => r.label === 'Prev period');
    expect(latPrevRow).toBeDefined();
    expect(latPrevRow?.value).toContain('450 ms');

    // Tokens with prev period
    const tokSeries: ChartSeries = {
      tab: 'tokens',
      kind: 'bars',
      points: [{ ts, total: 850, saved: 300 }],
      prevPoints: [{ ts: QA_NOW - 90_000, total: 400, saved: 100 }],
      maxVal: 1150,
      yTicks: [0, 575, 1150],
      xLabels: [expectedTimeLabel],
      hasSaved: true,
    };
    const tokTip = formatChartTooltipData(tokSeries, 0);
    expect(tokTip.timeLabel).toBe(expectedTimeLabel);
    expect(tokTip.headline).toBe('~850 tok');
    expect(tokTip.rows).toContainEqual({ label: 'Saved', value: '300' });
    const tokPrevRow = tokTip.rows.find(r => r.label === 'Prev period');
    expect(tokPrevRow).toBeDefined();
    expect(tokPrevRow?.value).toContain('400');

    // Large comma-formatted tokens without prev period
    const tokLargeTip = formatChartTooltipData(
      { ...tokSeries, points: [{ ts, total: 1250, saved: 0 }], prevPoints: [], hasSaved: false },
      0,
    );
    expect(tokLargeTip.headline).toBe('~1,250 tok');
    expect(tokLargeTip.rows.some(r => r.label === 'Prev period')).toBe(false);
  });
});

describe('Step 4-6 static CSS & HTML token and motion contracts', () => {
  const dashboardCss = readFileSync(DASHBOARD_CSS_PATH, 'utf8');
  const dashboardHtml = readFileSync(DASHBOARD_HTML_PATH, 'utf8');
  const traceHtml = readFileSync(TRACE_HTML_PATH, 'utf8');

  it('dashboard.css and trace.html define forced-colors, selection/skeleton tokens, and oklab color-mix only', () => {
    for (const [, content] of [
      ['dashboard.css', dashboardCss],
      ['trace.html', traceHtml],
    ] as const) {
      expect(content).toContain('@media (forced-colors: active)');
      expect(content).toContain('--ma-selection-bg');
      expect(content).toContain('--skeleton-tone');
      expect(content).toContain('color-mix(in oklab');
      expect(content).not.toContain('color-mix(in srgb');
    }
  });

  it('dashboard.css and trace.html avoid global wildcard 0.01ms rules and gate shimmer/transitions on no-preference', () => {
    const wildcardReducedMotionPattern = /\*[^{]*\{[^}]*animation-duration\s*:\s*0\.01ms/i;
    for (const [, content] of [
      ['dashboard.css', dashboardCss],
      ['trace.html', traceHtml],
    ] as const) {
      expect(content).not.toMatch(wildcardReducedMotionPattern);
      const optInBlock = extractMediaBlock(content, '@media (prefers-reduced-motion: no-preference)');
      expect(optInBlock).not.toBeNull();
      expect(optInBlock).toMatch(/animation|transition/i);
    }
  });

  it('index.html #btn-pause has no aria-pressed attribute', () => {
    const pauseTagMatch = /<button\b[^>]*\bid=["']btn-pause["'][^>]*>/i.exec(dashboardHtml);
    expect(pauseTagMatch).not.toBeNull();
    expect(pauseTagMatch?.[0]).not.toMatch(/\baria-pressed\s*=/i);
  });
});
