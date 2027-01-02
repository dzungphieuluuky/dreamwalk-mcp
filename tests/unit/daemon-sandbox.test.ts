import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SandboxUnavailableError, buildSandboxSpawn, probeSandbox } from '../../scripts/proxy/daemon/sandbox.mjs';

const tempDirs: string[] = [];
const servers: Array<() => Promise<void>> = [];

function makeTempDir(prefix = 'dw-sandbox-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (servers.length > 0) await servers.pop()!();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function runGuest(spec: ReturnType<typeof buildSandboxSpawn>, timeout = 8000) {
  return spawnSync(spec.command, spec.args, {
    cwd: spec.cwd,
    env: spec.env,
    encoding: 'utf8',
    timeout,
  });
}

describe('OS sandbox (probeSandbox & buildSandboxSpawn)', () => {
  const linuxProbe = probeSandbox({ platform: 'linux' });

  it('fails closed with SandboxUnavailableError when sandbox binary is missing in strict/readonly mode', () => {
    expect(() =>
      buildSandboxSpawn({
        command: process.execPath,
        args: ['-e', 'console.log(1)'],
        mountedRoots: [],
        sandboxMode: 'strict',
        platform: 'linux',
        binary: '/nonexistent/bwrap-missing-xyz',
      }),
    ).toThrow(SandboxUnavailableError);

    expect(() =>
      buildSandboxSpawn({
        command: process.execPath,
        args: ['-e', 'console.log(1)'],
        mountedRoots: [],
        sandboxMode: 'readonly',
        platform: 'linux',
        binary: '/nonexistent/bwrap-missing-xyz',
      }),
    ).toThrow(SandboxUnavailableError);
  });

  it('scrubs host secrets from guest env even in unsandboxed mode', () => {
    process.env.AWS_SECRET_ACCESS_KEY = 'super-secret-aws';
    process.env.OPENAI_API_KEY = 'sk-secret-openai';
    process.env.DREAMWALK_TOKEN = 'secret-dw-token';
    try {
      const spec = buildSandboxSpawn({
        command: process.execPath,
        args: ['-e', 'console.log(JSON.stringify(process.env))'],
        mountedRoots: [],
        sandboxMode: 'unsandboxed',
        ipcSocketPath: '/tmp/fake.sock',
        ipcToken: 'tok-123',
      });
      const res = runGuest(spec);
      expect(res.status).toBe(0);
      const guestEnv = JSON.parse(res.stdout);
      expect(guestEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();
      expect(guestEnv.OPENAI_API_KEY).toBeUndefined();
      expect(guestEnv.DREAMWALK_TOKEN).toBeUndefined();
      expect(guestEnv.DW_IPC_SOCKET).toBe('/tmp/fake.sock');
      expect(guestEnv.DW_IPC_TOKEN).toBe('tok-123');
      expect(guestEnv.HOME).toBe('/tmp');
    } finally {
      delete process.env.AWS_SECRET_ACCESS_KEY;
      delete process.env.OPENAI_API_KEY;
      delete process.env.DREAMWALK_TOKEN;
    }
  });

  it.skipIf(process.platform !== 'linux' || !linuxProbe.available)(
    'real bwrap: allows read/write across multiple mounted roots',
    () => {
      const base = makeTempDir();
      const rootA = join(base, 'root-a');
      const rootB = join(base, 'root-b');
      mkdirSync(rootA);
      mkdirSync(rootB);
      writeFileSync(join(rootA, 'in-a.txt'), 'hello-a');

      const script = `
        const fs = require('node:fs');
        const a = fs.readFileSync(${JSON.stringify(join(rootA, 'in-a.txt'))}, 'utf8');
        fs.writeFileSync(${JSON.stringify(join(rootB, 'out-b.txt'))}, a + '+b');
        console.log('OK:' + a);
      `;
      const spec = buildSandboxSpawn({
        command: process.execPath,
        args: ['-e', script],
        mountedRoots: [rootA, rootB],
        sandboxMode: 'strict',
      });
      const res = runGuest(spec);
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout.trim()).toBe('OK:hello-a');
      expect(readFileSync(join(rootB, 'out-b.txt'), 'utf8')).toBe('hello-a+b');
    },
  );

  it.skipIf(process.platform !== 'linux' || !linuxProbe.available)(
    'real bwrap: blocks reading /etc/passwd, $HOME, and sibling directories outside mounted roots',
    () => {
      const base = makeTempDir();
      const root = join(base, 'ws');
      const sibling = join(base, 'secret-sibling');
      mkdirSync(root);
      mkdirSync(sibling);
      writeFileSync(join(sibling, 'secret.txt'), 'top-secret');

      const script = `
        const fs = require('node:fs');
        const checks = [
          ['/etc/passwd', () => fs.readFileSync('/etc/passwd', 'utf8')],
          ['home', () => fs.readdirSync(${JSON.stringify(homedir())})],
          ['sibling', () => fs.readFileSync(${JSON.stringify(join(sibling, 'secret.txt'))}, 'utf8')],
        ];
        const results = {};
        for (const [k, fn] of checks) {
          try { fn(); results[k] = 'LEAKED'; } catch (e) { results[k] = e.code || 'BLOCKED'; }
        }
        console.log(JSON.stringify(results));
      `;
      const spec = buildSandboxSpawn({
        command: process.execPath,
        args: ['-e', script],
        mountedRoots: [root],
        sandboxMode: 'strict',
      });
      const res = runGuest(spec);
      expect(res.status, res.stderr).toBe(0);
      const out = JSON.parse(res.stdout);
      expect(out['/etc/passwd']).not.toBe('LEAKED');
      expect(out.home).not.toBe('LEAKED');
      expect(out.sibling).not.toBe('LEAKED');
    },
  );

  it.skipIf(process.platform !== 'linux' || !linuxProbe.available)(
    'real bwrap: blocks outbound TCP connections (--unshare-net)',
    async () => {
      const server = createServer(sock => sock.end('REACHED'));
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as { port: number };
      servers.push(() => new Promise<void>(resolve => server.close(() => resolve())));

      const base = makeTempDir();
      const root = join(base, 'ws');
      mkdirSync(root);
      const script = `
        const net = require('node:net');
        const s = net.connect({ host: '127.0.0.1', port: ${port} });
        s.setTimeout(1500, () => { console.log('TIMEOUT'); s.destroy(); });
        s.on('data', () => { console.log('REACHED'); s.destroy(); });
        s.on('error', e => console.log('BLOCKED:' + e.code));
      `;
      const spec = buildSandboxSpawn({
        command: process.execPath,
        args: ['-e', script],
        mountedRoots: [root],
        sandboxMode: 'strict',
      });
      const res = runGuest(spec);
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout.trim()).toMatch(/^(BLOCKED:|TIMEOUT)/);
      expect(res.stdout).not.toContain('REACHED');
    },
  );

  it.skipIf(process.platform !== 'linux' || !linuxProbe.available)(
    'real bwrap: allows IPC communication over the bind-mounted Unix domain socket',
    async () => {
      const sockDir = makeTempDir('dw-sock-');
      const sockPath = join(sockDir, 'ipc.sock');
      const ipcServer = createServer(conn => {
        conn.on('data', buf => {
          conn.write(`PONG:${buf.toString('utf8').trim()}\n`);
        });
      });
      await new Promise<void>(resolve => ipcServer.listen(sockPath, resolve));
      servers.push(() => new Promise<void>(resolve => ipcServer.close(() => resolve())));

      const root = makeTempDir('dw-root-');
      const script = `
        const net = require('node:net');
        const c = net.connect(process.env.DW_IPC_SOCKET);
        c.on('connect', () => c.write('PING\\n'));
        c.on('data', d => { console.log(d.toString('utf8').trim()); c.end(); });
        c.on('error', e => { console.error(e.message); process.exit(1); });
      `;
      const spec = buildSandboxSpawn({
        command: process.execPath,
        args: ['-e', script],
        mountedRoots: [root],
        ipcSocketPath: sockPath,
        ipcToken: 'secret-ipc-tok',
        sandboxMode: 'strict',
      });
      const res = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(spec.command, spec.args, { cwd: spec.cwd, env: spec.env });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', d => {
          stdout += d.toString('utf8');
        });
        child.stderr.on('data', d => {
          stderr += d.toString('utf8');
        });
        child.on('error', reject);
        child.on('close', code => resolve({ status: code, stdout, stderr }));
      });
      expect(res.status, res.stderr).toBe(0);
      expect(res.stdout.trim()).toBe('PONG:PING');
    },
  );

  it.skipIf(process.platform !== 'linux' || !linuxProbe.available)(
    'real bwrap: readonly mode allows reads and blocks writes inside mounted roots (EROFS)',
    () => {
      const root = makeTempDir('dw-ro-');
      writeFileSync(join(root, 'existing.txt'), 'ro-data');
      const script = `
        const fs = require('node:fs');
        const readVal = fs.readFileSync(${JSON.stringify(join(root, 'existing.txt'))}, 'utf8');
        let writeErr = null;
        try { fs.writeFileSync(${JSON.stringify(join(root, 'new.txt'))}, 'nope'); } catch (e) { writeErr = e.code; }
        console.log(JSON.stringify({ readVal, writeErr }));
      `;
      const spec = buildSandboxSpawn({
        command: process.execPath,
        args: ['-e', script],
        mountedRoots: [root],
        sandboxMode: 'readonly',
      });
      const res = runGuest(spec);
      expect(res.status, res.stderr).toBe(0);
      const out = JSON.parse(res.stdout);
      expect(out.readVal).toBe('ro-data');
      expect(out.writeErr).toBe('EROFS');
      expect(existsSync(join(root, 'new.txt'))).toBe(false);
    },
  );

  it.skipIf(process.platform !== 'linux' || !linuxProbe.available)(
    'real bwrap: host secret env vars do not leak into sandboxed guest process.env',
    () => {
      process.env.AWS_SECRET_ACCESS_KEY = 'aws-leak-test';
      process.env.OPENAI_API_KEY = 'openai-leak-test';
      process.env.DREAMWALK_TOKEN = 'dw-leak-test';
      try {
        const root = makeTempDir('dw-env-');
        const spec = buildSandboxSpawn({
          command: process.execPath,
          args: ['-e', 'console.log(JSON.stringify(process.env))'],
          mountedRoots: [root],
          sandboxMode: 'strict',
        });
        const res = runGuest(spec);
        expect(res.status, res.stderr).toBe(0);
        const guestEnv = JSON.parse(res.stdout);
        expect(guestEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined();
        expect(guestEnv.OPENAI_API_KEY).toBeUndefined();
        expect(guestEnv.DREAMWALK_TOKEN).toBeUndefined();
      } finally {
        delete process.env.AWS_SECRET_ACCESS_KEY;
        delete process.env.OPENAI_API_KEY;
        delete process.env.DREAMWALK_TOKEN;
      }
    },
  );
});
