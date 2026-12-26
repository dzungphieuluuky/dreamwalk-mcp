import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ConnectionAttemptController,
  DEFAULT_STREAMABLE_HTTP_URL,
  defaultServerUrlFor,
  resolveServerConfig,
  validateProxyTokenUpdate,
} from '../../chrome-extension/src/background/connectionLifecycle';
import { DEFAULT_STREAMABLE_HTTP_URI } from '../../chrome-extension/src/mcpclient/config/defaults';

interface ProxyHandle {
  start(): Promise<{ host: string; port: number; endpoint: string }>;
  close(): Promise<void>;
}

interface ManagerHandle {
  close(): Promise<void>;
}

describe('server config resolution', () => {
  it('derives the default URL from the resolved transport type', () => {
    expect(defaultServerUrlFor('sse')).toBe('http://localhost:3006/sse');
    expect(defaultServerUrlFor('websocket')).toBe('ws://localhost:3006/message');
    expect(defaultServerUrlFor('streamable-http')).toBe('http://localhost:3006/mcp');
    expect(DEFAULT_STREAMABLE_HTTP_URI).toBe('http://localhost:3006/mcp');

    // Stored connectionType overrides fallbackType AND drives the default URL when uri is unset.
    expect(resolveServerConfig({ mcpConnectionType: 'streamable-http' }, 'sse')).toEqual({
      uri: 'http://localhost:3006/mcp',
      connectionType: 'streamable-http',
    });
    expect(resolveServerConfig({ mcpConnectionType: 'websocket' }, 'sse')).toEqual({
      uri: 'ws://localhost:3006/message',
      connectionType: 'websocket',
    });
    expect(resolveServerConfig({}, 'streamable-http')).toEqual({
      uri: 'http://localhost:3006/mcp',
      connectionType: 'streamable-http',
    });
    expect(
      resolveServerConfig({ mcpServerUrl: 'http://127.0.0.1:4000/mcp', mcpConnectionType: 'streamable-http' }, 'sse'),
    ).toEqual({
      uri: 'http://127.0.0.1:4000/mcp',
      connectionType: 'streamable-http',
    });
  });

  it('serves initialize POST on the DEFAULT_STREAMABLE_HTTP_URL pathname', async () => {
    const { DreamwalkServerManager } = (await import(
      pathToFileURL(resolve('scripts/proxy/server-manager.mjs')).href
    )) as {
      DreamwalkServerManager: new () => ManagerHandle;
    };
    const { createProxyServer } = (await import(pathToFileURL(resolve('scripts/proxy/transports.mjs')).href)) as {
      createProxyServer(opts: {
        manager: ManagerHandle;
        host?: string;
        port?: number;
        outputTransport: 'streamableHttp';
      }): ProxyHandle;
    };

    const manager = new DreamwalkServerManager();
    const proxy = createProxyServer({
      manager,
      host: '127.0.0.1',
      port: 0,
      outputTransport: 'streamableHttp',
    });

    try {
      const { port } = await proxy.start();
      const { pathname } = new URL(DEFAULT_STREAMABLE_HTTP_URL);
      expect(pathname).toBe('/mcp');

      const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26' },
        }),
      });

      expect(res.status).toBe(200);
      const payload = (await res.json()) as { result?: { serverInfo?: { name?: string } } };
      expect(payload.result?.serverInfo?.name).toBe('dreamwalk-proxy');
    } finally {
      await proxy.close();
      await manager.close();
    }
  });
});

