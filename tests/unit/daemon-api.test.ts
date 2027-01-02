import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { endianness, tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import { afterEach, describe, expect, it } from 'vitest';
import { authenticatedProxy } from '../../apps/native-host/src/proxy';
import { DaemonStore } from '../../scripts/proxy/daemon/store.mjs';
import { DreamwalkServerManager } from '../../scripts/proxy/server-manager.mjs';
import { createProxyServer } from '../../scripts/proxy/transports.mjs';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix = 'dw-daemon-api-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function startTestProxy({
  authToken,
  builtinTools = true,
  dbPath = ':memory:',
}: { authToken?: string; builtinTools?: boolean; dbPath?: string } = {}) {
  const store = new DaemonStore(dbPath);
  const manager = new DreamwalkServerManager({
    version: '2.0.0-test',
    builtinTools,
    metrics: false,
    store,
  });
  const proxy = createProxyServer({
    manager,
    host: '127.0.0.1',
    port: 0,
    authToken,
    dashboard: false,
  });
  const info = await proxy.start();
  const baseUrl = `http://${info.host}:${info.port}`;
  cleanups.push(async () => {
    await proxy.close();
    await manager.close();
  });
  return { baseUrl, manager, store, proxy };
}

describe('Daemon HTTP /v1/* API', () => {
  it('enforces Bearer token auth, host validation, and CORS on /v1/* routes', async () => {
    const token = 'test-secret-token-with-good-entropy-123456';
    const { baseUrl } = await startTestProxy({ authToken: token });

    const unauth = await fetch(`${baseUrl}/v1/health`);
    expect(unauth.status).toBe(401);

    const badOrigin = await fetch(`${baseUrl}/v1/health`, {
      headers: { Authorization: `Bearer ${token}`, Origin: 'https://evil.example' },
    });
    expect(badOrigin.status).toBe(403);

    const preflight = await fetch(`${baseUrl}/v1/sessions/conv-1/roots`, {
      method: 'OPTIONS',
      headers: { Origin: 'chrome-extension://abcdef', 'Access-Control-Request-Method': 'PUT' },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-methods')).toContain('PUT');

    const ok = await fetch(`${baseUrl}/v1/health`, {
      headers: { Authorization: `Bearer ${token}`, Origin: 'chrome-extension://abcdef' },
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({
      ok: true,
      version: '2.0.0-test',
      schemaVersion: 1,
      defaultMountedRoots: [],
      defaultSandboxMode: null,
    });
  });

  it('supports CRUD for sessions/roots, policies, ledger, and artifacts over /v1/*', async () => {
    const base = makeTempDir();
    const rootA = join(base, 'a');
    const rootB = join(base, 'b');
    mkdirSync(rootA);
    mkdirSync(rootB);
    const { baseUrl } = await startTestProxy();

    // Session defaults
    const emptySess = await fetch(`${baseUrl}/v1/sessions/conv-http`);
    expect(emptySess.status).toBe(200);
    expect(await emptySess.json()).toMatchObject({
      conversationId: 'conv-http',
      mountedRoots: [],
      defaultMountedRoots: [],
      effectiveRoots: [],
      tainted: false,
    });

    // PUT / POST / DELETE roots
    const putRoots = await fetch(`${baseUrl}/v1/sessions/conv-http/roots`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roots: [rootA] }),
    });
    expect(putRoots.status).toBe(200);
    expect((await putRoots.json()).mountedRoots).toEqual([rootA]);

    const addRoot = await fetch(`${baseUrl}/v1/sessions/conv-http/roots`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ root: rootB }),
    });
    expect(addRoot.status).toBe(200);
    expect((await addRoot.json()).mountedRoots).toEqual([rootA, rootB]);

    const delRoot = await fetch(`${baseUrl}/v1/sessions/conv-http/roots`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ root: rootA }),
    });
    expect(delRoot.status).toBe(200);
    expect((await delRoot.json()).mountedRoots).toEqual([rootB]);

    // Policies GET / PUT
    const putPolicy = await fetch(`${baseUrl}/v1/policies/global`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabledTools: ['dreamwalk.read'], sandboxMode: 'strict' }),
    });
    expect(putPolicy.status).toBe(200);
    expect(await putPolicy.json()).toMatchObject({
      scopeKey: 'global',
      enabledTools: ['dreamwalk.read'],
      sandboxMode: 'strict',
    });

    const getPolicy = await fetch(`${baseUrl}/v1/policies/global`);
    expect(getPolicy.status).toBe(200);
    expect((await getPolicy.json()).sandboxMode).toBe('strict');

    // Artifacts POST / GET range / DELETE
    const postArt = await fetch(`${baseUrl}/v1/artifacts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        conversationId: 'conv-http',
        fileName: 'log.txt',
        body: 'l1\nl2\nl3\nl4',
      }),
    });
    expect(postArt.status).toBe(201);
    const createdArt = await postArt.json();

    const getArt = await fetch(`${baseUrl}/v1/artifacts/${encodeURIComponent(createdArt.id)}?start=2&end=3`);
    expect(getArt.status).toBe(200);
    expect(await getArt.json()).toMatchObject({ id: createdArt.id, startLine: 2, endLine: 3, text: 'l2\nl3' });

    const delArts = await fetch(`${baseUrl}/v1/sessions/conv-http/artifacts`, { method: 'DELETE' });
    expect(delArts.status).toBe(200);

    const missingArt = await fetch(`${baseUrl}/v1/artifacts/${encodeURIComponent(createdArt.id)}`);
    expect(missingArt.status).toBe(404);

    // Ledger status & clear
    const statusRes = await fetch(`${baseUrl}/v1/ledger/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scopeUrl: 'https://chatgpt.com/c/1',
        calls: [{ callId: 'c1', toolName: 'dreamwalk.read', args: {} }],
      }),
    });
    expect(statusRes.status).toBe(200);
    expect((await statusRes.json()).statuses).toEqual([
      { callId: 'c1', status: 'none', mutatingRepeat: false, mutatingUnknown: false },
    ]);

    const clearRes = await fetch(`${baseUrl}/v1/ledger`, { method: 'DELETE' });
    expect(clearRes.status).toBe(200);
  });
});

