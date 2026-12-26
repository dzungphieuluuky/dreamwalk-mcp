import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  LEGACY,
  McpClient,
  MODERN,
  ProtocolError,
  type RpcRequest,
  type RpcTrace,
  type Transport,
  type Version,
} from '../../packages/core-protocol/src/client';
import { StreamableHttpTransport } from '../../packages/core-protocol/src/streamable-http';

// Narrow local contracts for Stage B modules not yet created (avoids TS2307 before Stage B).
const SSE_TRANSPORT_MODULE = '../../packages/core-protocol/src/sse-transport';
const WS_TRANSPORT_MODULE = '../../packages/core-protocol/src/ws-transport';

interface SseTransportOptions {
  token?: string;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  maxResumeAttempts?: number;
  resumeRetryMs?: number;
  resumeConnectTimeoutMs?: number;
  minResumeUptimeMs?: number;
}

interface SseTransportInstance extends Transport {
  connect(): Promise<void>;
  exchange(request: RpcRequest, version: Version): Promise<unknown>;
  onStreamLoss(listener: () => void): () => void;
  onClose(listener: () => void): () => void;
  isConnected(): boolean;
  getLastEventId?(): string | null;
  close(): Promise<void>;
}

interface SseTransportModule {
  SseTransport: new (endpoint: string, opts?: SseTransportOptions) => SseTransportInstance;
}

interface WsTransportOptions {
  protocols?: string[];
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  binaryType?: BinaryType;
}

interface WsTransportInstance extends Transport {
  connect(): Promise<void>;
  send(message: RpcRequest | Record<string, unknown>): Promise<void>;
  exchange(request: RpcRequest, version: Version): Promise<unknown>;
  onClose(listener: () => void): () => void;
  onError(listener: (err: Error) => void): () => void;
  isConnected(): boolean;
  close(): Promise<void>;
}

interface WsTransportModule {
  WebSocketTransport: new (url: string, options?: WsTransportOptions) => WsTransportInstance;
}

// Narrow local views for Stage B additions on existing StreamableHttpTransport and McpClient.
type StreamableHttpCtorStageB = new (
  endpoint: string,
  getToken?: () => Promise<string>,
) => StreamableHttpTransport & {
  close(): Promise<void>;
  isConnected(): boolean;
};

interface McpClientStageBOptions {
  acceptCompatVersions?: boolean;
  skipDiscover?: boolean;
  requestTimeoutMs?: number;
}

interface ServerInfo {
  name?: string;
  version?: string;
}

interface RawToolResult {
  content: unknown[];
  isError?: boolean;
  [key: string]: unknown;
}

type McpClientStageBCtor = new (
  server: string,
  transport: Transport,
  trace?: RpcTrace,
  opts?: McpClientStageBOptions,
) => McpClient & {
  getServerInfo(): ServerInfo | undefined;
  isConnected(): boolean;
  ping(timeoutMs?: number): Promise<void>;
  listResources(trace?: RpcTrace): Promise<unknown[]>;
  listPrompts(trace?: RpcTrace): Promise<unknown[]>;
  callToolRaw(name: string, args: Record<string, unknown>, trace?: RpcTrace): Promise<RawToolResult>;
};

const StreamableHttpTransportStageB = StreamableHttpTransport as unknown as StreamableHttpCtorStageB;
const McpClientStageB = McpClient as unknown as McpClientStageBCtor;

async function loadSseTransport(): Promise<SseTransportModule> {
  return (await import(SSE_TRANSPORT_MODULE)) as SseTransportModule;
}

async function loadWsTransport(): Promise<WsTransportModule> {
  return (await import(WS_TRANSPORT_MODULE)) as WsTransportModule;
}

// Local types for Dreamwalk's proxy helpers.
interface ProxyLogger {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

interface DreamwalkServerManagerInstance {
  startAll(
    mcpServers: Record<string, { command: string; args?: string[]; env?: Record<string, string> }>,
  ): Promise<void>;
  handleRequest(request: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
}

interface ProxyServerHandle {
  start(): Promise<{ host: string; port: number; endpoint: string }>;
  close(): Promise<void>;
}

interface StartedProxyFixture {
  endpoint: string;
  port: number;
  close(): Promise<void>;
}

const activeFixtures: StartedProxyFixture[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  while (activeFixtures.length > 0) {
    const fixture = activeFixtures.pop()!;
    await fixture.close();
  }
});

async function startProxyFixture(outputTransport: 'sse' | 'ws' | 'streamableHttp'): Promise<StartedProxyFixture> {
  const { DreamwalkServerManager } = (await import(
    pathToFileURL(resolve('scripts/proxy/server-manager.mjs')).href
  )) as {
    DreamwalkServerManager: new (opts?: { logger?: ProxyLogger; version?: string }) => DreamwalkServerManagerInstance;
  };
  const { createProxyServer } = (await import(pathToFileURL(resolve('scripts/proxy/transports.mjs')).href)) as {
    createProxyServer(opts: {
      manager: DreamwalkServerManagerInstance;
      host?: string;
      port?: number;
      outputTransport: 'sse' | 'ws' | 'streamableHttp';
      logger?: ProxyLogger;
    }): ProxyServerHandle;
  };

  const noop = () => {};
  const logger: ProxyLogger = { info: noop, warn: noop, error: noop };
  const root = mkdtempSync(join(tmpdir(), `dw-proto-${outputTransport}-`));
  const manager = new DreamwalkServerManager({ logger, version: '0.7.3' });
  await manager.startAll({
    sample: { command: process.execPath, args: [resolve('tests/brave/server.mjs'), root] },
  });

  const proxy = createProxyServer({ manager, host: '127.0.0.1', port: 0, outputTransport, logger });
  const { endpoint, port } = await proxy.start();

  const fixture: StartedProxyFixture = {
    endpoint,
    port,
    async close() {
      await proxy.close();
      await manager.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
  activeFixtures.push(fixture);
  return fixture;
}

// Helper for mock SSE ReadableStreams.
function createControllableSseStream() {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
    cancel() {
      closed = true;
    },
  });
  return {
    stream,
    pushEvent(event: string, data: string, opts?: { id?: string; retry?: number }) {
      if (closed) return;
      const lines: string[] = [];
      if (opts?.retry !== undefined) lines.push(`retry: ${opts.retry}`);
      if (opts?.id !== undefined) lines.push(`id: ${opts.id}`);
      lines.push(`event: ${event}`);
      lines.push(`data: ${data}`);
      controller.enqueue(encoder.encode(`${lines.join('\n')}\n\n`));
    },
    pushRaw(raw: string) {
      if (closed) return;
      controller.enqueue(encoder.encode(raw));
    },
    close() {
      if (closed) return;
      closed = true;
      controller.close();
    },
    error(err: Error) {
      if (closed) return;
      closed = true;
      controller.error(err);
    },
  };
}

// Controllable FakeWebSocket for deterministic WebSocketTransport unit tests.
class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  static instances: FakeWebSocket[] = [];
  static autoOpen = true;
  static closeBeforeOpen = false;
  static errorBeforeOpen = false;

