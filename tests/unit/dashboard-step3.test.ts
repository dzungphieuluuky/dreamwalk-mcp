import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  QA_NOW,
  createKnownTotalsFixture,
  type QaMetricsSnapshot,
  type QaUpstreamRow,
} from '../fixtures/dashboard-qa-fixture';

interface UptimeHistoryEntry {
  ts: number;
  up: boolean;
  status: string;
}

interface UpstreamSnapshotRow extends QaUpstreamRow {
  uptimeHistory?: UptimeHistoryEntry[];
}

interface MetricsCollector {
  onUpstreamState(
    name: string,
    state?: {
      connected?: boolean;
      tools?: number;
      pending?: number;
      reconnectAttempts?: number;
      builtin?: boolean;
      status?: string;
    },
  ): void;
  snapshot(): {
    upstreams: UpstreamSnapshotRow[];
    [key: string]: unknown;
  };
  reset(): void;
  close(): void;
}

interface MetricsModule {
  createMetricsCollector(opts?: { now?: () => number; tickMs?: number }): MetricsCollector;
}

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

interface ActivityEventLike {
  kind: string;
  durationMs: number;
  status?: string | number;
}

type KpiTooltipKey = 'requests' | 'errorRate' | 'latency' | 'ttft' | 'tokens';
type TickState = 'up' | 'warn' | 'down' | 'empty';

interface DashboardModelStep3Module {
  formatHonestMs(ms: number | null | undefined, count: number): string;
  selectWindow(snapshot: QaMetricsSnapshot, windowKey: '1m' | '5m' | 'session'): WindowSelection;
  formatActivityDuration?: (ev: ActivityEventLike) => string;
  formatDeliverySaved?: (tokensSavedEst: number) => string;
  formatKpiTooltip?: (key: KpiTooltipKey, snapshot: QaMetricsSnapshot, windowed: WindowSelection) => string;
  buildUpstreamTicks?: (upstream: Partial<UpstreamSnapshotRow>, slots?: number) => TickState[];
}

const METRICS_SPEC = pathToFileURL(resolve('scripts/proxy/metrics.mjs')).href;
const DASHBOARD_MODEL_SPEC = pathToFileURL(resolve('scripts/proxy/dashboard/dashboard-model.mjs')).href;

async function loadMetrics(): Promise<MetricsModule> {
  return (await import(/* @vite-ignore */ METRICS_SPEC)) as MetricsModule;
}

async function loadDashboardModel(): Promise<DashboardModelStep3Module> {
  return (await import(/* @vite-ignore */ DASHBOARD_MODEL_SPEC)) as DashboardModelStep3Module;
}