describe('ConnectionAttemptController', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('prevents overlapping auto attempts while a lock or backoff timer is active', () => {
    const ctrl = new ConnectionAttemptController();
    const first = ctrl.beginAuto();
    expect(first).not.toBeNull();
    expect(ctrl.isConnecting).toBe(true);
    expect(ctrl.beginAuto()).toBeNull();

    const onRetry = vi.fn();
    expect(ctrl.scheduleRetry(first!, 5000, onRetry)).toBe(true);
    expect(ctrl.isConnecting).toBe(true);
    expect(ctrl.beginAuto()).toBeNull();

    vi.advanceTimersByTime(5000);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(ctrl.isConnecting).toBe(false);
  });

  it('prevents a superseded attempt to the same endpoint from clearing the lock or retrying', () => {
    const ctrl = new ConnectionAttemptController();
    const autoAttempt = ctrl.beginAuto()!;
    const onStaleRetry = vi.fn();
    ctrl.scheduleRetry(autoAttempt, 5000, onStaleRetry);

    // Manual reconnect to the exact same endpoint supersedes the pending backoff.
    const manualAttempt = ctrl.supersede();
    expect(ctrl.isCurrent(autoAttempt)).toBe(false);
    expect(ctrl.isCurrent(manualAttempt)).toBe(true);
    expect(ctrl.isConnecting).toBe(true);

    // Advancing past the old backoff timer must not fire or release the manual lock.
    vi.advanceTimersByTime(10_000);
    expect(onStaleRetry).not.toHaveBeenCalled();
    expect(ctrl.isConnecting).toBe(true);
    expect(ctrl.isCurrent(manualAttempt)).toBe(true);

    // Late finish/scheduleRetry from the superseded attempt is ignored.
    ctrl.finish(autoAttempt);
    expect(ctrl.isConnecting).toBe(true);
    expect(ctrl.scheduleRetry(autoAttempt, 1000, onStaleRetry)).toBe(false);

    // Only the current owner can release the lock.
    ctrl.finish(manualAttempt, true);
    expect(ctrl.isConnecting).toBe(false);
    expect(ctrl.attempts).toBe(0);
  });

  it('lets a second manual reconnect supersede the first', () => {
    const ctrl = new ConnectionAttemptController();
    const firstManual = ctrl.supersede();
    const secondManual = ctrl.supersede();

    expect(ctrl.isCurrent(firstManual)).toBe(false);
    expect(ctrl.isCurrent(secondManual)).toBe(true);

    ctrl.finish(firstManual, true);
    expect(ctrl.isConnecting).toBe(true);

    ctrl.finish(secondManual, true);
    expect(ctrl.isConnecting).toBe(false);
  });
});

describe('validateProxyTokenUpdate', () => {
  const loopback = new URL('http://127.0.0.1:3006/sse');
  const remote = new URL('https://example.org/sse');

  it('returns unchanged when proxyToken is undefined', () => {
    expect(validateProxyTokenUpdate({ isOptionsPage: false, parsedUrl: remote, proxyToken: undefined })).toBe(
      'unchanged',
    );
  });

  it('rejects non-options senders and non-string tokens', () => {
    expect(() => validateProxyTokenUpdate({ isOptionsPage: false, parsedUrl: loopback, proxyToken: 'secret' })).toThrow(
      'Only extension options can change the proxy token',
    );
    expect(() => validateProxyTokenUpdate({ isOptionsPage: false, parsedUrl: loopback, proxyToken: '' })).toThrow(
      'Only extension options can change the proxy token',
    );
    expect(() => validateProxyTokenUpdate({ isOptionsPage: true, parsedUrl: loopback, proxyToken: 123 })).toThrow(
      'Only extension options can change the proxy token',
    );
  });

  it('rejects remote URLs and tokens with spaces or control characters', () => {
    expect(() => validateProxyTokenUpdate({ isOptionsPage: true, parsedUrl: remote, proxyToken: 'secret' })).toThrow(
      'Use a loopback URL and a proxy token without spaces or control characters',
    );
    for (const bad of ['has space', 'has\ttab', 'has\nnewline', 'del\x7f']) {
      expect(() => validateProxyTokenUpdate({ isOptionsPage: true, parsedUrl: loopback, proxyToken: bad })).toThrow(
        'Use a loopback URL and a proxy token without spaces or control characters',
      );
    }
  });

  it('accepts a loopback URL with printable ASCII token or empty string from options', () => {
    expect(
      validateProxyTokenUpdate({ isOptionsPage: true, parsedUrl: loopback, proxyToken: 'local-secret_123!' }),
    ).toBe('set');
    expect(validateProxyTokenUpdate({ isOptionsPage: true, parsedUrl: remote, proxyToken: '' })).toBe('clear');
  });
});
