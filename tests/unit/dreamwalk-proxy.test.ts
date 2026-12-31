import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import crypto from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const OPCODE_CONTINUATION = 0x0;
const OPCODE_TEXT = 0x1;
const OPCODE_CLOSE = 0x8;
const OPCODE_PING = 0x9;
const OPCODE_PONG = 0xa;

interface WsFrameModule {
  acceptKey(secWebSocketKey: string): string;
  encodeFrame(opcode: number, payload?: Buffer | string): Buffer;
  createFrameDecoder(opts?: {
    maxPayloadBytes?: number;
    onMessage?: (text: string) => void;
    onPing?: (payload: Buffer) => void;
    onClose?: (code: number) => void;
    onError?: (err: Error) => void;
  }): (chunk: Buffer) => void;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id?: number | string | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
}

interface ServerEntry {
  name: string;
  connected: boolean;
  tools: Array<{ name: string; [key: string]: unknown }>;
  resources: unknown[];
  prompts: unknown[];
  child?: {
    pid?: number;
    killed?: boolean;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
  } | null;
}

interface ProxyLogger {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

interface DreamwalkServerManagerInstance {
  readonly servers: Map<string, ServerEntry>;
  loadConfig(configPath: string): Promise<void>;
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
    maxSseStreams?: number;
    sseRetryMs?: number;
    sseSessionGraceMs?: number;
    sseRingBufferMaxEvents?: number;
    sseRingBufferMaxBytes?: number;
    maxSseSessions?: number;
    cors?: string | string[] | RegExp;
    logger?: ProxyLogger;
  }): ProxyServerHandle;
}

async function loadWsFrame(): Promise<WsFrameModule> {
  return (await import(pathToFileURL(resolve('scripts/proxy/ws-frame.mjs')).href)) as WsFrameModule;
}

async function loadServerManager(): Promise<{ DreamwalkServerManager: DreamwalkServerManagerCtor }> {
  return (await import(pathToFileURL(resolve('scripts/proxy/server-manager.mjs')).href)) as {
    DreamwalkServerManager: DreamwalkServerManagerCtor;
  };
}

async function loadTransports(): Promise<TransportsModule> {
  return (await import(pathToFileURL(resolve('scripts/proxy/transports.mjs')).href)) as TransportsModule;
}

function createCapturingLogger(): { logger: ProxyLogger; entries: Array<{ level: string; text: string }> } {
  const entries: Array<{ level: string; text: string }> = [];
  const push =
    (level: string) =>
    (...args: unknown[]) => {
      entries.push({
        level,
        text: args
          .map(arg => {
            if (arg instanceof Error) return arg.message;
            if (typeof arg === 'string') return arg;
            return JSON.stringify(arg);
          })
          .join(' '),
      });
    };
  return {
    logger: { info: push('info'), warn: push('warn'), error: push('error') },
    entries,
  };
}

function encodeMaskedFrame(
  opcode: number,
  payload: Buffer | string,
  options: { fin?: boolean; mask?: Buffer } = {},
): Buffer {
  const data = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
  const fin = options.fin ?? true;
  const mask = options.mask ?? Buffer.from([0x37, 0xfa, 0x21, 0x3d]);
  const firstByte = (fin ? 0x80 : 0x00) | (opcode & 0x0f);

  let header: Buffer;
  if (data.length <= 125) {
    header = Buffer.from([firstByte, 0x80 | data.length]);
  } else if (data.length <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = firstByte;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = firstByte;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }

  const masked = Buffer.allocUnsafe(data.length);
  for (let i = 0; i < data.length; i += 1) {
    masked[i] = data[i]! ^ mask[i & 3]!;
  }
  return Buffer.concat([header, mask, masked]);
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
    if (opts.body !== undefined) {
      req.write(opts.body);
    }
    req.end();
  });
}

