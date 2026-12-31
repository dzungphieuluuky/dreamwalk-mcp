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
      outputTransport?: 'streamableHttp';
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

  const proxy = createProxyServer({ manager, host: '127.0.0.1', port: 0, logger });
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

it('only permits plaintext MCP connections on loopback on StreamableHttpTransport', () => {
  for (const host of ['localhost', '127.0.0.1', '[::1]', 'example.org', '192.168.1.2']) {
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(host);
    const create = () => new StreamableHttpTransport(`http://${host}/`);
    if (local) expect(create).not.toThrow();
    else expect(create).toThrow(/loopback/);
    expect(() => new StreamableHttpTransport(`https://${host}/`)).not.toThrow();
  }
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

  it('bounds unterminated SSE response buffers and ignores rejecting reader.cancel()', async () => {
    const chunk = new TextEncoder().encode('data: ' + 'x'.repeat(1024 * 1024));
    let emitted = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (emitted < 10) {
          emitted++;
          controller.enqueue(chunk);
        } else {
          controller.close();
        }
      },
      cancel() {
        return Promise.reject(new Error('cancel boom'));
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })),
    );

    const transport = new StreamableHttpTransport('http://localhost:3006/mcp');
    await expect(transport.exchange({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} }, LEGACY)).rejects.toThrow(
      /SSE response buffer exceeded/i,
    );
    expect(transport.isConnected()).toBe(false);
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
