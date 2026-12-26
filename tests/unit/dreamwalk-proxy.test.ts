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

describe('ws-frame.mjs', () => {
  it('computes the RFC 6455 Sec-WebSocket-Accept test vector', async () => {
    const { acceptKey } = await loadWsFrame();
    expect(acceptKey('dGhlIHNhbXBsZSBub25jZQ==')).toBe('s3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
  });

  it('encodes unmasked 7-bit, 16-bit, and 64-bit text frames plus ping, pong, and close', async () => {
    const { encodeFrame } = await loadWsFrame();

    const shortFrame = encodeFrame(OPCODE_TEXT, 'hello world');
    const shortParsed = parseDecodedLength(shortFrame);
    expect(shortParsed.fin).toBe(true);
    expect(shortParsed.masked).toBe(false);
    expect(shortParsed.opcode).toBe(OPCODE_TEXT);
    expect(shortParsed.payload.toString('utf8')).toBe('hello world');

    const exact125 = 'a'.repeat(125);
    const frame125 = encodeFrame(OPCODE_TEXT, exact125);
    expect(frame125[1]).toBe(125);
    expect(parseDecodedLength(frame125).payload.length).toBe(125);

    const payload16 = 'b'.repeat(300);
    const frame16 = encodeFrame(OPCODE_TEXT, payload16);
    expect(frame16[1]).toBe(126);
    expect(frame16.readUInt16BE(2)).toBe(300);
    expect(parseDecodedLength(frame16).payload.toString('utf8')).toBe(payload16);

    const payload64 = Buffer.alloc(70_000, 0x43);
    const frame64 = encodeFrame(OPCODE_TEXT, payload64);
    expect(frame64[1]).toBe(127);
    expect(frame64.readBigUInt64BE(2)).toBe(70_000n);
    expect(parseDecodedLength(frame64).payload.equals(payload64)).toBe(true);

    const pingFrame = encodeFrame(OPCODE_PING, Buffer.from('hb'));
    const pingParsed = parseDecodedLength(pingFrame);
    expect(pingParsed.opcode).toBe(OPCODE_PING);
    expect(pingParsed.masked).toBe(false);
    expect(pingParsed.payload.toString('utf8')).toBe('hb');

    const pongFrame = encodeFrame(OPCODE_PONG, Buffer.from('hb'));
    const pongParsed = parseDecodedLength(pongFrame);
    expect(pongParsed.opcode).toBe(OPCODE_PONG);
    expect(pongParsed.masked).toBe(false);
    expect(pongParsed.payload.toString('utf8')).toBe('hb');

    const closePayload = Buffer.alloc(2);
    closePayload.writeUInt16BE(1000, 0);
    const closeFrame = encodeFrame(OPCODE_CLOSE, closePayload);
    const closeParsed = parseDecodedLength(closeFrame);
    expect(closeParsed.opcode).toBe(OPCODE_CLOSE);
    expect(closeParsed.masked).toBe(false);
    expect(closeParsed.payload.readUInt16BE(0)).toBe(1000);
  });

  it('decodes masked 7-bit, 16-bit, and 64-bit client frames', async () => {
    const { createFrameDecoder } = await loadWsFrame();
    const messages: string[] = [];
    const errors: Error[] = [];
    const decode = createFrameDecoder({
      onMessage: text => messages.push(text),
      onError: err => errors.push(err),
    });

    const msg7 = 'hello masked 7-bit';
    const msg16 = 'm'.repeat(500);
    const msg64 = 'L'.repeat(70_000);

    decode(encodeMaskedFrame(OPCODE_TEXT, msg7));
    decode(encodeMaskedFrame(OPCODE_TEXT, msg16));
    decode(encodeMaskedFrame(OPCODE_TEXT, msg64));

    expect(errors).toEqual([]);
    expect(messages).toEqual([msg7, msg16, msg64]);
  });

  it('reassembles fragmented continuation frames across byte-by-byte chunks and interleaved ping/close', async () => {
    const { createFrameDecoder } = await loadWsFrame();
    const messages: string[] = [];
    const pings: Buffer[] = [];
    const closes: number[] = [];
    const errors: Error[] = [];

    const decode = createFrameDecoder({
      onMessage: text => messages.push(text),
      onPing: payload => pings.push(Buffer.from(payload)),
      onClose: code => closes.push(code),
      onError: err => errors.push(err),
    });

    const fullUtf8 = Buffer.from('Xin chào 🦀 — fragmented', 'utf8');
    // Split mid-codepoint to ensure UTF-8 decoding happens only after final fragment reassembly.
    const f1 = fullUtf8.subarray(0, 6);
    const f2 = fullUtf8.subarray(6, 12);
    const f3 = fullUtf8.subarray(12);

    const closePayload = Buffer.alloc(2);
    closePayload.writeUInt16BE(1000, 0);

    const stream = Buffer.concat([
      encodeMaskedFrame(OPCODE_TEXT, f1, { fin: false }),
      encodeMaskedFrame(OPCODE_PING, Buffer.from('keepalive')),
      encodeMaskedFrame(OPCODE_CONTINUATION, f2, { fin: false }),
      encodeMaskedFrame(OPCODE_CONTINUATION, f3, { fin: true }),
      encodeMaskedFrame(OPCODE_CLOSE, closePayload),
    ]);

    for (let i = 0; i < stream.length; i += 1) {
      decode(stream.subarray(i, i + 1));
    }

    expect(errors).toEqual([]);
    expect(messages).toEqual(['Xin chào 🦀 — fragmented']);
    expect(pings.map(p => p.toString('utf8'))).toEqual(['keepalive']);
    expect(closes).toEqual([1000]);
  });

  it('calls onError when single or fragmented payload exceeds maxPayloadBytes', async () => {
    const { createFrameDecoder } = await loadWsFrame();

    const singleErrors: Error[] = [];
    const decodeSingle = createFrameDecoder({
      maxPayloadBytes: 32,
      onError: err => singleErrors.push(err),
    });
    decodeSingle(encodeMaskedFrame(OPCODE_TEXT, 'x'.repeat(33)));
    expect(singleErrors).toHaveLength(1);
    expect(singleErrors[0]).toBeInstanceOf(Error);

    const fragErrors: Error[] = [];
    const decodeFrag = createFrameDecoder({
      maxPayloadBytes: 16,
      onError: err => fragErrors.push(err),
    });
    decodeFrag(encodeMaskedFrame(OPCODE_TEXT, 'a'.repeat(10), { fin: false }));
    decodeFrag(encodeMaskedFrame(OPCODE_CONTINUATION, 'b'.repeat(10), { fin: true }));
    expect(fragErrors).toHaveLength(1);
    expect(fragErrors[0]).toBeInstanceOf(Error);
  });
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
          console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { tools: [{ name: 'ok', inputSchema: { type: 'object' } }] } }));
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

  it.each(['sse', 'streamableHttp'] as const)(
    'limits %s streams and releases capacity on close',
    async outputTransport => {
      const { createProxyServer } = await loadTransports();
      const { manager } = await startTestManager();
      const proxy = createProxyServer({ manager, port: 0, outputTransport, maxSseStreams: 1 });
      servers.push(proxy);
      const { endpoint } = await proxy.start();
      const first = await fetch(endpoint);
      expect(first.status).toBe(200);
      const overflow = await fetch(endpoint);
      expect(overflow.status).toBe(503);
      await overflow.body?.cancel();
      await first.body?.cancel();
      await expect
        .poll(async () => {
          const retry = await fetch(endpoint);
          await retry.body?.cancel();
          return retry.status;
        })
        .toBe(200);
    },
  );

  it('serves SSE endpoint, accepts POST messages, returns 404 for unknown sessions, and hides secrets from logs', async () => {
    const { createProxyServer } = await loadTransports();
    const { manager, logger, entries } = await startTestManager();
    const proxy = createProxyServer({ manager, host: '127.0.0.1', port: 0, outputTransport: 'sse', logger });
    servers.push(proxy);
    const { port } = await proxy.start();

    const secret = 'secret-sse-payload-9182';

    const sseRes = await new Promise<http.IncomingMessage>((resolveRes, rejectRes) => {
      const req = http.get(
        { hostname: '127.0.0.1', port, path: '/sse', headers: { Host: `127.0.0.1:${port}` } },
        resolveRes,
      );
      req.on('error', rejectRes);
    });
    expect(sseRes.statusCode).toBe(200);
    expect(sseRes.headers['content-type']).toContain('text/event-stream');

    let sseBuffer = '';
    sseRes.on('data', chunk => {
      sseBuffer += chunk.toString('utf8');
    });

    await expect
      .poll(() => /event:\s*endpoint\ndata:\s*(\/message\?sessionId=[^\n]+)/.exec(sseBuffer)?.[1])
      .toBeTruthy();
    const messagePath = /event:\s*endpoint\ndata:\s*(\/message\?sessionId=[^\n]+)/.exec(sseBuffer)![1]!;

    const badSession = await httpRequest({
      port,
      method: 'POST',
      path: '/message?sessionId=does-not-exist',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(badSession.status).toBe(404);

    const postCall = await httpRequest({
      port,
      method: 'POST',
      path: messagePath,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'sample.echo', arguments: { message: secret } },
      }),
    });
    expect(postCall.status).toBe(202);

    await expect.poll(() => sseBuffer.includes('"id":7')).toBe(true);
    expect(sseBuffer).toContain('event: message');
    expect(sseBuffer).toContain(secret);

    sseRes.destroy();
    assertLogHygiene(entries, [secret]);
  });

  it('serves Streamable HTTP sessions (POST 200, notification 202, DELETE 204)', async () => {
    const { createProxyServer } = await loadTransports();
    const { manager, logger, entries } = await startTestManager();
    const proxy = createProxyServer({
      manager,
      host: '127.0.0.1',
      port: 0,
      outputTransport: 'streamableHttp',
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

  it('serves WebSocket /message with mcp-v1 subprotocol echo and JSON-RPC round-trip', async () => {
    const { acceptKey, createFrameDecoder } = await loadWsFrame();
    const { createProxyServer } = await loadTransports();
    const { manager, logger, entries } = await startTestManager();
    const proxy = createProxyServer({ manager, host: '127.0.0.1', port: 0, outputTransport: 'ws', logger });
    servers.push(proxy);
    const { port } = await proxy.start();

    const secret = 'secret-ws-payload-7788';
    const wsKey = crypto.randomBytes(16).toString('base64');

    const upgrade = await new Promise<{
      res: http.IncomingMessage;
      socket: import('node:stream').Duplex;
      head: Buffer;
    }>((resolveUp, rejectUp) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        method: 'GET',
        path: '/message',
        headers: {
          Host: `127.0.0.1:${port}`,
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': wsKey,
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Protocol': 'mcp-v1',
        },
      });
      req.on('upgrade', (res, socket, head) => resolveUp({ res, socket, head }));
      req.on('response', res => rejectUp(new Error(`Expected 101 upgrade, got ${res.statusCode}`)));
      req.on('error', rejectUp);
      req.end();
    });

    expect(upgrade.res.statusCode).toBe(101);
    expect(upgrade.res.headers['sec-websocket-accept']).toBe(acceptKey(wsKey));
    expect(upgrade.res.headers['sec-websocket-protocol']).toBe('mcp-v1');

    const messages: JsonRpcResponse[] = [];
    const decode = createFrameDecoder({
      onMessage: text => messages.push(JSON.parse(text) as JsonRpcResponse),
    });
    if (upgrade.head.length > 0) decode(upgrade.head);
    upgrade.socket.on('data', chunk => decode(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));

    upgrade.socket.write(
      encodeMaskedFrame(
        OPCODE_TEXT,
        JSON.stringify({
          jsonrpc: '2.0',
          id: 9,
          method: 'tools/call',
          params: { name: 'sample.echo', arguments: { message: secret } },
        }),
      ),
    );

    await expect.poll(() => messages.find(m => m.id === 9)).toBeTruthy();
    const reply = messages.find(m => m.id === 9)!;
    expect((reply.result?.content as Array<{ text: string }>)[0]?.text).toBe(secret);

    const closePayload = Buffer.alloc(2);
    closePayload.writeUInt16BE(1000, 0);
    upgrade.socket.write(encodeMaskedFrame(OPCODE_CLOSE, closePayload));
    upgrade.socket.end();

    assertLogHygiene(entries, [secret]);
  });

  it('enforces Host, Origin, CORS preflight, malformed JSON (400), and >16 MB body cap (413)', async () => {
    const { createProxyServer } = await loadTransports();
    const { manager, logger } = await startTestManager();
    const proxy = createProxyServer({
      manager,
      host: '127.0.0.1',
      port: 0,
      outputTransport: 'streamableHttp',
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
        headers: { Origin: allowedOrigin },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers['access-control-allow-origin']).toBe(allowedOrigin);
      expect(preflight.headers['access-control-allow-methods']).toContain('POST');
      expect(preflight.headers['access-control-allow-headers']).toMatch(/mcp-session-id/i);
      expect(preflight.headers['access-control-expose-headers']).toMatch(/mcp-session-id/i);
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

  function parseSseFrames(raw: string): Array<{ id?: string; event?: string; retry?: string; data: string }> {
    const frames: Array<{ id?: string; event?: string; retry?: string; data: string }> = [];
    for (const block of raw.split(/\r?\n\r?\n/)) {
      if (!block.trim()) continue;
      let id: string | undefined;
      let event: string | undefined;
      let retry: string | undefined;
      const dataLines: string[] = [];
      for (const line of block.split(/\r?\n/)) {
        if (!line || line.startsWith(':')) continue;
        if (line.startsWith('id:')) id = line.slice(3).trimStart();
        else if (line.startsWith('event:')) event = line.slice(6).trimStart();
        else if (line.startsWith('retry:')) retry = line.slice(6).trimStart();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
      }
      if (id !== undefined || event !== undefined || retry !== undefined || dataLines.length > 0) {
        frames.push({ id, event, retry, data: dataLines.join('\n') });
      }
    }
    return frames;
  }

  async function openSseGet(port: number, path = '/sse', headers: Record<string, string> = {}) {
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

  it('emits Mcp-Session-Id, priming frame (seq 0), endpoint (seq 1), and monotonic message IDs', async () => {
    const { createProxyServer } = await loadTransports();
    const { manager, logger } = await startTestManager();
    const proxy = createProxyServer({
      manager,
      host: '127.0.0.1',
      port: 0,
      outputTransport: 'sse',
      sseRetryMs: 150,
      logger,
    });
    servers.push(proxy);
    const { port } = await proxy.start();

    const stream = await openSseGet(port, '/sse');
    try {
      expect(stream.res.statusCode).toBe(200);
      const sessionId = String(stream.res.headers['mcp-session-id'] ?? '');
      expect(sessionId.length).toBeGreaterThan(0);

      await expect.poll(() => stream.getFrames().some(f => f.event === 'endpoint')).toBe(true);

      const initialFrames = stream.getFrames();
      expect(initialFrames[0]?.retry).toBe('150');
      expect(initialFrames[0]?.data).toBe('');
      const primingMatch = /^([^:\s]+):([^:\s]+):0$/.exec(initialFrames[0]?.id ?? '');
      expect(primingMatch).toBeTruthy();
      expect(primingMatch![1]).toBe(sessionId);
      const streamUuid = primingMatch![2]!;

      const endpointFrame = initialFrames.find(f => f.event === 'endpoint')!;
      expect(endpointFrame.id).toBe(`${sessionId}:${streamUuid}:1`);
      expect(endpointFrame.data).toBe(`/message?sessionId=${sessionId}`);

      for (const id of [1, 2]) {
        const post = await httpRequest({
          port,
          method: 'POST',
          path: endpointFrame.data,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' }),
        });
        expect(post.status).toBe(202);
        await expect
          .poll(() => stream.getFrames().some(f => f.event === 'message' && f.data.includes(`"id":${id}`)))
          .toBe(true);
      }

      const msgFrames = stream.getFrames().filter(f => f.event === 'message');
      expect(msgFrames.map(f => f.id)).toEqual([`${sessionId}:${streamUuid}:2`, `${sessionId}:${streamUuid}:3`]);
    } finally {
      stream.close();
    }
  });

  it('buffers missed replies during grace period and replays strictly seq > Last-Event-ID on resume', async () => {
    const { createProxyServer } = await loadTransports();
    const { manager, logger } = await startTestManager();
    const proxy = createProxyServer({
      manager,
      host: '127.0.0.1',
      port: 0,
      outputTransport: 'sse',
      sseRetryMs: 120,
      sseSessionGraceMs: 5_000,
      logger,
    });
    servers.push(proxy);
    const { port } = await proxy.start();

    const first = await openSseGet(port, '/sse');
    const sessionId = String(first.res.headers['mcp-session-id'] ?? '');
    await expect.poll(() => first.getFrames().some(f => f.event === 'endpoint')).toBe(true);
    const endpointFrame = first.getFrames().find(f => f.event === 'endpoint')!;
    const [, , streamUuid] = /^([^:\s]+):([^:\s]+):1$/.exec(endpointFrame.id ?? '')!;
    const messagePath = endpointFrame.data;

    // Drop the SSE socket so the upcoming tool reply completes while activeStream === null.
    first.close();
    await new Promise(r => setTimeout(r, 30));

    const postCall = await httpRequest({
      port,
      method: 'POST',
      path: messagePath,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 101,
        method: 'tools/call',
        params: { name: 'sample.echo', arguments: { message: 'missed-during-grace' } },
      }),
    });
    expect(postCall.status).toBe(202);
    await new Promise(r => setTimeout(r, 120));

    const resumed = await openSseGet(port, '/sse', { 'Last-Event-ID': `${sessionId}:${streamUuid}:1` });
    try {
      expect(resumed.res.statusCode).toBe(200);
      expect(resumed.res.headers['mcp-session-id']).toBe(sessionId);
      await expect
        .poll(() => resumed.getFrames().some(f => f.event === 'message' && f.data.includes('missed-during-grace')))
        .toBe(true);

      const frames = resumed.getFrames();
      expect(frames[0]?.retry).toBe('120');
      expect(frames.some(f => f.id === `${sessionId}:${streamUuid}:0`)).toBe(false);
      expect(frames.some(f => f.event === 'endpoint')).toBe(false);
      const replayedMsg = frames.find(f => f.event === 'message')!;
      expect(replayedMsg.id).toBe(`${sessionId}:${streamUuid}:2`);
      expect(replayedMsg.data).toContain('missed-during-grace');

      const latestId = replayedMsg.id!;
      resumed.close();
      await new Promise(r => setTimeout(r, 30));

      const resumedAgain = await openSseGet(port, '/sse', { 'Last-Event-ID': latestId });
      try {
        expect(resumedAgain.res.statusCode).toBe(200);
        expect(resumedAgain.res.headers['mcp-session-id']).toBe(sessionId);
        await new Promise(r => setTimeout(r, 100));
        expect(resumedAgain.getFrames().filter(f => f.event === 'message' || f.event === 'endpoint')).toEqual([]);
      } finally {
        resumedAgain.close();
      }
    } finally {
      resumed.close();
    }
  });

  it('evicts oldest events from the ring buffer by count and by byte budget', async () => {
    const { createProxyServer } = await loadTransports();

    // Eviction by event count.
    {
      const { manager, logger } = await startTestManager();
      const proxy = createProxyServer({
        manager,
        host: '127.0.0.1',
        port: 0,
        outputTransport: 'sse',
        sseRingBufferMaxEvents: 3,
        sseSessionGraceMs: 5_000,
        logger,
      });
      servers.push(proxy);
      const { port } = await proxy.start();

      const first = await openSseGet(port, '/sse');
      const sessionId = String(first.res.headers['mcp-session-id'] ?? '');
      await expect.poll(() => first.getFrames().some(f => f.event === 'endpoint')).toBe(true);
      const endpointFrame = first.getFrames().find(f => f.event === 'endpoint')!;
      const [, , streamUuid] = /^([^:\s]+):([^:\s]+):1$/.exec(endpointFrame.id ?? '')!;

      for (let i = 1; i <= 4; i += 1) {
        const marker = `count-msg-${i}`;
        const post = await httpRequest({
          port,
          method: 'POST',
          path: endpointFrame.data,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: i,
            method: 'tools/call',
            params: { name: 'sample.echo', arguments: { message: marker } },
          }),
        });
        expect(post.status).toBe(202);
        await expect.poll(() => first.getBuffer().includes(marker)).toBe(true);
      }

      first.close();
      await new Promise(r => setTimeout(r, 30));

      const resumed = await openSseGet(port, '/sse', { 'Last-Event-ID': `${sessionId}:${streamUuid}:1` });
      try {
        await expect.poll(() => resumed.getBuffer().includes('count-msg-4')).toBe(true);
        const msgs = resumed.getFrames().filter(f => f.event === 'message');
        expect(msgs).toHaveLength(3);
        expect(msgs.map(m => m.data).join('\n')).not.toContain('count-msg-1');
        expect(msgs.map(m => m.data).join('\n')).toContain('count-msg-2');
        expect(msgs.map(m => m.data).join('\n')).toContain('count-msg-3');
        expect(msgs.map(m => m.data).join('\n')).toContain('count-msg-4');
      } finally {
        resumed.close();
      }
    }

    // Eviction by byte budget.
    {
      const { manager, logger } = await startTestManager();
      const proxy = createProxyServer({
        manager,
        host: '127.0.0.1',
        port: 0,
        outputTransport: 'sse',
        sseRingBufferMaxEvents: 100,
        sseRingBufferMaxBytes: 600,
        sseSessionGraceMs: 5_000,
        logger,
      });
      servers.push(proxy);
      const { port } = await proxy.start();

      const first = await openSseGet(port, '/sse');
      const sessionId = String(first.res.headers['mcp-session-id'] ?? '');
      await expect.poll(() => first.getFrames().some(f => f.event === 'endpoint')).toBe(true);
      const endpointFrame = first.getFrames().find(f => f.event === 'endpoint')!;
      const [, , streamUuid] = /^([^:\s]+):([^:\s]+):1$/.exec(endpointFrame.id ?? '')!;

      const payloads = ['A', 'B', 'C', 'D'].map(ch => ch.repeat(250));
      for (let i = 0; i < payloads.length; i += 1) {
        const post = await httpRequest({
          port,
          method: 'POST',
          path: endpointFrame.data,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 10 + i,
            method: 'tools/call',
            params: { name: 'sample.echo', arguments: { message: payloads[i] } },
          }),
        });
        expect(post.status).toBe(202);
        await expect.poll(() => first.getBuffer().includes(payloads[i]!)).toBe(true);
      }

      first.close();
      await new Promise(r => setTimeout(r, 30));

      const resumed = await openSseGet(port, '/sse', { 'Last-Event-ID': `${sessionId}:${streamUuid}:1` });
      try {
        await expect.poll(() => resumed.getBuffer().includes(payloads[3]!)).toBe(true);
        const msgs = resumed.getFrames().filter(f => f.event === 'message');
        expect(msgs.length).toBeLessThan(4);
        const combined = msgs.map(m => m.data).join('\n');
        expect(combined).not.toContain(payloads[0]!);
        expect(combined).toContain(payloads[3]!);
      } finally {
        resumed.close();
      }
    }
  });

  it('isolates legacy SSE and Streamable HTTP streams across sessions and cleans up on DELETE /mcp', async () => {
    const { createProxyServer } = await loadTransports();

    // Legacy SSE cross-stream mismatch creates a fresh session with 0 leaked events.
    {
      const { manager, logger } = await startTestManager();
      const proxy = createProxyServer({
        manager,
        host: '127.0.0.1',
        port: 0,
        outputTransport: 'sse',
        sseSessionGraceMs: 5_000,
        logger,
      });
      servers.push(proxy);
      const { port } = await proxy.start();

      const a = await openSseGet(port, '/sse');
      const b = await openSseGet(port, '/sse');
      try {
        const sidA = String(a.res.headers['mcp-session-id'] ?? '');
        const sidB = String(b.res.headers['mcp-session-id'] ?? '');
        expect(sidA).not.toBe(sidB);
        await expect.poll(() => a.getFrames().some(f => f.event === 'endpoint')).toBe(true);
        const endpointA = a.getFrames().find(f => f.event === 'endpoint')!;

        await httpRequest({
          port,
          method: 'POST',
          path: endpointA.data,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'sample.echo', arguments: { message: 'only-for-session-A' } },
          }),
        });
        await expect.poll(() => a.getBuffer().includes('only-for-session-A')).toBe(true);

        const wrongUuid = crypto.randomUUID();
        const probe = await openSseGet(port, '/sse', { 'Last-Event-ID': `${sidA}:${wrongUuid}:1` });
        try {
          const sidProbe = String(probe.res.headers['mcp-session-id'] ?? '');
          expect(sidProbe.length).toBeGreaterThan(0);
          expect(sidProbe).not.toBe(sidA);
          expect(sidProbe).not.toBe(sidB);
          await expect.poll(() => probe.getFrames().some(f => f.event === 'endpoint')).toBe(true);
          expect(probe.getBuffer()).not.toContain('only-for-session-A');
        } finally {
          probe.close();
        }
      } finally {
        a.close();
        b.close();
      }
    }

    // Streamable HTTP GET /mcp stream scoping and DELETE /mcp cleanup.
    {
      const { manager, logger } = await startTestManager();
      const proxy = createProxyServer({
        manager,
        host: '127.0.0.1',
        port: 0,
        outputTransport: 'streamableHttp',
        sseRetryMs: 140,
        logger,
      });
      servers.push(proxy);
      const { port } = await proxy.start();

      const s1 = await openSseGet(port, '/mcp');
      const s2 = await openSseGet(port, '/mcp');
      try {
        expect(s1.res.statusCode).toBe(200);
        expect(s2.res.statusCode).toBe(200);
        const sid1 = String(s1.res.headers['mcp-session-id'] ?? '');
        const sid2 = String(s2.res.headers['mcp-session-id'] ?? '');
        expect(sid1.length).toBeGreaterThan(0);
        expect(sid2.length).toBeGreaterThan(0);
        expect(sid1).not.toBe(sid2);

        await expect.poll(() => s1.getFrames().some(f => f.id !== undefined)).toBe(true);
        await expect.poll(() => s2.getFrames().some(f => f.id !== undefined)).toBe(true);

        const p1 = s1.getFrames()[0]!;
        const p2 = s2.getFrames()[0]!;
        expect(p1.retry).toBe('140');
        expect(p1.data).toBe('');
        expect(p1.id).not.toContain('_GET_stream');
        expect(p2.id).not.toContain('_GET_stream');
        const m1 = /^([^:\s]+):([^:\s]+):0$/.exec(p1.id ?? '')!;
        const m2 = /^([^:\s]+):([^:\s]+):0$/.exec(p2.id ?? '')!;
        expect(m1[1]).toBe(sid1);
        expect(m2[1]).toBe(sid2);
        expect(m1[2]).not.toBe(m2[2]);

        const mismatched = await openSseGet(port, '/mcp', {
          'Mcp-Session-Id': sid1,
          'Last-Event-ID': p2.id!,
        });
        try {
          const sidMismatch = String(mismatched.res.headers['mcp-session-id'] ?? '');
          expect(sidMismatch.length).toBeGreaterThan(0);
          expect(sidMismatch).not.toBe(sid1);
          expect(sidMismatch).not.toBe(sid2);
        } finally {
          mismatched.close();
        }

        const delRes = await httpRequest({
          port,
          method: 'DELETE',
          path: '/mcp',
          headers: { 'Mcp-Session-Id': sid1 },
        });
        expect(delRes.status).toBe(204);

        const afterDelete = await openSseGet(port, '/mcp', { 'Last-Event-ID': p1.id! });
        try {
          const sidAfterDelete = String(afterDelete.res.headers['mcp-session-id'] ?? '');
          expect(sidAfterDelete.length).toBeGreaterThan(0);
          expect(sidAfterDelete).not.toBe(sid1);
        } finally {
          afterDelete.close();
        }
      } finally {
        s1.close();
        s2.close();
      }
    }
  });

  it('replaces half-open active stream under maxSseStreams: 1, releases capacity on close, and expires detached session after grace TTL', async () => {
    const { createProxyServer } = await loadTransports();
    const { manager, logger } = await startTestManager();
    const proxy = createProxyServer({
      manager,
      host: '127.0.0.1',
      port: 0,
      outputTransport: 'sse',
      maxSseStreams: 1,
      sseSessionGraceMs: 80,
      logger,
    });
    servers.push(proxy);
    const { port } = await proxy.start();

    const first = await openSseGet(port, '/sse');
    const sessionId = String(first.res.headers['mcp-session-id'] ?? '');
    await expect.poll(() => first.getFrames().some(f => f.event === 'endpoint')).toBe(true);
    const endpointFrame = first.getFrames().find(f => f.event === 'endpoint')!;
    const [, , streamUuid] = /^([^:\s]+):([^:\s]+):1$/.exec(endpointFrame.id ?? '')!;

    // Resume while first stream is still open: old stream must be torn down before maxSseStreams check.
    const replaced = await openSseGet(port, '/sse', { 'Last-Event-ID': `${sessionId}:${streamUuid}:1` });
    expect(replaced.res.statusCode).toBe(200);
    expect(replaced.res.headers['mcp-session-id']).toBe(sessionId);

    // Closing the active stream releases maxSseStreams immediately even while session is in grace.
    replaced.close();
    first.close();
    await expect
      .poll(async () => {
        const probe = await openSseGet(port, '/sse');
        const status = probe.res.statusCode;
        probe.close();
        return status;
      })
      .toBe(200);

    // After grace TTL expires, POST /message returns 404 and old Last-Event-ID creates a fresh session.
    await new Promise(r => setTimeout(r, 180));

    const expiredPost = await httpRequest({
      port,
      method: 'POST',
      path: endpointFrame.data,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(expiredPost.status).toBe(404);

    const freshAfterExpiry = await openSseGet(port, '/sse', { 'Last-Event-ID': `${sessionId}:${streamUuid}:1` });
    try {
      expect(freshAfterExpiry.res.statusCode).toBe(200);
      const freshSessionId = String(freshAfterExpiry.res.headers['mcp-session-id'] ?? '');
      expect(freshSessionId.length).toBeGreaterThan(0);
      expect(freshSessionId).not.toBe(sessionId);
    } finally {
      freshAfterExpiry.close();
    }
  });

  it('never logs Last-Event-ID tokens or replayed secret payloads', async () => {
    const { createProxyServer } = await loadTransports();
    const { manager, logger, entries } = await startTestManager();
    const proxy = createProxyServer({
      manager,
      host: '127.0.0.1',
      port: 0,
      outputTransport: 'sse',
      sseSessionGraceMs: 5_000,
      logger,
    });
    servers.push(proxy);
    const { port } = await proxy.start();

    const secret = 'secret-replay-payload-6161';
    const first = await openSseGet(port, '/sse');
    const sessionId = String(first.res.headers['mcp-session-id'] ?? '');
    await expect.poll(() => first.getFrames().some(f => f.event === 'endpoint')).toBe(true);
    const endpointFrame = first.getFrames().find(f => f.event === 'endpoint')!;
    const [, , streamUuid] = /^([^:\s]+):([^:\s]+):1$/.exec(endpointFrame.id ?? '')!;
    const lastEventId = `${sessionId}:${streamUuid}:1`;

    first.close();
    await new Promise(r => setTimeout(r, 30));

    await httpRequest({
      port,
      method: 'POST',
      path: endpointFrame.data,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 50,
        method: 'tools/call',
        params: { name: 'sample.echo', arguments: { message: secret } },
      }),
    });
    await new Promise(r => setTimeout(r, 120));

    const resumed = await openSseGet(port, '/sse', { 'Last-Event-ID': lastEventId });
    try {
      await expect.poll(() => resumed.getBuffer().includes(secret)).toBe(true);
    } finally {
      resumed.close();
    }

    assertLogHygiene(entries, [secret, lastEventId, streamUuid]);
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
