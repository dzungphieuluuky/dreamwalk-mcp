import { describe, expect, it, vi } from 'vitest';
import { build } from 'esbuild';
import { spawn } from 'node:child_process';
import { endianness, tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';

vi.mock('../../pages/content/src/plugins', () => ({
  pluginRegistry: { getActivePlugin: () => ({ name: 'test-adapter' }) },
}));

function frame(payload: Buffer | string): Buffer {
  const body = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
  const header = Buffer.alloc(4);
  if (endianness() === 'LE') header.writeUInt32LE(body.length);
  else header.writeUInt32BE(body.length);
  return Buffer.concat([header, body]);
}

function createFrameReader(stdout: NodeJS.ReadableStream) {
  let buffer = Buffer.alloc(0);
  const frames: Record<string, unknown>[] = [];
  const waiters: Array<(frame: Record<string, unknown>) => void> = [];

  stdout.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4) {
      const length = endianness() === 'LE' ? buffer.readUInt32LE() : buffer.readUInt32BE();
      if (buffer.length < length + 4) return;
      const parsed = JSON.parse(buffer.subarray(4, length + 4).toString('utf8')) as Record<string, unknown>;
      buffer = buffer.subarray(length + 4);
      const next = waiters.shift();
      if (next) next(parsed);
      else frames.push(parsed);
    }
  });

  return () =>
    frames.length > 0
      ? Promise.resolve(frames.shift()!)
      : new Promise<Record<string, unknown>>(resolve => waiters.push(resolve));
}

