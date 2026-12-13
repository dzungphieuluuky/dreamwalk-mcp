import { afterEach, describe, expect, it, vi } from 'vitest';

import { McpClient, type Transport } from '../../packages/core-protocol/src/client';

describe('McpClient exchange timeout', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('rejects a hanging transport instead of poisoning the connection forever', async () => {
    vi.useFakeTimers();
    const hanging: Transport = { exchange: () => new Promise(() => {}) };
    const client = new McpClient('test', hanging);
    const pending = client.connect();
    const assertion = expect(pending).rejects.toThrow(/timed out/i);
    await vi.advanceTimersByTimeAsync(300_000);
    await assertion;
  });
});

describe('NativeMessagingTransport pending timeout', () => {
  afterEach(() => {
    vi.useRealTimers();
    delete (globalThis as any).chrome;
    vi.resetModules();
  });

  it('rejects a pending request when the native host never replies', async () => {
    vi.useFakeTimers();
    const listeners: Record<string, ((msg: any) => void)[]> = {};
    (globalThis as any).chrome = {
      runtime: {
        connectNative: () => ({
          onMessage: { addListener: (fn: (msg: any) => void) => (listeners.message = [fn]) },
          onDisconnect: { addListener: () => {} },
          postMessage: () => {},
          disconnect: () => {},
        }),
        lastError: undefined,
      },
    };
    const { NativeMessagingTransport } = await import(
      '../../apps/extension/src/background/native-transport'
    );
    const transport = new NativeMessagingTransport();
    const pending = transport.exchange({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: {} });
    const assertion = expect(pending).rejects.toThrow(/timed out/i);
    await vi.advanceTimersByTimeAsync(300_000);
    await assertion;
  });
});
