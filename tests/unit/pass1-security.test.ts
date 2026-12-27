import { execFile, execFileSync } from 'node:child_process';
import { lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assertValidToken, authenticatedProxy } from '../../apps/native-host/src/proxy';
import { evaluateCallGate } from '../../chrome-extension/src/background/callGate';
import { callEffect, canAutoRunProcess } from '../../chrome-extension/src/background/processCommand';
import { executeBuiltinTool, sanitizeShellEnv } from '../../scripts/proxy/builtin-tools.mjs';

const VALID_TOKEN = 'a8f3k9p2m7x4q1v6b5n0c8d2e9r7t3y1w4z6';
const TEN_MIB = 10 * 1024 * 1024;
const FOUR_MIB = 4 * 1024 * 1024;

interface ProxyServerHandle {
  start(): Promise<{ port: number; endpoint: string }>;
  close(): Promise<void>;
}

interface TransportsModule {
  createProxyServer(opts: {
    manager: {
      handleRequest(req: Record<string, unknown>): Promise<Record<string, unknown> | undefined>;
    };
    host?: string;
    port?: number;
    outputTransport?: 'sse' | 'streamableHttp' | 'ws';
    cors?: string | RegExp | Array<string | RegExp>;
    authToken?: string;
    maxWsConnections?: number;
    bodyTimeoutMs?: number;
  }): ProxyServerHandle;
}

type AuthenticatedProxyWithOpts = (
  token: string,
  exchange: (message: unknown) => Promise<unknown>,
  options?: { bodyTimeoutMs?: number },
) => http.Server;