  readonly sent: string[] = [];
  readyState = FakeWebSocket.CONNECTING;
  binaryType: BinaryType = 'blob';
  onopen: (() => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;

  constructor(
    public readonly url: string,
    public readonly protocols?: string | string[],
  ) {
    FakeWebSocket.instances.push(this);
    if (FakeWebSocket.closeBeforeOpen) {
      queueMicrotask(() => {
        this.readyState = FakeWebSocket.CLOSED;
        this.onclose?.({ code: 1006, reason: 'closed before open' });
      });
    } else if (FakeWebSocket.errorBeforeOpen) {
      queueMicrotask(() => {
        this.onerror?.(new Event('error'));
        this.readyState = FakeWebSocket.CLOSED;
        this.onclose?.({ code: 1006, reason: 'connection failed' });
      });
    } else if (FakeWebSocket.autoOpen) {
      queueMicrotask(() => {
        if (this.readyState !== FakeWebSocket.CONNECTING) return;
        this.readyState = FakeWebSocket.OPEN;
        this.onopen?.();
      });
    }
  }

  send(data: string) {
    this.sent.push(data);
  }

  receive(payload: unknown) {
    this.onmessage?.({ data: typeof payload === 'string' ? payload : JSON.stringify(payload) });
  }

  close(code = 1000, reason = 'normal') {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code, reason });
  }

  static reset() {
    FakeWebSocket.instances = [];
    FakeWebSocket.autoOpen = true;
    FakeWebSocket.closeBeforeOpen = false;
    FakeWebSocket.errorBeforeOpen = false;
  }
}

function withFakeWebSocket<T>(run: () => Promise<T>): Promise<T> {
  const OriginalWebSocket = globalThis.WebSocket;
  FakeWebSocket.reset();
  (globalThis as unknown as { WebSocket: typeof FakeWebSocket }).WebSocket = FakeWebSocket;
  return run().finally(() => {
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = OriginalWebSocket;
  });
}

it('only permits plaintext MCP connections on loopback across transports', async () => {
  const { SseTransport } = await loadSseTransport();
  const { WebSocketTransport } = await loadWsTransport();
  for (const host of ['localhost', '127.0.0.1', '[::1]', 'example.org', '192.168.1.2']) {
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(host);
    for (const Transport of [SseTransport, StreamableHttpTransport, WebSocketTransport]) {
      const scheme = Transport === WebSocketTransport ? 'ws' : 'http';
      const create = () => new Transport(`${scheme}://${host}/`);
      if (local) expect(create).not.toThrow();
      else expect(create).toThrow(/loopback/);
      expect(() => new Transport(`${scheme}s://${host}/`)).not.toThrow();
    }
  }
});

