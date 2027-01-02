import { applyMetricEvent, evaluateSidepanelProblems } from '../../apps/extension/src/sidepanel/metrics-stream';
import * as fc from 'fast-check';
import { createMetricsCollector as collect } from '../../scripts/proxy/metrics.mjs';
import { selectWindow, formatKpiTooltip, evaluateProblems } from '../../scripts/proxy/dashboard/dashboard-model.mjs';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

it('counts model validation independently of tool results, transport failures and discovery', () => {
  let now = 100000;
  const collector = collect({ now: () => now });
  const report = (outcome: string) => collector.onClientMetrics({ kind: 'model_call', outcome });
  for (const errorClass of ['not_found', 'nonzero_exit', 'timeout']) {
    report('valid');
    collector.onRpcEnd({
      method: 'tools/call',
      name: 'shell',
      response: { result: { isError: true, structuredContent: { errorClass } } },
    });
  }
  collector.onRpcEnd({ method: 'tools/list', response: { error: { code: -32602 } } });
  report('invalid_args');
  report('unknown_tool');
  report('malformed');
  report('garbage');
  expect(collector.snapshot().totals).toMatchObject({
    modelCalls: 6,
    modelCallErrors: 3,
    modelCallErrorRate: 0.5,
    toolCalls: 3,
    toolErrors: 3,
  });
  expect(selectWindow(collector.snapshot()).current).toMatchObject({ modelCalls: 6, modelCallErrors: 3 });
  now += 61000;
  report('valid');
  expect(selectWindow(collector.snapshot(), '1m').current).toMatchObject({ modelCalls: 1, modelCallErrors: 0 });
  collector.reset();
  expect(collector.snapshot().totals).toMatchObject({ modelCalls: 0, modelCallErrors: 0, modelCallErrorRate: null });
  collector.close();
});

it('keeps tool failure rates independent of discovery errors and counts each HTTP rejection once', async () => {
  await fc.assert(
    fc.property(fc.integer({ min: 1, max: 20 }), fc.integer({ min: 0, max: 12 }), (rpc, http) => {
      const collector = collect();
      for (let i = 0; i < 10; i++)
        collector.onRpcEnd({ method: 'tools/call', name: 'lab.echo', response: { result: {} } });
      for (let i = 0; i < rpc; i++)
        collector.onRpcEnd({ method: 'resources/list', response: { error: { code: -32601 } } });
      for (let i = 0; i < http; i++) collector.onHttpError({ status: 401, path: '/mcp' });
      const snap = collector.snapshot();
      expect(snap.totals).toMatchObject({ requests: 10 + rpc + http, errors: rpc + http, toolErrorRate: 0 });
      expect(selectWindow(snap, '1m').current.requests).toBe(10 + rpc + http);
      expect(formatKpiTooltip('errorRate', snap, selectWindow(snap))).toContain('0 of 10 tool calls');
      expect(evaluateProblems(snap).some(p => p.title.startsWith('Tool error rate'))).toBe(false);
      collector.onRpcEnd({ method: 'tools/call', name: 'missing', response: { error: { code: -32601 } } });
      expect(collector.snapshot().totals.toolErrorRate).toBeCloseTo(1 / 11);
      collector.onRpcEnd({ method: 'custom/status', response: { result: { isError: true } } });
      expect(collector.snapshot().totals.toolErrorRate).toBeCloseTo(1 / 11);
      collector.close();
    }),
    { numRuns: 30 },
  );
});

it('retains both five-minute windows at one request per second', () => {
  let now = 0;
  const collector = collect({ now: () => now });
  for (let i = 0; i < 600; i++) {
    now += 1000;
    collector.onRpcEnd({ method: 'ping', response: { result: {} } });
  }
  const window = selectWindow(collector.snapshot(), '5m');
  expect([window.current.requests, window.previous?.requests]).toEqual([300, 300]);
  collector.close();
});

it('keeps one bucket per second in the newest bounded time window after clock changes', () => {
  fc.assert(
    fc.property(fc.array(fc.integer({ min: 0, max: 9 }), { minLength: 3 }), seconds => {
      let now = 0;
      const collector = collect({ now: () => now, maxBuckets: 5 });
      for (const second of seconds) {
        now = second * 1000;
        collector.onRpcEnd({ method: 'ping', response: { result: {} } });
      }
      const latest = [...new Set(seconds)].sort((a, b) => a - b).slice(-5);
      expect(collector.snapshot().buckets.map((b: MetricsBucket) => [b.ts, b.requests])).toEqual(
        latest.map(second => [second * 1000, seconds.filter(s => s === second).length]),
      );
      collector.close();
    }),
  );
});

it('counts every error label as a numeric own property', () => {
  const collector = collect();
  for (const errorClass of Object.getOwnPropertyNames(Object.prototype)) {
    const result = { isError: true, structuredContent: { errorClass } };
    for (let i = 0; i < 2; i++) collector.onRpcEnd({ method: 'tools/call', response: { result } });
    expect(collector.snapshot().totals.errorClasses[errorClass]).toBe(2);
  }
  collector.close();
});

it('bounds catalog churn and conserves call counts across overflow and reset', () => {
  const collector = collect();
  for (let i = 0; i < 600; i++) {
    collector.onRpcEnd({ method: 'tools/call', provider: 'lab', name: 'lab.' + i, response: { result: {} } });
  }
  const { tools } = collector.snapshot();
  expect(tools).toHaveLength(513);
  expect(tools[0]).toMatchObject({ name: '(other tools)', calls: 88 });
  collector.reset();
  expect(collector.snapshot().tools).toEqual([]);
  collector.close();
});

it('keeps repeated snapshots current through sample rollover and reset', () => {
  const collector = collect({ maxSamplesPerTool: 2, now: () => 1000 });
  for (const durationMs of [10, 30, 20]) {
    collector.onClientMetrics({ kind: 'local_tool', name: 'browser_read_tab', durationMs });
    const snap = collector.snapshot();
    expect(collector.snapshot()).toEqual(snap);
  }
  const snap = collector.snapshot();
  expect([snap.latency.avgMs, snap.tools[0].avgMs]).toEqual([20, 25]);
  collector.reset();
  expect(collector.snapshot().latency.count).toBe(0);
  collector.close();
});

