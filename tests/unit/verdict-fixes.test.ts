import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { executeBuiltinTool } from '../../scripts/proxy/builtin-tools.mjs';

interface ProxyLogger {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

interface DreamwalkServerManagerInstance {
  close(): Promise<void>;
}

interface DreamwalkServerManagerCtor {
  new (opts?: { logger?: ProxyLogger; builtinTools?: boolean }): DreamwalkServerManagerInstance;
}

interface ProxyServerHandle {
  server: http.Server;
  start(): Promise<{ host: string; port: number; endpoint: string }>;
  close(): Promise<void>;
}

interface TransportsModule {
  isLoopbackHost(host: string): boolean;
  createProxyServer(opts: {
    manager: DreamwalkServerManagerInstance;
    host?: string;
    port?: number;
    outputTransport?: 'sse' | 'streamableHttp' | 'ws';
    cors?: string | string[] | RegExp;
    authToken?: string;
    maxHttpSessions?: number;
    logger?: ProxyLogger;
  }): ProxyServerHandle;
}

async function loadServerManager(): Promise<{ DreamwalkServerManager: DreamwalkServerManagerCtor }> {
  return (await import(pathToFileURL(resolve('scripts/proxy/server-manager.mjs')).href)) as {
    DreamwalkServerManager: DreamwalkServerManagerCtor;
  };
}

async function loadTransports(): Promise<TransportsModule> {
  return (await import(pathToFileURL(resolve('scripts/proxy/transports.mjs')).href)) as TransportsModule;
}

const silentLogger: ProxyLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

function httpRequest(opts: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: opts.port,
        method: opts.method,
        path: opts.path,
        headers: {
          Host: `127.0.0.1:${opts.port}`,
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

const INIT_BODY = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-03-26' },
});

const TOOLS_LIST_BODY = JSON.stringify({
  jsonrpc: '2.0',
  id: 2,
  method: 'tools/list',
});

const tempDirs: string[] = [];
const managers: DreamwalkServerManagerInstance[] = [];
const servers: ProxyServerHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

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
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('verdict #5: origin tightening and optional bearer auth', () => {
  it('rejects localhost/127.0.0.1 browser origins by default and allows chrome-extension:// preflight', async () => {
    const { DreamwalkServerManager } = await loadServerManager();
    const { createProxyServer } = await loadTransports();
    const manager = new DreamwalkServerManager({ logger: silentLogger });
    managers.push(manager);
    const proxy = createProxyServer({
      manager,
      host: '127.0.0.1',
      port: 0,
      outputTransport: 'streamableHttp',
      logger: silentLogger,
    });
    servers.push(proxy);
    const { port } = await proxy.start();

    for (const origin of ['http://localhost:5173', 'http://127.0.0.1:8080']) {
      const res = await httpRequest({
        port,
        method: 'POST',
        path: '/mcp',
        headers: { 'Content-Type': 'application/json', Origin: origin },
        body: INIT_BODY,
      });
      expect(res.status, `expected 403 for Origin ${origin}`).toBe(403);
    }

    const preflight = await httpRequest({
      port,
      method: 'OPTIONS',
      path: '/mcp',
      headers: {
        Origin: 'chrome-extension://abcdefghijklmnop',
        'Access-Control-Request-Method': 'POST',
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBeTruthy();
  });

  it('enforces Bearer authToken when configured', async () => {
    const { DreamwalkServerManager } = await loadServerManager();
    const { createProxyServer } = await loadTransports();
    const manager = new DreamwalkServerManager({ logger: silentLogger });
    managers.push(manager);
    const token = 'secret-test-token-1234567890abcdef';
    const proxy = createProxyServer({
      manager,
      host: '127.0.0.1',
      port: 0,
      outputTransport: 'streamableHttp',
      authToken: token,
      logger: silentLogger,
    });
    servers.push(proxy);
    const { port } = await proxy.start();

    const missing = await httpRequest({
      port,
      method: 'POST',
      path: '/mcp',
      headers: { 'Content-Type': 'application/json' },
      body: INIT_BODY,
    });
    expect(missing.status).toBe(401);
    expect(String(missing.headers['www-authenticate'] ?? '')).toContain('Bearer');

    const wrong = await httpRequest({
      port,
      method: 'POST',
      path: '/mcp',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer wrong-token',
      },
      body: INIT_BODY,
    });
    expect(wrong.status).toBe(401);
    expect(String(wrong.headers['www-authenticate'] ?? '')).toContain('Bearer');

    const valid = await httpRequest({
      port,
      method: 'POST',
      path: '/mcp',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: INIT_BODY,
    });
    expect(valid.status).toBe(200);
  });
});

describe('verdict #12: invalid --cors regex error handling', () => {
  it('throws a clear error when cors regex is invalid', async () => {
    const { DreamwalkServerManager } = await loadServerManager();
    const { createProxyServer } = await loadTransports();
    const manager = new DreamwalkServerManager({ logger: silentLogger });
    managers.push(manager);

    expect(() => createProxyServer({ manager, cors: '/[unclosed/' })).toThrow(/--cors|invalid regex/i);
  });
});

describe('verdict #9: httpSessions eviction cap', () => {
  it('evicts the oldest session when maxHttpSessions is exceeded', async () => {
    const { DreamwalkServerManager } = await loadServerManager();
    const { createProxyServer } = await loadTransports();
    const manager = new DreamwalkServerManager({ logger: silentLogger });
    managers.push(manager);
    const proxy = createProxyServer({
      manager,
      host: '127.0.0.1',
      port: 0,
      outputTransport: 'streamableHttp',
      maxHttpSessions: 3,
      logger: silentLogger,
    });
    servers.push(proxy);
    const { port } = await proxy.start();

    const sessionIds: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const res = await httpRequest({
        port,
        method: 'POST',
        path: '/mcp',
        headers: { 'Content-Type': 'application/json' },
        body: INIT_BODY,
      });
      expect(res.status).toBe(200);
      const id = String(res.headers['mcp-session-id'] ?? '');
      expect(id.length).toBeGreaterThan(0);
      sessionIds.push(id);
    }

    const [s1, , , s4] = sessionIds;

    const evicted = await httpRequest({
      port,
      method: 'POST',
      path: '/mcp',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': s1! },
      body: TOOLS_LIST_BODY,
    });
    expect(evicted.status).toBe(404);

    const active = await httpRequest({
      port,
      method: 'POST',
      path: '/mcp',
      headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': s4! },
      body: TOOLS_LIST_BODY,
    });
    expect(active.status).toBe(200);
  });
});

describe.skipIf(process.platform === 'win32')('verdict #6: POSIX process-group kill on dreamwalk.sh timeout', () => {
  it('terminates background child processes when dreamwalk.sh times out', async () => {
    const res = await executeBuiltinTool('sh', {
      command: 'node -e "setInterval(() => {}, 1000)" & echo $!; wait',
      timeout_ms: 250,
    });
    expect(res.isError).toBe(true);

    const lines = res.content[0].text
      .split('\n')
      .map((l: string) => l.trim())
      .filter(Boolean);
    const pidLine = lines.find((l: string) => /^\d+$/.test(l));
    expect(pidLine, `expected background PID in stdout, got: ${res.content[0].text}`).toBeTruthy();
    const childPid = Number(pidLine);

    try {
      await new Promise(r => setTimeout(r, 150));
      let errCode: string | undefined;
      try {
        process.kill(childPid, 0);
      } catch (err) {
        errCode = (err as NodeJS.ErrnoException).code;
      }
      expect(errCode).toBe('ESRCH');
    } finally {
      try {
        process.kill(childPid, 'SIGKILL');
      } catch {
        // already exited
      }
    }
  }, 5000);
});

describe.skipIf(process.platform === 'win32')('verdict #7: dreamwalk.edit preserves mode and follows symlinks', () => {
  it('preserves 0o755 executable mode after edit', async () => {
    const dir = makeTempDir('dw-mode-');
    const file = join(dir, 'script.sh');
    writeFileSync(file, 'a\n');
    chmodSync(file, 0o755);

    const res = await executeBuiltinTool('edit', { path: file, old: 'a', new: 'b' });
    expect(res.isError).toBeFalsy();
    expect(statSync(file).mode & 0o777).toBe(0o755);
  });

  it('edits through symlinks without replacing the symlink', async () => {
    const dir = makeTempDir('dw-symlink-');
    const target = join(dir, 'target.txt');
    const link = join(dir, 'link.txt');
    writeFileSync(target, 'a\n');
    symlinkSync(target, link);

    const res = await executeBuiltinTool('edit', { path: link, old: 'a', new: 'b' });
    expect(res.isError).toBeFalsy();
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, 'utf8')).toContain('b');
  });
});