describe('SseTransport', () => {
  it('connects via GET /sse, resolves relative event: endpoint URL, exchanges over SSE, and handles notifications', async () => {
    const { SseTransport } = await loadSseTransport();
    const sse = createControllableSseStream();
    const fetchCalls: Array<{ url: string; method: string; headers: Headers; body?: string }> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const headers = new Headers(init?.headers);
        fetchCalls.push({ url, method, headers, body: typeof init?.body === 'string' ? init.body : undefined });

        if (method === 'GET') {
          queueMicrotask(() => sse.pushEvent('endpoint', '/message?sessionId=abc-123'));
          return new Response(sse.stream, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          });
        }

        const parsed = JSON.parse(String(init?.body)) as RpcRequest;
        if (parsed.id === 1) {
          queueMicrotask(() => {
            // Deliver reply for id 2 before id 1 to verify id-based correlation.
            sse.pushEvent('message', JSON.stringify({ jsonrpc: '2.0', id: 2, result: { order: 'second' } }));
            sse.pushEvent('message', JSON.stringify({ jsonrpc: '2.0', id: 1, result: { order: 'first' } }));
          });
        }
        return new Response('Accepted', { status: 202, headers: { 'Content-Type': 'text/plain' } });
      }),
    );

    const transport = new SseTransport('http://127.0.0.1:4100/sse');
    expect(transport.isConnected()).toBe(false);

    await transport.connect();
    expect(transport.isConnected()).toBe(true);
    expect(fetchCalls[0]?.method).toBe('GET');
    expect(fetchCalls[0]?.url).toBe('http://127.0.0.1:4100/sse');
    expect(fetchCalls[0]?.headers.get('Accept')).toContain('text/event-stream');

    const [first, second] = await Promise.all([
      transport.exchange({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'a' } }, LEGACY),
      transport.exchange({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'b' } }, LEGACY),
    ]);
    expect(fetchCalls[1]?.url).toBe('http://127.0.0.1:4100/message?sessionId=abc-123');
    expect(fetchCalls[1]?.method).toBe('POST');
    expect(fetchCalls[1]?.headers.get('Content-Type')).toContain('application/json');
    expect(first).toEqual({ jsonrpc: '2.0', id: 1, result: { order: 'first' } });
    expect(second).toEqual({ jsonrpc: '2.0', id: 2, result: { order: 'second' } });

    const notifResult = await transport.exchange(
      { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
      LEGACY,
    );
    expect(notifResult).toBeUndefined();

    await transport.close();
    expect(transport.isConnected()).toBe(false);
  });

  it('supports inline HTTP 200 application/json responses', async () => {
    const { SseTransport } = await loadSseTransport();
    const sse = createControllableSseStream();

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: string | URL, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET') {
          queueMicrotask(() => sse.pushEvent('endpoint', '/rpc'));
          return new Response(sse.stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        }
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 7, result: { inline: true } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
        });
      }),
    );

    const transport = new SseTransport('http://127.0.0.1:4100/sse');
    await transport.connect();
    const reply = await transport.exchange({ jsonrpc: '2.0', id: 7, method: 'ping', params: {} }, LEGACY);
    expect(reply).toEqual({ jsonrpc: '2.0', id: 7, result: { inline: true } });

    await transport.close();
  });

  it('rejects exchange() before connect() and after close()', async () => {
    const { SseTransport } = await loadSseTransport();
    const sse = createControllableSseStream();

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        queueMicrotask(() => sse.pushEvent('endpoint', '/message?sessionId=s1'));
        return new Response(sse.stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }),
    );

    const transport = new SseTransport('http://127.0.0.1:4100/sse');
    await expect(transport.exchange({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} }, LEGACY)).rejects.toThrow(
      /not connected/i,
    );

    await transport.connect();
    await transport.close();

    await expect(transport.exchange({ jsonrpc: '2.0', id: 2, method: 'ping', params: {} }, LEGACY)).rejects.toThrow(
      /not connected/i,
    );
  });

  it('fires onStreamLoss immediately when SSE stream closes unexpectedly mid-call', async () => {
    const { SseTransport } = await loadSseTransport();
    const sse = createControllableSseStream();

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: string | URL, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET') {
          queueMicrotask(() => sse.pushEvent('endpoint', '/message?sessionId=loss'));
          return new Response(sse.stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        }
        return new Response('Accepted', { status: 202, headers: { 'Content-Type': 'text/plain' } });
      }),
    );

    const transport = new SseTransport('http://127.0.0.1:4100/sse');
    const onLoss = vi.fn();
    const unsub = transport.onStreamLoss(onLoss);

    await transport.connect();
    const pending = transport.exchange(
      { jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'slow' } },
      LEGACY,
    );
    // Let POST settle before dropping the stream.
    await new Promise(r => setTimeout(r, 15));
    sse.close();

    await expect(pending).rejects.toBeInstanceOf(ProtocolError);
    expect(onLoss).toHaveBeenCalledTimes(1);
    expect(transport.isConnected()).toBe(false);

    unsub();
    await transport.close();
  });

  it('rejects pending calls with ProtocolError on explicit close() without firing onStreamLoss', async () => {
    const { SseTransport } = await loadSseTransport();
    const sse = createControllableSseStream();

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: string | URL, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET') {
          queueMicrotask(() => sse.pushEvent('endpoint', '/message?sessionId=close'));
          return new Response(sse.stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        }
        return new Response('Accepted', { status: 202, headers: { 'Content-Type': 'text/plain' } });
      }),
    );

    const transport = new SseTransport('http://127.0.0.1:4100/sse');
    const onLoss = vi.fn();
    transport.onStreamLoss(onLoss);

    await transport.connect();
    const pending = transport.exchange(
      { jsonrpc: '2.0', id: 42, method: 'tools/call', params: { name: 'hang' } },
      LEGACY,
    );
    await new Promise(r => setTimeout(r, 15));
    await transport.close();

    await expect(pending).rejects.toBeInstanceOf(ProtocolError);
    expect(transport.isConnected()).toBe(false);
    expect(onLoss).not.toHaveBeenCalled();
  });

  it('rejects cross-origin event: endpoint URLs with ProtocolError', async () => {
    const { SseTransport } = await loadSseTransport();
    for (const badEndpoint of ['http://169.254.169.254/latest/meta-data/', 'https://evil.example/steal']) {
      const sse = createControllableSseStream();
      let signalAborted = false;

      vi.stubGlobal(
        'fetch',
        vi.fn(async (_input: string | URL, init?: RequestInit) => {
          init?.signal?.addEventListener('abort', () => {
            signalAborted = true;
          });
          queueMicrotask(() => sse.pushEvent('endpoint', badEndpoint));
          return new Response(sse.stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        }),
      );

      const transport = new SseTransport('http://127.0.0.1:4100/sse', { connectTimeoutMs: 5000 });
      await expect(transport.connect(), badEndpoint).rejects.toBeInstanceOf(ProtocolError);
      expect(transport.isConnected()).toBe(false);
      expect(signalAborted).toBe(true);
      await transport.close();
    }
  });

  it('rejects non-HTTP protocol event: endpoint URLs with ProtocolError', async () => {
    const { SseTransport } = await loadSseTransport();
    for (const badEndpoint of ['file:///etc/passwd', 'javascript:alert(1)']) {
      const sse = createControllableSseStream();
      let signalAborted = false;

      vi.stubGlobal(
        'fetch',
        vi.fn(async (_input: string | URL, init?: RequestInit) => {
          init?.signal?.addEventListener('abort', () => {
            signalAborted = true;
          });
          queueMicrotask(() => sse.pushEvent('endpoint', badEndpoint));
          return new Response(sse.stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        }),
      );

      const transport = new SseTransport('http://127.0.0.1:4100/sse', { connectTimeoutMs: 5000 });
      await expect(transport.connect(), badEndpoint).rejects.toBeInstanceOf(ProtocolError);
      expect(transport.isConnected()).toBe(false);
      expect(signalAborted).toBe(true);
      await transport.close();
    }
  });

  it('ignores mid-session event: endpoint frames without overwriting postEndpoint', async () => {
    const { SseTransport } = await loadSseTransport();
    const sse = createControllableSseStream();
    const postUrls: string[] = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (method === 'GET') {
          queueMicrotask(() => sse.pushEvent('endpoint', '/message?sessionId=initial'));
          return new Response(sse.stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        }
        postUrls.push(url);
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );

    const transport = new SseTransport('http://127.0.0.1:4100/sse');
    await transport.connect();

    sse.pushEvent('endpoint', '/hijacked');
    sse.pushEvent('endpoint', 'https://evil.example/steal');
    await new Promise(r => setTimeout(r, 15));

    await transport.exchange({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} }, LEGACY);
    expect(postUrls).toEqual(['http://127.0.0.1:4100/message?sessionId=initial']);
    expect(transport.isConnected()).toBe(true);

    await transport.close();
  });

  it('passes redirect: "error" and credentials: "omit" on both GET and POST fetch calls', async () => {
    const { SseTransport } = await loadSseTransport();
    const sse = createControllableSseStream();
    const calls: Array<{ method: string; redirect?: RequestRedirect; credentials?: RequestCredentials }> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: string | URL, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        calls.push({ method, redirect: init?.redirect, credentials: init?.credentials });
        if (method === 'GET') {
          queueMicrotask(() => sse.pushEvent('endpoint', '/message?sessionId=opts'));
          return new Response(sse.stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
        }
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );

    const transport = new SseTransport('http://127.0.0.1:4100/sse');
    await transport.connect();
    await transport.exchange({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} }, LEGACY);

    expect(calls).toEqual([
      { method: 'GET', redirect: 'error', credentials: 'omit' },
      { method: 'POST', redirect: 'error', credentials: 'omit' },
    ]);

    await transport.close();
  });

  it('sends Authorization bearer token only on loopback URLs for both GET and POST', async () => {
    const { SseTransport } = await loadSseTransport();

    const runWithEndpoint = async (endpoint: string) => {
      const sse = createControllableSseStream();
      const calls: Array<{ method: string; url: string; auth: string | null }> = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string | URL, init?: RequestInit) => {
          const method = init?.method ?? 'GET';
          const headers = new Headers(init?.headers);
          calls.push({ method, url: String(input), auth: headers.get('Authorization') });
          if (method === 'GET') {
            queueMicrotask(() => sse.pushEvent('endpoint', '/message'));
            return new Response(sse.stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
          }
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }),
      );

      const transport = new SseTransport(endpoint, { token: 'local-secret' });
      await transport.connect();
      await transport.exchange({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} }, LEGACY);
      await transport.close();
      return calls;
    };

    expect(await runWithEndpoint('http://127.0.0.1:4100/sse')).toEqual([
      { method: 'GET', url: 'http://127.0.0.1:4100/sse', auth: 'Bearer local-secret' },
      { method: 'POST', url: 'http://127.0.0.1:4100/message', auth: 'Bearer local-secret' },
    ]);

    expect(await runWithEndpoint('https://example.org/sse')).toEqual([
      { method: 'GET', url: 'https://example.org/sse', auth: null },
      { method: 'POST', url: 'https://example.org/message', auth: null },
    ]);
  });

  it('completes a real end-to-end round-trip against createProxyServer({ outputTransport: "sse" })', async () => {
    const { SseTransport } = await loadSseTransport();
    const fixture = await startProxyFixture('sse');
    const transport = new SseTransport(fixture.endpoint);
    const client = new McpClientStageB('sse-proxy', transport, undefined, { acceptCompatVersions: true });

    try {
      await transport.connect();
      await client.connect();
      expect(client.isConnected()).toBe(true);
      expect(client.getServerInfo()).toMatchObject({ name: 'dreamwalk-proxy', version: '0.7.3' });

      await expect(client.ping(5000)).resolves.toBeUndefined();

      const { catalog } = await client.listTools();
      expect(catalog.manifest().map(t => t.toolName)).toContain('sample.echo');

      const echo = await client.callToolRaw('sample.echo', { message: 'hello-sse' });
      expect(echo.isError).toBe(false);
      expect(echo.content).toEqual([{ type: 'text', text: 'hello-sse' }]);

      const fail = await client.callToolRaw('sample.fail', {});
      expect(fail.isError).toBe(true);
    } finally {
      await transport.close();
    }
  });

  it('parses id/retry frames, ignores NUL ids, and auto-resumes mid-call drops using Last-Event-ID', async () => {
    const { SseTransport } = await loadSseTransport();
    const s1 = createControllableSseStream();
    const s2 = createControllableSseStream();
    const getHeaders: Headers[] = [];
    let getCount = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: string | URL, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET') {
          getCount += 1;
          getHeaders.push(new Headers(init?.headers));
          if (getCount === 1) {
            queueMicrotask(() => {
              s1.pushRaw('retry: 25\nid: sess-1:u1:0\ndata:\n\n');
              s1.pushRaw('id: bad\0id\ndata:\n\n');
              s1.pushEvent('endpoint', '/message?sessionId=sess-1', { id: 'sess-1:u1:1' });
            });
            return new Response(s1.stream, {
              status: 200,
              headers: { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': 'sess-1' },
            });
          }
          queueMicrotask(() => {
            s2.pushEvent('message', JSON.stringify({ jsonrpc: '2.0', id: 99, result: { resumed: true } }), {
              id: 'sess-1:u1:2',
            });
          });
          return new Response(s2.stream, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': 'sess-1' },
          });
        }
        return new Response('Accepted', { status: 202, headers: { 'Content-Type': 'text/plain' } });
      }),
    );

    const transport = new SseTransport('http://127.0.0.1:4100/sse', {
      maxResumeAttempts: 3,
      resumeRetryMs: 25,
    });
    const onLoss = vi.fn();
    transport.onStreamLoss(onLoss);

    await transport.connect();
    expect(transport.getLastEventId?.()).toBe('sess-1:u1:1');

    const pending = transport.exchange(
      { jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'slow' } },
      LEGACY,
    );
    await new Promise(r => setTimeout(r, 15));
    s1.close();

    const reply = await pending;
    expect(reply).toEqual({ jsonrpc: '2.0', id: 99, result: { resumed: true } });
    expect(getCount).toBe(2);
    expect(getHeaders[1]?.get('Last-Event-ID')).toBe('sess-1:u1:1');
    expect(transport.getLastEventId?.()).toBe('sess-1:u1:2');
    expect(transport.isConnected()).toBe(true);
    expect(onLoss).not.toHaveBeenCalled();

    await transport.close();
  });

  it.each(['mismatch', 401, 403, 404] as const)('aborts resume immediately without extra retries on %s', async mode => {
    const { SseTransport } = await loadSseTransport();
    const s1 = createControllableSseStream();
    const s2 = createControllableSseStream();
    let getCount = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: string | URL, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET') {
          getCount += 1;
          if (getCount === 1) {
            queueMicrotask(() => {
              s1.pushEvent('endpoint', '/message?sessionId=sess-orig', { id: 'sess-orig:u1:1' });
            });
            return new Response(s1.stream, {
              status: 200,
              headers: { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': 'sess-orig' },
            });
          }
          if (mode === 'mismatch') {
            return new Response(s2.stream, {
              status: 200,
              headers: { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': 'sess-other' },
            });
          }
          return new Response('Denied', { status: mode });
        }
        return new Response('Accepted', { status: 202 });
      }),
    );

    const transport = new SseTransport('http://127.0.0.1:4100/sse', {
      maxResumeAttempts: 3,
      resumeRetryMs: 10,
    });
    const onLoss = vi.fn();
    transport.onStreamLoss(onLoss);

    await transport.connect();
    const pending = transport.exchange(
      { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'slow' } },
      LEGACY,
    );
    await new Promise(r => setTimeout(r, 15));
    s1.close();

    await expect(pending).rejects.toBeInstanceOf(ProtocolError);
    expect(getCount).toBe(2);
    expect(transport.isConnected()).toBe(false);
    expect(onLoss).toHaveBeenCalledTimes(1);

    await transport.close();
  });

  it('exhausts maxResumeAttempts on persistent network failure and fires onStreamLoss once', async () => {
    const { SseTransport } = await loadSseTransport();
    const s1 = createControllableSseStream();
    let getCount = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: string | URL, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET') {
          getCount += 1;
          if (getCount === 1) {
            queueMicrotask(() => {
              s1.pushEvent('endpoint', '/message?sessionId=sess-net', { id: 'sess-net:u1:1' });
            });
            return new Response(s1.stream, {
              status: 200,
              headers: { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': 'sess-net' },
            });
          }
          throw new TypeError('network down');
        }
        return new Response('Accepted', { status: 202 });
      }),
    );

    const transport = new SseTransport('http://127.0.0.1:4100/sse', {
      maxResumeAttempts: 2,
      resumeRetryMs: 10,
    });
    const onLoss = vi.fn();
    transport.onStreamLoss(onLoss);

    await transport.connect();
    const pending = transport.exchange(
      { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'slow' } },
      LEGACY,
    );
    await new Promise(r => setTimeout(r, 15));
    s1.close();

    await expect(pending).rejects.toBeInstanceOf(ProtocolError);
    expect(getCount).toBe(3);
    expect(transport.isConnected()).toBe(false);
    expect(onLoss).toHaveBeenCalledTimes(1);

    await transport.close();
  });

  it('prevents infinite resume loops when resumed streams flap shut before minResumeUptimeMs', async () => {
    const { SseTransport } = await loadSseTransport();
    const s1 = createControllableSseStream();
    let getCount = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: string | URL, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET') {
          getCount += 1;
          if (getCount === 1) {
            queueMicrotask(() => {
              s1.pushEvent('endpoint', '/message?sessionId=sess-flap', { id: 'sess-flap:u1:1' });
            });
            return new Response(s1.stream, {
              status: 200,
              headers: { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': 'sess-flap' },
            });
          }
          const flap = createControllableSseStream();
          queueMicrotask(() => flap.close());
          return new Response(flap.stream, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': 'sess-flap' },
          });
        }
        return new Response('Accepted', { status: 202 });
      }),
    );

    const transport = new SseTransport('http://127.0.0.1:4100/sse', {
      maxResumeAttempts: 2,
      resumeRetryMs: 10,
      minResumeUptimeMs: 5_000,
    });
    const onLoss = vi.fn();
    transport.onStreamLoss(onLoss);

    await transport.connect();
    const pending = transport.exchange(
      { jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'slow' } },
      LEGACY,
    );
    await new Promise(r => setTimeout(r, 15));
    s1.close();

    await expect(pending).rejects.toBeInstanceOf(ProtocolError);
    expect(getCount).toBe(3);
    expect(transport.isConnected()).toBe(false);
    expect(onLoss).toHaveBeenCalledTimes(1);

    await transport.close();
  });

  it('cancels resume backoff cleanly on close() without firing onStreamLoss', async () => {
    const { SseTransport } = await loadSseTransport();
    const s1 = createControllableSseStream();
    let getCount = 0;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: string | URL, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET') {
          getCount += 1;
          queueMicrotask(() => {
            s1.pushEvent('endpoint', '/message?sessionId=sess-cancel', { id: 'sess-cancel:u1:1' });
          });
          return new Response(s1.stream, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': 'sess-cancel' },
          });
        }
        return new Response('Accepted', { status: 202 });
      }),
    );

    const transport = new SseTransport('http://127.0.0.1:4100/sse', {
      maxResumeAttempts: 3,
      resumeRetryMs: 5_000,
    });
    const onLoss = vi.fn();
    transport.onStreamLoss(onLoss);

    await transport.connect();
    const pending = transport.exchange(
      { jsonrpc: '2.0', id: 33, method: 'tools/call', params: { name: 'slow' } },
      LEGACY,
    );
    pending.catch(() => {});
    await new Promise(r => setTimeout(r, 15));
    s1.close();
    await new Promise(r => setTimeout(r, 20));
    await transport.close();

    await expect(pending).rejects.toBeInstanceOf(ProtocolError);
    expect(transport.isConnected()).toBe(false);
    expect(onLoss).not.toHaveBeenCalled();
    await new Promise(r => setTimeout(r, 50));
    expect(getCount).toBe(1);
  });

  it('recovers a real in-flight sample.slow call across an abrupt SSE drop against createProxyServer', async () => {
    const { SseTransport } = await loadSseTransport();
    const fixture = await startProxyFixture('sse');
    const target = new URL(fixture.endpoint);
    const seenLastEventIds: string[] = [];
    let droppedOnce = false;
    let activeSse: { clientRes: http.ServerResponse; proxyRes: http.IncomingMessage } | null = null;

    const relay = http.createServer((clientReq, clientRes) => {
      if (clientReq.method === 'GET' && clientReq.url === '/sse') {
        const lastId = clientReq.headers['last-event-id'];
        if (typeof lastId === 'string' && lastId) seenLastEventIds.push(lastId);
      }

      const proxyReq = http.request(
        {
          hostname: target.hostname,
          port: target.port,
          method: clientReq.method,
          path: clientReq.url,
          headers: { ...clientReq.headers, host: target.host },
        },
        proxyRes => {
          const isSse = clientReq.method === 'GET' && clientReq.url === '/sse';
          if (isSse && !droppedOnce) {
            activeSse = { clientRes, proxyRes };
          }
          clientRes.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
          clientRes.flushHeaders();
          proxyRes.pipe(clientRes);
        },
      );
      proxyReq.on('error', () => {
        if (!clientRes.destroyed && !clientRes.writableEnded) clientRes.destroy();
      });
      clientReq.pipe(proxyReq);
    });

    await new Promise<void>(resolveListen => relay.listen(0, '127.0.0.1', () => resolveListen()));
    const relayPort = (relay.address() as AddressInfo).port;
    const transport = new SseTransport(`http://127.0.0.1:${relayPort}/sse`, {
      maxResumeAttempts: 3,
      resumeRetryMs: 100,
    });
    const client = new McpClientStageB('sse-resume-e2e', transport, undefined, { acceptCompatVersions: true });

    try {
      await transport.connect();
      await client.connect();

      const slowCall = client.callToolRaw('sample.slow', { message: 'survived-drop' });
      await new Promise(r => setTimeout(r, 150));

      expect(activeSse).not.toBeNull();
      droppedOnce = true;
      activeSse!.proxyRes.destroy();
      activeSse!.clientRes.destroy();
      activeSse = null;

      const result = await slowCall;
      expect(result.isError).toBe(false);
      expect(result.content).toEqual([{ type: 'text', text: 'survived-drop' }]);
      expect(seenLastEventIds.length).toBeGreaterThanOrEqual(1);
      expect(seenLastEventIds[0]).toMatch(/^[^:\s]+:[^:\s]+:\d+$/);
      expect(transport.isConnected()).toBe(true);
    } finally {
      await transport.close();
      relay.closeAllConnections?.();
      await new Promise<void>(resolveClose => relay.close(() => resolveClose()));
    }
  });
});