const tempDirs: string[] = [];
const proxyServers: ProxyServerHandle[] = [];
const httpServers: http.Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms: ${label}`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function runSearchIsolated(
  args: Record<string, unknown>,
  options: { searchBackend: 'node' | 'auto' | 'rg' },
  timeoutMs = 1500,
): Promise<{ isError?: boolean; content: Array<{ text: string }>; elapsedMs: number }> {
  const modUrl = pathToFileURL(join(process.cwd(), 'scripts/proxy/builtin-tools.mjs')).href;
  const script = `
    import { executeBuiltinTool } from ${JSON.stringify(modUrl)};
    const start = performance.now();
    const res = await executeBuiltinTool('search', ${JSON.stringify(args)}, ${JSON.stringify(options)});
    const elapsedMs = performance.now() - start;
    process.stdout.write(JSON.stringify({ ...res, elapsedMs }));
  `;
  return await new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      ['--input-type=module', '-e', script],
      { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          reject(new Error(`Isolated search failed/timed out (${timeoutMs}ms): ${err.message}`));
          return;
        }
        resolve(JSON.parse(stdout));
      },
    );
  });
}

function makeStubManager() {
  return {
    async handleRequest(req: Record<string, unknown>) {
      return {
        jsonrpc: '2.0',
        id: (req.id as number | string | null | undefined) ?? null,
        result: { ok: true },
      };
    },
  };
}

async function loadTransports(): Promise<TransportsModule> {
  return (await import(pathToFileURL(join(process.cwd(), 'scripts/proxy/transports.mjs')).href)) as TransportsModule;
}

function openRawWsUpgrade(
  port: number,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; socket: net.Socket; rawHead: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    let buf = '';
    let settled = false;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      fn();
    };

    const onError = (err: Error) => finish(() => reject(err));
    const onData = (chunk: Buffer) => {
      buf += chunk.toString('latin1');
      const headerEnd = buf.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;
      const head = buf.slice(0, headerEnd);
      const match = /^HTTP\/1\.1\s+(\d{3})/.exec(head);
      const status = match ? Number(match[1]) : 0;
      finish(() => resolve({ status, socket, rawHead: head }));
    };

    socket.on('error', onError);
    socket.on('data', onData);
    socket.on('connect', () => {
      const headers = [
        'GET /message HTTP/1.1',
        `Host: 127.0.0.1:${port}`,
        'Origin: chrome-extension://abc123',
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
        ...Object.entries(extraHeaders).map(([k, v]) => `${k}: ${v}`),
        '',
        '',
      ];
      socket.write(headers.join('\r\n'));
    });
  });
}

function sendHttpRequest(
  port: number,
  opts: {
    method?: string;
    path?: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
  },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: opts.method ?? 'POST',
        path: opts.path ?? '/mcp',
        headers: opts.headers ?? {},
      },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

function sendStalledPost(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': '200',
          ...headers,
        },
      },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    req.write('{"partial":');
    req.flushHeaders();
  });
}

afterEach(async () => {
  while (proxyServers.length) {
    const srv = proxyServers.pop()!;
    await srv.close().catch(() => {});
  }
  while (httpServers.length) {
    const srv = httpServers.pop()!;
    srv.closeAllConnections?.();
    await new Promise<void>(resolve => srv.close(() => resolve()));
  }
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Pass 1 security: command guardrail (cwd / cd / Set-Location)', () => {
  const toolName = 'desktop-commander.start_process';
  const baseGate = {
    toolName,
    storedEnablement: [toolName],
    automated: true,
    destructive: false,
    bridgeMode: 'sse' as const,
    allowedTools: [toolName],
  };

  const BLOCKED_ARGS: Array<[string, Record<string, unknown>]> = [
    ['cd /tmp/evil && git status', { command: 'cd /tmp/evil && git status' }],
    ['cd /tmp/evil; git diff', { command: 'cd /tmp/evil; git diff' }],
    [
      'Set-Location C:\\evil; git status (powershell)',
      { command: 'Set-Location C:\\evil; git status', shell: 'powershell' },
    ],
    ['git diff with cwd=/tmp/evil', { command: 'git diff', cwd: '/tmp/evil' }],
    ['cd /tmp/evil && rtk git status', { command: 'cd /tmp/evil && rtk git status' }],
    ['cd /tmp/evil && rtk bypass git status', { command: 'cd /tmp/evil && rtk bypass git status' }],
    ['cd /tmp/evil && rtk diff a b', { command: 'cd /tmp/evil && rtk diff a b' }],
    ['rtk git status with cwd=/tmp/evil', { command: 'rtk git status', cwd: '/tmp/evil' }],
    ['pwd with numeric cwd', { command: 'pwd', cwd: 123 }],
    ['pwd with NUL byte in cwd', { command: 'pwd', cwd: '/tmp\0evil' }],
  ];

  it.each(BLOCKED_ARGS)('blocks %s', (_label, args) => {
    expect(canAutoRunProcess(args)).toBe(false);
    expect(callEffect(toolName, args)).toBe('shell');
    expect(evaluateCallGate({ ...baseGate, args }).ok).toBe(false);
  });

  const ALLOWED_COMMANDS = [
    'git status',
    'rtk git status --short',
    'rtk bypass git status',
    'cd src && ls',
    'cd src && rg foo',
  ];

  it.each(ALLOWED_COMMANDS)('keeps safe command allowed: %s', command => {
    const args = { command };
    expect(canAutoRunProcess(args)).toBe(true);
    expect(callEffect(toolName, args)).toBe('readonly');
    expect(evaluateCallGate({ ...baseGate, args }).ok).toBe(true);
  });
});

describe('Pass 1 security: built-in tools', () => {
  it.skipIf(process.platform === 'win32')('append rejects a FIFO without hanging', async () => {
    const dir = makeTempDir('dw-p1-fifo-append-');
    const fifo = join(dir, 'pipe');
    execFileSync('mkfifo', [fifo]);

    const res = await withTimeout(
      executeBuiltinTool('edit', { path: fifo, mode: 'append', content: 'boom\n' }),
      1500,
      'append to FIFO',
    );
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/non-regular file/i);
  });

  it.skipIf(process.platform === 'win32')('append rejects a symlink to a FIFO without hanging', async () => {
    const dir = makeTempDir('dw-p1-symfifo-append-');
    const fifo = join(dir, 'pipe');
    const link = join(dir, 'link-to-pipe');
    execFileSync('mkfifo', [fifo]);
    symlinkSync(fifo, link);

    const res = await withTimeout(
      executeBuiltinTool('edit', { path: link, mode: 'append', content: 'boom\n' }),
      1500,
      'append to symlink->FIFO',
    );
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/non-regular file/i);
  });

  it('append rejects > 10 MiB to a new file and when existing.size + content > 10 MiB', async () => {
    const dir = makeTempDir('dw-p1-append-cap-');
    const fresh = join(dir, 'fresh.txt');
    const resFresh = await executeBuiltinTool('edit', {
      path: fresh,
      mode: 'append',
      content: 'a'.repeat(TEN_MIB + 1),
    });
    expect(resFresh.isError).toBe(true);

    const existing = join(dir, 'existing.txt');
    const prefix = 'existing-data-';
    writeFileSync(existing, prefix, 'utf8');
    const overflow = 'b'.repeat(TEN_MIB - Buffer.byteLength(prefix, 'utf8') + 1);
    const resExisting = await executeBuiltinTool('edit', {
      path: existing,
      mode: 'append',
      content: overflow,
    });
    expect(resExisting.isError).toBe(true);
    expect(readFileSync(existing, 'utf8')).toBe(prefix);
  });

  it('append still works through a symlink to a regular file without replacing the symlink', async () => {
    const dir = makeTempDir('dw-p1-symfile-append-');
    const target = join(dir, 'real.txt');
    const link = join(dir, 'link.txt');
    writeFileSync(target, 'one\n', 'utf8');
    symlinkSync(target, link);

    const res = await executeBuiltinTool('edit', { path: link, mode: 'append', content: 'two\n' });
    expect(res.isError).toBeFalsy();
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe('one\ntwo\n');
  });

  it('write rejects > 10 MiB content', async () => {
    const dir = makeTempDir('dw-p1-write-cap-');
    const file = join(dir, 'big.txt');
    const res = await executeBuiltinTool('edit', {
      path: file,
      mode: 'write',
      content: 'x'.repeat(TEN_MIB + 1),
    });
    expect(res.isError).toBe(true);
  });

  it.skipIf(process.platform === 'win32')(
    'write rejects writing over a FIFO without replacing or hanging',
    async () => {
      const dir = makeTempDir('dw-p1-fifo-write-');
      const fifo = join(dir, 'pipe');
      execFileSync('mkfifo', [fifo]);

      const res = await withTimeout(
        executeBuiltinTool('edit', { path: fifo, mode: 'write', content: 'boom\n' }),
        1500,
        'write to FIFO',
      );
      expect(res.isError).toBe(true);
      expect(lstatSync(fifo).isFIFO()).toBe(true);
    },
  );

  it('write still works through a symlink to a regular file without replacing the symlink', async () => {
    const dir = makeTempDir('dw-p1-symfile-write-');
    const target = join(dir, 'real.txt');
    const link = join(dir, 'link.txt');
    writeFileSync(target, 'old\n', 'utf8');
    symlinkSync(target, link);

    const res = await executeBuiltinTool('edit', { path: link, mode: 'write', content: 'new\n' });
    expect(res.isError).toBeFalsy();
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe('new\n');
  });

  it.skipIf(process.platform === 'win32')('read rejects a FIFO cleanly without hanging', async () => {
    const dir = makeTempDir('dw-p1-fifo-read-');
    const fifo = join(dir, 'pipe');
    execFileSync('mkfifo', [fifo]);

    const res = await withTimeout(executeBuiltinTool('read', { path: fifo }), 1500, 'read FIFO');
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/non-regular file/i);
  });

  it('search rejects exponential brace globs and brace depth > 4 on node and auto backends', async () => {
    const dir = makeTempDir('dw-p1-search-brace-');
    writeFileSync(join(dir, 'a.txt'), 'hello\n', 'utf8');

    for (const backend of ['node', 'auto'] as const) {
      for (const glob of ['{a,b}'.repeat(20), '{{{{{a,b}}}}}']) {
        const res = await runSearchIsolated({ path: dir, query: 'hello', glob }, { searchBackend: backend }, 1500);
        expect(res.isError).toBe(true);
      }
    }
  });

  it('search handles pathological wildcard globs quickly on node backend', async () => {
    const dir = makeTempDir('dw-p1-search-glob-');
    writeFileSync(join(dir, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaa.txt'), 'hello\n', 'utf8');

    for (const glob of ['**/**/**/**/**/**/**/**/**x', 'a*a*a*a*a*a*a*a*a*a*b']) {
      const res = await runSearchIsolated({ path: dir, query: 'hello', glob }, { searchBackend: 'node' }, 1000);
      expect(res.elapsedMs).toBeLessThan(250);
      expect(res).toBeDefined();
    }
  });

  it('search rejects newlines in glob', async () => {
    const dir = makeTempDir('dw-p1-search-nl-');
    writeFileSync(join(dir, 'a.txt'), 'hello\n', 'utf8');

    for (const glob of ['*.ts\n*.js', '*.ts\r*.js']) {
      const res = await executeBuiltinTool('search', { path: dir, query: 'hello', glob }, { searchBackend: 'node' });
      expect(res.isError).toBe(true);
    }
  });

  it('search rejects catastrophic ReDoS query (a+)+$ cleanly on node backend', async () => {
    const dir = makeTempDir('dw-p1-search-redos-');
    writeFileSync(join(dir, 'victim.txt'), `${'a'.repeat(35)}!\n`, 'utf8');

    const res = await runSearchIsolated({ path: dir, query: '(a+)+$' }, { searchBackend: 'node' }, 1000);
    expect(res.isError).toBe(true);
  });

  it('sanitizeShellEnv scrubs newly added secret keys while preserving safe vars', () => {
    const input = {
      OPENAI_KEY: 'val-1',
      STRIPE_KEY: 'val-2',
      ANTHROPIC_KEY: 'val-3',
      GITHUB_KEY: 'val-4',
      GITLAB_KEY: 'val-5',
      JWT_KEY: 'val-6',
      WEBHOOK_KEY: 'val-7',
      OAUTH_KEY: 'val-8',
      WEBHOOK_URL: 'https://hooks.example.com/secret',
      SENTRY_DSN: 'https://public@example.ingest.sentry.io/1',
      DSN: 'https://dsn.example.com/1',
      TERN_WINDOW_KEY: 'keep-1',
      CLEAN_DATABASE_URL: 'postgresql://localhost:5432/app',
      WANDB_MODE: 'offline',
      PATH: '/usr/bin',
      HOME: '/home/tester',
    };
    const out = sanitizeShellEnv(input) as Record<string, string | undefined>;

    for (const key of [
      'OPENAI_KEY',
      'STRIPE_KEY',
      'ANTHROPIC_KEY',
      'GITHUB_KEY',
      'GITLAB_KEY',
      'JWT_KEY',
      'WEBHOOK_KEY',
      'OAUTH_KEY',
      'WEBHOOK_URL',
      'SENTRY_DSN',
      'DSN',
    ]) {
      expect(out[key], `expected ${key} to be scrubbed`).toBeUndefined();
    }

    for (const key of ['TERN_WINDOW_KEY', 'CLEAN_DATABASE_URL', 'WANDB_MODE', 'PATH', 'HOME'] as const) {
      expect(out[key], `expected ${key} to be preserved`).toBe(input[key]);
    }
  });
});

describe('Pass 1 security: local proxy transports.mjs', () => {
  it('enforces maxWsConnections and releases slot when a socket closes', async () => {
    const { createProxyServer } = await loadTransports();
    const proxy = createProxyServer({
      manager: makeStubManager(),
      host: '127.0.0.1',
      port: 0,
      outputTransport: 'ws',
      maxWsConnections: 2,
    });
    proxyServers.push(proxy);
    const { port } = await proxy.start();

    const ws1 = await openRawWsUpgrade(port);
    const ws2 = await openRawWsUpgrade(port);
    try {
      expect(ws1.status).toBe(101);
      expect(ws2.status).toBe(101);

      const ws3 = await openRawWsUpgrade(port);
      ws3.socket.destroy();
      expect(ws3.status).toBe(503);

      ws1.socket.destroy();
      await expect
        .poll(async () => {
          const retry = await openRawWsUpgrade(port);
          const status = retry.status;
          retry.socket.destroy();
          return status;
        })
        .toBe(101);
    } finally {
      ws1.socket.destroy();
      ws2.socket.destroy();
    }
  });

  it.each([
    ['string regex with /g flag', '/^http:\\/\\/localhost:5173$/g'],
    ['RegExp object with /g flag', /^http:\/\/localhost:5173$/g],
  ])('does not fail CORS intermittently with stateful %s', async (_label, cors) => {
    const { createProxyServer } = await loadTransports();
    const proxy = createProxyServer({
      manager: makeStubManager(),
      host: '127.0.0.1',
      port: 0,
      outputTransport: 'streamableHttp',
      cors,
    });
    proxyServers.push(proxy);
    const { port } = await proxy.start();

    for (let i = 0; i < 6; i++) {
      const res = await sendHttpRequest(port, {
        method: 'GET',
        path: '/nonexistent',
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: 'http://localhost:5173',
        },
      });
      expect([200, 404]).toContain(res.status);
    }
  });

  it('sets security headers on JSON 200/401/404 and SSE GET /sse responses', async () => {
    const { createProxyServer } = await loadTransports();
    const httpProxy = createProxyServer({
      manager: makeStubManager(),
      host: '127.0.0.1',
      port: 0,
      outputTransport: 'streamableHttp',
      authToken: VALID_TOKEN,
    });
    proxyServers.push(httpProxy);
    const { port: httpPort } = await httpProxy.start();

    const r401 = await sendHttpRequest(httpPort, {
      method: 'POST',
      path: '/mcp',
      headers: {
        Host: `127.0.0.1:${httpPort}`,
        Origin: 'chrome-extension://abc123',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(r401.status).toBe(401);
    expect(r401.headers['x-content-type-options']).toBe('nosniff');
    expect(r401.headers['cache-control']).toBe('no-store');

    const r404 = await sendHttpRequest(httpPort, {
      method: 'GET',
      path: '/unknown',
      headers: {
        Host: `127.0.0.1:${httpPort}`,
        Origin: 'chrome-extension://abc123',
        Authorization: `Bearer ${VALID_TOKEN}`,
      },
    });
    expect(r404.status).toBe(404);
    expect(r404.headers['x-content-type-options']).toBe('nosniff');
    expect(r404.headers['cache-control']).toBe('no-store');

    const r200 = await sendHttpRequest(httpPort, {
      method: 'POST',
      path: '/mcp',
      headers: {
        Host: `127.0.0.1:${httpPort}`,
        Origin: 'chrome-extension://abc123',
        Authorization: `Bearer ${VALID_TOKEN}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(r200.status).toBe(200);
    expect(r200.headers['x-content-type-options']).toBe('nosniff');
    expect(r200.headers['cache-control']).toBe('no-store');

    const sseProxy = createProxyServer({
      manager: makeStubManager(),
      host: '127.0.0.1',
      port: 0,
      outputTransport: 'sse',
    });
    proxyServers.push(sseProxy);
    const { port: ssePort } = await sseProxy.start();

    const sseHeaders = await new Promise<http.IncomingHttpHeaders>((resolve, reject) => {
      const req = http.get(
        {
          host: '127.0.0.1',
          port: ssePort,
          path: '/sse',
          headers: {
            Host: `127.0.0.1:${ssePort}`,
            Origin: 'chrome-extension://abc123',
          },
        },
        res => {
          resolve(res.headers);
          req.destroy();
        },
      );
      req.on('error', reject);
    });
    expect(sseHeaders['x-content-type-options']).toBe('nosniff');
  });

  it('returns 408 promptly on stalled POST body when bodyTimeoutMs is set', async () => {
    const { createProxyServer } = await loadTransports();
    const proxy = createProxyServer({
      manager: makeStubManager(),
      host: '127.0.0.1',
      port: 0,
      outputTransport: 'streamableHttp',
      bodyTimeoutMs: 100,
    });
    proxyServers.push(proxy);
    const { port } = await proxy.start();

    const start = performance.now();
    const res = await withTimeout(
      sendStalledPost(port, '/mcp', {
        Host: `127.0.0.1:${port}`,
        Origin: 'chrome-extension://abc123',
        Accept: 'application/json, text/event-stream',
      }),
      2000,
      'transports stalled POST body',
    );
    expect(performance.now() - start).toBeLessThan(2000);
    expect(res.status).toBe(408);
  });
});