function parseDecodedLength(frame: Buffer): { opcode: number; fin: boolean; masked: boolean; payload: Buffer } {
  const fin = (frame[0]! & 0x80) !== 0;
  const opcode = frame[0]! & 0x0f;
  const masked = (frame[1]! & 0x80) !== 0;
  const indicator = frame[1]! & 0x7f;
  if (indicator <= 125) {
    return { opcode, fin, masked, payload: frame.subarray(2, 2 + indicator) };
  }
  if (indicator === 126) {
    const len = frame.readUInt16BE(2);
    return { opcode, fin, masked, payload: frame.subarray(4, 4 + len) };
  }
  const len = Number(frame.readBigUInt64BE(2));
  return { opcode, fin, masked, payload: frame.subarray(10, 10 + len) };
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function inlineServerArgs(script: string): string[] {
  return ['--input-type=module', '-e', script];
}

const tempDirs: string[] = [];
const managers: DreamwalkServerManagerInstance[] = [];
const servers: ProxyServerHandle[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!;
    await s.close().catch(() => {});
  }
  while (managers.length > 0) {
    const m = managers.pop()!;
    await m.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('server-manager.mjs (DreamwalkServerManager)', () => {
  it('validates config JSON safely without leaking malformed content', async () => {
    const { DreamwalkServerManager } = await loadServerManager();
    const { logger } = createCapturingLogger();
    const dir = makeTempDir('dw-cfg-');
    tempDirs.push(dir);
    const manager = new DreamwalkServerManager({ logger });
    managers.push(manager);

    const validPath = join(dir, 'valid.json');
    writeFileSync(validPath, JSON.stringify({ mcpServers: {} }));
    await expect(manager.loadConfig(validPath)).resolves.toBeUndefined();

    const badPath = join(dir, 'bad.json');
    const secret = 'SUPER_SECRET_CONFIG_TOKEN_9876';
    writeFileSync(badPath, `{ "token": "${secret}" `);
    let badError: Error | undefined;
    try {
      await manager.loadConfig(badPath);
    } catch (err) {
      badError = err as Error;
    }
    expect(badError).toBeInstanceOf(Error);
    expect(badError?.message).toContain('Invalid JSON in the proxy configuration file');
    expect(badError?.message).not.toContain(secret);

    const missingPath = join(dir, 'missing-servers.json');
    writeFileSync(missingPath, JSON.stringify({ other: {} }));
    await expect(manager.loadConfig(missingPath)).rejects.toThrow(/mcpServers/);

    const nonObjectPath = join(dir, 'bad-servers.json');
    writeFileSync(nonObjectPath, JSON.stringify({ mcpServers: 'not-an-object' }));
    await expect(manager.loadConfig(nonObjectPath)).rejects.toThrow(/mcpServers/);
  });

  it('spawns stdio servers, namespaces tools, handles RPC methods, and closes cleanly', async () => {
    const { DreamwalkServerManager } = await loadServerManager();
    const { logger } = createCapturingLogger();
    const root = makeTempDir('dw-srv-');
    tempDirs.push(root);
    const fixtureServer = resolve('tests/brave/server.mjs');

    const manager = new DreamwalkServerManager({ logger, version: '0.7.3' });
    managers.push(manager);
    await manager.startAll({
      sample: { command: process.execPath, args: [fixtureServer, root] },
      second: { command: process.execPath, args: [fixtureServer, root] },
    });

    expect(manager.servers.get('sample')?.connected).toBe(true);
    expect(manager.servers.get('second')?.connected).toBe(true);

    // Notification returns undefined
    const notifReply = await manager.handleRequest({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(notifReply).toBeUndefined();

    // initialize
    const initReply = await manager.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    });
    expect(initReply?.result?.serverInfo).toMatchObject({ name: 'dreamwalk-proxy' });
    expect(initReply?.result?.protocolVersion).toBe('2025-03-26');

    // ping
    const pingReply = await manager.handleRequest({ jsonrpc: '2.0', id: 2, method: 'ping' });
    expect(pingReply).toEqual({ jsonrpc: '2.0', id: 2, result: {} });

    // tools/list namespaces across multiple servers
    const listReply = await manager.handleRequest({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    const toolNames = ((listReply?.result?.tools ?? []) as Array<{ name: string }>).map(t => t.name);
    expect(toolNames).toContain('sample.echo');
    expect(toolNames).toContain('second.echo');

    // Prefixed tools/call
    const prefixedReply = await manager.handleRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'sample.echo', arguments: { message: 'hello prefixed' } },
    });
    expect(prefixedReply?.error).toBeUndefined();
    expect((prefixedReply?.result?.content as Array<{ text: string }>)[0]?.text).toBe('hello prefixed');

    // Ambiguous unprefixed tools/call across sample + second returns error
    const ambiguousReply = await manager.handleRequest({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'echo', arguments: { message: 'ambiguous' } },
    });
    expect(ambiguousReply?.error || ambiguousReply?.result?.isError).toBeTruthy();

    // Unknown method returns JSON-RPC -32601
    const unknownReply = await manager.handleRequest({ jsonrpc: '2.0', id: 6, method: 'dreamwalk/doesNotExist' });
    expect(unknownReply?.error?.code).toBe(-32601);

    const children = [...manager.servers.values()].map(entry => entry.child).filter(Boolean);
    await manager.close();
    for (const child of children) {
      expect(child!.killed || child!.exitCode !== null || child!.signalCode !== null).toBe(true);
    }
  });

  it('supports unique unprefixed tools/call fallback on a single server', async () => {
    const { DreamwalkServerManager } = await loadServerManager();
    const { logger } = createCapturingLogger();
    const root = makeTempDir('dw-single-');
    tempDirs.push(root);
    const manager = new DreamwalkServerManager({ logger });
    managers.push(manager);
    await manager.startAll({
      sample: { command: process.execPath, args: [resolve('tests/brave/server.mjs'), root] },
    });

    const reply = await manager.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'echo', arguments: { message: 'unprefixed-ok' } },
    });
    expect(reply?.error).toBeUndefined();
    expect((reply?.result?.content as Array<{ text: string }>)[0]?.text).toBe('unprefixed-ok');
  });

  it('handles resources/list and prompts/list gracefully when child returns -32601', async () => {
    const { DreamwalkServerManager } = await loadServerManager();
    const { logger } = createCapturingLogger();
    const script = `
      import { createInterface } from 'node:readline';
      createInterface({ input: process.stdin }).on('line', line => {
        const { id, method, params } = JSON.parse(line);
        if (id === undefined) return;
        if (method === 'initialize') {
          console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'no-res-prompts', version: '1' } } }));
        } else if (method === 'tools/list') {
          const result = params.cursor === 'more'
            ? { tools: [{ name: 'later', inputSchema: { type: 'object' } }] }
            : { tools: [{ name: 'ok', inputSchema: { type: 'object' } }], nextCursor: 'more' };
          console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
        } else {
          console.log(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }));
        }
      });
    `;

    const manager = new DreamwalkServerManager({ logger });
    managers.push(manager);
    await manager.startAll({
      minimal: { command: process.execPath, args: inlineServerArgs(script) },
    });

    expect(manager.servers.get('minimal')?.connected).toBe(true);
    const list = await manager.handleRequest({ jsonrpc: '2.0', id: 9, method: 'tools/list' });
    expect(list?.result?.tools).toMatchObject([{ name: 'minimal.ok' }, { name: 'minimal.later' }]);
    const resources = await manager.handleRequest({ jsonrpc: '2.0', id: 10, method: 'resources/list' });
    const prompts = await manager.handleRequest({ jsonrpc: '2.0', id: 11, method: 'prompts/list' });
    expect(resources?.error).toBeUndefined();
    expect(resources?.result?.resources).toEqual([]);
    expect(prompts?.error).toBeUndefined();
    expect(prompts?.result?.prompts).toEqual([]);
  });

  it('fails pending calls immediately on child crash, logs reconnection, and bounds retries', async () => {
    const { DreamwalkServerManager } = await loadServerManager();
    const { logger, entries } = createCapturingLogger();
    const dir = makeTempDir('dw-crash-');
    tempDirs.push(dir);
    const counterFile = join(dir, 'starts.txt');

    // First run completes handshake and exits when `crash` is called.
    // Subsequent runs exit immediately during startup so reconnect attempts stay strictly bounded.
    const script = `
      import { existsSync, readFileSync, writeFileSync } from 'node:fs';
      import { createInterface } from 'node:readline';
      const counter = process.argv[1];
      const count = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0;
      writeFileSync(counter, String(count + 1));
      if (count > 0) process.exit(1);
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
      logger,
      requestTimeoutMs: 10_000,
      reconnectDelayMs: 50,
      maxReconnectAttempts: 2,
    });
    managers.push(manager);
    await manager.startAll({
      crashy: { command: process.execPath, args: ['--input-type=module', '-e', script, counterFile] },
    });

    const start = Date.now();
    let failed = false;
    try {
      const reply = await manager.handleRequest({
        jsonrpc: '2.0',
        id: 20,
        method: 'tools/call',
        params: { name: 'crashy.crash', arguments: {} },
      });
      failed = Boolean(reply?.error || reply?.result?.isError);
    } catch {
      failed = true;
    }
    const elapsed = Date.now() - start;

    expect(failed).toBe(true);
    expect(elapsed).toBeLessThan(3_000);
    expect(manager.servers.get('crashy')?.connected).toBe(false);

    // Wait briefly for bounded reconnect attempts to settle.
    await new Promise(r => setTimeout(r, 400));
    const reconnectLogs = entries.filter(e => e.text.includes('Reconnecting to crashy'));
    expect(reconnectLogs.length).toBeGreaterThanOrEqual(1);
    expect(reconnectLogs.length).toBeLessThanOrEqual(2);
  });

  it('times out slow tool calls based on requestTimeoutMs', async () => {
    const { DreamwalkServerManager } = await loadServerManager();
    const { logger } = createCapturingLogger();
    const root = makeTempDir('dw-timeout-');
    tempDirs.push(root);
    const manager = new DreamwalkServerManager({
      logger,
      requestTimeoutMs: 120,
    });
    managers.push(manager);
    await manager.startAll({
      sample: { command: process.execPath, args: [resolve('tests/brave/server.mjs'), root] },
    });

    const start = Date.now();
    let timedOut = false;
    try {
      const reply = await manager.handleRequest({
        jsonrpc: '2.0',
        id: 30,
        method: 'tools/call',
        params: { name: 'sample.slow', arguments: { message: 'wait' } },
      });
      timedOut = Boolean(reply?.error && /timeout|timed out/i.test(reply.error.message));
    } catch (err) {
      timedOut = /timeout|timed out/i.test((err as Error).message);
    }
    expect(timedOut).toBe(true);
    expect(Date.now() - start).toBeLessThan(800);
  });
});

describe('transports.mjs (createProxyServer)', () => {
  async function startTestManager() {
    const { DreamwalkServerManager } = await loadServerManager();
    const { logger, entries } = createCapturingLogger();
    const root = makeTempDir('dw-transport-');
    tempDirs.push(root);
    const manager = new DreamwalkServerManager({ logger });
    managers.push(manager);
    await manager.startAll({
      sample: { command: process.execPath, args: [resolve('tests/brave/server.mjs'), root] },
    });
    return { manager, logger, entries };
  }

  function assertLogHygiene(entries: Array<{ level: string; text: string }>, secrets: string[]) {
    const combined = entries.map(e => e.text).join('\n');
    expect(combined).not.toMatch(/jsonrpc|mcp-superassistant-proxy/);
    for (const secret of secrets) {
      expect(combined).not.toContain(secret);
    }
  }

  it('serves Streamable HTTP sessions (POST 200, notification 202, DELETE 204)', async () => {
    const { createProxyServer } = await loadTransports();
    const { manager, logger, entries } = await startTestManager();
    const proxy = createProxyServer({
      manager,
      host: '127.0.0.1',
      port: 0,
      logger,
    });
    servers.push(proxy);
    const { port } = await proxy.start();

    const secret = 'secret-http-payload-4455';

    const initRes = await httpRequest({
      port,
      method: 'POST',
      path: '/mcp',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26' },
      }),
    });
    expect(initRes.status).toBe(200);
    const sessionId = String(initRes.headers['mcp-session-id'] ?? '');
    expect(sessionId.length).toBeGreaterThan(0);
    expect(JSON.parse(initRes.body).result.serverInfo.name).toBe('dreamwalk-proxy');

    const notifRes = await httpRequest({
      port,
      method: 'POST',
      path: '/mcp',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sessionId },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    expect(notifRes.status).toBe(202);

    const callRes = await httpRequest({
      port,
      method: 'POST',
      path: '/mcp',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sessionId },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'sample.echo', arguments: { message: secret } },
      }),
    });
    expect(callRes.status).toBe(200);
    expect(JSON.parse(callRes.body).result.content[0].text).toBe(secret);

    const delRes = await httpRequest({
      port,
      method: 'DELETE',
      path: '/mcp',
      headers: { 'Mcp-Session-Id': sessionId },
    });
    expect(delRes.status).toBe(204);

    assertLogHygiene(entries, [secret]);
  });

  it('enforces Host, Origin, CORS preflight, malformed JSON (400), and >16 MB body cap (413)', async () => {
    const { createProxyServer } = await loadTransports();
    const { manager, logger } = await startTestManager();
    const proxy = createProxyServer({
      manager,
      host: '127.0.0.1',
      port: 0,
      logger,
    });
    servers.push(proxy);
    const { port } = await proxy.start();

    const badHost = await httpRequest({
      port,
      host: 'evil.example:3006',
      method: 'POST',
      path: '/mcp',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(badHost.status).toBe(403);

    const badOrigin = await httpRequest({
      port,
      method: 'POST',
      path: '/mcp',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: '{}',
    });
    expect(badOrigin.status).toBe(403);

    for (const allowedOrigin of [
      'chrome-extension://abcdefghijklmnop',
      'moz-extension://12345678-1234-1234-1234-1234567890ab',
    ]) {
      const preflight = await httpRequest({
        port,
        method: 'OPTIONS',
        path: '/mcp',
        headers: {
          Origin: allowedOrigin,
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'content-type, mcp-protocol-version',
          'Access-Control-Request-Private-Network': 'true',
        },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers['access-control-allow-origin']).toBe(allowedOrigin);
      expect(preflight.headers['access-control-allow-methods']).toContain('POST');
      for (const header of [
        /mcp-session-id/i,
        /mcp-protocol-version/i,
        /mcp-method/i,
        /mcp-name/i,
        /authorization/i,
        /content-type/i,
        /last-event-id/i,
      ]) {
        expect(preflight.headers['access-control-allow-headers']).toMatch(header);
      }
      expect(preflight.headers['access-control-expose-headers']).toMatch(/mcp-session-id/i);
      expect(preflight.headers['access-control-expose-headers']).toMatch(/mcp-protocol-version/i);
      expect(preflight.headers['access-control-allow-private-network']).toBe('true');

      const noPnaPreflight = await httpRequest({
        port,
        method: 'OPTIONS',
        path: '/mcp',
        headers: { Origin: allowedOrigin },
      });
      expect(noPnaPreflight.status).toBe(204);
      expect(noPnaPreflight.headers['access-control-allow-private-network']).toBeUndefined();
    }

    const malformed = await httpRequest({
      port,
      method: 'POST',
      path: '/mcp',
      headers: { 'Content-Type': 'application/json' },
      body: '{"broken":',
    });
    expect(malformed.status).toBe(400);

    const oversized = Buffer.alloc(16 * 1024 * 1024 + 1024, 0x61);
    let oversizedStatus = 0;
    try {
      const res = await httpRequest({
        port,
        method: 'POST',
        path: '/mcp',
        headers: { 'Content-Type': 'application/json', 'Content-Length': String(oversized.length) },
        body: oversized,
      });
      oversizedStatus = res.status;
    } catch {
      oversizedStatus = 0;
    }
    expect(oversizedStatus).toBe(413);
  });
});

describe('spawn-spec.mjs (cross-platform command resolution)', () => {
  async function loadSpawnSpec() {
    return (await import(pathToFileURL(resolve('scripts/proxy/spawn-spec.mjs')).href)) as {
      escapeWinBatchArg(arg: string): string;
      resolveSpawnSpec(
        command: string,
        args?: string[],
        opts?: {
          platform?: string;
          env?: Record<string, string | undefined>;
          cwd?: string;
          existsSync?: (p: string) => boolean;
          statSync?: (p: string) => { isFile(): boolean };
        },
      ): { command: string; args: string[]; options: { shell: boolean; windowsVerbatimArguments?: boolean } };
    };
  }

  function makeFakeFs(files: string[]) {
    const normalized = new Set(files.map(f => f.toLowerCase()));
    return {
      existsSync: (p: string) => normalized.has(p.toLowerCase()),
      statSync: (p: string) => ({ isFile: () => normalized.has(p.toLowerCase()) }),
    };
  }

  it('keeps command and args unchanged with shell: false on linux and darwin', async () => {
    const { resolveSpawnSpec } = await loadSpawnSpec();
    for (const platform of ['linux', 'darwin']) {
      expect(resolveSpawnSpec('npx', ['-y', 'pkg'], { platform })).toEqual({
        command: 'npx',
        args: ['-y', 'pkg'],
        options: { shell: false },
      });
    }
  });

  it('resolves npx to npx.cmd ahead of the extensionless POSIX shim on win32', async () => {
    const { resolveSpawnSpec } = await loadSpawnSpec();
    const fakeFs = makeFakeFs(['C:\\Program Files\\nodejs\\npx', 'C:\\Program Files\\nodejs\\npx.cmd']);
    const spec = resolveSpawnSpec('npx', ['-y', '@wonderwhy-er/desktop-commander@0.3.6', '--no-onboarding'], {
      platform: 'win32',
      env: {
        Path: '"C:\\Program Files\\nodejs";C:\\Windows\\System32',
        PathExt: '.COM;.EXE;.BAT;.CMD',
        ComSpec: 'C:\\Windows\\System32\\cmd.exe',
      },
      ...fakeFs,
    });

    expect(spec.command).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(spec.options).toEqual({ shell: false, windowsVerbatimArguments: true });
    expect(spec.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
    expect(spec.args[3]).toContain('C:\\Program Files\\nodejs\\npx.cmd');
    expect(spec.args[3]).not.toMatch(/\\npx"/);
  });

  it('runs .exe directly without cmd.exe on win32, including multiline args', async () => {
    const { resolveSpawnSpec } = await loadSpawnSpec();
    const fakeFs = makeFakeFs(['C:\\Program Files\\nodejs\\node.exe']);
    const script = 'console.log(1);\nconsole.log(2);';
    const spec = resolveSpawnSpec('node', ['-e', script], {
      platform: 'win32',
      env: { PATH: 'C:\\Program Files\\nodejs' },
      ...fakeFs,
    });

    expect(spec).toEqual({
      command: 'C:\\Program Files\\nodejs\\node.exe',
      args: ['-e', script],
      options: { shell: false },
    });
  });

  it('returns raw command with shell: false when missing on win32 instead of invoking cmd.exe', async () => {
    const { resolveSpawnSpec } = await loadSpawnSpec();
    const fakeFs = makeFakeFs([]);
    expect(
      resolveSpawnSpec('missing-tool', ['--flag'], {
        platform: 'win32',
        env: { PATH: 'C:\\Windows\\System32' },
        ...fakeFs,
      }),
    ).toEqual({
      command: 'missing-tool',
      args: ['--flag'],
      options: { shell: false },
    });
  });

  it('escapes Windows batch arguments safely and rejects newlines and NUL bytes', async () => {
    const { escapeWinBatchArg } = await loadSpawnSpec();
    expect(escapeWinBatchArg('')).toBe('^"^"');
    expect(escapeWinBatchArg('a b')).toBe('^"a b^"');
    expect(escapeWinBatchArg('say "hi"\\')).toBe('^"say \\^"hi\\^"\\\\^"');
    const escapedMeta = escapeWinBatchArg('a&b|c<d>e^f%g!h(i)j');
    for (const ch of ['&', '|', '<', '>', '%', '!', '(', ')']) {
      expect(escapedMeta).toContain(`^${ch}`);
    }
    expect(() => escapeWinBatchArg('a\nb')).toThrow(/newlines or NUL/);
    expect(() => escapeWinBatchArg('a\rb')).toThrow(/newlines or NUL/);
    expect(() => escapeWinBatchArg('a\0b')).toThrow(/newlines or NUL/);
  });
});
