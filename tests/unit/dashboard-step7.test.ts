import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  createKnownTotalsFixture,
  type QaEventRow,
  type QaMetricsSnapshot,
  type QaToolRow,
} from '../fixtures/dashboard-qa-fixture';

interface HonestPercentResult {
  text: string;
  compact: string;
  rate: number | null;
  tone: 'muted' | 'warn' | 'error';
  smallBase: boolean;
}

interface ProblemEntry {
  id: string;
  severity: 'error' | 'warn' | 'info';
  subject?: string;
  title: string;
  detail: string;
}

interface ToolShareEntry {
  name: string;
  calls: number;
  value: number;
  shareOfTotal: number;
  barRatio: number;
}

interface DashboardModelStep7Module {
  formatHonestMs(ms: number | null | undefined, count: number): string;
  formatHonestPercent(errors: number, total: number): HonestPercentResult;
  formatTruncatedCompact(value: number): string;
  dedupeActivityText(event: Partial<QaEventRow>): string;
  computeToolShares(tools: QaToolRow[], key?: 'calls' | 'totalTokens'): ToolShareEntry[];
  evaluateProblems(snapshot: QaMetricsSnapshot): ProblemEntry[];
}

interface SidepanelMetricsStep7Module {
  formatHonestMs(ms: number | null | undefined, count: number): string;
  formatHonestPercent(errors: number, total: number): HonestPercentResult;
  formatTruncatedCompact(value: number): string;
  dedupeActivityText(event: Partial<QaEventRow>): string;
  computeToolShares(tools: QaToolRow[], key?: 'calls' | 'totalTokens'): ToolShareEntry[];
  evaluateSidepanelProblems(snapshot: QaMetricsSnapshot): ProblemEntry[];
}

const DASHBOARD_MODEL_SPEC = pathToFileURL(resolve('scripts/proxy/dashboard/dashboard-model.mjs')).href;
const SIDEPANEL_METRICS_SPEC = '../../apps/extension/src/sidepanel/metrics-stream.ts';

const WORDS_AUDIT_FILES = [
  resolve('scripts/proxy/dashboard/index.html'),
  resolve('scripts/proxy/dashboard/dashboard.js'),
  resolve('apps/extension/src/sidepanel/MetricsPanel.tsx'),
] as const;

async function loadDashboardModel(): Promise<DashboardModelStep7Module> {
  return (await import(/* @vite-ignore */ DASHBOARD_MODEL_SPEC)) as DashboardModelStep7Module;
}

async function loadSidepanelMetrics(): Promise<SidepanelMetricsStep7Module> {
  return (await import(/* @vite-ignore */ SIDEPANEL_METRICS_SPEC)) as SidepanelMetricsStep7Module;
}

const FORMAT_HONEST_MS_CASES: Array<[number | null | undefined, number, string]> = [
  [0, 1, '<1 ms'],
  [0.4, 1, '<1 ms'],
  [0.7, 1, '<1 ms'],
  [0.99, 3, '<1 ms'],
  [1, 1, '1 ms'],
  [42.5, 1, '42.5 ms'],
  [156, 1, '156 ms'],
  [1850, 2, '1.85 s'],
  [0, 0, '—'],
  [null, 1, '—'],
  [-1, 1, '—'],
];

describe('Step 7 sub-ms formatHonestMs alignment', () => {
  it.each([
    ['dashboard-model.mjs', loadDashboardModel],
    ['metrics-stream.ts', loadSidepanelMetrics],
  ] as const)('%s formats sub-ms, ms, s, and invalid values honestly', async (_label, load) => {
    const mod = await load();
    for (const [ms, count, expected] of FORMAT_HONEST_MS_CASES) {
      expect(mod.formatHonestMs(ms, count)).toBe(expected);
    }
  });
});

describe('Step 7 parity between dashboard-model.mjs and metrics-stream.ts', () => {
  it('matches on formatters, activity deduplication, tool shares, and problem evaluation', async () => {
    const [dash, panel] = await Promise.all([loadDashboardModel(), loadSidepanelMetrics()]);
    const fixture = createKnownTotalsFixture();

    for (const [ms, count] of FORMAT_HONEST_MS_CASES) {
      expect(panel.formatHonestMs(ms, count)).toBe(dash.formatHonestMs(ms, count));
    }

    const percentCases: Array<[number, number]> = [
      [0, 0],
      [0, 20],
      [1, 2],
      [1, 2000],
      [fixture.totals.errors, fixture.totals.requests],
      [1, 50],
      [2, 6],
    ];
    for (const [errors, total] of percentCases) {
      expect(panel.formatHonestPercent(errors, total)).toEqual(dash.formatHonestPercent(errors, total));
    }

    const compactCases = [
      0,
      fixture.totals.inputTokensEst,
      fixture.totals.outputTokensEst,
      fixture.totals.tokensSavedEst,
      fixture.totals.totalTokensEst,
      fixture.ttft.latestContextTokens,
      1_250_000,
    ];
    for (const value of compactCases) {
      expect(panel.formatTruncatedCompact(value)).toBe(dash.formatTruncatedCompact(value));
    }

    for (const ev of fixture.events) {
      expect(panel.dedupeActivityText(ev)).toBe(dash.dedupeActivityText(ev));
    }

    expect(panel.computeToolShares(fixture.tools, 'calls')).toEqual(dash.computeToolShares(fixture.tools, 'calls'));
    expect(panel.computeToolShares(fixture.tools, 'totalTokens')).toEqual(
      dash.computeToolShares(fixture.tools, 'totalTokens'),
    );

    const dashProblems = dash.evaluateProblems(fixture).map(p => ({ id: p.id, severity: p.severity }));
    const panelProblems = panel.evaluateSidepanelProblems(fixture).map(p => ({ id: p.id, severity: p.severity }));
    expect(panelProblems).toEqual(dashProblems);
  });
});

describe('Step 7 static words audit', () => {
  it.each(WORDS_AUDIT_FILES)('%s contains no banned marketing or filler copy', filePath => {
    const content = readFileSync(filePath, 'utf8').toLowerCase();
    expect(content).not.toContain('live observability');
    expect(content).not.toContain('waiting for llm turns');
  });
});