interface LatencyStats {
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  count: number;
}

interface TtftStats {
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  count: number;
  latestMs: number;
  latestTokensPerSec: number;
  latestContextTokens: number;
}

interface ToolMetricsEntry {
  name: string;
  provider: string;
  builtin: boolean;
  calls: number;
  ok: number;
  toolErrors: number;
  rpcErrors: number;
  errorRate: number;
  totalDurationMs: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  inputChars: number;
  outputChars: number;
  inputTokensEst: number;
  outputTokensEst: number;
}

interface UpstreamMetricsEntry {
  name: string;
  connected: boolean;
  tools: number;
  pending: number;
  reconnectAttempts: number;
  builtin: boolean;
  status: string;
}

interface MetricEvent {
  type?: string;
  kind?: string;
  method?: string;
  name?: string;
  provider?: string;
  status?: string | number;
  durationMs?: number;
  ttfbMs?: number;
  preview?: string;
  reason?: string;
  [key: string]: unknown;
}

interface MetricsBucket {
  ts: number;
  errors: number;
  ttftSumMs: number;
  ttftCount: number;
  [key: string]: unknown;
}

interface MetricsSnapshot {
  startedAt: number;
  totals: {
    requests: number;
    toolCalls: number;
    errors: number;
    toolErrors: number;
    rpcErrors: number;
    httpErrors: number;
    errorRate: number;
    inputChars: number;
    outputChars: number;
    inputTokensEst: number;
    outputTokensEst: number;
    tokensSavedEst: number;
  };
  latency: LatencyStats;
  ttft: TtftStats;
  inFlight: Array<Record<string, unknown>>;
  tools: ToolMetricsEntry[];
  upstreams: UpstreamMetricsEntry[];
  buckets: MetricsBucket[];
  events: MetricEvent[];
  connections?: {
    transport: string;
    sseSessions: number;
    httpSessions: number;
    openSseStreams: number;
    wsSockets: number;
    dashboardStreams: number;
  };
}

interface MetricsCollector {
  onRpcStart(input: {
    id?: number | string | null;
    method: string;
    name?: string;
    args?: unknown;
    meta?: Record<string, unknown>;
  }): unknown;
  onRpcEnd(input: {
    callToken?: unknown;
    id?: number | string | null;
    method: string;
    name?: string;
    provider?: string;
    builtin?: boolean;
    args?: unknown;
    meta?: Record<string, unknown>;
    response?: { result?: Record<string, unknown>; error?: { code: number; message: string } } | null;
    durationMs: number;
    ttfbMs?: number;
  }): void;
  onHttpError(input: { status: number; path: string; reason: string }): void;
  onUpstreamState(
    name: string,
    state: {
      connected: boolean;
      tools: number;
      pending: number;
      reconnectAttempts: number;
      builtin?: boolean;
      status: string;
    },
  ): void;
  onClientMetrics(payload: unknown): void;
  snapshot(): MetricsSnapshot;
  reset(): void;
  subscribe(listener: (event: { type: string; data: unknown }) => void): () => void;
  close(): void;
}

interface MetricsModule {
  estimateTokens(chars: number): number;
  computePercentiles(samples: number[]): LatencyStats;
  createMetricsCollector(opts?: {
    now?: () => number;
    maxEvents?: number;
    maxBuckets?: number;
    maxSamplesPerTool?: number;
    tickMs?: number;
  }): MetricsCollector;
}

interface ProxyLogger {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id?: number | string | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
}

interface DreamwalkServerManagerInstance {
  readonly servers: Map<string, { name: string; connected: boolean; tools: Array<{ name: string }> }>;
  readonly metrics?: MetricsCollector;
  startAll(
    mcpServers: Record<string, { command: string; args?: string[]; env?: Record<string, string> }>,
  ): Promise<void>;
  handleRequest(request: Record<string, unknown>): Promise<JsonRpcResponse | undefined>;
  close(): Promise<void>;
}

interface DreamwalkServerManagerCtor {
  new (opts?: {
    logger?: ProxyLogger;
    version?: string;
    builtinTools?: boolean;
    metrics?: boolean | MetricsCollector;
    requestTimeoutMs?: number;
    reconnectDelayMs?: number;
    maxReconnectAttempts?: number;
  }): DreamwalkServerManagerInstance;
}

interface ProxyServerHandle {
  server: http.Server;
  start(): Promise<{ host: string; port: number; endpoint: string }>;
  close(): Promise<void>;
}

interface TransportsModule {
  createProxyServer(opts: {
    manager: DreamwalkServerManagerInstance;
    host?: string;
    port?: number;
    outputTransport?: 'sse' | 'streamableHttp' | 'ws';
    authToken?: string;
    dashboard?: boolean;
    maxSseStreams?: number;
    maxDashboardStreams?: number;
    logger?: ProxyLogger;
  }): ProxyServerHandle;
}

async function loadMetrics(): Promise<MetricsModule> {
  return (await import(pathToFileURL(resolve('scripts/proxy/metrics.mjs')).href)) as MetricsModule;
}

async function loadServerManager(): Promise<{ DreamwalkServerManager: DreamwalkServerManagerCtor }> {
  return (await import(pathToFileURL(resolve('scripts/proxy/server-manager.mjs')).href)) as {
    DreamwalkServerManager: DreamwalkServerManagerCtor;
  };
}

async function loadTransports(): Promise<TransportsModule> {
  return (await import(pathToFileURL(resolve('scripts/proxy/transports.mjs')).href)) as TransportsModule;
}