describe('request lifecycle (#4, #5, #9)', () => {
  it('native host replies with id: null on malformed JSON and oversize payloads even when body contains "id": 1', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mcp-native-lifecycle-'));
    try {
      const host = join(dir, 'host.mjs');
      const config = join(dir, 'native.json');
      await build({
        entryPoints: ['apps/native-host/src/index.ts'],
        bundle: true,
        platform: 'node',
        format: 'esm',
        outfile: host,
      });
      await writeFile(
        config,
        JSON.stringify({
          command: process.execPath,
          args: [
            '-e',
            "require('node:readline').createInterface({input:process.stdin}).on('line', line => {const m=JSON.parse(line);console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{ok:true}}));});",
          ],
        }),
      );

      const child = spawn(process.execPath, [host], {
        env: { ...process.env, MCP_NATIVE_CONFIG: config },
        stdio: 'pipe',
      });
      const exited = once(child, 'exit');
      const nextFrame = createFrameReader(child.stdout);
      try {
        // 1. Malformed JSON containing "id": 1 inside raw text must still return id: null.
        child.stdin.write(frame('{"params":{"id":1}, BROKEN'));
        const malformedReply = await nextFrame();
        expect(malformedReply.id).toBeNull();
        expect((malformedReply.error as { code: number }).code).toBe(-32700);

        // 2. Oversize payload (> 4 MiB) containing "id": 1 inside arguments must return id: null.
        const oversizePrefix = '{"jsonrpc":"2.0","method":"tools/call","params":{"arguments":{"id":1,"blob":"';
        const oversizeSize = 4 * 1024 * 1024 + 64;
        const header = Buffer.alloc(4);
        if (endianness() === 'LE') header.writeUInt32LE(oversizeSize);
        else header.writeUInt32BE(oversizeSize);
        child.stdin.write(header);
        child.stdin.write(Buffer.from(oversizePrefix, 'utf8'));
        const oversizeReply = await nextFrame();
        expect(oversizeReply.id).toBeNull();
        expect((oversizeReply.error as { code: number }).code).toBe(-32600);
      } finally {
        child.stdin.end();
        await exited;
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('NativeMessagingTransport resolves single pending call on id: null, but fails all calls explicitly when 2+ are pending', async () => {
    let messageListener: ((msg: any) => void) | undefined;
    const disconnect = vi.fn();
    const postMessage = vi.fn();
    const onDisconnect = vi.fn();

    (globalThis as any).chrome = {
      runtime: {
        connectNative: () => ({
          postMessage,
          disconnect,
          onMessage: { addListener: (fn: (msg: any) => void) => (messageListener = fn) },
          onDisconnect: { addListener: () => {} },
        }),
      },
    };

    try {
      const { NativeMessagingTransport } = await import('../../apps/extension/src/background/native-transport');

      // Single in-flight request: id: null resolves unambiguously.
      const single = new NativeMessagingTransport(onDisconnect);
      const p0 = single.exchange({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
      messageListener!({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'oversize' } });
      await expect(p0).resolves.toMatchObject({ id: 1, error: { code: -32600, message: 'oversize' } });
      expect(disconnect).not.toHaveBeenCalled();

      // Two concurrent in-flight requests: id: null rejects both explicitly and tears down the port.
      const multi = new NativeMessagingTransport(onDisconnect);
      const p1 = multi.exchange({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'a' } });
      const p2 = multi.exchange({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'b' } });
      messageListener!({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'oversize' } });

      await expect(p1).rejects.toThrow(/outcome unknown; do not retry automatically.*oversize/i);
      await expect(p2).rejects.toThrow(/outcome unknown; do not retry automatically.*oversize/i);
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(onDisconnect).toHaveBeenCalledTimes(1);
    } finally {
      delete (globalThis as any).chrome;
    }
  });

  it('WebSocketTransport rejects sends while disconnected or closed and never replays them on open', async () => {
    const sent: string[] = [];
    const OriginalWebSocket = globalThis.WebSocket;
    class FakeWebSocket {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      static readonly CLOSING = 2;
      static readonly CLOSED = 3;
      readyState = FakeWebSocket.CONNECTING;
      binaryType = 'arraybuffer';
      onopen?: () => void;
      onclose?: (ev: { code: number; reason: string }) => void;
      onerror?: (err: unknown) => void;
      onmessage?: (ev: { data: unknown }) => void;
      constructor(public url: string) {
        queueMicrotask(() => {
          this.readyState = FakeWebSocket.OPEN;
          this.onopen?.();
        });
      }
      send(data: string) {
        sent.push(data);
      }
      close() {
        this.readyState = FakeWebSocket.CLOSED;
        this.onclose?.({ code: 1000, reason: 'closed' });
      }
    }
    (globalThis as any).WebSocket = FakeWebSocket;
    try {
      const { WebSocketTransport } = await import(
        '../../chrome-extension/src/mcpclient/plugins/websocket/WebSocketTransport'
      );
      const transport = new WebSocketTransport('ws://127.0.0.1:3006/message');

      // Sending before connect must reject immediately, not queue for replay on open.
      await expect(transport.send({ jsonrpc: '2.0', id: 1, method: 'tools/call' })).rejects.toThrow(
        /not connected/i,
      );

      await transport.connect();
      expect(sent).toEqual([]);

      await transport.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
      expect(sent).toHaveLength(1);

      await transport.close();
      await expect(transport.send({ jsonrpc: '2.0', id: 3, method: 'tools/call' })).rejects.toThrow(
        /not connected/i,
      );

      // Reconnecting later must not replay id 1 or id 3.
      await transport.connect();
      expect(sent).toHaveLength(1);
    } finally {
      (globalThis as any).WebSocket = OriginalWebSocket;
    }
  });

  it('McpClient does not treat per-call timeouts as server disconnects and ContextBridge never retries ambiguous errors', async () => {
    const { ContextBridge } = await import('../../pages/content/src/core/context-bridge');
    const bridge = new ContextBridge();
    expect((bridge as any).isNonRetryableError(new Error('Ambiguous error (outcome unknown; do not retry)'))).toBe(
      true,
    );

    const prevWindow = (globalThis as any).window;
    const prevDocument = (globalThis as any).document;
    const prevChrome = (globalThis as any).chrome;
    (globalThis as any).chrome = {
      runtime: {
        id: 'test-ext',
        getManifest: () => ({ version: '0.7.3' }),
        onMessage: { addListener: () => {} },
        sendMessage: () => {},
      },
      storage: {
        local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
        onChanged: { addListener: () => {} },
      },
    };
    (globalThis as any).window = {
      location: { href: 'https://chatgpt.com/', hostname: 'chatgpt.com' },
      setInterval,
      clearInterval,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    (globalThis as any).document = {
      addEventListener: () => {},
      removeEventListener: () => {},
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    try {
      const mod = await import('../../pages/content/src/core/mcp-client');
      const { useConnectionStore } = await import('../../pages/content/src/stores/connection.store');
      const { useToolStore } = await import('../../pages/content/src/stores/tool.store');
      const { contextBridge } = await import('../../pages/content/src/core/context-bridge');
      const client = (mod as any).mcpClient ?? (mod as any).default;

      useConnectionStore.getState().setConnected(Date.now());
      useToolStore.setState({ availableTools: [], isLoadingEnablement: true });
      const sendSpy = vi
        .spyOn(contextBridge, 'sendMessage')
        .mockRejectedValueOnce(new Error('Message timeout after 305000ms for mcp:call-tool to background'));

      await expect(client.callTool('sample.slow', {})).rejects.toThrow(/timeout/i);
      // A per-call timeout must NOT mark a healthy server disconnected or retry.
      expect(useConnectionStore.getState().status).toBe('connected');
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy.mock.calls[0]?.[3]).toEqual({ timeout: 305_000 });
      sendSpy.mockRestore();
      client.cleanup?.();
    } finally {
      if (prevChrome === undefined) delete (globalThis as any).chrome;
      else (globalThis as any).chrome = prevChrome;
      if (prevWindow === undefined) delete (globalThis as any).window;
      else (globalThis as any).window = prevWindow;
      if (prevDocument === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDocument;
    }
  });
});