describe('WebSocketTransport', () => {
  it('defaults protocols to ["mcp-v1"] and shares the exact same in-flight connect() Promise', async () => {
    const { WebSocketTransport } = await loadWsTransport();
    await withFakeWebSocket(async () => {
      const transport = new WebSocketTransport('ws://127.0.0.1:3006/message');
      expect(transport.isConnected()).toBe(false);

      const first = transport.connect();
      const second = transport.connect();
      expect(second).toBe(first);

      await first;
      expect(transport.isConnected()).toBe(true);
      expect(FakeWebSocket.instances).toHaveLength(1);
      expect(FakeWebSocket.instances[0]?.protocols).toEqual(['mcp-v1']);

      await transport.close();
      expect(transport.isConnected()).toBe(false);
    });
  });

  it('rejects cleanly on close-before-open instead of hanging', async () => {
    const { WebSocketTransport } = await loadWsTransport();
    await withFakeWebSocket(async () => {
      FakeWebSocket.closeBeforeOpen = true;
      const transport = new WebSocketTransport('ws://127.0.0.1:3006/message');
      await expect(transport.connect()).rejects.toThrow(/closed before open/i);
      expect(transport.isConnected()).toBe(false);
    });
  });

  it('rejects send() before connect() and after close() without queuing for replay on reconnect', async () => {
    const { WebSocketTransport } = await loadWsTransport();
    await withFakeWebSocket(async () => {
      const transport = new WebSocketTransport('ws://127.0.0.1:3006/message');

      await expect(transport.send({ jsonrpc: '2.0', id: 1, method: 'tools/call' })).rejects.toThrow(/not connected/i);

      await transport.connect();
      const firstSocket = FakeWebSocket.instances[0]!;
      expect(firstSocket.sent).toEqual([]);

      await transport.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
      expect(firstSocket.sent).toHaveLength(1);

      await transport.close();
      await expect(transport.send({ jsonrpc: '2.0', id: 3, method: 'tools/call' })).rejects.toThrow(/not connected/i);

      await transport.connect();
      const secondSocket = FakeWebSocket.instances[1]!;
      expect(secondSocket.sent).toEqual([]);
      await transport.close();
    });
  });

  it('correlates out-of-order exchange() replies by id and returns undefined for notifications', async () => {
    const { WebSocketTransport } = await loadWsTransport();
    await withFakeWebSocket(async () => {
      const transport = new WebSocketTransport('ws://127.0.0.1:3006/message');
      await transport.connect();
      const ws = FakeWebSocket.instances[0]!;

      const p1 = transport.exchange({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'a' } }, LEGACY);
      const p2 = transport.exchange({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'b' } }, LEGACY);

      // Reply out of order.
      ws.receive({ jsonrpc: '2.0', id: 11, result: { value: 'B' } });
      ws.receive({ jsonrpc: '2.0', id: 10, result: { value: 'A' } });

      await expect(p1).resolves.toEqual({ jsonrpc: '2.0', id: 10, result: { value: 'A' } });
      await expect(p2).resolves.toEqual({ jsonrpc: '2.0', id: 11, result: { value: 'B' } });

      const notif = await transport.exchange(
        { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
        LEGACY,
      );
      expect(notif).toBeUndefined();

      await transport.close();
    });
  });

  it('rejects pending exchange() calls with ProtocolError on close()', async () => {
    const { WebSocketTransport } = await loadWsTransport();
    await withFakeWebSocket(async () => {
      const transport = new WebSocketTransport('ws://127.0.0.1:3006/message');
      await transport.connect();

      const pending = transport.exchange(
        { jsonrpc: '2.0', id: 55, method: 'tools/call', params: { name: 'slow' } },
        LEGACY,
      );
      await transport.close();

      await expect(pending).rejects.toBeInstanceOf(ProtocolError);
      expect(transport.isConnected()).toBe(false);
    });
  });

  it('completes a real end-to-end round-trip against createProxyServer({ outputTransport: "ws" })', async () => {
    const { WebSocketTransport } = await loadWsTransport();
    const fixture = await startProxyFixture('ws');
    const transport = new WebSocketTransport(fixture.endpoint);
    const client = new McpClientStageB('ws-proxy', transport, undefined, { acceptCompatVersions: true });

    try {
      await transport.connect();
      await client.connect();
      expect(client.isConnected()).toBe(true);
      expect(client.getServerInfo()).toMatchObject({ name: 'dreamwalk-proxy', version: '0.7.3' });

      await expect(client.ping(5000)).resolves.toBeUndefined();

      const { catalog } = await client.listTools();
      expect(catalog.manifest().map(t => t.toolName)).toContain('sample.echo');

      const echo = await client.callToolRaw('sample.echo', { message: 'hello-ws' });
      expect(echo.isError).toBe(false);
      expect(echo.content).toEqual([{ type: 'text', text: 'hello-ws' }]);
    } finally {
      await transport.close();
    }
  });
});

