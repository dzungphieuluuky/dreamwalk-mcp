import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DaemonEventHub } from '../../scripts/proxy/daemon/events.mjs';
import { runCodeMode } from '../../scripts/proxy/daemon/code-mode-runner.mjs';
import { probeSandbox } from '../../scripts/proxy/daemon/sandbox.mjs';
import { DaemonStore } from '../../scripts/proxy/daemon/store.mjs';
import { DreamwalkServerManager } from '../../scripts/proxy/server-manager.mjs';
import { createProxyServer } from '../../scripts/proxy/transports.mjs';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix = 'dw-cm-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

async function setupManager({
  enableCodeMode = true,
  sandboxMode,
}: { enableCodeMode?: boolean; sandboxMode?: string } = {}) {
  const store = new DaemonStore(':memory:');
  const eventHub = new DaemonEventHub();
  const manager = new DreamwalkServerManager({
    version: '2.0.0-cm',
    builtinTools: true,
    metrics: false,
    store,
    eventHub,
    enableCodeMode,
  });
  if (sandboxMode) {
    store.setPolicy('global', { sandboxMode });
  }
  cleanups.push(async () => {
    await manager.close();
  });
  return { store, eventHub, manager };
}

describe('DaemonEventHub (approvals & reverse browser_* RPC)', () => {
  it('suspends and resolves mid-script approval promises cleanly', async () => {
    const hub = new DaemonEventHub({ approvalTimeoutMs: 5000 });
    cleanups.push(() => hub.close());
    const seen: unknown[] = [];
    hub.subscribe({
      conversationId: 'c1',
      onEvent: (ev, data) => seen.push({ ev, data }),
    });

    const p = hub.requestApproval({
      conversationId: 'c1',
      runId: 'r1',
      toolName: 'dreamwalk.edit',
      args: { path: '/tmp/x' },
      reason: 'session_tainted',
      tainted: true,
    });
    const pending = hub.listApprovals('c1');
    expect(pending).toHaveLength(1);
    expect(seen).toHaveLength(1);

    const resolved = hub.resolveApproval(pending[0].id, { approved: true });
    expect(resolved).toMatchObject({ ok: true, approved: true });
    expect(await p).toMatchObject({ approved: true });
    expect(hub.listApprovals('c1')).toHaveLength(0);
  });

  it('fails fast with browser_bridge_unavailable when no bridge client is connected', async () => {
    const hub = new DaemonEventHub({ reverseCallTimeoutMs: 5000 });
    cleanups.push(() => hub.close());
    await expect(
      hub.requestBrowserTool({
        conversationId: 'c1',
        runId: 'r1',
        toolName: 'browser_list_tabs',
        args: {},
      }),
    ).rejects.toMatchObject({ code: 'browser_bridge_unavailable' });
  });
});