describe('metrics.mjs real uptimeHistory', () => {
  it('records initial upstream state as a single uptimeHistory entry with numeric ts', async () => {
    const { createMetricsCollector } = await loadMetrics();
    const clock = QA_NOW;
    const collector = createMetricsCollector({ now: () => clock, tickMs: 0 });
    try {
      collector.onUpstreamState('dreamwalk', {
        connected: true,
        status: 'connected',
        tools: 4,
        pending: 0,
        reconnectAttempts: 0,
        builtin: true,
      });

      const upstream = collector.snapshot().upstreams.find(u => u.name === 'dreamwalk');
      expect(upstream).toBeDefined();
      expect(Array.isArray(upstream?.uptimeHistory)).toBe(true);
      expect(upstream?.uptimeHistory).toHaveLength(1);
      expect(upstream?.uptimeHistory?.[0]).toEqual({
        ts: clock,
        up: true,
        status: 'connected',
      });
      expect(typeof upstream?.uptimeHistory?.[0]?.ts).toBe('number');
    } finally {
      collector.close();
    }
  });

  it('appends state transitions in chronological order with matching up/status flags', async () => {
    const { createMetricsCollector } = await loadMetrics();
    let clock = QA_NOW;
    const collector = createMetricsCollector({ now: () => clock, tickMs: 0 });
    try {
      const transitions = [
        { connected: true, status: 'connected', expectedUp: true },
        { connected: false, status: 'disconnected', expectedUp: false },
        { connected: false, status: 'reconnecting', expectedUp: false },
        { connected: true, status: 'connected', expectedUp: true },
      ];

      for (const step of transitions) {
        clock += 1_000;
        collector.onUpstreamState('alpha', {
          connected: step.connected,
          status: step.status,
          tools: 2,
          pending: 0,
          reconnectAttempts: step.connected ? 0 : 1,
          builtin: false,
        });
      }

      const upstream = collector.snapshot().upstreams.find(u => u.name === 'alpha');
      expect(upstream?.uptimeHistory).toEqual(
        transitions.map((step, idx) => ({
          ts: QA_NOW + (idx + 1) * 1_000,
          up: step.expectedUp,
          status: step.status,
        })),
      );
    } finally {
      collector.close();
    }
  });

  it('bounds uptimeHistory to at most 12 latest entries after 20 transitions', async () => {
    const { createMetricsCollector } = await loadMetrics();
    let clock = QA_NOW;
    const collector = createMetricsCollector({ now: () => clock, tickMs: 0 });
    try {
      const total = 20;
      for (let i = 0; i < total; i += 1) {
        clock += 500;
        const connected = i % 2 === 0;
        collector.onUpstreamState('flappy', {
          connected,
          status: connected ? 'connected' : 'disconnected',
          tools: 1,
        });
      }

      const upstream = collector.snapshot().upstreams.find(u => u.name === 'flappy');
      const history = upstream?.uptimeHistory;
      expect(Array.isArray(history)).toBe(true);
      expect(history?.length).toBeLessThanOrEqual(12);
      expect(history).toHaveLength(12);

      // Should keep entries 8..19 in chronological order.
      for (let i = 0; i < 12; i += 1) {
        const origIdx = total - 12 + i;
        const connected = origIdx % 2 === 0;
        expect(history?.[i]).toEqual({
          ts: QA_NOW + (origIdx + 1) * 500,
          up: connected,
          status: connected ? 'connected' : 'disconnected',
        });
      }
    } finally {
      collector.close();
    }
  });

  it('resets uptimeHistory to a single entry preserving each upstream current status', async () => {
    const { createMetricsCollector } = await loadMetrics();
    let clock = QA_NOW;
    const collector = createMetricsCollector({ now: () => clock, tickMs: 0 });
    try {
      collector.onUpstreamState('dreamwalk', { connected: true, status: 'connected', tools: 4 });
      clock += 1_000;
      collector.onUpstreamState('dreamwalk', { connected: false, status: 'reconnecting', tools: 4 });
      clock += 1_000;
      collector.onUpstreamState('dreamwalk', { connected: true, status: 'connected', tools: 4 });

      collector.onUpstreamState('broken-mcp', { connected: true, status: 'connected', tools: 2 });
      clock += 1_000;
      collector.onUpstreamState('broken-mcp', { connected: false, status: 'disconnected', tools: 2 });

      clock += 2_000;
      collector.reset();

      const snap = collector.snapshot();
      const dreamwalk = snap.upstreams.find(u => u.name === 'dreamwalk');
      const broken = snap.upstreams.find(u => u.name === 'broken-mcp');

      expect(dreamwalk?.uptimeHistory).toHaveLength(1);
      expect(dreamwalk?.uptimeHistory?.[0]).toEqual({
        ts: clock,
        up: true,
        status: 'connected',
      });

      expect(broken?.uptimeHistory).toHaveLength(1);
      expect(broken?.uptimeHistory?.[0]).toEqual({
        ts: clock,
        up: false,
        status: 'disconnected',
      });
    } finally {
      collector.close();
    }
  });
});