describe('StreamableHttpTransport', () => {
  it('skips malformed events and unrelated replies until the requested id arrives', async () => {
    const reply = { jsonrpc: '2.0', id: 2, result: {} };
    const frames = ['ping', '{', '{"id":1}', JSON.stringify(reply)].map(data => 'data: ' + data + '\n\n');
    vi.stubGlobal(
      'fetch',
      async () => new Response(frames.join(''), { headers: { 'Content-Type': 'text/event-stream' } }),
    );
    const transport = new StreamableHttpTransport('https://example.org/mcp');
    await expect(transport.exchange({ jsonrpc: '2.0', id: 2, method: 'ping', params: {} }, LEGACY)).resolves.toEqual(
      reply,
    );
  });

  it('connects to an unauthenticated local proxy when getToken is omitted and clears session on close()', async () => {
    const fixture = await startProxyFixture('streamableHttp');
    const transport = new StreamableHttpTransportStageB(fixture.endpoint);
    const client = new McpClientStageB('http-proxy', transport, undefined, { acceptCompatVersions: true });

    await client.connect();
    expect(client.isConnected()).toBe(true);
    expect(transport.isConnected()).toBe(true);
    expect(client.getServerInfo()).toMatchObject({ name: 'dreamwalk-proxy', version: '0.7.3' });

    await expect(client.ping(5000)).resolves.toBeUndefined();
    const { catalog } = await client.listTools();
    expect(catalog.manifest().map(t => t.toolName)).toContain('sample.echo');

    const echo = await client.callToolRaw('sample.echo', { message: 'hello-http' });
    expect(echo.isError).toBe(false);
    expect(echo.content).toEqual([{ type: 'text', text: 'hello-http' }]);

    await transport.close();
    expect(transport.isConnected()).toBe(false);
  });

  it('drops stale Mcp-Session-Id after close()', async () => {
    const seenSessions: Array<string | null> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        seenSessions.push(headers.get('Mcp-Session-Id'));
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: LEGACY } }), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Mcp-Session-Id': 'sess-abc',
          },
        });
      }),
    );

    const transport = new StreamableHttpTransportStageB('http://127.0.0.1:4200/mcp');
    await transport.exchange({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, LEGACY);
    expect(transport.isConnected()).toBe(true);

    await transport.exchange({ jsonrpc: '2.0', id: 2, method: 'ping', params: {} }, LEGACY);
    expect(seenSessions[1]).toBe('sess-abc');

    await transport.close();
    expect(transport.isConnected()).toBe(false);

    await transport.exchange({ jsonrpc: '2.0', id: 3, method: 'ping', params: {} }, LEGACY);
    expect(seenSessions[2]).toBeNull();
  });

  it('still rejects authenticated loopback mode when getToken returns an empty string', async () => {
    const transport = new StreamableHttpTransportStageB('http://127.0.0.1:4200/mcp', async () => '');
    await expect(
      transport.exchange({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} }, MODERN),
    ).rejects.toThrow(/pair the loopback proxy/i);
  });

  it('still rejects non-HTTPS non-loopback HTTP URLs', () => {
    expect(() => new StreamableHttpTransportStageB('http://example.com/mcp')).toThrow(/HTTPS or loopback HTTP/i);
  });

  it('neither calls getToken nor sends Authorization on remote HTTPS URLs', async () => {
    const getToken = vi.fn(async () => 'local-secret');
    let seenAuth: string | null = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string | URL, init?: RequestInit) => {
        seenAuth = new Headers(init?.headers).get('Authorization');
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }),
    );

    const transport = new StreamableHttpTransport('https://example.org/mcp', getToken);
    await transport.exchange({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} }, LEGACY);
    expect(getToken).not.toHaveBeenCalled();
    expect(seenAuth).toBeNull();
  });

  it('marks disconnected, clears session, and does not retry on HTTP 404', async () => {
    const seenSessions: Array<string | null> = [];
    let callCount = 0;
    const fetchMock = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      callCount++;
      seenSessions.push(new Headers(init?.headers).get('Mcp-Session-Id'));
      if (callCount === 1) {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: LEGACY } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-1' },
        });
      }
      if (callCount === 2) {
        return new Response('Session not found', { status: 404 });
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 3, result: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const transport = new StreamableHttpTransportStageB('http://127.0.0.1:4200/mcp');
    await transport.exchange({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, LEGACY);
    expect(transport.isConnected()).toBe(true);

    await expect(transport.exchange({ jsonrpc: '2.0', id: 2, method: 'ping', params: {} }, LEGACY)).rejects.toThrow(
      new ProtocolError('HTTP 404'),
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(seenSessions[1]).toBe('sess-1');
    expect(transport.isConnected()).toBe(false);

    await transport.exchange({ jsonrpc: '2.0', id: 3, method: 'ping', params: {} }, LEGACY);
    expect(seenSessions[2]).toBeNull();
    expect(transport.isConnected()).toBe(true);
  });

  it('marks disconnected on HTTP 500, HTTP 400 JSON-RPC error, network rejection, and truncated SSE stream', async () => {
    let nextResponse: () => Promise<Response> = async () =>
      new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    const fetchMock = vi.fn(async () => nextResponse());
    vi.stubGlobal('fetch', fetchMock);

    const transport = new StreamableHttpTransportStageB('http://127.0.0.1:4200/mcp');
    const reconnect = async () => {
      nextResponse = async () =>
        new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      await transport.exchange({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} }, LEGACY);
      expect(transport.isConnected()).toBe(true);
    };

    // HTTP 500
    await reconnect();
    nextResponse = async () => new Response('boom', { status: 500 });
    await expect(transport.exchange({ jsonrpc: '2.0', id: 2, method: 'ping', params: {} }, LEGACY)).rejects.toThrow(
      new ProtocolError('HTTP 500'),
    );
    expect(transport.isConnected()).toBe(false);

    // HTTP 400 with JSON-RPC error body
    await reconnect();
    nextResponse = async () =>
      new Response(JSON.stringify({ jsonrpc: '2.0', id: 3, error: { code: -32600, message: 'Bad request' } }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    const badReqErr = await transport
      .exchange({ jsonrpc: '2.0', id: 3, method: 'ping', params: {} }, LEGACY)
      .catch((e: unknown) => e);
    expect(badReqErr).toBeInstanceOf(ProtocolError);
    expect(badReqErr).toMatchObject({ message: 'Bad request', code: -32600 });
    expect(transport.isConnected()).toBe(false);

    // Network fetch rejection
    await reconnect();
    nextResponse = async () => {
      throw new TypeError('Failed to fetch');
    };
    await expect(transport.exchange({ jsonrpc: '2.0', id: 4, method: 'ping', params: {} }, LEGACY)).rejects.toThrow(
      'Failed to fetch',
    );
    expect(transport.isConnected()).toBe(false);

    // Truncated SSE response stream (closes without matching reply id)
    await reconnect();
    nextResponse = async () =>
      new Response('data: {"jsonrpc":"2.0","id":999,"result":{}}\n\n', {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    await expect(transport.exchange({ jsonrpc: '2.0', id: 5, method: 'ping', params: {} }, LEGACY)).rejects.toThrow(
      new ProtocolError('Stream closed before JSON-RPC reply'),
    );
    expect(transport.isConnected()).toBe(false);

    // HTTP 200 with JSON-RPC application error leaves connected true
    await reconnect();
    const appError = { jsonrpc: '2.0', id: 6, error: { code: -32601, message: 'Method not found' } };
    nextResponse = async () =>
      new Response(JSON.stringify(appError), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    await expect(transport.exchange({ jsonrpc: '2.0', id: 6, method: 'unknown', params: {} }, LEGACY)).resolves.toEqual(
      appError,
    );
    expect(transport.isConnected()).toBe(true);
  });

  it('recovers via fresh connect() against streamableHttp proxy after an expired session 404', async () => {
    const fixture = await startProxyFixture('streamableHttp');
    const realFetch = globalThis.fetch;
    let inject404Once = false;
    const seenSessionsAfter404: Array<string | null> = [];
    let after404 = false;

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: RequestInit) => {
        if (inject404Once) {
          inject404Once = false;
          after404 = true;
          return new Response('Session expired', { status: 404 });
        }
        if (after404) {
          seenSessionsAfter404.push(new Headers(init?.headers).get('Mcp-Session-Id'));
        }
        return realFetch(input, init);
      }),
    );

    const transport = new StreamableHttpTransportStageB(fixture.endpoint);
    const client = new McpClientStageB('http-proxy-404', transport, undefined, { acceptCompatVersions: true });

    await client.connect();
    expect(transport.isConnected()).toBe(true);
    await expect(client.ping(5000)).resolves.toBeUndefined();

    inject404Once = true;
    await expect(client.ping(5000)).rejects.toThrow(new ProtocolError('HTTP 404'));
    expect(transport.isConnected()).toBe(false);

    await client.connect();
    expect(transport.isConnected()).toBe(true);
    expect(seenSessionsAfter404[0]).toBeNull();
    await expect(client.ping(5000)).resolves.toBeUndefined();

    await transport.close();
  });
});