describe.skipIf(process.platform === 'win32')('verdict #8: dreamwalk.read rejects non-regular files / FIFOs', () => {
  it('returns an error mentioning non-regular file for a FIFO without hanging', async () => {
    const dir = makeTempDir('dw-fifo-');
    const fifoPath = join(dir, 'pipe.fifo');
    execFileSync('mkfifo', [fifoPath]);

    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([
      executeBuiltinTool('read', { path: fifoPath }),
      new Promise<{ isError: boolean; content: Array<{ text: string }> }>(resolveTimeout => {
        timer = setTimeout(
          () => resolveTimeout({ isError: true, content: [{ text: 'timed out waiting for FIFO read' }] }),
          1500,
        );
      }),
    ]);
    if (timer) clearTimeout(timer);

    expect(outcome.isError).toBe(true);
    expect(outcome.content[0].text).toMatch(/non-regular file/i);
  }, 5000);
});

describe('verdict #10 & #11: dead file and unused dependency pruning', () => {
  it('removes dead dialog.tsx and webextension-polyfill usage from background/index.ts', () => {
    expect(existsSync(resolve('pages/content/src/components/ui/dialog.tsx'))).toBe(false);
    const bgSource = readFileSync(resolve('chrome-extension/src/background/index.ts'), 'utf8');
    expect(bgSource).not.toContain('webextension-polyfill');
  });

  it('removes unused dependencies from package manifests', () => {
    const forbidden = [
      'ajv',
      'fast-xml-parser',
      'immer',
      '@radix-ui/react-dialog',
      '@radix-ui/react-icons',
      'lucide-react',
      'tailwindcss-animate',
      '@types/webextension-polyfill',
      'webextension-polyfill',
      'ts-loader',
      'run-script-os',
      'cross-env',
    ];
    const manifests = ['pages/content/package.json', 'chrome-extension/package.json', 'package.json'];

    for (const relPath of manifests) {
      const pkg = JSON.parse(readFileSync(resolve(relPath), 'utf8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
      const present = forbidden.filter(dep => Object.prototype.hasOwnProperty.call(allDeps, dep));
      expect(present, `${relPath} still lists unused deps: ${present.join(', ')}`).toEqual([]);
    }
  });
});

describe('must-fix #1: refuse unauthenticated non-loopback proxy bind', () => {
  it('classifies loopback and non-loopback hosts accurately', async () => {
    const { isLoopbackHost } = await loadTransports();

    for (const host of ['127.0.0.1', 'localhost', '::1', '[::1]', ' LOCALHOST ', '  [::1]  ', '127.0.0.1 ']) {
      expect(isLoopbackHost(host), `expected loopback for ${JSON.stringify(host)}`).toBe(true);
    }

    for (const host of ['0.0.0.0', '::', '192.168.1.50', 'example.com', '']) {
      expect(isLoopbackHost(host), `expected non-loopback for ${JSON.stringify(host)}`).toBe(false);
    }
  });

  it('throws when createProxyServer binds a non-loopback host without a non-empty authToken', async () => {
    const { DreamwalkServerManager } = await loadServerManager();
    const { createProxyServer } = await loadTransports();
    const manager = new DreamwalkServerManager({ logger: silentLogger });
    managers.push(manager);

    for (const host of ['0.0.0.0', '::', '192.168.1.50']) {
      expect(() => createProxyServer({ manager, host, logger: silentLogger })).toThrow(/non-loopback.*token/i);
      expect(() => createProxyServer({ manager, host, authToken: '', logger: silentLogger })).toThrow(
        /non-loopback.*token/i,
      );
      expect(() => createProxyServer({ manager, host, authToken: '   ', logger: silentLogger })).toThrow(
        /non-loopback.*token/i,
      );
    }
  });

  it('allows non-loopback host with authToken and loopback hosts without authToken', async () => {
    const { DreamwalkServerManager } = await loadServerManager();
    const { createProxyServer } = await loadTransports();
    const manager = new DreamwalkServerManager({ logger: silentLogger });
    managers.push(manager);

    expect(() =>
      createProxyServer({ manager, host: '0.0.0.0', authToken: 'valid-token', logger: silentLogger }),
    ).not.toThrow();

    for (const host of ['127.0.0.1', 'localhost', '::1', '[::1]']) {
      expect(() => createProxyServer({ manager, host, logger: silentLogger })).not.toThrow();
    }
  });

  it('exits with status 1 when dreamwalk.mjs is invoked with non-loopback host and no token', () => {
    const dir = makeTempDir('dw-bind-guard-');
    const configPath = join(dir, 'config.json');
    writeFileSync(configPath, JSON.stringify({ builtinTools: false, mcpServers: {} }));

    const env = { ...process.env };
    delete env.DREAMWALK_TOKEN;

    const result = spawnSync(
      process.execPath,
      [resolve('scripts/dreamwalk.mjs'), '--host', '0.0.0.0', '--port', '0', '--config', configPath],
      { env, encoding: 'utf8', timeout: 5000 },
    );

    const combined = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/non-loopback/i);
    expect(result.stderr).toContain('--token');
    expect(combined).not.toContain('Listening on');
  });
});