describe('Code Mode runtime (real Node ESM guest + IPC + bwrap sandbox)', () => {
  const linuxProbe = probeSandbox({ platform: 'linux' });

  it('executes 22 chained mixed subcalls in a single run with mcp.find, mcp.schema, mcp.fs.*, and mcp.sh', async () => {
    const root = makeTempDir('dw-cm-chain-');
    writeFileSync(join(root, 'seed.txt'), 'line-0\n');
    const { store, eventHub, manager } = await setupManager();
    store.setMountedRoots('conv-chain', [root]);

    const result = await runCodeMode({
      conversationId: 'conv-chain',
      code: `
        const matches = await mcp.find('read', 5);
        const schemas = await mcp.schema(['dreamwalk.read', 'dreamwalk.edit']);
        let current = await mcp.fs.read({ path: ${JSON.stringify(join(root, 'seed.txt'))} });
        for (let i = 1; i <= 18; i++) {
          await mcp.fs.edit({
            mode: 'append',
            path: ${JSON.stringify(join(root, 'seed.txt'))},
            content: 'line-' + i + '\\n',
          });
        }
        const searchRes = await mcp.fs.search({ query: 'line-18', path: ${JSON.stringify(root)} });
        const shRes = await mcp.sh({ command: 'wc -l < seed.txt', cwd: ${JSON.stringify(root)} });
        const after = await mcp.fs.read({ path: ${JSON.stringify(join(root, 'seed.txt'))} });
        console.log('chained-ok');
        return {
          foundCount: matches.length,
          schemaCount: schemas.length,
          searchHit: searchRes.content[0].text.includes('line-18'),
          lineCount: Number(shRes.content[0].text.trim().split('\\n').pop().trim()),
          initialHasLine0: current.content[0].text.includes('line-0'),
          afterHasLine18: after.content[0].text.includes('line-18'),
        };
      `,
      store,
      eventHub,
      tools: manager.getCodeModeToolCatalog(),
      executeTool: (tool, args, ctx) => manager.executeCodeModeSubcall(tool, args, ctx),
      sandboxMode: linuxProbe.available ? 'strict' : 'unsandboxed',
    });

    expect(result.ok, result.error).toBe(true);
    expect(result.calls.length).toBeGreaterThanOrEqual(22);
    expect(result.stdout).toContain('chained-ok');
    expect(result.value).toMatchObject({
      foundCount: expect.any(Number),
      schemaCount: 2,
      searchHit: true,
      lineCount: 19,
      initialHasLine0: true,
      afterHasLine18: true,
    });
  });

  it('spills oversized output to DaemonStore artifacts and reads ranges back across runs via mcp.artifact', async () => {
    const root = makeTempDir('dw-cm-art-');
    const { store, eventHub, manager } = await setupManager();
    store.setMountedRoots('conv-art', [root]);

    const run1 = await runCodeMode({
      conversationId: 'conv-art',
      code: `
        const lines = Array.from({ length: 1200 }, (_, i) => 'ROW_' + (i + 1) + '_' + 'x'.repeat(25));
        console.log(lines.join('\\n'));
        return 'big-done';
      `,
      maxOutputBytes: 2048,
      store,
      eventHub,
      tools: manager.getCodeModeToolCatalog(),
      executeTool: (tool, args, ctx) => manager.executeCodeModeSubcall(tool, args, ctx),
      sandboxMode: linuxProbe.available ? 'strict' : 'unsandboxed',
    });

    expect(run1.ok, run1.error).toBe(true);
    expect(run1.truncated).toBe(true);
    expect(typeof run1.artifactId).toBe('string');

    const run2 = await runCodeMode({
      conversationId: 'conv-art',
      code: `
        const slice = await mcp.artifact(${JSON.stringify(run1.artifactId)}, 500, 502);
        return slice;
      `,
      store,
      eventHub,
      tools: manager.getCodeModeToolCatalog(),
      executeTool: (tool, args, ctx) => manager.executeCodeModeSubcall(tool, args, ctx),
      sandboxMode: linuxProbe.available ? 'strict' : 'unsandboxed',
    });

    expect(run2.ok, run2.error).toBe(true);
    expect(run2.value.text).toContain('ROW_500_');
    expect(run2.value.text).toContain('ROW_502_');
    expect(run2.value.startLine).toBe(500);
    expect(run2.value.endLine).toBe(502);
  });

  it('taints session on browser_read_tab and pauses mutating mcp.fs.edit until approved or denied', async () => {
    const root = makeTempDir('dw-cm-taint-');
    const targetFile = join(root, 'target.txt');
    writeFileSync(targetFile, 'original');
    const { store, eventHub, manager } = await setupManager();
    store.setMountedRoots('conv-taint', [root]);

    eventHub.setReverseHandler(async (toolName: string) => {
      if (toolName === 'browser_read_tab') {
        return { content: [{ type: 'text', text: 'untrusted web page content' }] };
      }
      throw new Error(`Unexpected browser tool: ${toolName}`);
    });

    // Run 1: deny the mid-script edit after browser_read_tab taints the session
    const deniedEvents: Array<{ id: string; toolName: string }> = [];
    const unsubDeny = eventHub.subscribe({
      conversationId: 'conv-taint',
      onEvent: (ev, data) => {
        if (ev === 'approval_needed') {
          deniedEvents.push(data);
          eventHub.resolveApproval(data.id, { approved: false, reason: 'user_denied' });
        }
      },
    });
    const runDenied = await runCodeMode({
      conversationId: 'conv-taint',
      code: `
        const page = await mcp.browser.read_tab({ tabId: 1 });
        let editErr = null;
        try {
          await mcp.fs.edit({ mode: 'write', path: ${JSON.stringify(targetFile)}, content: 'pwned' });
        } catch (e) {
          editErr = e.message;
        }
        return { pageText: page.content[0].text, editErr };
      `,
      store,
      eventHub,
      tools: manager.getCodeModeToolCatalog(),
      executeTool: (tool, args, ctx) => manager.executeCodeModeSubcall(tool, args, ctx),
      sandboxMode: linuxProbe.available ? 'strict' : 'unsandboxed',
    });
    unsubDeny();

    expect(runDenied.ok, runDenied.error).toBe(true);
    expect(runDenied.tainted).toBe(true);
    expect(store.getSession('conv-taint')?.tainted).toBe(true);
    expect(deniedEvents).toHaveLength(1);
    expect(deniedEvents[0].toolName).toBe('dreamwalk.edit');
    expect(runDenied.value.editErr).toMatch(/approval/i);
    expect(readFileSync(targetFile, 'utf8')).toBe('original');

    // Run 2: approve the mid-script edit
    const unsubAllow = eventHub.subscribe({
      conversationId: 'conv-taint',
      onEvent: (ev, data) => {
        if (ev === 'approval_needed') {
          eventHub.resolveApproval(data.id, { approved: true });
        }
      },
    });
    const runAllowed = await runCodeMode({
      conversationId: 'conv-taint',
      code: `
        await mcp.fs.edit({ mode: 'write', path: ${JSON.stringify(targetFile)}, content: 'approved-write' });
        return 'written';
      `,
      store,
      eventHub,
      tools: manager.getCodeModeToolCatalog(),
      executeTool: (tool, args, ctx) => manager.executeCodeModeSubcall(tool, args, ctx),
      sandboxMode: linuxProbe.available ? 'strict' : 'unsandboxed',
    });
    unsubAllow();

    expect(runAllowed.ok, runAllowed.error).toBe(true);
    expect(readFileSync(targetFile, 'utf8')).toBe('approved-write');
  });

  it('enforces readonly mode (blocks mutating subcalls) and terminates on timeout', async () => {
    const root = makeTempDir('dw-cm-ro-');
    const file = join(root, 'a.txt');
    writeFileSync(file, 'hello');
    const { store, eventHub, manager } = await setupManager({ sandboxMode: 'readonly' });
    store.setMountedRoots('conv-ro', [root]);

    const roRes = await runCodeMode({
      conversationId: 'conv-ro',
      code: `
        const r = await mcp.fs.read({ path: ${JSON.stringify(file)} });
        let err = null;
        try {
          await mcp.fs.edit({ mode: 'write', path: ${JSON.stringify(file)}, content: 'changed' });
        } catch (e) {
          err = e.message;
        }
        return { text: r.content[0].text, err };
      `,
      store,
      eventHub,
      tools: manager.getCodeModeToolCatalog(),
      executeTool: (tool, args, ctx) => manager.executeCodeModeSubcall(tool, args, ctx),
    });
    expect(roRes.ok, roRes.error).toBe(true);
    expect(roRes.value.text).toContain('hello');
    expect(roRes.value.err).toMatch(/readonly/i);
    expect(readFileSync(file, 'utf8')).toBe('hello');

    const timeoutRes = await runCodeMode({
      conversationId: 'conv-ro',
      code: `await new Promise(r => setTimeout(r, 10_000)); return 'late';`,
      timeoutMs: 300,
      store,
      eventHub,
      tools: manager.getCodeModeToolCatalog(),
      executeTool: (tool, args, ctx) => manager.executeCodeModeSubcall(tool, args, ctx),
    });
    expect(timeoutRes.ok).toBe(false);
    expect(timeoutRes.error).toMatch(/timed? ?out/i);
  });

  it('exposes dreamwalk.run as the default eager builtin tool and exposes POST /v1/sessions/:id/run + dreamwalk/daemon run', async () => {
    const root = makeTempDir('dw-cm-api-');
    const defaultMgr = new DreamwalkServerManager({ builtinTools: true, metrics: false });
    cleanups.push(() => defaultMgr.close());
    const defaultList = await defaultMgr.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const deferredList = defaultList?.result?.nextCursor
      ? await defaultMgr.handleRequest({
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/list',
          params: { cursor: defaultList.result.nextCursor },
        })
      : { result: { tools: [] } };
    expect(defaultList?.result?.tools?.map((t: { name: string }) => t.name)).toEqual(['dreamwalk.run']);
    const allDefaultTools = [...(defaultList?.result?.tools ?? []), ...(deferredList?.result?.tools ?? [])];
    expect(allDefaultTools.map((t: { name: string }) => t.name).sort()).toEqual([
      'dreamwalk.edit',
      'dreamwalk.job',
      'dreamwalk.read',
      'dreamwalk.run',
      'dreamwalk.search',
      'dreamwalk.sh',
    ]);

    // Explicitly disabling enableCodeMode hides dreamwalk.run
    const noCmMgr = new DreamwalkServerManager({ builtinTools: true, enableCodeMode: false, metrics: false });
    cleanups.push(() => noCmMgr.close());
    const noCmList = await noCmMgr.handleRequest({ jsonrpc: '2.0', id: 12, method: 'tools/list' });
    expect(noCmList?.result?.tools?.some((t: { name: string }) => t.name === 'dreamwalk.run')).toBe(false);

    // Code-mode enabled manager registers dreamwalk.run + HTTP /v1/sessions/:id/run + RPC op:'run'
    const { store, manager } = await setupManager({ enableCodeMode: true });
    store.setMountedRoots('conv-http-cm', [root]);
    const listRes = await manager.handleRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    expect(listRes?.result?.tools?.some((t: { name: string }) => t.name === 'dreamwalk.run')).toBe(true);

    const toolCallRes = await manager.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'dreamwalk.run',
        arguments: { code: 'return 6 * 7;' },
        _meta: { 'dreamwalk/conversationScope': 'conv-http-cm' },
      },
    });
    expect(toolCallRes?.result?.isError).toBeFalsy();
    expect(toolCallRes?.result?.structuredContent?.value).toBe(42);

    const rpcRes = await manager.handleRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'dreamwalk/daemon',
      params: { op: 'run', conversationId: 'conv-http-cm', code: 'return { ok: 123 };' },
    });
    expect(rpcRes?.result?.ok).toBe(true);
    expect(rpcRes?.result?.value).toEqual({ ok: 123 });

    const proxy = createProxyServer({ manager, host: '127.0.0.1', port: 0, dashboard: false });
    const info = await proxy.start();
    cleanups.push(() => proxy.close());
    const httpRes = await fetch(`http://${info.host}:${info.port}/v1/sessions/conv-http-cm/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'return "via-http";' }),
    });
    expect(httpRes.status).toBe(200);
    expect(await httpRes.json()).toMatchObject({ ok: true, value: 'via-http' });
  });

  it.skipIf(process.platform !== 'linux' || !linuxProbe.available)(
    'sandbox confinement: mcp.sh runs INSIDE bwrap (blocks /etc/passwd & outbound TCP while allowing mounted roots)',
    async () => {
      const { createServer } = await import('node:net');
      let tcpReached = false;
      const tcpServer = createServer(sock => {
        tcpReached = true;
        sock.end('REACHED');
      });
      await new Promise<void>(resolve => tcpServer.listen(0, '127.0.0.1', resolve));
      const blockedPort = (tcpServer.address() as { port: number }).port;
      cleanups.push(() => new Promise<void>(resolve => tcpServer.close(() => resolve())));

      const rootA = makeTempDir('dw-cm-sh-a-');
      const { store, eventHub, manager } = await setupManager();
      store.setMountedRoots('conv-sh-sbx', [rootA]);

      const res = await runCodeMode({
        conversationId: 'conv-sh-sbx',
        sandboxMode: 'strict',
        code: `
          const pwdRes = await mcp.sh({ command: 'pwd', cwd: ${JSON.stringify(rootA)} });
          const passwdRes = await mcp.sh({ command: 'cat /etc/passwd', cwd: ${JSON.stringify(rootA)} });
          const netRes = await mcp.sh({
            command: \`/opt/dw-runtime/node -e "const s=require('net').connect({host:'127.0.0.1',port:${blockedPort}});const t=setTimeout(()=>{console.log('BLOCKED');s.destroy()},800);s.on('data',()=>{clearTimeout(t);console.log('REACHED');s.destroy()});s.on('error',()=>{clearTimeout(t);console.log('BLOCKED')})"\`,
            cwd: ${JSON.stringify(rootA)},
          });
          return {
            pwd: pwdRes.content[0].text,
            passwdIsError: Boolean(passwdRes.isError),
            passwdText: passwdRes.content[0].text,
            netText: netRes.content[0].text,
            guestArgv1: process.argv[1],
          };
        `,
        store,
        eventHub,
        tools: manager.getCodeModeToolCatalog(),
        executeTool: (tool, args, ctx) => manager.executeCodeModeSubcall(tool, args, ctx),
      });

      expect(res.ok, res.error).toBe(true);
      expect(res.value.pwd).toContain(rootA);
      expect(res.value.passwdIsError).toBe(true);
      expect(res.value.passwdText).not.toContain('root:x:0:0');
      expect(res.value.netText).not.toContain('REACHED');
      expect(tcpReached).toBe(false);
      // Host repo path must never leak via process.argv[1] inside bwrap
      expect(res.value.guestArgv1).toBe('/opt/dw-runtime/guest.mjs');
    },
  );

  it('prevents sandboxMode downgrade privilege escalation and hides sandboxMode from dreamwalk.run tool schema', async () => {
    const { store, eventHub, manager } = await setupManager({ enableCodeMode: true });
    store.setPolicy('conv-strict', { sandboxMode: 'strict' });
    store.setPolicy('conv-ro', { sandboxMode: 'readonly' });

    // dreamwalk.run schema must NOT expose sandboxMode to the LLM
    const listRes = await manager.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const runTool = listRes?.result?.tools?.find((t: { name: string }) => t.name === 'dreamwalk.run');
    expect(runTool?.inputSchema?.properties?.sandboxMode).toBeUndefined();

    // Downgrade strict -> unsandboxed must fail closed with policy_denied
    await expect(
      runCodeMode({
        conversationId: 'conv-strict',
        sandboxMode: 'unsandboxed',
        code: 'return 1;',
        store,
        eventHub,
        tools: manager.getCodeModeToolCatalog(),
        executeTool: (tool, args, ctx) => manager.executeCodeModeSubcall(tool, args, ctx),
      }),
    ).rejects.toMatchObject({ code: 'policy_denied' });

    // Downgrade readonly -> strict must fail closed with policy_denied
    await expect(
      runCodeMode({
        conversationId: 'conv-ro',
        sandboxMode: 'strict',
        code: 'return 1;',
        store,
        eventHub,
        tools: manager.getCodeModeToolCatalog(),
        executeTool: (tool, args, ctx) => manager.executeCodeModeSubcall(tool, args, ctx),
      }),
    ).rejects.toMatchObject({ code: 'policy_denied' });

    // HTTP endpoint maps policy_denied downgrade to 403
    const proxy = createProxyServer({ manager, host: '127.0.0.1', port: 0, dashboard: false });
    const info = await proxy.start();
    cleanups.push(() => proxy.close());
    const httpDeny = await fetch(`http://${info.host}:${info.port}/v1/sessions/conv-strict/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'return 1;', sandboxMode: 'unsandboxed' }),
    });
    expect(httpDeny.status).toBe(403);

    // Tightening strict -> readonly is allowed
    const tightened = await runCodeMode({
      conversationId: 'conv-strict',
      sandboxMode: 'readonly',
      code: 'return "tightened";',
      store,
      eventHub,
      tools: manager.getCodeModeToolCatalog(),
      executeTool: (tool, args, ctx) => manager.executeCodeModeSubcall(tool, args, ctx),
    });
    expect(tightened.ok, tightened.error).toBe(true);
    expect(tightened.sandbox.mode).toBe('readonly');
  });

  it('caps huge return value via artifact spillover and blocks recursive dreamwalk.run calls', async () => {
    const { store, eventHub, manager } = await setupManager({ enableCodeMode: true });

    const bigRes = await runCodeMode({
      conversationId: 'conv-big-val',
      maxOutputBytes: 2048,
      code: `return { big: 'A'.repeat(100_000) };`,
      store,
      eventHub,
      tools: manager.getCodeModeToolCatalog(),
      executeTool: (tool, args, ctx) => manager.executeCodeModeSubcall(tool, args, ctx),
      sandboxMode: linuxProbe.available ? 'strict' : 'unsandboxed',
    });
    expect(bigRes.ok, bigRes.error).toBe(true);
    expect(bigRes.truncated).toBe(true);
    expect(bigRes.artifactId).toBeTruthy();
    expect(bigRes.value).toBeUndefined();
    expect(Buffer.byteLength(JSON.stringify(bigRes), 'utf8')).toBeLessThan(8192);
    const fullArt = store.getArtifactRange(bigRes.artifactId, 1, 20);
    expect(fullArt?.text.length).toBeGreaterThan(50_000);

    // Recursive dreamwalk.run is hidden from mcp.find and rejected by IPC
    const recRes = await runCodeMode({
      conversationId: 'conv-big-val',
      code: `
        const found = await mcp.find('run', 20);
        let errCode = null;
        try {
          await mcp.call('dreamwalk.run', { code: 'return 1;' });
        } catch (e) {
          errCode = e.code;
        }
        return { hasRunInFind: found.some(t => t.name === 'dreamwalk.run'), errCode };
      `,
      store,
      eventHub,
      tools: manager.getCodeModeToolCatalog(),
      executeTool: (tool, args, ctx) => manager.executeCodeModeSubcall(tool, args, ctx),
      sandboxMode: linuxProbe.available ? 'strict' : 'unsandboxed',
    });
    expect(recRes.ok, recRes.error).toBe(true);
    expect(recRes.value.hasRunInFind).toBe(false);
    expect(recRes.value.errCode).toBe('policy_denied');
  });

  it('pauses execution timeout while awaiting mid-script human approval', async () => {
    const root = makeTempDir('dw-cm-pause-');
    const targetFile = join(root, 'paused.txt');
    const { store, eventHub, manager } = await setupManager();
    store.setMountedRoots('conv-pause', [root]);
    store.markTainted('conv-pause', 'untrusted_input');

    const unsub = eventHub.subscribe({
      conversationId: 'conv-pause',
      onEvent: (ev, data) => {
        if (ev === 'approval_needed') {
          // Wait 600ms (> timeoutMs of 400ms!) before approving
          setTimeout(() => {
            eventHub.resolveApproval(data.id, { approved: true });
          }, 600);
        }
      },
    });
    try {
      const res = await runCodeMode({
        conversationId: 'conv-pause',
        timeoutMs: 400,
        code: `
          await mcp.fs.edit({ mode: 'write', path: ${JSON.stringify(targetFile)}, content: 'survived-pause' });
          return 'ok';
        `,
        store,
        eventHub,
        tools: manager.getCodeModeToolCatalog(),
        executeTool: (tool, args, ctx) => manager.executeCodeModeSubcall(tool, args, ctx),
        sandboxMode: linuxProbe.available ? 'strict' : 'unsandboxed',
      });
      expect(res.ok, res.error).toBe(true);
      expect(res.value).toBe('ok');
      expect(readFileSync(targetFile, 'utf8')).toBe('survived-pause');
    } finally {
      unsub();
    }
  });

  it('runs inline post-edit syntax diagnostics for .json and .mjs files edited via mcp.fs.edit', async () => {
    const root = makeTempDir('dw-cm-diag-');
    const badJson = join(root, 'broken.json');
    const goodJson = join(root, 'good.json');
    const badMjs = join(root, 'broken.mjs');
    const goodMjs = join(root, 'good.mjs');
    const { store, eventHub, manager } = await setupManager();
    store.setMountedRoots('conv-diag', [root]);

    const res = await runCodeMode({
      conversationId: 'conv-diag',
      code: `
        await mcp.fs.edit({ mode: 'write', path: ${JSON.stringify(badJson)}, content: '{ invalid json' });
        await mcp.fs.edit({ mode: 'write', path: ${JSON.stringify(goodJson)}, content: '{"ok":true}' });
        await mcp.fs.edit({ mode: 'write', path: ${JSON.stringify(badMjs)}, content: 'export const x = (;' });
        await mcp.fs.edit({ mode: 'write', path: ${JSON.stringify(goodMjs)}, content: 'export const x = 1;\\n' });
        return 'edited';
      `,
      store,
      eventHub,
      tools: manager.getCodeModeToolCatalog(),
      executeTool: (tool, args, ctx) => manager.executeCodeModeSubcall(tool, args, ctx),
      sandboxMode: linuxProbe.available ? 'strict' : 'unsandboxed',
    });

    expect(res.ok, res.error).toBe(true);
    expect(Array.isArray(res.diagnostics)).toBe(true);
    const byPath = new Map<string, { path: string; ok: boolean; error?: string }>(
      res.diagnostics!.map((d: { path: string; ok: boolean; error?: string }) => [d.path, d]),
    );
    expect(byPath.get(badJson)?.ok).toBe(false);
    expect(byPath.get(badJson)?.error).toBeTruthy();
    expect(byPath.get(goodJson)?.ok).toBe(true);
    expect(byPath.get(badMjs)?.ok).toBe(false);
    expect(byPath.get(badMjs)?.error).toBeTruthy();
    expect(byPath.get(goodMjs)?.ok).toBe(true);
  });

  it('delivers both stdout and return value, plus artifactId hint on truncation, from dreamwalk.run tools/call', async () => {
    const { manager } = await setupManager({ enableCodeMode: true });

    const bothRes = await manager.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'dreamwalk.run',
        arguments: {
          code: "console.log('step 1'); return { answer: 42 };",
        },
      },
    });
    const bothText = bothRes!.result.content[0].text as string;
    expect(bothText).toContain('step 1');
    expect(bothText).toContain('"answer": 42');

    const truncRes = await manager.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'dreamwalk.run',
        arguments: {
          code: "console.log('Z'.repeat(25_000)); return { big: 'A'.repeat(25_000) };",
        },
      },
    });
    const truncText = truncRes!.result.content[0].text as string;
    const truncMeta = truncRes!.result.structuredContent as { truncated?: boolean; artifactId?: string };
    expect(truncMeta.truncated).toBe(true);
    expect(truncMeta.artifactId).toBeTruthy();
    expect(truncText).toContain(truncMeta.artifactId!);
    expect(truncText).toContain('mcp.artifact(');
  });

  it('caps inline post-edit syntax diagnostics at 20 files per run', async () => {
    const root = makeTempDir('dw-cm-diag-cap-');
    const { store, eventHub, manager } = await setupManager();
    store.setMountedRoots('conv-diag-cap', [root]);
    const files = Array.from({ length: 25 }, (_, i) => join(root, `f-${i}.json`));

    const res = await runCodeMode({
      conversationId: 'conv-diag-cap',
      code: `
        const files = ${JSON.stringify(files)};
        for (let i = 0; i < files.length; i++) {
          await mcp.fs.edit({ mode: 'write', path: files[i], content: '{"i":' + i + '}' });
        }
        return files.length;
      `,
      store,
      eventHub,
      tools: manager.getCodeModeToolCatalog(),
      executeTool: (tool, args, ctx) => manager.executeCodeModeSubcall(tool, args, ctx),
      sandboxMode: linuxProbe.available ? 'strict' : 'unsandboxed',
    });

    expect(res.ok, res.error).toBe(true);
    expect(res.value).toBe(25);
    expect(res.diagnostics).toHaveLength(20);
  });

  it('enforces global policy.set enabledTools immediately across mcp.find, mcp.schema, and mcp.call', async () => {
    const { store, eventHub, manager } = await setupManager({ enableCodeMode: true });
    // Register a fake upstream tool alongside builtins
    manager.servers.set('sample', {
      connected: true,
      builtin: false,
      pending: new Map(),
      tools: [
        {
          name: 'echo',
          description: 'Echo helper tool',
          inputSchema: { type: 'object', properties: { message: { type: 'string' } } },
        },
      ],
    });
    store.setPolicy('global', { enabledTools: ['dreamwalk.run', 'dreamwalk.read'] });

    const res = await runCodeMode({
      conversationId: 'conv-global-policy',
      code: `
        const found = await mcp.find('echo');
        const schemas = await mcp.schema(['sample.echo']);
        let blockedErr = '';
        try {
          await mcp.call('sample.echo', { message: 'nope' });
        } catch (err) {
          blockedErr = String(err?.message || err);
        }
        return { found, schemas, blockedErr };
      `,
      store,
      eventHub,
      tools: manager.getCodeModeToolCatalog(),
      executeTool: (tool, args, ctx) => manager.executeCodeModeSubcall(tool, args, ctx),
      sandboxMode: linuxProbe.available ? 'strict' : 'unsandboxed',
    });

    expect(res.ok, res.error).toBe(true);
    expect(res.value.found).toEqual([]);
    expect(res.value.schemas).toEqual([]);
    expect(res.value.blockedErr).toMatch(/disabled/i);
  });

  it('unwraps returned MCP result objects and propagates isError: true from dreamwalk.run', async () => {
    const { store, eventHub, manager } = await setupManager({ enableCodeMode: true });
    manager.servers.set('sample', {
      connected: true,
      builtin: false,
      pending: new Map(),
      tools: [
        {
          name: 'echo',
          description: 'Echo helper tool',
          inputSchema: { type: 'object', properties: { message: { type: 'string' } } },
        },
        {
          name: 'fail',
          description: 'Fail helper tool',
          inputSchema: { type: 'object', properties: { message: { type: 'string' } } },
        },
        {
          name: 'fail_empty',
          description: 'Fail with empty content',
          inputSchema: { type: 'object', properties: {} },
        },
      ],
    });
    // Override manager.sendRequest-like behavior via executeCodeModeSubcall / callUpstreamTool
    const origExec = manager.executeCodeModeSubcall.bind(manager);
    manager.executeCodeModeSubcall = async (tool: string, args: Record<string, unknown>, ctx: any) => {
      if (tool === 'sample.echo') {
        return {
          content: [{ type: 'text', text: String(args.message ?? '') }],
          structuredContent: { echoed: args.message, extra: 'padding' },
        };
      }
      if (tool === 'sample.fail') {
        return {
          isError: true,
          content: [{ type: 'text', text: String(args.message ?? 'boom') }],
        };
      }
      if (tool === 'sample.fail_empty') {
        return { isError: true, content: [] };
      }
      return origExec(tool, args, ctx);
    };

    // 1. Successful MCP result returned directly is unwrapped cleanly (no JSON envelope bloat)
    const echoCall = await manager.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'dreamwalk.run',
        arguments: { code: 'return await mcp.sample.echo({ message: "Xin chào 🦀" });' },
      },
    });
    expect(echoCall?.result?.isError).toBeFalsy();
    expect(echoCall?.result?.content?.[0]?.text).toBe('Xin chào 🦀');
    expect(echoCall?.result?.structuredContent?.ok).toBe(true);
    expect(echoCall?.result?.structuredContent?.value?.structuredContent).toEqual({
      echoed: 'Xin chào 🦀',
      extra: 'padding',
    });

    // 2. Failed MCP result returned directly sets ok: false, isError: true, and preserves metadata
    const failRun = await runCodeMode({
      conversationId: 'conv-unwrap-err',
      code: 'return await mcp.sample.fail({ message: "boom" });',
      store,
      eventHub,
      tools: manager.getCodeModeToolCatalog(),
      executeTool: (tool, args, ctx) => manager.executeCodeModeSubcall(tool, args, ctx),
      sandboxMode: linuxProbe.available ? 'strict' : 'unsandboxed',
    });
    expect(failRun.ok).toBe(false);
    expect(failRun.error).toBe('boom');
    expect(failRun.value).toEqual({
      isError: true,
      content: [{ type: 'text', text: 'boom' }],
    });
    expect(failRun.calls).toHaveLength(1);
    expect(failRun.sandbox).toBeTruthy();

    const failCall = await manager.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'dreamwalk.run',
        arguments: { code: 'return await mcp.sample.fail({ message: "boom" });' },
      },
    });
    expect(failCall?.result?.isError).toBe(true);
    expect(failCall?.result?.content?.[0]?.text).toBe('boom');

    // 3. Empty error content falls back to 'Tool call failed.'
    const emptyErrRun = await runCodeMode({
      conversationId: 'conv-unwrap-empty',
      code: 'return await mcp.sample.fail_empty({});',
      store,
      eventHub,
      tools: manager.getCodeModeToolCatalog(),
      executeTool: (tool, args, ctx) => manager.executeCodeModeSubcall(tool, args, ctx),
      sandboxMode: linuxProbe.available ? 'strict' : 'unsandboxed',
    });
    expect(emptyErrRun.ok).toBe(false);
    expect(emptyErrRun.error).toBe('Tool call failed.');

    // 4. Plain object return values still JSON-stringify normally
    const plainCall = await manager.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'dreamwalk.run',
        arguments: { code: 'return { a: 1, b: "two" };' },
      },
    });
    expect(plainCall?.result?.isError).toBeFalsy();
    expect(JSON.parse(plainCall?.result?.content?.[0]?.text)).toEqual({ a: 1, b: 'two' });

    // 5. Truncation threshold uses unwrapped text length rather than JSON wrapper overhead
    const justUnder = 'x'.repeat(1800);
    const notTruncRun = await runCodeMode({
      conversationId: 'conv-unwrap-size',
      maxOutputBytes: 2048,
      code: `return { content: [{ type: 'text', text: ${JSON.stringify(justUnder)} }], structuredContent: { duplicate: ${JSON.stringify(justUnder)} } };`,
      store,
      eventHub,
      tools: manager.getCodeModeToolCatalog(),
      executeTool: (tool, args, ctx) => manager.executeCodeModeSubcall(tool, args, ctx),
      sandboxMode: linuxProbe.available ? 'strict' : 'unsandboxed',
    });
    expect(notTruncRun.ok, notTruncRun.error).toBe(true);
    expect(notTruncRun.truncated).toBe(false);
    expect(notTruncRun.artifactId).toBeNull();
  });

  it('inherits defaultMountedRoots, prefers normalizedScopeUrl over jobConversationScope, and warns when zero roots are mounted', async () => {
    const defaultRoot = makeTempDir('dw-cm-default-');
    const sessionRoot = makeTempDir('dw-cm-session-');
    writeFileSync(join(defaultRoot, 'from-default.txt'), 'default-content');
    writeFileSync(join(sessionRoot, 'from-session.txt'), 'session-content');

    const { store, eventHub, manager } = await setupManager({ enableCodeMode: true });
    (manager as any).setDefaultMountedRoots([defaultRoot]);

    // 1. Session with no per-session roots inherits defaultMountedRoots for both mcp.fs.* and bwrap mcp.sh.
    const inherited = await manager.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'dreamwalk.run',
        arguments: {
          code: `
            const f = await mcp.fs.read({ path: ${JSON.stringify(join(defaultRoot, 'from-default.txt'))} });
            const sh = await mcp.sh({ command: 'pwd && ls' });
            return { file: f.content[0].text, sh: sh.content[0].text };
          `,
        },
        _meta: {
          'dreamwalk/scopeUrl': 'https://chatgpt.com/c/inherit-1',
          'dreamwalk/conversationScope': 'hashed-tab-scope-1',
        },
      },
    });
    expect(inherited?.result?.isError).toBeFalsy();
    expect(inherited?.result?.structuredContent?.noMountedRoots).toBe(false);
    expect(inherited?.result?.structuredContent?.value?.file).toContain('default-content');
    expect(inherited?.result?.structuredContent?.value?.sh).toContain(defaultRoot);
    expect(inherited?.result?.structuredContent?.value?.sh).toContain('from-default.txt');

    // 2. Roots mounted by normalizedScopeUrl are found even when jobConversationScope is a hash.
    store.setMountedRoots('https://chatgpt.com/c/url-keyed', [sessionRoot]);
    const urlScoped = await manager.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'dreamwalk.run',
        arguments: {
          code: `
            const sh = await mcp.sh({ command: 'pwd && ls' });
            return sh;
          `,
        },
        _meta: {
          'dreamwalk/scopeUrl': 'https://chatgpt.com/c/url-keyed',
          'dreamwalk/conversationScope': 'deadbeef-hash-scope',
        },
      },
    });
    expect(urlScoped?.result?.isError).toBeFalsy();
    expect(urlScoped?.result?.content?.[0]?.text).toContain(sessionRoot);
    expect(urlScoped?.result?.content?.[0]?.text).toContain('from-session.txt');

    // 3. Zero mounted roots in strict mode reports noMountedRoots: true and appends actionable notice on mcp.sh.
    const emptyMgrSetup = await setupManager({ enableCodeMode: true });
    const noRootsRes = await emptyMgrSetup.manager.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'dreamwalk.run',
        arguments: { code: `return await mcp.sh({ command: 'pwd' });` },
        _meta: { 'dreamwalk/scopeUrl': 'https://chatgpt.com/c/no-roots' },
      },
    });
    expect(noRootsRes?.result?.structuredContent?.noMountedRoots).toBe(true);
    expect(noRootsRes?.result?.content?.[0]?.text).toContain('[sandbox: no workspace roots are mounted (cwd is /tmp).');
    expect(noRootsRes?.result?.content?.[0]?.text).toContain('Sidebar → Settings → Mounted Roots');

    // 4. Direct runCodeMode with zero roots sets noMountedRoots: true in strict mode and false in unsandboxed mode.
    const directNoRoots = await runCodeMode({
      conversationId: 'conv-zero-roots',
      code: 'return 1;',
      store,
      eventHub,
      tools: emptyMgrSetup.manager.getCodeModeToolCatalog(),
      executeTool: (tool, args, ctx) => emptyMgrSetup.manager.executeCodeModeSubcall(tool, args, ctx),
      sandboxMode: linuxProbe.available ? 'strict' : 'unsandboxed',
    });
    expect(directNoRoots.noMountedRoots).toBe(linuxProbe.available);
  });

  it('keeps defaultSandboxMode in memory without poisoning SQLite policies and enforces it as a floor', async () => {
    const dbPath = join(makeTempDir('dw-cm-sbx-mem-'), 'state.db');
    const sharedStore = new DaemonStore(dbPath);
    const mgrReadonly = new DreamwalkServerManager({
      builtinTools: true,
      metrics: false,
      store: sharedStore,
      defaultSandboxMode: 'readonly',
    });

    try {
      // Must NOT persist into SQLite global policy.
      expect(sharedStore.getPolicy('global')).toBeNull();

      // Health RPC exposes the in-memory defaultSandboxMode.
      const health = await mgrReadonly.handleRequest({
        jsonrpc: '2.0',
        id: 1,
        method: 'dreamwalk/daemon',
        params: { op: 'health' },
      });
      expect(health?.result?.defaultSandboxMode).toBe('readonly');

      // Enforces readonly when caller omits sandboxMode.
      const root = makeTempDir('dw-cm-ro-floor-');
      const file = join(root, 'note.txt');
      writeFileSync(file, 'unchanged');
      sharedStore.setMountedRoots('conv-default-ro', [root]);

      const roRes = await mgrReadonly.runCodeMode({
        conversationId: 'conv-default-ro',
        code: `
          let err = null;
          try {
            await mcp.fs.edit({ mode: 'write', path: ${JSON.stringify(file)}, content: 'mutated' });
          } catch (e) {
            err = e.message;
          }
          return { err };
        `,
      });
      expect(roRes.ok, roRes.error).toBe(true);
      expect(roRes.sandbox.mode).toBe('readonly');
      expect(roRes.value.err).toMatch(/readonly/i);
      expect(readFileSync(file, 'utf8')).toBe('unchanged');

      // Rejects weakening below defaultSandboxMode.
      await expect(
        mgrReadonly.runCodeMode({
          conversationId: 'conv-default-ro',
          sandboxMode: 'unsandboxed',
          code: 'return 1;',
        }),
      ).rejects.toMatchObject({ code: 'policy_denied' });
    } finally {
      await mgrReadonly.close();
    }

    // Subsequent manager sharing the same SQLite DB without defaultSandboxMode defaults back to strict.
    const reopenedStore = new DaemonStore(dbPath);
    const mgrDefault = new DreamwalkServerManager({
      builtinTools: true,
      metrics: false,
      store: reopenedStore,
    });
    cleanups.push(() => mgrDefault.close());

    expect(reopenedStore.getPolicy('global')).toBeNull();
    const healthAfter = await mgrDefault.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'dreamwalk/daemon',
      params: { op: 'health' },
    });
    expect(healthAfter?.result?.defaultSandboxMode).toBeNull();

    const strictRes = await mgrDefault.runCodeMode({
      conversationId: 'conv-after-restart',
      code: 'return 42;',
    });
    expect(strictRes.ok, strictRes.error).toBe(true);
    expect(strictRes.sandbox.mode).toBe('strict');
  });

  it('applies defaultMountedRoots fallback to direct non-Code-Mode built-in tools', async () => {
    const allowedRoot = makeTempDir('dw-direct-allowed-');
    const outsideDir = makeTempDir('dw-direct-outside-');
    const allowedFile = join(allowedRoot, 'inside.txt');
    const outsideFile = join(outsideDir, 'secret.txt');
    writeFileSync(allowedFile, 'visible-from-default-root');
    writeFileSync(outsideFile, 'must-be-blocked');

    const { manager } = await setupManager({ enableCodeMode: true });
    (manager as any).setDefaultMountedRoots([allowedRoot]);

    // Session has NO session-scoped roots mounted; direct dreamwalk.read must still obey defaultMountedRoots.
    const denied = await manager.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'dreamwalk.read',
        arguments: { path: outsideFile },
        _meta: { 'dreamwalk/conversationScope': 'conv-no-session-roots' },
      },
    });
    expect(denied?.result?.isError).toBe(true);
    expect(denied?.result?.structuredContent?.errorClass).toBe('root_denied');

    const allowed = await manager.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'dreamwalk.read',
        arguments: { path: allowedFile },
        _meta: { 'dreamwalk/conversationScope': 'conv-no-session-roots' },
      },
    });
    expect(allowed?.result?.isError).toBeFalsy();
    expect(allowed?.result?.content?.[0]?.text).toContain('visible-from-default-root');
  });

  it('defaults mcp.sh cwd to defaultMountedRoots[0] and allows full host access in unsandboxed mode, while strict blocks rootB', async () => {
    const rootA = makeTempDir('dw-unsbx-a-');
    const rootB = makeTempDir('dw-unsbx-b-');
    const fileB = join(rootB, 'sibling.txt');
    writeFileSync(fileB, 'sibling-content');

    const { manager: unsbxManager } = await setupManager({ enableCodeMode: true });
    (unsbxManager as any).setDefaultMountedRoots([rootA]);
    (unsbxManager as any).setDefaultSandboxMode('unsandboxed');

    const unsbxRes = await unsbxManager.runCodeMode({
      conversationId: 'conv-unsbx-default',
      code: [
        `const pwdA = await mcp.sh({ command: 'pwd' });`,
        `const readB = await mcp.fs.read({ path: ${JSON.stringify(fileB)} });`,
        `const pwdB = await mcp.sh({ cwd: ${JSON.stringify(rootB)}, command: 'pwd' });`,
        `return {`,
        `  pwdA: pwdA.content?.[0]?.text ?? '',`,
        `  readBError: Boolean(readB.isError),`,
        `  readBText: readB.content?.[0]?.text ?? '',`,
        `  pwdBError: Boolean(pwdB.isError),`,
        `  pwdBText: pwdB.content?.[0]?.text ?? '',`,
        `};`,
      ].join('\n'),
    });
    expect(unsbxRes.ok, unsbxRes.error).toBe(true);
    expect(unsbxRes.sandbox.mode).toBe('unsandboxed');
    expect(unsbxRes.value.pwdA).toContain(rootA);
    expect(unsbxRes.value.readBError).toBe(false);
    expect(unsbxRes.value.readBText).toContain('sibling-content');
    expect(unsbxRes.value.pwdBError).toBe(false);
    expect(unsbxRes.value.pwdBText).toContain(rootB);

    // Direct non-Code-Mode built-in tools also allow rootB when effective sandboxMode is unsandboxed.
    const directReadB = await unsbxManager.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'dreamwalk.read',
        arguments: { path: fileB },
        _meta: { 'dreamwalk/conversationScope': 'conv-unsbx-default' },
      },
    });
    expect(directReadB?.result?.isError).toBeFalsy();
    expect(directReadB?.result?.content?.[0]?.text).toContain('sibling-content');

    // In strict mode, rootB must be blocked.
    const { manager: strictManager } = await setupManager({ enableCodeMode: true });
    (strictManager as any).setDefaultMountedRoots([rootA]);
    (strictManager as any).setDefaultSandboxMode('strict');

    const strictRes = await strictManager.runCodeMode({
      conversationId: 'conv-strict-default',
      code: [
        `const readB = await mcp.fs.read({ path: ${JSON.stringify(fileB)} });`,
        `const pwdB = await mcp.sh({ cwd: ${JSON.stringify(rootB)}, command: 'pwd' });`,
        `return {`,
        `  readBError: Boolean(readB.isError),`,
        `  readBCode: readB.structuredContent?.errorClass ?? null,`,
        `  pwdBError: Boolean(pwdB.isError),`,
        `  pwdBCode: pwdB.structuredContent?.errorClass ?? null,`,
        `};`,
      ].join('\n'),
    });
    expect(strictRes.ok, strictRes.error).toBe(true);
    expect(strictRes.sandbox.mode).toBe('strict');
    expect(strictRes.value.readBError).toBe(true);
    expect(strictRes.value.readBCode).toBe('root_denied');
    expect(strictRes.value.pwdBError).toBe(true);
    expect(strictRes.value.pwdBCode).toBe('root_denied');
  });
});