function createSilentLogger(): ProxyLogger {
  return { info: () => {}, warn: () => {}, error: () => {} };
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function httpRequest(opts: {
  host?: string;
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: opts.port,
        method: opts.method,
        path: opts.path,
        headers: {
          Host: opts.host ?? `127.0.0.1:${opts.port}`,
          ...opts.headers,
        },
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
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

function parseSseFrames(raw: string): Array<{ event?: string; data: string }> {
  const frames: Array<{ event?: string; data: string }> = [];
  for (const block of raw.split(/\r?\n\r?\n/)) {
    if (!block.trim()) continue;
    let event: string | undefined;
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('event:')) event = line.slice(6).trimStart();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (event !== undefined || dataLines.length > 0) {
      frames.push({ event, data: dataLines.join('\n') });
    }
  }
  return frames;
}

async function openSseStream(port: number, path: string, headers: Record<string, string> = {}) {
  const res = await new Promise<http.IncomingMessage>((resolveRes, rejectRes) => {
    const req = http.get(
      {
        hostname: '127.0.0.1',
        port,
        path,
        headers: { Host: `127.0.0.1:${port}`, Accept: 'text/event-stream', ...headers },
      },
      resolveRes,
    );
    req.on('error', rejectRes);
  });
  let buffer = '';
  res.on('data', chunk => {
    buffer += chunk.toString('utf8');
  });
  return {
    res,
    getBuffer: () => buffer,
    getFrames: () => parseSseFrames(buffer),
    close: () => {
      res.destroy();
    },
  };
}

const tempDirs: string[] = [];
const collectors: MetricsCollector[] = [];
const managers: DreamwalkServerManagerInstance[] = [];
const servers: ProxyServerHandle[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    await servers
      .pop()!
      .close()
      .catch(() => {});
  }
  while (managers.length > 0) {
    await managers
      .pop()!
      .close()
      .catch(() => {});
  }
  while (collectors.length > 0) {
    collectors.pop()!.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('metrics.mjs', () => {
  it('estimates tokens at ceil(chars / 3) and guards invalid/non-positive inputs', async () => {
    const { estimateTokens } = await loadMetrics();
    expect(estimateTokens(0)).toBe(0);
    expect(estimateTokens(-50)).toBe(0);
    expect(estimateTokens(Number.NaN)).toBe(0);
    expect(estimateTokens(Number.POSITIVE_INFINITY)).toBe(0);
    expect(estimateTokens(undefined as unknown as number)).toBe(0);
    expect(estimateTokens(1)).toBe(1);
    expect(estimateTokens(3)).toBe(1);
    expect(estimateTokens(4)).toBe(2);
    expect(estimateTokens(3000)).toBe(1000);
    expect(estimateTokens(900)).toBe(300);
  });

  it('computes latency percentiles and returns zeroes for empty input', async () => {
    const { computePercentiles } = await loadMetrics();
    expect(computePercentiles([])).toEqual({
      avgMs: 0,
      p50Ms: 0,
      p95Ms: 0,
      p99Ms: 0,
      maxMs: 0,
      count: 0,
    });

    const samples = Array.from({ length: 100 }, (_, i) => i + 1);
    const stats = computePercentiles(samples);
    expect(stats.count).toBe(100);
    expect(stats.avgMs).toBeCloseTo(50.5, 1);
    expect(stats.p50Ms).toBeGreaterThanOrEqual(50);
    expect(stats.p50Ms).toBeLessThanOrEqual(51);
    expect(stats.p95Ms).toBeGreaterThanOrEqual(95);
    expect(stats.p99Ms).toBeGreaterThanOrEqual(99);
    expect(stats.maxMs).toBe(100);
  });

  it('tracks in-flight RPCs, tool outcomes, token estimates, latency, and events without raw args/content', async () => {
    const { createMetricsCollector, estimateTokens } = await loadMetrics();
    let clock = 1_700_000_000_000;
    const collector = createMetricsCollector({ now: () => clock });
    collectors.push(collector);

    const rawArgText = 'raw-secret-argument-payload-111';
    const rawResultText = 'raw-result-body-never-in-events-222';

    const okToken = collector.onRpcStart({
      id: 1,
      method: 'tools/call',
      name: 'sample.echo',
      args: { message: rawArgText },
      meta: { source: 'test' },
    });
    expect(okToken).toBeDefined();

    const midSnap = collector.snapshot();
    expect(midSnap.inFlight).toHaveLength(1);
    expect(midSnap.inFlight[0]).not.toHaveProperty('args');
    expect(JSON.stringify(midSnap.inFlight)).not.toContain(rawArgText);
    expect(typeof midSnap.inFlight[0]?.preview).toBe('string');

    clock += 120;
    collector.onRpcEnd({
      callToken: okToken,
      id: 1,
      method: 'tools/call',
      name: 'sample.echo',
      provider: 'sample',
      builtin: false,
      args: { message: rawArgText },
      meta: { source: 'test' },
      response: { result: { content: [{ type: 'text', text: rawResultText }] } },
      durationMs: 120,
      ttfbMs: 30,
    });

    const toolErrArgs = { message: 'boom-tool' };
    const toolErrToken = collector.onRpcStart({ id: 2, method: 'tools/call', name: 'sample.fail', args: toolErrArgs });
    const toolErrResp = { result: { isError: true, content: [{ type: 'text', text: 'failed output' }] } };
    collector.onRpcEnd({
      callToken: toolErrToken,
      id: 2,
      method: 'tools/call',
      name: 'sample.fail',
      provider: 'sample',
      builtin: false,
      args: toolErrArgs,
      response: toolErrResp,
      durationMs: 40,
    });

    const rpcErrToken = collector.onRpcStart({ id: 3, method: 'tools/call', name: 'sample.fail', args: {} });
    collector.onRpcEnd({
      callToken: rpcErrToken,
      id: 3,
      method: 'tools/call',
      name: 'sample.fail',
      provider: 'sample',
      builtin: false,
      args: {},
      response: { error: { code: -32603, message: 'internal failure' } },
      durationMs: 20,
    });

    const listToken = collector.onRpcStart({ id: 4, method: 'tools/list' });
    collector.onRpcEnd({
      callToken: listToken,
      id: 4,
      method: 'tools/list',
      response: { result: { tools: [] } },
      durationMs: 10,
    });

    const snap = collector.snapshot();
    expect(snap.inFlight).toEqual([]);
    expect(snap.totals.requests).toBe(4);
    expect(snap.totals.toolCalls).toBe(3);
    expect(snap.totals.toolErrors).toBe(1);
    expect(snap.totals.rpcErrors).toBe(1);
    expect(snap.totals.errors).toBe(2);
    expect(snap.totals.errorRate).toBeCloseTo(0.5, 5);
    expect(snap.totals.inputChars).toBeGreaterThan(0);
    expect(snap.totals.outputChars).toBeGreaterThan(0);
    expect(snap.totals.inputTokensEst).toBeGreaterThanOrEqual(estimateTokens(rawArgText.length));
    expect(snap.totals.outputTokensEst).toBeGreaterThanOrEqual(estimateTokens(rawResultText.length));
    expect(snap.latency).toMatchObject({
      count: 4,
      maxMs: 120,
    });
    expect(snap.latency.avgMs).toBeCloseTo((120 + 40 + 20 + 10) / 4, 1);

    const echo = snap.tools.find(t => t.name === 'sample.echo');
    expect(echo).toMatchObject({
      name: 'sample.echo',
      provider: 'sample',
      builtin: false,
      calls: 1,
      ok: 1,
      toolErrors: 0,
      rpcErrors: 0,
      errorRate: 0,
      totalDurationMs: 120,
      maxMs: 120,
    });
    expect(echo!.inputTokensEst).toBeGreaterThan(0);
    expect(echo!.outputTokensEst).toBeGreaterThan(0);

    const fail = snap.tools.find(t => t.name === 'sample.fail');
    expect(fail).toMatchObject({
      name: 'sample.fail',
      provider: 'sample',
      builtin: false,
      calls: 2,
      ok: 0,
      toolErrors: 1,
      rpcErrors: 1,
      errorRate: 1,
      totalDurationMs: 60,
      maxMs: 40,
    });

    expect(snap.events.length).toBeGreaterThanOrEqual(4);
    for (const ev of snap.events) {
      expect(ev).not.toHaveProperty('args');
      expect(JSON.stringify(ev)).not.toContain(rawResultText);
    }
    expect(JSON.stringify(snap)).not.toContain(rawResultText);
  });

  it('tracks HTTP errors, upstream states, and client llm_turn metrics with safe secret redaction', async () => {
    const { createMetricsCollector } = await loadMetrics();
    const clock = 1_700_000_000_000;
    const collector = createMetricsCollector({ now: () => clock });
    collectors.push(collector);

    const emitted: Array<{ type: string; data: unknown }> = [];
    const unsubscribe = collector.subscribe(ev => emitted.push(ev));

    const secrets = [
      'Bearer top-secret-bearer-1234',
      'sk-live-secret-abcdef987654',
      '--token cli-secret-value-5555',
      'API_KEY=env-secret-value-9999',
    ];

    collector.onHttpError({
      status: 401,
      path: '/metrics',
      reason: `Rejected ${secrets[0]} and ${secrets[2]}`,
    });

    const tok = collector.onRpcStart({
      id: 1,
      method: 'tools/call',
      name: 'sample.echo',
      args: { payload: `${secrets[1]} ${secrets[3]}` },
    });
    collector.onRpcEnd({
      callToken: tok,
      id: 1,
      method: 'tools/call',
      name: 'sample.echo',
      provider: 'sample',
      builtin: false,
      args: { payload: `${secrets[1]} ${secrets[3]}` },
      response: { result: { content: [{ type: 'text', text: 'ok' }] } },
      durationMs: 15,
    });

    collector.onUpstreamState('sample', {
      connected: true,
      tools: 11,
      pending: 0,
      reconnectAttempts: 0,
      builtin: false,
      status: 'connected',
    });

    // Malformed payloads must be safely ignored.
    expect(() => collector.onClientMetrics(null)).not.toThrow();
    expect(() => collector.onClientMetrics('invalid')).not.toThrow();
    expect(() => collector.onClientMetrics({ kind: 'unknown' })).not.toThrow();

    collector.onClientMetrics({
      kind: 'llm_turn',
      site: 'chatgpt.com',
      adapter: 'ChatGPT',
      ttftMs: 420,
      estOutputTokens: 128,
      tokensPerSec: 42,
      contextTokens: 2048,
      rawChars: 3000,
      deliveredChars: 900,
    });

    unsubscribe();

    const snap = collector.snapshot();
    expect(snap.totals.httpErrors).toBe(1);
    expect(snap.totals.errors).toBe(1);
    expect(snap.buckets.some(b => b.errors >= 1)).toBe(true);
    expect(snap.buckets.some(b => b.ttftCount >= 1 && b.ttftSumMs >= 420)).toBe(true);
    expect(snap.upstreams).toEqual([
      {
        name: 'sample',
        connected: true,
        tools: 11,
        pending: 0,
        reconnectAttempts: 0,
        builtin: false,
        status: 'connected',
        uptimeHistory: [expect.objectContaining({ up: true, status: 'connected', ts: expect.any(Number) })],
      },
    ]);
    expect(snap.ttft).toMatchObject({
      count: 1,
      avgMs: 420,
      p50Ms: 420,
      p95Ms: 420,
      maxMs: 420,
      latestMs: 420,
      latestTokensPerSec: 42,
      latestContextTokens: 2048,
    });
    expect(snap.totals.tokensSavedEst).toBe(700);

    const serialized = JSON.stringify(snap) + '\n' + JSON.stringify(emitted);
    for (const raw of [
      'top-secret-bearer-1234',
      'sk-live-secret-abcdef987654',
      'cli-secret-value-5555',
      'env-secret-value-9999',
    ]) {
      expect(serialized).not.toContain(raw);
    }
  });

  it('enforces bounded caps for events, buckets, and per-tool latency samples', async () => {
    const { createMetricsCollector } = await loadMetrics();
    let clock = 1_700_000_000_000;
    const collector = createMetricsCollector({
      now: () => clock,
      maxEvents: 5,
      maxBuckets: 4,
      maxSamplesPerTool: 6,
    });
    collectors.push(collector);

    for (let i = 0; i < 12; i += 1) {
      clock += 1_000;
      const tok = collector.onRpcStart({ id: i, method: 'tools/call', name: 'sample.echo', args: { i } });
      collector.onRpcEnd({
        callToken: tok,
        id: i,
        method: 'tools/call',
        name: 'sample.echo',
        provider: 'sample',
        builtin: false,
        args: { i },
        response: { result: { content: [{ type: 'text', text: 'ok' }] } },
        durationMs: i + 1,
      });
    }

    const snap = collector.snapshot();
    expect(snap.events.length).toBeLessThanOrEqual(5);
    expect(snap.buckets.length).toBeLessThanOrEqual(4);
    expect(snap.totals.requests).toBe(12);
    const echo = snap.tools.find(t => t.name === 'sample.echo');
    expect(echo?.calls).toBe(12);
    // Oldest samples (1..6) were evicted; retained window is [7..12].
    expect(echo?.avgMs).toBeGreaterThanOrEqual(7);
  });

  it('resets counters while preserving startedAt, inFlight, and upstreams, and emits reset event', async () => {
    const { createMetricsCollector } = await loadMetrics();
    const clock = 1_700_000_000_000;
    const collector = createMetricsCollector({ now: () => clock });
    collectors.push(collector);

    const startedAt = collector.snapshot().startedAt;
    collector.onUpstreamState('sample', {
      connected: true,
      tools: 3,
      pending: 1,
      reconnectAttempts: 0,
      builtin: false,
      status: 'connected',
    });

    const finishedTok = collector.onRpcStart({ id: 1, method: 'tools/call', name: 'sample.echo' });
    collector.onRpcEnd({
      callToken: finishedTok,
      id: 1,
      method: 'tools/call',
      name: 'sample.echo',
      provider: 'sample',
      builtin: false,
      response: { result: { content: [{ type: 'text', text: 'done' }] } },
      durationMs: 25,
    });
    collector.onClientMetrics({
      kind: 'llm_turn',
      site: 'chatgpt.com',
      adapter: 'ChatGPT',
      ttftMs: 300,
      estOutputTokens: 50,
      tokensPerSec: 30,
      rawChars: 300,
      deliveredChars: 90,
    });

    const activeTok = collector.onRpcStart({ id: 2, method: 'tools/call', name: 'sample.slow' });
    expect(activeTok).toBeDefined();

    const received: Array<{ type: string; data: unknown }> = [];
    const unsubscribe = collector.subscribe(ev => received.push(ev));
    collector.reset();
    unsubscribe();

    const after = collector.snapshot();
    expect(after.startedAt).toBe(startedAt);
    expect(after.totals).toMatchObject({
      requests: 0,
      toolCalls: 0,
      errors: 0,
      toolErrors: 0,
      rpcErrors: 0,
      httpErrors: 0,
      errorRate: 0,
      inputChars: 0,
      outputChars: 0,
      inputTokensEst: 0,
      outputTokensEst: 0,
      tokensSavedEst: 0,
    });
    expect(after.buckets).toEqual([]);
    expect(after.tools).toEqual([]);
    expect(after.events).toEqual([]);
    expect(after.latency.count).toBe(0);
    expect(after.ttft.count).toBe(0);
    expect(after.inFlight).toHaveLength(1);
    expect(after.upstreams).toHaveLength(1);

    expect(received.some(ev => ev.type === 'reset')).toBe(true);
    const resetEvent = received.find(ev => ev.type === 'reset')!;
    expect((resetEvent.data as MetricsSnapshot).totals.requests).toBe(0);
  });

  it('starts tick timer lazily on first subscriber and stops on last unsubscribe and close', async () => {
    const { createMetricsCollector } = await loadMetrics();
    const collector = createMetricsCollector({ tickMs: 25 });
    collectors.push(collector);

    // Wait before subscribing: no ticks should fire.
    await new Promise(r => setTimeout(r, 90));

    const ticks: Array<{ type: string; data: unknown }> = [];
    const unsub = collector.subscribe(ev => {
      if (ev.type === 'tick') ticks.push(ev);
    });
    await new Promise(r => setTimeout(r, 110));
    expect(ticks.length).toBeGreaterThanOrEqual(2);

    const countAtUnsub = ticks.length;
    unsub();
    await new Promise(r => setTimeout(r, 100));
    expect(ticks.length).toBe(countAtUnsub);

    const ticksAfterClose: Array<{ type: string; data: unknown }> = [];
    collector.subscribe(ev => {
      if (ev.type === 'tick') ticksAfterClose.push(ev);
    });
    await new Promise(r => setTimeout(r, 70));
    const countAtClose = ticksAfterClose.length;
    expect(countAtClose).toBeGreaterThanOrEqual(1);
    collector.close();
    await new Promise(r => setTimeout(r, 100));
    expect(ticksAfterClose.length).toBe(countAtClose);
  });
});

describe('DreamwalkServerManager metrics integration', () => {
  it('advertises dreamwalk/metrics in initialize._meta by default and omits when metrics: false', async () => {
    const { DreamwalkServerManager } = await loadServerManager();
    const logger = createSilentLogger();

    const enabled = new DreamwalkServerManager({ logger });
    managers.push(enabled);
    const initEnabled = await enabled.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    });
    expect((initEnabled?.result?._meta as Record<string, unknown> | undefined)?.['dreamwalk/metrics']).toBe(true);

    const disabled = new DreamwalkServerManager({ logger, metrics: false });
    managers.push(disabled);
    const initDisabled = await disabled.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    });
    expect((initDisabled?.result?._meta as Record<string, unknown> | undefined)?.['dreamwalk/metrics']).toBeUndefined();
  });

  it('handles notifications/dreamwalk/metrics without replying and updates ttft + tokensSavedEst', async () => {
    const { DreamwalkServerManager } = await loadServerManager();
    const manager = new DreamwalkServerManager({ logger: createSilentLogger() });
    managers.push(manager);

    const reply = await manager.handleRequest({
      jsonrpc: '2.0',
      method: 'notifications/dreamwalk/metrics',
      params: {
        kind: 'llm_turn',
        site: 'chatgpt.com',
        adapter: 'ChatGPT',
        ttftMs: 420,
        estOutputTokens: 128,
        tokensPerSec: 42,
        rawChars: 3000,
        deliveredChars: 900,
      },
    });
    expect(reply).toBeUndefined();

    const snap = manager.metrics!.snapshot();
    expect(snap.ttft.count).toBe(1);
    expect(snap.ttft.latestMs).toBe(420);
    expect(snap.ttft.latestTokensPerSec).toBe(42);
    expect(snap.totals.tokensSavedEst).toBe(700);
  });

  it('records ok, tool_error, and rpc_error outcomes for tools/call against fixture server', async () => {
    const { DreamwalkServerManager } = await loadServerManager();
    const root = makeTempDir('dw-metrics-srv-');
    tempDirs.push(root);
    const manager = new DreamwalkServerManager({ logger: createSilentLogger() });
    managers.push(manager);

    await manager.startAll({
      sample: { command: process.execPath, args: [resolve('tests/brave/server.mjs'), root] },
    });

    await manager.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'sample.echo', arguments: { message: 'hello' } },
    });
    await manager.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'sample.fail', arguments: { message: 'nope' } },
    });
    await manager.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'sample.missing', arguments: {} },
    });

    const snap = manager.metrics!.snapshot();
    const echo = snap.tools.find(t => t.name === 'sample.echo');
    const fail = snap.tools.find(t => t.name === 'sample.fail');
    const missing = snap.tools.find(t => t.name === '(other tools)');

    expect(echo).toMatchObject({ provider: 'sample', calls: 1, ok: 1, toolErrors: 0, rpcErrors: 0, errorRate: 0 });
    expect(echo!.totalDurationMs).toBeGreaterThanOrEqual(0);
    expect(fail).toMatchObject({ provider: 'sample', calls: 1, ok: 0, toolErrors: 1, rpcErrors: 0, errorRate: 1 });
    expect(missing).toMatchObject({ provider: 'proxy', calls: 1, ok: 0, errorRate: 1 });
    expect(missing!.toolErrors + missing!.rpcErrors).toBe(1);

    const statuses = snap.events.map(e => e.status);
    expect(statuses).toContain('ok');
    expect(statuses).toContain('tool_error');
    expect(statuses).toContain('rpc_error');
  });

  it('records ttfbMs <= durationMs for built-in dreamwalk.sh', async () => {
    const { DreamwalkServerManager } = await loadServerManager();
    const manager = new DreamwalkServerManager({ logger: createSilentLogger(), builtinTools: true });
    managers.push(manager);

    const reply = await manager.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'dreamwalk.sh', arguments: { command: 'node -e "console.log(\'hi\')"' } },
    });
    expect(reply?.error).toBeUndefined();

    const snap = manager.metrics!.snapshot();
    const shEvent = snap.events.find(e => e.name === 'dreamwalk.sh');
    expect(shEvent).toBeDefined();
    expect(typeof shEvent!.ttfbMs).toBe('number');
    expect(typeof shEvent!.durationMs).toBe('number');
    expect(shEvent!.ttfbMs!).toBeGreaterThanOrEqual(0);
    expect(shEvent!.ttfbMs!).toBeLessThanOrEqual(shEvent!.durationMs!);
  });

  it('tracks upstream connected, disconnected, and reconnecting states after child crash', async () => {
    const { DreamwalkServerManager } = await loadServerManager();
    const dir = makeTempDir('dw-metrics-crash-');
    tempDirs.push(dir);

    const script = `
      import { createInterface } from 'node:readline';
      createInterface({ input: process.stdin }).on('line', line => {
        const { id, method, params } = JSON.parse(line);
        if (id === undefined) return;
        if (method === 'initialize') {
          console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'crashy', version: '1' } } }));
        } else if (method === 'tools/list') {
          console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { tools: [{ name: 'crash', inputSchema: { type: 'object' } }] } }));
        } else if (method === 'tools/call') {
          process.exit(1);
        }
      });
    `;

    const manager = new DreamwalkServerManager({
      logger: createSilentLogger(),
      reconnectDelayMs: 60,
      maxReconnectAttempts: 1,
    });
    managers.push(manager);

    await manager.startAll({
      crashy: { command: process.execPath, args: ['--input-type=module', '-e', script] },
    });

    const initial = manager.metrics!.snapshot().upstreams.find(u => u.name === 'crashy');
    expect(initial?.connected).toBe(true);

    const observedStates: Array<{ connected: boolean; status: string; reconnectAttempts: number }> = [];
    const unsub = manager.metrics!.subscribe(() => {
      const entry = manager.metrics!.snapshot().upstreams.find(u => u.name === 'crashy');
      if (entry) {
        observedStates.push({
          connected: entry.connected,
          status: entry.status,
          reconnectAttempts: entry.reconnectAttempts,
        });
      }
    });

    await manager
      .handleRequest({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'crashy.crash', arguments: {} },
      })
      .catch(() => {});

    await expect.poll(() => observedStates.some(s => s.connected === false), { timeout: 2_000 }).toBe(true);
    await expect
      .poll(() => manager.metrics!.snapshot().upstreams.find(u => u.name === 'crashy')?.connected, {
        timeout: 2_000,
      })
      .toBe(true);
    unsub();

    expect(observedStates.some(s => s.reconnectAttempts >= 1 || /reconnect/i.test(s.status))).toBe(true);
  });
});

