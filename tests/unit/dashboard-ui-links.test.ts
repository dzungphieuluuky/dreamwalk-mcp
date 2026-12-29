import { describe, expect, it, vi } from 'vitest';

interface DashboardUrlOptions {
  metricsSupported?: boolean;
}

interface DashboardUrlModule {
  dashboardUrlFor(serverUri: string | null | undefined, options?: DashboardUrlOptions): string | null;
  metricsOriginFor(serverUri: string | null | undefined, options?: DashboardUrlOptions): string | null;
}

interface SseEvent {
  event: string;
  data: unknown;
}

interface StoredProxyAuth {
  uri?: string;
  token?: string;
}

interface MetricsStreamModule {
  parseSseChunk(buffer: string, chunk: string, onEvent: (event: SseEvent) => void): string;
  formatCompactMs(ms: number): string;
  formatCompactErrorRate(ratio: number): string;
  resolveMetricsAuthHeader(
    serverUri: string | null | undefined,
    storedAuth?: StoredProxyAuth | null,
  ): Record<string, string>;
}

async function loadDashboardUrl(): Promise<DashboardUrlModule> {
  // Dynamic non-literal specifier keeps Vitest collecting all cases cleanly during TDD red phase.
  const specifier = '../../packages/shared/lib/dashboard-url';
  return (await import(specifier)) as DashboardUrlModule;
}

async function loadMetricsStream(): Promise<MetricsStreamModule> {
  // Dynamic non-literal specifier keeps Vitest collecting all cases cleanly during TDD red phase.
  const specifier = '../../apps/extension/src/sidepanel/metrics-stream';
  return (await import(specifier)) as MetricsStreamModule;
}

describe('dashboard-url helpers', () => {
  it('derives dashboard URL and origin for loopback HTTP, SSE, and Streamable HTTP endpoints', async () => {
    const { dashboardUrlFor, metricsOriginFor } = await loadDashboardUrl();

    expect(dashboardUrlFor('http://127.0.0.1:3006/sse')).toBe('http://127.0.0.1:3006/dashboard');
    expect(metricsOriginFor('http://127.0.0.1:3006/sse')).toBe('http://127.0.0.1:3006');

    expect(dashboardUrlFor('http://localhost:3006/mcp')).toBe('http://localhost:3006/dashboard');
    expect(metricsOriginFor('http://localhost:3006/mcp')).toBe('http://localhost:3006');
  });

  it('maps loopback WebSocket and IPv6 endpoints to HTTP dashboard URL and origin', async () => {
    const { dashboardUrlFor, metricsOriginFor } = await loadDashboardUrl();

    expect(dashboardUrlFor('ws://127.0.0.1:3006/message')).toBe('http://127.0.0.1:3006/dashboard');
    expect(metricsOriginFor('ws://127.0.0.1:3006/message')).toBe('http://127.0.0.1:3006');

    expect(dashboardUrlFor('ws://[::1]:3006/message')).toBe('http://[::1]:3006/dashboard');
    expect(metricsOriginFor('ws://[::1]:3006/message')).toBe('http://[::1]:3006');
  });

  it('gates non-loopback endpoints on metricsSupported === true', async () => {
    const { dashboardUrlFor, metricsOriginFor } = await loadDashboardUrl();

    expect(dashboardUrlFor('https://remote.example/mcp')).toBeNull();
    expect(metricsOriginFor('https://remote.example/mcp')).toBeNull();
    expect(dashboardUrlFor('https://remote.example/mcp', { metricsSupported: false })).toBeNull();
    expect(metricsOriginFor('https://remote.example/mcp', { metricsSupported: false })).toBeNull();

    expect(dashboardUrlFor('wss://remote.example/message')).toBeNull();
    expect(metricsOriginFor('wss://remote.example/message')).toBeNull();
    expect(dashboardUrlFor('wss://remote.example/message', { metricsSupported: false })).toBeNull();
    expect(metricsOriginFor('wss://remote.example/message', { metricsSupported: false })).toBeNull();

    expect(dashboardUrlFor('https://remote.example/mcp', { metricsSupported: true })).toBe(
      'https://remote.example/dashboard',
    );
    expect(metricsOriginFor('https://remote.example/mcp', { metricsSupported: true })).toBe('https://remote.example');

    expect(dashboardUrlFor('wss://remote.example/message', { metricsSupported: true })).toBe(
      'https://remote.example/dashboard',
    );
    expect(metricsOriginFor('wss://remote.example/message', { metricsSupported: true })).toBe('https://remote.example');
  });

  it('returns null for unsafe, empty, or invalid URIs even when metricsSupported is true', async () => {
    const { dashboardUrlFor, metricsOriginFor } = await loadDashboardUrl();

    const invalidInputs: Array<string | null | undefined> = [
      '',
      null,
      undefined,
      'not a url',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'chrome://settings',
      'chrome-extension://abc/index.html',
    ];

    for (const input of invalidInputs) {
      expect(dashboardUrlFor(input, { metricsSupported: true })).toBeNull();
      expect(metricsOriginFor(input, { metricsSupported: true })).toBeNull();
    }
  });
});