describe('McpClient extensions', () => {
  it('captures serverInfo from initialize and tracks isConnected()', async () => {
    const client = new McpClientStageB('info-server', {
      async exchange(request) {
        if (request.method === 'server/discover') {
          return { jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } };
        }
        if (request.method === 'initialize') {
          return {
            jsonrpc: '2.0',
            id: request.id,
            result: { protocolVersion: LEGACY, serverInfo: { name: 'demo-srv', version: '1.2.3' } },
          };
        }
        return undefined;
      },
    });

    expect(client.isConnected()).toBe(false);
    expect(client.getServerInfo()).toBeUndefined();

    await client.connect();
    expect(client.isConnected()).toBe(true);
    expect(client.getServerInfo()).toEqual({ name: 'demo-srv', version: '1.2.3' });
  });

  it('ping() succeeds on {} result and throws ProtocolError(-32001) on timeout', async () => {
    let hang = false;
    const client = new McpClientStageB('ping-server', {
      async exchange(request) {
        if (request.method === 'server/discover') {
          return { jsonrpc: '2.0', id: request.id, result: { supportedVersions: [MODERN] } };
        }
        if (request.method === 'ping') {
          if (hang) return new Promise(() => {});
          return { jsonrpc: '2.0', id: request.id, result: {} };
        }
        return undefined;
      },
    });

    await client.connect();
    await expect(client.ping(500)).resolves.toBeUndefined();

    hang = true;
    try {
      await client.ping(30);
      expect.unreachable('expected ping timeout');
    } catch (err) {
      expect(err).toBeInstanceOf(ProtocolError);
      expect((err as ProtocolError).code).toBe(-32001);
    }
  });

  it('listResources() and listPrompts() return [] gracefully on -32601', async () => {
    const client = new McpClientStageB('no-optional-caps', {
      async exchange(request) {
        if (request.method === 'server/discover') {
          return { jsonrpc: '2.0', id: request.id, result: { supportedVersions: [MODERN] } };
        }
        if (request.method === 'resources/list' || request.method === 'prompts/list') {
          return { jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } };
        }
        return undefined;
      },
    });

    await client.connect();
    await expect(client.listResources()).resolves.toEqual([]);
    await expect(client.listPrompts()).resolves.toEqual([]);
  });

  it('callToolRaw() returns the full tool result object', async () => {
    const client = new McpClientStageB('raw-tool-server', {
      async exchange(request) {
        if (request.method === 'server/discover') {
          return { jsonrpc: '2.0', id: request.id, result: { supportedVersions: [MODERN] } };
        }
        if (request.method === 'tools/call') {
          return {
            jsonrpc: '2.0',
            id: request.id,
            result: {
              content: [{ type: 'text', text: 'ok' }],
              isError: false,
              structuredContent: { count: 3 },
            },
          };
        }
        return undefined;
      },
    });

    await client.connect();
    const raw = await client.callToolRaw('sample', { x: 1 });
    expect(raw).toEqual({
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
      structuredContent: { count: 3 },
    });
  });

  it('acceptCompatVersions accepts 2025-03-26 and 2024-11-05 while default rejects mismatched versions', async () => {
    for (const version of ['2025-03-26', '2024-11-05'] as const) {
      const makeTransport = (): Transport => ({
        async exchange(request) {
          if (request.method === 'server/discover') {
            return { jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Unknown method' } };
          }
          if (request.method === 'initialize') {
            return { jsonrpc: '2.0', id: request.id, result: { protocolVersion: version } };
          }
          return undefined;
        },
      });

      const strictClient = new McpClientStageB('strict', makeTransport());
      await expect(strictClient.connect(), `default strict should reject ${version}`).rejects.toBeInstanceOf(
        ProtocolError,
      );

      const compatClient = new McpClientStageB('compat', makeTransport(), undefined, { acceptCompatVersions: true });
      await expect(compatClient.connect(), `acceptCompatVersions should accept ${version}`).resolves.toBeUndefined();
      expect(compatClient.isConnected()).toBe(true);
    }
  });

  it('paginates resources/list and prompts/list across nextCursor pages', async () => {
    const resourceCursors: Array<string | undefined> = [];
    const promptCursors: Array<string | undefined> = [];
    const client = new McpClientStageB('paged-optional-server', {
      async exchange(request) {
        if (request.method === 'server/discover') {
          return { jsonrpc: '2.0', id: request.id, result: { supportedVersions: [MODERN] } };
        }
        const cursor = typeof request.params.cursor === 'string' ? request.params.cursor : undefined;
        if (request.method === 'resources/list') {
          resourceCursors.push(cursor);
          if (!cursor) {
            return {
              jsonrpc: '2.0',
              id: request.id,
              result: { resources: [{ uri: 'file:///a' }], nextCursor: 'r2' },
            };
          }
          if (cursor === 'r2') {
            return {
              jsonrpc: '2.0',
              id: request.id,
              result: { resources: [{ uri: 'file:///b' }], nextCursor: 'r3' },
            };
          }
          return { jsonrpc: '2.0', id: request.id, result: { resources: [{ uri: 'file:///c' }] } };
        }
        if (request.method === 'prompts/list') {
          promptCursors.push(cursor);
          if (!cursor) {
            return {
              jsonrpc: '2.0',
              id: request.id,
              result: { prompts: [{ name: 'p1' }], nextCursor: 'p2' },
            };
          }
          return { jsonrpc: '2.0', id: request.id, result: { prompts: [{ name: 'p2' }] } };
        }
        return undefined;
      },
    });

    await client.connect();
    await expect(client.listResourcesWithStatus()).resolves.toEqual({
      status: 'ok',
      items: [{ uri: 'file:///a' }, { uri: 'file:///b' }, { uri: 'file:///c' }],
    });
    await expect(client.listResources()).resolves.toEqual([
      { uri: 'file:///a' },
      { uri: 'file:///b' },
      { uri: 'file:///c' },
    ]);
    expect(resourceCursors).toEqual([undefined, 'r2', 'r3', undefined, 'r2', 'r3']);

    await expect(client.listPromptsWithStatus()).resolves.toEqual({
      status: 'ok',
      items: [{ name: 'p1' }, { name: 'p2' }],
    });
    await expect(client.listPrompts()).resolves.toEqual([{ name: 'p1' }, { name: 'p2' }]);
    expect(promptCursors).toEqual([undefined, 'p2', undefined, 'p2']);
  });

  it('handles repeated and non-string nextCursor values cleanly on tools, resources, and prompts', async () => {
    const makeClient = (mode: 'repeated' | 'invalid') =>
      new McpClientStageB(`${mode}-cursor-server`, {
        async exchange(request) {
          if (request.method === 'server/discover') {
            return { jsonrpc: '2.0', id: request.id, result: { supportedVersions: [MODERN] } };
          }
          const key =
            request.method === 'tools/list' ? 'tools' : request.method === 'resources/list' ? 'resources' : 'prompts';
          if (mode === 'repeated') {
            return { jsonrpc: '2.0', id: request.id, result: { [key]: [], nextCursor: 'loop' } };
          }
          return { jsonrpc: '2.0', id: request.id, result: { [key]: [], nextCursor: 123 } };
        },
      });

    const repeated = makeClient('repeated');
    await repeated.connect();
    await expect(repeated.listTools()).rejects.toThrow(/Repeated tools cursor/);
    const repRes = await repeated.listResourcesWithStatus();
    expect(repRes.status).toBe('failed');
    expect(repRes.items).toEqual([]);
    expect(repRes.warning).toMatch(/Repeated resources cursor/);
    const repPrompts = await repeated.listPromptsWithStatus();
    expect(repPrompts.status).toBe('failed');
    expect(repPrompts.items).toEqual([]);
    expect(repPrompts.warning).toMatch(/Repeated prompts cursor/);

    const invalid = makeClient('invalid');
    await invalid.connect();
    await expect(invalid.listTools()).rejects.toThrow(/Invalid tools cursor/);
    const invRes = await invalid.listResourcesWithStatus();
    expect(invRes.status).toBe('failed');
    expect(invRes.items).toEqual([]);
    expect(invRes.warning).toMatch(/Invalid resources cursor/);
    const invPrompts = await invalid.listPromptsWithStatus();
    expect(invPrompts.status).toBe('failed');
    expect(invPrompts.items).toEqual([]);
    expect(invPrompts.warning).toMatch(/Invalid prompts cursor/);
  });

  it('caps infinite pagination at 100 pages on tools/list, resources/list, and prompts/list', async () => {
    const counts = { 'tools/list': 0, 'resources/list': 0, 'prompts/list': 0 };
    const client = new McpClientStageB('infinite-cursor-server', {
      async exchange(request) {
        if (request.method === 'server/discover') {
          return { jsonrpc: '2.0', id: request.id, result: { supportedVersions: [MODERN] } };
        }
        if (
          request.method === 'tools/list' ||
          request.method === 'resources/list' ||
          request.method === 'prompts/list'
        ) {
          const n = ++counts[request.method];
          const key =
            request.method === 'tools/list' ? 'tools' : request.method === 'resources/list' ? 'resources' : 'prompts';
          return { jsonrpc: '2.0', id: request.id, result: { [key]: [], nextCursor: `c${n}` } };
        }
        return undefined;
      },
    });

    await client.connect();
    await expect(client.listTools()).rejects.toThrow(/pagination limit/i);
    expect(counts['tools/list']).toBe(100);

    const resResult = await client.listResourcesWithStatus();
    expect(resResult.status).toBe('failed');
    expect(resResult.items).toEqual([]);
    expect(resResult.warning).toMatch(/pagination limit/i);
    expect(counts['resources/list']).toBe(100);

    const promptResult = await client.listPromptsWithStatus();
    expect(promptResult.status).toBe('failed');
    expect(promptResult.items).toEqual([]);
    expect(promptResult.warning).toMatch(/pagination limit/i);
    expect(counts['prompts/list']).toBe(100);
  });
});

describe('package hygiene', () => {
  it('chrome-extension/package.json excludes legacy SDK, Zod, JSON schema, and node polyfill packages', () => {
    const pkg = JSON.parse(readFileSync(resolve('chrome-extension/package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };
    const allDeps = {
      ...pkg.dependencies,
      ...pkg.devDependencies,
      ...pkg.optionalDependencies,
      ...pkg.peerDependencies,
    };
    for (const forbidden of [
      '@modelcontextprotocol/sdk',
      'zod',
      '@cfworker/json-schema',
      'vite-plugin-node-polyfills',
    ]) {
      expect(allDeps).not.toHaveProperty(forbidden);
    }
  });
});