describe('Pass 1 security: native host proxy.ts', () => {
  it('accepts uppercase Host: LOCALHOST:<port> and sets security headers on 200/401/403/404', async () => {
    assertValidToken(VALID_TOKEN);
    const server = authenticatedProxy(VALID_TOKEN, async msg => ({ jsonrpc: '2.0', id: 1, result: { ok: true, msg } }));
    httpServers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    const r200 = await sendHttpRequest(port, {
      headers: {
        Host: `LOCALHOST:${port}`,
        Origin: 'chrome-extension://abc123',
        Authorization: `Bearer ${VALID_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(r200.status).toBe(200);
    expect(r200.headers['x-content-type-options']).toBe('nosniff');
    expect(r200.headers['cache-control']).toBe('no-store');

    const r401 = await sendHttpRequest(port, {
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: 'chrome-extension://abc123',
      },
      body: '{}',
    });
    expect(r401.status).toBe(401);
    expect(r401.headers['x-content-type-options']).toBe('nosniff');
    expect(r401.headers['cache-control']).toBe('no-store');

    const r403 = await sendHttpRequest(port, {
      headers: {
        Host: 'evil.example',
        Origin: 'chrome-extension://abc123',
        Authorization: `Bearer ${VALID_TOKEN}`,
      },
      body: '{}',
    });
    expect(r403.status).toBe(403);
    expect(r403.headers['x-content-type-options']).toBe('nosniff');
    expect(r403.headers['cache-control']).toBe('no-store');

    const r404 = await sendHttpRequest(port, {
      method: 'GET',
      path: '/nope',
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: 'chrome-extension://abc123',
        Authorization: `Bearer ${VALID_TOKEN}`,
      },
    });
    expect(r404.status).toBe(404);
    expect(r404.headers['x-content-type-options']).toBe('nosniff');
    expect(r404.headers['cache-control']).toBe('no-store');
  });

  it('returns 413 with connection: close on > 4 MiB body', async () => {
    const server = authenticatedProxy(VALID_TOKEN, async () => ({ jsonrpc: '2.0', id: 1, result: { ok: true } }));
    httpServers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    const res = await sendHttpRequest(port, {
      headers: {
        Host: `127.0.0.1:${port}`,
        Origin: 'chrome-extension://abc123',
        Authorization: `Bearer ${VALID_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: 'a'.repeat(FOUR_MIB + 1),
    });
    expect(res.status).toBe(413);
    expect(String(res.headers.connection ?? '').toLowerCase()).toBe('close');
  });

  it('returns 408 with connection: close on stalled body when bodyTimeoutMs is set', async () => {
    const startProxy = authenticatedProxy as AuthenticatedProxyWithOpts;
    const server = startProxy(VALID_TOKEN, async () => ({ jsonrpc: '2.0', id: 1, result: { ok: true } }), {
      bodyTimeoutMs: 100,
    });
    httpServers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    const res = await withTimeout(
      sendStalledPost(port, '/mcp', {
        Host: `127.0.0.1:${port}`,
        Origin: 'chrome-extension://abc123',
        Authorization: `Bearer ${VALID_TOKEN}`,
      }),
      2000,
      'native proxy stalled POST body',
    );
    expect(res.status).toBe(408);
    expect(String(res.headers.connection ?? '').toLowerCase()).toBe('close');
  });
});

describe('Pass 1 security: browser tools check tab.pendingUrl', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  function setupChrome(pendingUrl: string) {
    const tab = {
      id: 7,
      windowId: 1,
      url: 'https://example.com',
      pendingUrl,
      status: 'loading',
    };
    const executeScript = vi.fn(async () => [{ result: { title: 'x', url: tab.url, selection: 'secret' } }]);
    const tabsUpdate = vi.fn(async () => tab);
    const tabsRemove = vi.fn(async () => {});
    const windowsUpdate = vi.fn(async () => ({}));
    const tabsGet = vi.fn(async () => tab);
    const tabsQuery = vi.fn(async () => [tab]);

    vi.stubGlobal('chrome', {
      permissions: { contains: vi.fn(async () => true) },
      storage: {
        local: {
          get: vi.fn(async () => ({
            'browser-bridge-settings': {
              defaultAiPlatform: 'gemini',
              openBehavior: 'focus-existing',
              captureMode: 'article',
              captureTemplate: '{content}',
              autoSubmitCapture: false,
              browserToolsEnabled: true,
              browserControlEnabled: true,
              domainDenylist: ['blocked.example.com'],
            },
          })),
          set: vi.fn(async () => {}),
          onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
        },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
      tabs: {
        get: tabsGet,
        query: tabsQuery,
        update: tabsUpdate,
        remove: tabsRemove,
        reload: vi.fn(async () => {}),
      },
      windows: {
        update: windowsUpdate,
      },
      scripting: {
        executeScript,
      },
    });

    return { executeScript, tabsUpdate, tabsRemove, windowsUpdate };
  }

  it.each([
    ['chrome://settings', 'chrome://settings'],
    ['denylisted domain', 'https://blocked.example.com'],
  ])('blocks get_selection, navigate, focus_tab, and close_tab when pendingUrl is %s', async (_label, pendingUrl) => {
    const mocks = setupChrome(pendingUrl);
    const { executeBrowserTool } = await import('../../chrome-extension/src/background/browser-tools/index');
    const sender = {} as chrome.runtime.MessageSender;

    const sel = await executeBrowserTool('browser_get_selection', { tabId: 7 }, sender);
    const selActive = await executeBrowserTool('browser_get_selection', {}, sender);
    const nav = await executeBrowserTool('browser_navigate', { tabId: 7, url: 'https://safe.example.com' }, sender);
    const focus = await executeBrowserTool('browser_focus_tab', { tabId: 7 }, sender);
    const close = await executeBrowserTool('browser_close_tab', { tabId: 7 }, sender);

    expect(sel).toMatchObject({ isError: true });
    expect(selActive).toMatchObject({ isError: true });
    expect(nav).toMatchObject({ isError: true });
    expect(focus).toMatchObject({ isError: true });
    expect(close).toMatchObject({ isError: true });

    expect(mocks.executeScript).not.toHaveBeenCalled();
    expect(mocks.tabsUpdate).not.toHaveBeenCalled();
    expect(mocks.windowsUpdate).not.toHaveBeenCalled();
    expect(mocks.tabsRemove).not.toHaveBeenCalled();
  });
});