describe('createProxyServer dashboard and metrics routes', () => {
  async function startTestManager() {
    const { DreamwalkServerManager } = await loadServerManager();
    const root = makeTempDir('dw-metrics-http-');
    tempDirs.push(root);
    const manager = new DreamwalkServerManager({ logger: createSilentLogger() });
    managers.push(manager);
    await manager.startAll({
      sample: { command: process.execPath, args: [resolve('tests/brave/server.mjs'), root] },
    });
    return { manager };
  }

  it.each(['sse', 'streamableHttp', 'ws'] as const)(
    'serves hardened static dashboard shell on %s transport',
    async outputTransport => {
      const { createProxyServer } = await loadTransports();
      const { manager } = await startTestManager();
      const proxy = createProxyServer({ manager, host: '127.0.0.1', port: 0, outputTransport });
      servers.push(proxy);
      const { port } = await proxy.start();

      const assets = [
        { path: '/dashboard', contentType: /text\/html/i },
        { path: '/dashboard.css', contentType: /text\/css/i },
        { path: '/dashboard.js', contentType: /javascript/i },
      ];
      for (const asset of assets) {
        const res = await httpRequest({ port, method: 'GET', path: asset.path });
        expect(res.status).toBe(200);
        expect(String(res.headers['content-type'] ?? '')).toMatch(asset.contentType);
        expect(String(res.headers['content-security-policy'] ?? '')).toContain("script-src 'self'");
        expect(String(res.headers['x-frame-options'] ?? '')).toBe('DENY');
        expect(String(res.headers['x-content-type-options'] ?? '')).toBe('nosniff');
      }
    },
  );

  it('serves GET /metrics with snapshot, connections, and upstreams', async () => {
    const { createProxyServer } = await loadTransports();
    const { manager } = await startTestManager();
    const proxy = createProxyServer({ manager, host: '127.0.0.1', port: 0, outputTransport: 'sse' });
    servers.push(proxy);
    const { port } = await proxy.start();

    const res = await httpRequest({ port, method: 'GET', path: '/metrics' });
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as MetricsSnapshot;
    expect(body.connections).toMatchObject({
      transport: 'streamableHttp',
      httpSessions: expect.any(Number),
      dashboardStreams: expect.any(Number),
    });
    expect(Array.isArray(body.upstreams)).toBe(true);
    expect(body.upstreams.some(u => u.name === 'sample' && u.connected)).toBe(true);
  });

  it('bounds unknown tool statistics without losing counts or recent names', async () => {
    const { DreamwalkServerManager } = await loadServerManager();
    const manager = new DreamwalkServerManager({ logger: createSilentLogger() });
    managers.push(manager);
    for (let id = 0; id < 230; id++) {
      await manager.handleRequest({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'missing.' + id } });
      manager.metrics!.onClientMetrics({ kind: 'local_tool', name: 'bogus.' + id, ok: false });
    }
    const snap = manager.metrics!.snapshot();
    expect(snap.tools).toHaveLength(1);
    expect(snap.tools[0]).toMatchObject({ calls: 460, rpcErrors: 230, toolErrors: 230 });
    expect(snap.events.at(-1)?.name).toBe('bogus.229');
  });

  it('skips blocked dashboard writes and resumes after drain', async () => {
    const { createProxyServer } = await loadTransports();
    const { manager } = await startTestManager();
    const proxy = createProxyServer({ manager, host: '127.0.0.1', port: 0 });
    servers.push(proxy);
    const { port } = await proxy.start();
    const dash = await openSseStream(port, '/metrics/stream');
    const write = vi.spyOn(http.ServerResponse.prototype, 'write');
    try {
      write.mockReturnValueOnce(false);
      for (let i = 0; i < 100; i++) manager.metrics!.onHttpError({ status: 400, path: '/mcp', reason: 'invalid' });
      expect(write).toHaveBeenCalledTimes(1);
      const response = write.mock.contexts[0] as http.ServerResponse;
      response.emit('drain');
      manager.metrics!.onHttpError({ status: 400, path: '/mcp', reason: 'invalid' });
      await expect.poll(() => dash.getFrames().some(f => f.event === 'metric')).toBe(true);
    } finally {
      write.mockRestore();
      dash.close();
    }
  });

  it('streams /metrics/stream and pushes metric events', async () => {
    const { createProxyServer } = await loadTransports();
    const { manager } = await startTestManager();
    const proxy = createProxyServer({
      manager,
      host: '127.0.0.1',
      port: 0,
      dashboard: true,
      maxDashboardStreams: 1,
    });
    servers.push(proxy);
    const { port } = await proxy.start();

    const dash = await openSseStream(port, '/metrics/stream');
    try {
      expect(dash.res.statusCode).toBe(200);
      expect(String(dash.res.headers['content-type'] ?? '')).toContain('text/event-stream');

      await expect.poll(() => dash.getFrames().some(f => f.event === 'snapshot')).toBe(true);

      const overflow = await openSseStream(port, '/metrics/stream');
      expect(overflow.res.statusCode).toBe(503);
      overflow.close();

      await manager.handleRequest({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'sample.echo', arguments: { message: 'live-stream-check' } },
      });
      await expect.poll(() => dash.getFrames().some(f => f.event === 'metric')).toBe(true);
    } finally {
      dash.close();
    }

    await expect
      .poll(async () => {
        const retry = await openSseStream(port, '/metrics/stream');
        const status = retry.res.statusCode;
        retry.close();
        return status;
      })
      .toBe(200);
  });

  it('resets counters on POST /metrics/reset and enforces same-origin and Host checks', async () => {
    const { createProxyServer } = await loadTransports();
    const { manager } = await startTestManager();
    const proxy = createProxyServer({ manager, host: '127.0.0.1', port: 0, outputTransport: 'sse' });
    servers.push(proxy);
    const { port } = await proxy.start();

    await manager.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'sample.echo', arguments: { message: 'before-reset' } },
    });

    const badOrigin = await httpRequest({
      port,
      method: 'POST',
      path: '/metrics/reset',
      headers: { Origin: 'https://evil.example' },
    });
    expect(badOrigin.status).toBe(403);

    const badHost = await httpRequest({
      port,
      host: 'evil.example:3006',
      method: 'POST',
      path: '/metrics/reset',
    });
    expect(badHost.status).toBe(403);

    const ok = await httpRequest({
      port,
      method: 'POST',
      path: '/metrics/reset',
      headers: { Origin: `http://127.0.0.1:${port}` },
    });
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body)).toEqual({ ok: true });

    const snap = JSON.parse((await httpRequest({ port, method: 'GET', path: '/metrics' })).body) as MetricsSnapshot;
    expect(snap.totals.requests).toBe(0);
  });

  it('keeps static dashboard shell public while requiring Bearer header (never query token) on metrics API', async () => {
    const { createProxyServer } = await loadTransports();
    const { manager } = await startTestManager();
    const token = 'secret-dash-token';
    const proxy = createProxyServer({
      manager,
      host: '127.0.0.1',
      port: 0,
      outputTransport: 'sse',
      authToken: token,
    });
    servers.push(proxy);
    const { port } = await proxy.start();

    for (const staticPath of ['/dashboard', '/dashboard.css', '/dashboard.js']) {
      const res = await httpRequest({ port, method: 'GET', path: staticPath });
      expect(res.status).toBe(200);
    }

    const protectedRoutes: Array<{ method: string; path: string }> = [
      { method: 'GET', path: '/metrics' },
      { method: 'GET', path: '/metrics/stream' },
      { method: 'POST', path: '/metrics/reset' },
    ];

    for (const route of protectedRoutes) {
      const noAuth = await httpRequest({ port, method: route.method, path: route.path });
      expect(noAuth.status).toBe(401);

      const queryAuth = await httpRequest({
        port,
        method: route.method,
        path: `${route.path}?token=${token}`,
      });
      expect(queryAuth.status).toBe(401);
    }

    const metricsOk = await httpRequest({
      port,
      method: 'GET',
      path: '/metrics',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(metricsOk.status).toBe(200);

    const streamOk = await openSseStream(port, '/metrics/stream', { Authorization: `Bearer ${token}` });
    expect(streamOk.res.statusCode).toBe(200);
    streamOk.close();

    const resetOk = await httpRequest({
      port,
      method: 'POST',
      path: '/metrics/reset',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(resetOk.status).toBe(200);
  });

  it('returns 404 on all dashboard and metrics routes when dashboard: false', async () => {
    const { createProxyServer } = await loadTransports();
    const { manager } = await startTestManager();
    const proxy = createProxyServer({
      manager,
      host: '127.0.0.1',
      port: 0,
      outputTransport: 'sse',
      dashboard: false,
    });
    servers.push(proxy);
    const { port } = await proxy.start();

    for (const route of [
      { method: 'GET', path: '/dashboard' },
      { method: 'GET', path: '/dashboard.css' },
      { method: 'GET', path: '/dashboard.js' },
      { method: 'GET', path: '/metrics' },
      { method: 'GET', path: '/metrics/stream' },
      { method: 'POST', path: '/metrics/reset' },
    ]) {
      const res = await httpRequest({ port, method: route.method, path: route.path });
      expect(res.status).toBe(404);
    }
  });

  it('closes active /metrics/stream connections cleanly during proxy.close()', async () => {
    const { createProxyServer } = await loadTransports();
    const { manager } = await startTestManager();
    const proxy = createProxyServer({ manager, host: '127.0.0.1', port: 0, outputTransport: 'sse' });
    const { port } = await proxy.start();

    const stream = await openSseStream(port, '/metrics/stream');
    expect(stream.res.statusCode).toBe(200);
    await expect.poll(() => stream.getFrames().some(f => f.event === 'snapshot')).toBe(true);

    const start = Date.now();
    await proxy.close();
    expect(Date.now() - start).toBeLessThan(2_000);
    stream.close();
  });
});

describe('CLI --no-dashboard flag', () => {
  it('documents --no-dashboard in --help output', () => {
    const help = spawnSync(process.execPath, ['scripts/dreamwalk.mjs', '--help'], {
      encoding: 'utf8',
      timeout: 3000,
    });
    expect(help.stdout + help.stderr).toContain('--no-dashboard');
  });
});

it('isolates tool errors in current and previous windows and both alert surfaces', () => {
  let now = 1000;
  const collector = collect({ now: () => now });
  const rpc = (method: string, response: object) => collector.onRpcEnd({ method, response });
  const alerts = (snapshot: ReturnType<typeof collector.snapshot>) =>
    [evaluateProblems(snapshot), evaluateSidepanelProblems(snapshot)].map(
      rows => rows.find(row => row.id === 'global-error-rate')?.title,
    );
  for (let i = 0; i < 10; i++) rpc('ping', { error: { code: -32601 } });
  const empty = collector.snapshot();
  expect.soft(alerts(empty)).toEqual([undefined, undefined]);
  expect.soft(formatKpiTooltip('errorRate', empty, selectWindow(empty))).toContain('No tool calls');
  rpc('tools/call', { result: { isError: true } });
  now += 70000;
  for (let i = 0; i < 4; i++) rpc('tools/call', { result: {} });
  rpc('tools/call', { error: { code: -32601 } });
  rpc('tools/call', { result: { isError: true } });
  collector.onHttpError({ status: 401, path: '/mcp' });
  for (let i = 0; i < 1000; i++) rpc('ping', { result: {} });
  const snap = collector.snapshot();
  collector.close();
  const tooltip = formatKpiTooltip('errorRate', snap, selectWindow(snap));
  expect(tooltip).toContain('14/1,018 all requests');
  expect(tooltip).toContain('2 tool, 11 rpc, 1 http');
  expect.soft(alerts(snap)).toEqual(['Tool error rate 42.9%', 'Tool error rate 42.9%']);
  expect.soft(selectWindow(snap, '1m').previous).toMatchObject({ toolCalls: 1, toolErrors: 1, toolRpcErrors: 0 });
  for (const range of ['session', '1m', '5m']) {
    const window = selectWindow(snap, range);
    const minute = range === '1m';
    expect
      .soft(window.current)
      .toMatchObject({ toolCalls: minute ? 6 : 7, toolErrors: minute ? 1 : 2, toolRpcErrors: 1 });
    expect
      .soft(formatKpiTooltip('errorRate', snap, window))
      .toContain(minute ? '2 of 6 tool calls' : '3 of 7 tool calls');
  }
});

it('keeps live side panel totals aligned with the next snapshot after every event', () => {
  const collector = collect();
  let panel = collector.snapshot();
  const rpc = (method: string, response: object) => collector.onRpcEnd({ method, response });
  for (const send of [
    () => rpc('ping', { result: {} }),
    () => rpc('tools/call', { error: { code: -32601 } }),
    () => rpc('tools/call', { result: { isError: true } }),
    () => rpc('tools/call', { result: {} }),
    () => rpc('unknown/list', { error: { code: -32601 } }),
    () => collector.onHttpError({ status: 401, path: '/mcp' }),
  ]) {
    panel = applyMetricEvent(panel, send());
    const { requests, errors, toolCalls, toolErrors, toolRpcErrors, toolErrorRate, errorRate, httpErrors } =
      collector.snapshot().totals;
    expect(panel.totals).toMatchObject({
      requests,
      errors,
      toolCalls,
      toolErrors,
      toolRpcErrors,
      toolErrorRate,
      errorRate,
      httpErrors,
    });
  }
  collector.close();
});
