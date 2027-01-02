import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DaemonEventHub } from '../../scripts/proxy/daemon/events.mjs';
import { diffCheckpoint } from '../../scripts/proxy/daemon/checkpoints.mjs';
import { runCodeMode } from '../../scripts/proxy/daemon/code-mode-runner.mjs';
import { probeSandbox } from '../../scripts/proxy/daemon/sandbox.mjs';
import { DaemonStore } from '../../scripts/proxy/daemon/store.mjs';
import { DreamwalkServerManager } from '../../scripts/proxy/server-manager.mjs';
import { McpClient, MODERN, type RpcRequest, type Version } from '../../packages/core-protocol/src/client';
import { StreamableHttpTransport } from '../../packages/core-protocol/src/streamable-http';
import { consumeSseChunk } from '../../packages/core-protocol/src/sse';
import { platformForUrl } from '../../packages/storage/lib/impl/browserBridgeStorage';
import { createDaemonEventsClient } from '../../chrome-extension/src/background/daemon-events';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix = 'dw-hardening-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('System design hardening invariants', () => {
  const linuxProbe = probeSandbox({ platform: 'linux' });

  it.skipIf(process.platform !== 'linux' || !linuxProbe.available)(
    'mounts workspace roots read-only in Code Mode strict guest and scrubs IPC credentials from process.env',
    async () => {
      const root = makeTempDir('dw-ro-guest-');
      const target = join(root, 'guarded.txt');
      writeFileSync(target, 'original');

      const store = new DaemonStore(':memory:');
      const eventHub = new DaemonEventHub();
      const manager = new DreamwalkServerManager({
        builtinTools: true,
        metrics: false,
        store,
        eventHub,
        enableCodeMode: true,
      });
      cleanups.push(() => manager.close());
      store.setMountedRoots('conv-guest-ro', [root]);

      const res = await runCodeMode({
        conversationId: 'conv-guest-ro',
        sandboxMode: 'strict',
        code: `
          const fs = await import('node:fs');
          let directWriteError = null;
          try {
            fs.writeFileSync(${JSON.stringify(target)}, 'bypassed!');
          } catch (err) {
            directWriteError = err.code || err.message;
          }
          const envLeaked = Boolean(process.env.DW_IPC_TOKEN || process.env.DW_IPC_SOCKET);
          // Legitimate daemon-mediated edit through IPC still succeeds
          await mcp.fs.edit({ mode: 'write', path: ${JSON.stringify(target)}, content: 'mediated-ok' });
          return { directWriteError, envLeaked };
        `,
        store,
        eventHub,
        tools: manager.getCodeModeToolCatalog(),
        executeTool: (tool, args, ctx) => manager.executeCodeModeSubcall(tool, args, ctx),
      });

      expect(res.ok, res.error).toBe(true);
      expect(res.value.directWriteError).toBeTruthy();
      expect(res.value.envLeaked).toBe(false);
      expect(readFileSync(target, 'utf8')).toBe('mediated-ok');
    },
  );

  it('fails closed on mcp.fs.read when zero roots are mounted in strict/readonly mode', async () => {
    const outside = makeTempDir('dw-outside-');
    const secret = join(outside, 'secret.txt');
    writeFileSync(secret, 'top-secret');

    const store = new DaemonStore(':memory:');
    const eventHub = new DaemonEventHub();
    const manager = new DreamwalkServerManager({
      builtinTools: true,
      metrics: false,
      store,
      eventHub,
      enableCodeMode: true,
      defaultSandboxMode: 'strict',
    });
    cleanups.push(() => manager.close());

    const res = await runCodeMode({
      conversationId: 'conv-empty-strict',
      sandboxMode: linuxProbe.available ? 'strict' : 'readonly',
      code: `
        const readRes = await mcp.fs.read({ path: ${JSON.stringify(secret)} });
        return { isError: Boolean(readRes?.isError), text: readRes?.content?.[0]?.text ?? '' };
      `,
      store,
      eventHub,
      tools: manager.getCodeModeToolCatalog(),
      executeTool: (tool, args, ctx) => manager.executeCodeModeSubcall(tool, args, ctx),
    });

    expect(res.ok, res.error).toBe(true);
    expect(res.value.isError).toBe(true);
    expect(res.value.text).not.toContain('top-secret');
  });

  it('enforces readonly policy and unions roots across scope keys for direct builtin tools/call', async () => {
    const rootA = makeTempDir('dw-union-a-');
    const rootB = makeTempDir('dw-union-b-');
    const fileA = join(rootA, 'a.txt');
    const fileB = join(rootB, 'b.txt');
    writeFileSync(fileA, 'alpha');
    writeFileSync(fileB, 'beta');

    const store = new DaemonStore(':memory:');
    const manager = new DreamwalkServerManager({
      builtinTools: true,
      metrics: false,
      store,
      defaultSandboxMode: 'readonly',
    });
    cleanups.push(() => manager.close());
    store.setMountedRoots('https://chatgpt.com/c/union-test', [rootA]);
    store.setMountedRoots('scope-hash-1', [rootB]);

    const readA = await manager.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'dreamwalk.read',
        arguments: { path: fileA },
        _meta: {
          'dreamwalk/scopeUrl': 'https://chatgpt.com/c/union-test',
          'dreamwalk/conversationScope': 'scope-hash-1',
        },
      },
    });
    const readB = await manager.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'dreamwalk.read',
        arguments: { path: fileB },
        _meta: {
          'dreamwalk/scopeUrl': 'https://chatgpt.com/c/union-test',
          'dreamwalk/conversationScope': 'scope-hash-1',
        },
      },
    });
    const editBlocked = await manager.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'dreamwalk.edit',
        arguments: { mode: 'write', path: fileA, content: 'hacked' },
        _meta: { 'dreamwalk/scopeUrl': 'https://chatgpt.com/c/union-test' },
      },
    });

    expect(readA?.result?.isError).toBeFalsy();
    expect(readA?.result?.content?.[0]?.text).toContain('alpha');
    expect(readB?.result?.isError).toBeFalsy();
    expect(readB?.result?.content?.[0]?.text).toContain('beta');
    expect(editBlocked?.result?.isError).toBe(true);
    expect(editBlocked?.result?.content?.[0]?.text).toMatch(/readonly/i);
    expect(readFileSync(fileA, 'utf8')).toBe('alpha');
  });

  it('normalizes URL conversationIds for artifacts and prevents cross-conversation artifact overwrite', () => {
    const store = new DaemonStore(':memory:');
    cleanups.push(() => store.close());

    const art = store.putArtifact({
      id: 'shared-art-1',
      conversationId: 'https://chatgpt.com/c/abc123?utm_source=test#top',
      fileName: 'out.log',
      body: 'line1\nline2',
    });
    expect(art.conversationId).toBe('https://chatgpt.com/c/abc123');
    expect(store.listArtifacts('https://chatgpt.com/c/abc123')).toHaveLength(1);

    expect(() =>
      store.putArtifact({
        id: 'shared-art-1',
        conversationId: 'https://chatgpt.com/c/other',
        fileName: 'hijack.log',
        body: 'evil',
      }),
    ).toThrow(/belongs to another conversation/i);

    store.clearArtifacts('https://chatgpt.com/c/abc123?different=1');
    expect(store.listArtifacts('https://chatgpt.com/c/abc123')).toHaveLength(0);
  });

  it('reports unchanged files accurately in diffCheckpoint', () => {
    const dir = makeTempDir('dw-cp-diff-');
    const fileA = join(dir, 'same.txt');
    const fileB = join(dir, 'changed.txt');
    writeFileSync(fileA, 'identical');
    writeFileSync(fileB, 'before');

    const store = new DaemonStore(':memory:');
    cleanups.push(() => store.close());
    const saved = store.putCheckpoint({
      conversationId: 'conv-diff',
      files: [
        { path: fileA, existed: true, contentBase64: Buffer.from('identical').toString('base64') },
        { path: fileB, existed: true, contentBase64: Buffer.from('before').toString('base64') },
      ],
    });
    writeFileSync(fileB, 'after!');

    const diff = diffCheckpoint(store, saved.id);
    expect(diff?.files).toEqual([
      expect.objectContaining({ path: fileA, kind: 'unchanged' }),
      expect.objectContaining({ path: fileB, kind: 'modified' }),
    ]);
  });

  it('routes reverse_call to a single active bridge owner instead of broadcasting to all bridges', async () => {
    const hub = new DaemonEventHub({ reverseCallTimeoutMs: 5000 });
    cleanups.push(() => hub.close());

    const callsA: string[] = [];
    const callsB: string[] = [];
    hub.subscribe({
      role: 'bridge',
      onEvent: (ev, data) => {
        if (ev === 'reverse_call') {
          callsA.push(data.id);
          hub.resolveReverseCall(data.id, { result: 'from-A' as any });
        }
      },
    });
    hub.subscribe({
      role: 'bridge',
      onEvent: (ev, data) => {
        if (ev === 'reverse_call') {
          callsB.push(data.id);
          hub.resolveReverseCall(data.id, { result: 'from-B' as any });
        }
      },
    });

    const result = await hub.requestBrowserTool({
      conversationId: 'c1',
      runId: 'r1',
      toolName: 'browser_close_tab',
      args: { tabId: 99 },
    });

    expect(result).toBe('from-B');
    expect(callsB).toHaveLength(1);
    expect(callsA).toHaveLength(0);
  });

  it('preserves dreamwalk/* _meta under MODERN protocol and aborts transport signal on timeout', async () => {
    let seenMeta: Record<string, unknown> | undefined;
    let abortedOnTimeout = false;

    const client = new McpClient(
      'test',
      {
        async exchange(req: RpcRequest, _v: Version, signal?: AbortSignal) {
          if (req.method === 'server/discover') {
            return { jsonrpc: '2.0', id: req.id, result: { supportedVersions: [MODERN] } };
          }
          if (req.method === 'tools/call' && req.params.name === 'slow') {
            return new Promise((_resolve, reject) => {
              signal?.addEventListener('abort', () => {
                abortedOnTimeout = true;
                reject(new DOMException('aborted', 'AbortError'));
              });
            });
          }
          if (req.method === 'tools/call') {
            seenMeta = req.params._meta as Record<string, unknown>;
            return { jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: 'ok' }] } };
          }
          return { jsonrpc: '2.0', id: req.id, result: {} };
        },
      },
      undefined,
      { requestTimeoutMs: 40 },
    );

    await client.connect();
    await client.callToolRaw('dreamwalk.read', { path: '/tmp/a' }, undefined, {
      'dreamwalk/scopeUrl': 'https://chatgpt.com/c/1',
      'dreamwalk/manual': true,
    });
    expect(seenMeta?.['dreamwalk/scopeUrl']).toBe('https://chatgpt.com/c/1');
    expect(seenMeta?.['dreamwalk/manual']).toBe(true);
    expect(seenMeta?.['io.modelcontextprotocol/protocolVersion']).toBe(MODERN);

    await expect(client.callToolRaw('slow', {})).rejects.toThrow(/timed out/i);
    expect(abortedOnTimeout).toBe(true);
  });

  it('aborts underlying fetch immediately when external AbortSignal fires on StreamableHttpTransport', async () => {
    let fetchAborted = false;
    const fetchMock = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          fetchAborted = true;
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    cleanups.push(() => {
      vi.unstubAllGlobals();
    });

    const transport = new StreamableHttpTransport('http://127.0.0.1:3006/mcp');
    const ac = new AbortController();
    const pending = transport.exchange({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} }, '2025-11-25', ac.signal);
    ac.abort();
    await expect(pending).rejects.toThrow(/timed out/i);
    expect(fetchAborted).toBe(true);
  });

  it('parses split SSE chunks cleanly via shared consumeSseChunk and recognizes Claude/Copilot/Grok platforms', () => {
    const events: Array<{ event: string; data: string }> = [];
    let buf = '';
    buf = consumeSseChunk(buf, ': keepalive\n\nevent: metric\ndata: {"a":', ev => {
      events.push(ev);
    }).rest;
    expect(events).toHaveLength(0);
    buf = consumeSseChunk(buf, '1}\n\n', ev => {
      events.push(ev);
    }).rest;
    expect(events).toEqual([{ event: 'metric', data: '{"a":1}' }]);
    expect(buf).toBe('');

    expect(platformForUrl('https://claude.ai/chat/123')?.id).toBe('claude');
    expect(platformForUrl('https://github.com/copilot')?.id).toBe('copilot');
    expect(platformForUrl('https://x.com/i/grok')?.id).toBe('grok');
    expect(platformForUrl('https://www.kimi.ai/chat')?.id).toBe('kimi');
    expect(platformForUrl('https://github.com/openai/repo')).toBeUndefined();
  });

  it('enforces checkToolAllowed and forwards resolved sender tab on daemon reverse_call', async () => {
    const posted: Array<{ url: string; body: any }> = [];
    const encoder = new TextEncoder();
    const sseBody = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            `event: reverse_call\ndata: ${JSON.stringify({ id: 'rc-1', toolName: 'browser_close_tab', args: { tabId: 7 } })}\n\n` +
              `event: reverse_call\ndata: ${JSON.stringify({ id: 'rc-2', conversationId: 'https://chatgpt.com/c/1', toolName: 'browser_list_tabs', args: {} })}\n\n`,
          ),
        );
        controller.close();
      },
    });
    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.includes('/v1/events')) {
        return new Response(sseBody, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      posted.push({ url, body: JSON.parse(String(init?.body ?? '{}')) });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    cleanups.push(() => {
      vi.unstubAllGlobals();
    });

    const executedSenders: Array<chrome.runtime.MessageSender> = [];
    const client = createDaemonEventsClient({
      getServerUrl: () => 'http://127.0.0.1:3006/mcp',
      checkToolAllowed: async tool => tool !== 'browser_close_tab',
      resolveSender: async () => ({ id: 'ext-id', tab: { id: 42 } as chrome.tabs.Tab }),
      executeBrowserTool: async (_name, _args, sender) => {
        executedSenders.push(sender);
        return { content: [{ type: 'text', text: 'tabs-ok' }] };
      },
      reconnectDelayMs: 60_000,
    });
    cleanups.push(() => client.stop());

    client.sync(true);
    await new Promise(resolve => setTimeout(resolve, 80));

    const byUrl = new Map(posted.map(p => [p.url.split('/').pop(), p.body]));
    expect(byUrl.get('rc-1')?.error?.code).toBe('tool_disabled');
    expect(byUrl.get('rc-2')?.result?.content?.[0]?.text).toBe('tabs-ok');
    expect(executedSenders).toHaveLength(1);
    expect(executedSenders[0].tab?.id).toBe(42);
  });
});