describe('dreamwalk/daemon JSON-RPC parity & tools/call integration', () => {
  it('supports dreamwalk/daemon JSON-RPC ops matching /v1/* HTTP routes', async () => {
    const base = makeTempDir();
    const rootA = join(base, 'ws');
    mkdirSync(rootA);
    const { manager } = await startTestProxy();

    const rpc = async (op: string, extra: Record<string, unknown> = {}) => {
      const reply = await manager.handleRequest({
        jsonrpc: '2.0',
        id: 1,
        method: 'dreamwalk/daemon',
        params: { op, ...extra },
      });
      return reply;
    };

    expect((await rpc('health'))?.result).toMatchObject({ ok: true, schemaVersion: 1 });
    expect((await rpc('session.setRoots', { conversationId: 'c-rpc', roots: [rootA] }))?.result?.mountedRoots).toEqual([
      rootA,
    ]);
    expect((await rpc('session.get', { conversationId: 'c-rpc' }))?.result?.mountedRoots).toEqual([rootA]);
    expect((await rpc('policy.set', { scopeKey: 's1', patch: { sandboxMode: 'readonly' } }))?.result?.sandboxMode).toBe(
      'readonly',
    );
    expect((await rpc('policy.get', { scopeKey: 's1' }))?.result?.sandboxMode).toBe('readonly');

    const art = (await rpc('artifact.put', { conversationId: 'c-rpc', fileName: 'out.txt', body: 'a\nb\nc' }))?.result;
    expect((await rpc('artifact.getRange', { id: art.id, startLine: 2, endLine: 2 }))?.result?.text).toBe('b');
    expect((await rpc('artifact.clear', { conversationId: 'c-rpc' }))?.result).toEqual({ ok: true });
    expect((await rpc('artifact.getRange', { id: art.id }))?.result).toBeNull();

    expect((await rpc('ledger.clear'))?.result).toEqual({ ok: true });
    expect((await rpc('unknown.op'))?.error?.code).toBe(-32601);
  });

  it('enforces multi-root confinement on builtin read, edit, search, and sh cwd', async () => {
    const base = makeTempDir();
    const root = join(base, 'allowed');
    const outside = join(base, 'outside');
    mkdirSync(root);
    mkdirSync(outside);
    const allowedFile = join(root, 'inside.txt');
    const outsideFile = join(outside, 'secret.txt');
    writeFileSync(allowedFile, 'hello inside\n');
    writeFileSync(outsideFile, 'top secret\n');
    symlinkSync(outsideFile, join(root, 'escape-link'));

    const { manager, store } = await startTestProxy();
    const convScope = 'conv-confined-tools';
    store.setMountedRoots(convScope, [root]);

    const callTool = (name: string, args: Record<string, unknown>) =>
      manager.handleRequest({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args, _meta: { 'dreamwalk/conversationScope': convScope } },
      });

    // Allowed inside root
    const okRead = await callTool('dreamwalk.read', { path: allowedFile });
    expect(okRead?.result?.isError).toBeFalsy();
    expect(okRead?.result?.content?.[0]?.text).toContain('hello inside');

    // Denied outside root: read, symlink read, edit write, search, sh cwd
    const deniedRead = await callTool('dreamwalk.read', { path: outsideFile });
    expect(deniedRead?.result?.isError).toBe(true);
    expect(deniedRead?.result?.structuredContent?.errorClass).toBe('root_denied');

    const deniedLink = await callTool('dreamwalk.read', { path: join(root, 'escape-link') });
    expect(deniedLink?.result?.isError).toBe(true);
    expect(deniedLink?.result?.structuredContent?.errorClass).toBe('root_denied');

    const deniedEdit = await callTool('dreamwalk.edit', {
      mode: 'write',
      path: join(outside, 'pwned.txt'),
      content: 'nope',
    });
    expect(deniedEdit?.result?.isError).toBe(true);
    expect(deniedEdit?.result?.structuredContent?.errorClass).toBe('root_denied');

    const deniedSearch = await callTool('dreamwalk.search', { query: 'secret', path: outside });
    expect(deniedSearch?.result?.isError).toBe(true);
    expect(deniedSearch?.result?.structuredContent?.errorClass).toBe('root_denied');

    const deniedSh = await callTool('dreamwalk.sh', { command: 'pwd', cwd: outside });
    expect(deniedSh?.result?.isError).toBe(true);
    expect(deniedSh?.result?.structuredContent?.errorClass).toBe('root_denied');

    // Allowed sh cwd inside root
    const okSh = await callTool('dreamwalk.sh', { command: 'pwd', cwd: root });
    expect(okSh?.result?.isError).toBeFalsy();
    expect(okSh?.result?.content?.[0]?.text).toContain(root);

    // Allowed missing-leaf write inside root
    const newInside = join(root, 'nested', 'ok.txt');
    const okWrite = await callTool('dreamwalk.edit', { mode: 'write', path: newInside, content: 'good' });
    expect(okWrite?.result?.isError).toBeFalsy();
  });

  it('gates duplicate tools/call executions via durable SQLite ledger and returns typed JSON-RPC errors', async () => {
    const base = makeTempDir();
    const dbPath = join(base, 'ledger.db');
    const target = join(base, 'counter.txt');
    const { manager } = await startTestProxy({ dbPath });

    const callWrite = (idempotencyKey: string, mode = 'automatic', confirmUnknown = false) =>
      manager.handleRequest({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'dreamwalk.edit',
          arguments: { mode: 'write', path: target, content: 'once' },
          _meta: {
            'dreamwalk/scopeUrl': 'https://chatgpt.com/c/ledger-api',
            'dreamwalk/idempotencyKey': idempotencyKey,
            'dreamwalk/executionMode': mode,
            'dreamwalk/confirmUnknown': confirmUnknown,
            'dreamwalk/providerKey': 'streamable-http:http://127.0.0.1:3006/mcp',
          },
        },
      });

    // First automatic call succeeds
    const r1 = await callWrite('call-1');
    expect(r1?.result?.isError).toBeFalsy();

    // Replay with same idempotencyKey -> duplicate_completed (-32010)
    const r2 = await callWrite('call-1');
    expect(r2?.error?.code).toBe(-32010);
    expect(r2?.error?.data?.code).toBe('duplicate_completed');

    // Different idempotencyKey, identical mutating write -> duplicate_repeat (-32012)
    const r3 = await callWrite('call-2');
    expect(r3?.error?.code).toBe(-32012);
    expect(r3?.error?.data?.code).toBe('duplicate_repeat');

    // Manual override succeeds
    const r4 = await callWrite('call-2', 'manual');
    expect(r4?.result?.isError).toBeFalsy();

    // Check status via dreamwalk/daemon
    const statusReply = await manager.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'dreamwalk/daemon',
      params: {
        op: 'ledger.status',
        scopeUrl: 'https://chatgpt.com/c/ledger-api',
        defaultProviderKey: 'streamable-http:http://127.0.0.1:3006/mcp',
        calls: [
          {
            callId: 'call-1',
            toolName: 'dreamwalk.edit',
            args: { mode: 'write', path: target, content: 'once' },
            mutating: true,
          },
        ],
      },
    });
    expect(statusReply?.result?.statuses?.[0]).toMatchObject({
      callId: 'call-1',
      status: 'succeeded',
      mutatingRepeat: true,
    });
  });

  it('enforces mounted-root confinement when tools/call supplies only dreamwalk/scopeUrl (bridge/native path)', async () => {
    const base = makeTempDir();
    const root = join(base, 'allowed');
    const outside = join(base, 'outside');
    mkdirSync(root);
    mkdirSync(outside);
    const allowedFile = join(root, 'ok.txt');
    const outsideFile = join(outside, 'secret.txt');
    writeFileSync(allowedFile, 'allowed');
    writeFileSync(outsideFile, 'denied');

    const { manager, store } = await startTestProxy();
    store.setMountedRoots('https://chatgpt.com/c/scope-only?ref=1#frag', [root]);

    // Only dreamwalk/scopeUrl provided (no dreamwalk/conversationScope) with different query/hash
    const denied = await manager.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'dreamwalk.read',
        arguments: { path: outsideFile },
        _meta: { 'dreamwalk/scopeUrl': 'https://chatgpt.com/c/scope-only?ref=2#other' },
      },
    });
    expect(denied?.result?.isError).toBe(true);
    expect(denied?.result?.structuredContent?.errorClass).toBe('root_denied');

    // Also enforced when conversationScope is a hashed key that doesn't match the URL root session
    const deniedWithMismatchedHash = await manager.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'dreamwalk.read',
        arguments: { path: outsideFile },
        _meta: {
          'dreamwalk/conversationScope': 'a'.repeat(64),
          'dreamwalk/scopeUrl': 'https://chatgpt.com/c/scope-only?ref=3',
        },
      },
    });
    expect(deniedWithMismatchedHash?.result?.isError).toBe(true);
    expect(deniedWithMismatchedHash?.result?.structuredContent?.errorClass).toBe('root_denied');

    const ok = await manager.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'dreamwalk.read',
        arguments: { path: allowedFile },
        _meta: { 'dreamwalk/scopeUrl': 'https://chatgpt.com/c/scope-only?ref=4' },
      },
    });
    expect(ok?.result?.isError).toBeFalsy();
    expect(ok?.result?.content?.[0]?.text).toContain('allowed');
  });

  it('treats dreamwalk.job action=read as read-only (not duplicate_repeat) while keeping action=cancel mutating', async () => {
    const { manager, store } = await startTestProxy();
    const meta = (key: string) => ({
      'dreamwalk/scopeUrl': 'https://chatgpt.com/c/job-poll',
      'dreamwalk/idempotencyKey': key,
      'dreamwalk/executionMode': 'automatic',
      'dreamwalk/providerKey': 'streamable-http:http://127.0.0.1:3006/mcp',
      'dreamwalk/mutating': true, // Even if client conservatively flags mutating
      'dreamwalk/conversationScope': 'job-conv',
    });

    const p1 = await manager.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'dreamwalk.job',
        arguments: { action: 'read', job_id: 'nonexistent-job-123', cursor: 0, wait_ms: 0 },
        _meta: meta('poll-1'),
      },
    });
    expect(p1?.error).toBeUndefined();

    // Second poll with different idempotencyKey must NOT be blocked as duplicate_repeat (-32012)
    const p2 = await manager.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'dreamwalk.job',
        arguments: { action: 'read', job_id: 'nonexistent-job-123', cursor: 0, wait_ms: 0 },
        _meta: meta('poll-2'),
      },
    });
    expect(p2?.error).toBeUndefined();

    // Verify cancel remains mutating and triggers duplicate_repeat
    const c1 = await manager.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'dreamwalk.job',
        arguments: { action: 'cancel', job_id: 'nonexistent-job-123' },
        _meta: meta('cancel-1'),
      },
    });
    expect(c1?.error).toBeUndefined();
    const c2 = await manager.handleRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'dreamwalk.job',
        arguments: { action: 'cancel', job_id: 'nonexistent-job-123' },
        _meta: meta('cancel-2'),
      },
    });
    // Note: cancel-1 settled as tool_error (job not found); seed a succeeded cancel to prove semantic repeat applies.
    const cancelKeys = store.computeExecutionKeys({
      scopeUrl: 'https://chatgpt.com/c/job-poll',
      callId: 'cancel-seed',
      toolName: 'dreamwalk.job',
      args: { action: 'cancel', job_id: 'seed-job' },
      providerKey: 'streamable-http:http://127.0.0.1:3006/mcp',
    });
    const seeded = store.claimExecution({ ...cancelKeys, mutating: true, mode: 'automatic' });
    expect(seeded.allowed).toBe(true);
    if (seeded.allowed) store.markSettled(seeded.record.recordId, 'succeeded');
    const c3 = await manager.handleRequest({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'dreamwalk.job',
        arguments: { action: 'cancel', job_id: 'seed-job' },
        _meta: meta('cancel-3'),
      },
    });
    expect(c3?.error?.code).toBe(-32012);
    expect(c2?.error).toBeUndefined();
  });

  it('forwards dreamwalk/daemon JSON-RPC ops end-to-end through native-host stdio framing and authenticatedProxy', async () => {
    const base = makeTempDir();
    const root = join(base, 'native-ws');
    mkdirSync(root);
    const { manager } = await startTestProxy();

    // 1. authenticatedProxy forwarding
    const token = 'z9y8x7w6v5u4t3s2r1q0p9o8n7m6l5k4j3h2';
    const proxyServer = authenticatedProxy(token, msg => manager.handleRequest(msg));
    await new Promise<void>(resolve => proxyServer.listen(0, '127.0.0.1', resolve));
    const addr = proxyServer.address() as { port: number };
    cleanups.push(() => new Promise<void>(resolve => proxyServer.close(() => resolve())));

    const httpRes = await fetch(`http://127.0.0.1:${addr.port}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'dreamwalk/daemon', params: { op: 'health' } }),
    });
    expect(httpRes.status).toBe(200);
    expect((await httpRes.json()).result).toMatchObject({ ok: true, schemaVersion: 1 });

    // 2. native-host stdio 4-byte length-prefixed framing forwarding
    const bundle = await build({
      entryPoints: ['apps/native-host/src/index.ts'],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      write: false,
    });
    const stdin = new EventEmitter();
    const stdout = Object.assign(new EventEmitter(), {
      write(chunk: Buffer) {
        stdout.emit('data', chunk);
        return true;
      },
    });
    const replies: Array<Record<string, any>> = [];
    let outBuf = Buffer.alloc(0);
    const child = Object.assign(new EventEmitter(), {
      stdin: Object.assign(new EventEmitter(), {
        write: (line: string) => {
          void manager.handleRequest(JSON.parse(line)).then(reply => {
            if (reply) child.stdout.emit('data', Buffer.from(JSON.stringify(reply) + '\n'));
          });
        },
      }),
      stdout: new EventEmitter(),
    });
    stdout.on('data', (chunk: Buffer) => {
      outBuf = Buffer.concat([outBuf, chunk]);
      while (outBuf.length >= 4) {
        const len = endianness() === 'LE' ? outBuf.readUInt32LE(0) : outBuf.readUInt32BE(0);
        if (outBuf.length < 4 + len) break;
        replies.push(JSON.parse(outBuf.subarray(4, 4 + len).toString('utf8')));
        outBuf = outBuf.subarray(4 + len);
      }
    });
    const requireNode = createRequire(import.meta.url);
    runInNewContext(bundle.outputFiles[0].text, {
      Buffer,
      setTimeout,
      clearTimeout,
      require(name: string) {
        if (name === 'node:fs') return { readFileSync: () => JSON.stringify({ command: 'stub', args: [] }) };
        if (name === 'node:child_process') return { spawn: () => child };
        return requireNode(name);
      },
      process: Object.assign(new EventEmitter(), {
        stdin,
        stdout,
        argv: ['node', 'native-host'],
        env: {},
        platform: process.platform,
        cwd: () => process.cwd(),
        exit: () => {},
      }),
      console,
    });

    const sendFrame = (msg: Record<string, unknown>) => {
      const body = Buffer.from(JSON.stringify(msg));
      const header = Buffer.alloc(4);
      if (endianness() === 'LE') header.writeUInt32LE(body.length);
      else header.writeUInt32BE(body.length);
      stdin.emit('data', Buffer.concat([header, body]));
    };

    sendFrame({ jsonrpc: '2.0', id: 'h1', method: 'dreamwalk/daemon', params: { op: 'health' } });
    sendFrame({
      jsonrpc: '2.0',
      id: 'r1',
      method: 'dreamwalk/daemon',
      params: { op: 'session.setRoots', conversationId: 'native-conv', roots: [root] },
    });
    sendFrame({
      jsonrpc: '2.0',
      id: 'l1',
      method: 'dreamwalk/daemon',
      params: {
        op: 'ledger.status',
        scopeUrl: 'https://chatgpt.com/c/native',
        calls: [{ callId: 'c1', toolName: 'dreamwalk.read', args: {} }],
      },
    });

    await new Promise(resolve => setTimeout(resolve, 100));
    const byId = new Map(replies.map(r => [r.id, r]));
    expect(byId.get('h1')?.result).toMatchObject({ ok: true, schemaVersion: 1 });
    expect(byId.get('r1')?.result?.mountedRoots).toEqual([root]);
    expect(byId.get('l1')?.result?.statuses).toEqual([
      { callId: 'c1', status: 'none', mutatingRepeat: false, mutatingUnknown: false },
    ]);
  });
});