describe('dashboard-model.mjs Step 3 helpers', () => {
  it('formatActivityDuration formats sub-ms, >=1ms, and non-timed event kinds honestly', async () => {
    const mod = await loadDashboardModel();
    expect(typeof mod.formatActivityDuration).toBe('function');
    const formatActivityDuration = mod.formatActivityDuration!;

    expect(formatActivityDuration({ kind: 'rpc', durationMs: 0 })).toBe('<1 ms');
    expect(formatActivityDuration({ kind: 'rpc', durationMs: 0.4 })).toBe('<1 ms');
    expect(formatActivityDuration({ kind: 'tool', durationMs: 0 })).toBe('<1 ms');
    expect(formatActivityDuration({ kind: 'tool', durationMs: 0.4 })).toBe('<1 ms');

    expect(formatActivityDuration({ kind: 'rpc', durationMs: 1 })).toBe(mod.formatHonestMs(1, 1));
    expect(formatActivityDuration({ kind: 'tool', durationMs: 45 })).toBe(mod.formatHonestMs(45, 1));
    expect(formatActivityDuration({ kind: 'tool', durationMs: 2400 })).toBe(mod.formatHonestMs(2400, 1));

    expect(formatActivityDuration({ kind: 'delivery', durationMs: 0 })).toBe('—');
    expect(formatActivityDuration({ kind: 'policy_block', durationMs: 0 })).toBe('—');
    expect(formatActivityDuration({ kind: 'http_error', durationMs: 0 })).toBe('—');
  });

  it('formatDeliverySaved formats compact saved token labels and suppresses zero', async () => {
    const mod = await loadDashboardModel();
    expect(typeof mod.formatDeliverySaved).toBe('function');
    const formatDeliverySaved = mod.formatDeliverySaved!;

    expect(formatDeliverySaved(1500)).toBe('1.5k saved');
    expect(formatDeliverySaved(40)).toBe('40 saved');
    expect(formatDeliverySaved(0)).toBe('');
  });

  it('formatKpiTooltip returns honest raw breakdowns for each KPI card', async () => {
    const mod = await loadDashboardModel();
    expect(typeof mod.formatKpiTooltip).toBe('function');
    const formatKpiTooltip = mod.formatKpiTooltip!;

    const fixture = createKnownTotalsFixture();
    const windowed = mod.selectWindow(fixture, 'session');

    const tokensTip = formatKpiTooltip('tokens', fixture, windowed);
    expect(tokensTip).toContain('2,000');
    expect(tokensTip).toContain('1,500');

    const errorTip = formatKpiTooltip('errorRate', fixture, windowed);
    expect(errorTip).toContain('3');
    expect(errorTip).toContain('20');

    const latencyTip = formatKpiTooltip('latency', fixture, windowed);
    expect(latencyTip).toMatch(/2,400|2\.4 s/);
    expect(latencyTip).toContain('500 ms');

    const ttftTip = formatKpiTooltip('ttft', fixture, windowed);
    expect(ttftTip).toMatch(/1,850|1\.85 s/);
    expect(ttftTip).toContain('1.5 s');

    const requestsTip = formatKpiTooltip('requests', fixture, windowed);
    expect(requestsTip).toContain('20');
  });

  it('buildUpstreamTicks maps real uptimeHistory with left-padding and falls back when absent', async () => {
    const mod = await loadDashboardModel();
    expect(typeof mod.buildUpstreamTicks).toBe('function');
    const buildUpstreamTicks = mod.buildUpstreamTicks!;

    const mapped = buildUpstreamTicks(
      {
        connected: true,
        status: 'connected',
        uptimeHistory: [
          { ts: QA_NOW - 5_000, up: true, status: 'connected' },
          { ts: QA_NOW - 4_000, up: false, status: 'reconnecting' },
          { ts: QA_NOW - 3_000, up: false, status: 'connecting' },
          { ts: QA_NOW - 2_000, up: false, status: 'degraded' },
          { ts: QA_NOW - 1_000, up: false, status: 'disconnected' },
          { ts: QA_NOW - 500, up: false, status: 'error' },
          { ts: QA_NOW, up: true, status: 'connected' },
        ],
      },
      12,
    );

    expect(mapped).toHaveLength(12);
    expect(mapped).toEqual([
      'empty',
      'empty',
      'empty',
      'empty',
      'empty',
      'up',
      'warn',
      'warn',
      'warn',
      'down',
      'down',
      'up',
    ]);

    const fallbackUp = buildUpstreamTicks({ connected: true, status: 'connected' }, 12);
    expect(fallbackUp).toHaveLength(12);
    expect(fallbackUp.every(tick => tick === 'up' || tick === 'empty')).toBe(true);
    expect(fallbackUp[fallbackUp.length - 1]).toBe('up');

    const fallbackDown = buildUpstreamTicks({ connected: false, status: 'disconnected' }, 12);
    expect(fallbackDown).toHaveLength(12);
    expect(fallbackDown.every(tick => tick === 'down' || tick === 'empty')).toBe(true);
    expect(fallbackDown[fallbackDown.length - 1]).toBe('down');

    const fallbackWarn = buildUpstreamTicks({ connected: false, status: 'reconnecting' }, 12);
    expect(fallbackWarn).toHaveLength(12);
    expect(fallbackWarn.every(tick => tick === 'warn' || tick === 'empty')).toBe(true);
    expect(fallbackWarn[fallbackWarn.length - 1]).toBe('warn');
  });
});