describe('metrics-stream helpers', () => {
  it('parses split SSE frames across chunks with both LF and CRLF separators', async () => {
    const { parseSseChunk } = await loadMetricsStream();
    const onEvent = vi.fn<(event: SseEvent) => void>();

    let buffer = '';
    buffer = parseSseChunk(buffer, 'event: snapshot\ndata: {"totals":{"req', onEvent);
    expect(onEvent).not.toHaveBeenCalled();
    expect(buffer).toBe('event: snapshot\ndata: {"totals":{"req');

    buffer = parseSseChunk(buffer, 'uests":1}}\n\nevent: metric\r\ndata: {"tool":"sample.echo"}\r\n\r\n', onEvent);
    expect(buffer).toBe('');
    expect(onEvent).toHaveBeenCalledTimes(2);
    expect(onEvent).toHaveBeenNthCalledWith(1, {
      event: 'snapshot',
      data: { totals: { requests: 1 } },
    });
    expect(onEvent).toHaveBeenNthCalledWith(2, {
      event: 'metric',
      data: { tool: 'sample.echo' },
    });
  });

  it('ignores keepalive comments, dispatches all supported events, skips invalid JSON, and preserves trailing buffer', async () => {
    const { parseSseChunk } = await loadMetricsStream();
    const onEvent = vi.fn<(event: SseEvent) => void>();

    const chunk = [
      ': keepalive',
      '',
      'event: snapshot',
      'data: {"ok":true}',
      '',
      'event: metric',
      'data: {broken-json',
      '',
      'event: tick',
      'data: {"ts":1000}',
      '',
      'event: reset',
      'data: {}',
      '',
      'event: upstream',
      'data: {"name":"sample","connected":true}',
      '',
      'event: metric',
      'data: {"partial":',
    ].join('\n');

    const leftover = parseSseChunk('', chunk, onEvent);
    expect(onEvent).toHaveBeenCalledTimes(4);
    expect(onEvent).toHaveBeenNthCalledWith(1, { event: 'snapshot', data: { ok: true } });
    expect(onEvent).toHaveBeenNthCalledWith(2, { event: 'tick', data: { ts: 1000 } });
    expect(onEvent).toHaveBeenNthCalledWith(3, { event: 'reset', data: {} });
    expect(onEvent).toHaveBeenNthCalledWith(4, {
      event: 'upstream',
      data: { name: 'sample', connected: true },
    });
    expect(leftover).toBe('event: metric\ndata: {"partial":');
  });

  it('formats compact durations for <100ms, >=100ms, >=1000ms, negative, and NaN values', async () => {
    const { formatCompactMs } = await loadMetricsStream();

    expect(formatCompactMs(0)).toBe('0 ms');
    expect(formatCompactMs(-12)).toBe('0 ms');
    expect(formatCompactMs(Number.NaN)).toBe('0 ms');
    expect(formatCompactMs(12.3)).toMatch(/^12\.3 ms$/);
    expect(formatCompactMs(150.4)).toBe('150 ms');
    expect(formatCompactMs(1250)).toMatch(/^1\.25? s$/);
  });

  it('formats compact error rates and clamps values to [0, 1]', async () => {
    const { formatCompactErrorRate } = await loadMetricsStream();

    expect(formatCompactErrorRate(0)).toBe('0.0%');
    expect(formatCompactErrorRate(0.125)).toBe('12.5%');
    expect(formatCompactErrorRate(1)).toBe('100.0%');
    expect(formatCompactErrorRate(-0.25)).toBe('0.0%');
    expect(formatCompactErrorRate(1.75)).toBe('100.0%');
    expect(formatCompactErrorRate(Number.NaN)).toBe('0.0%');
  });

  it('resolves Authorization header only when stored auth token is non-empty and origins match across ws/http', async () => {
    const { resolveMetricsAuthHeader } = await loadMetricsStream();

    expect(
      resolveMetricsAuthHeader('http://127.0.0.1:3006/sse', {
        uri: 'http://127.0.0.1:3006/mcp',
        token: 'secret-123',
      }),
    ).toEqual({ Authorization: 'Bearer secret-123' });

    expect(
      resolveMetricsAuthHeader('ws://127.0.0.1:3006/message', {
        uri: 'http://127.0.0.1:3006/sse',
        token: 'secret-ws',
      }),
    ).toEqual({ Authorization: 'Bearer secret-ws' });

    expect(
      resolveMetricsAuthHeader('http://127.0.0.1:3006/sse', {
        uri: 'ws://127.0.0.1:3006/message',
        token: 'secret-http',
      }),
    ).toEqual({ Authorization: 'Bearer secret-http' });

    // Origin mismatches (different port or host).
    expect(
      resolveMetricsAuthHeader('http://127.0.0.1:3006/sse', {
        uri: 'http://127.0.0.1:3007/sse',
        token: 'secret-123',
      }),
    ).toEqual({});
    expect(
      resolveMetricsAuthHeader('http://127.0.0.1:3006/sse', {
        uri: 'http://localhost:3006/sse',
        token: 'secret-123',
      }),
    ).toEqual({});

    // Missing, empty, or whitespace-only token.
    expect(resolveMetricsAuthHeader('http://127.0.0.1:3006/sse', undefined)).toEqual({});
    expect(resolveMetricsAuthHeader('http://127.0.0.1:3006/sse', null)).toEqual({});
    expect(resolveMetricsAuthHeader('http://127.0.0.1:3006/sse', { uri: 'http://127.0.0.1:3006/sse' })).toEqual({});
    expect(
      resolveMetricsAuthHeader('http://127.0.0.1:3006/sse', { uri: 'http://127.0.0.1:3006/sse', token: '' }),
    ).toEqual({});
    expect(
      resolveMetricsAuthHeader('http://127.0.0.1:3006/sse', { uri: 'http://127.0.0.1:3006/sse', token: '   ' }),
    ).toEqual({});

    // Invalid URIs.
    expect(
      resolveMetricsAuthHeader('not-a-url', {
        uri: 'http://127.0.0.1:3006/sse',
        token: 'secret-123',
      }),
    ).toEqual({});
    expect(
      resolveMetricsAuthHeader('javascript:alert(1)', {
        uri: 'javascript:alert(1)',
        token: 'secret-123',
      }),
    ).toEqual({});
    expect(
      resolveMetricsAuthHeader('http://127.0.0.1:3006/sse', {
        uri: 'not-a-url',
        token: 'secret-123',
      }),
    ).toEqual({});
  });
});
