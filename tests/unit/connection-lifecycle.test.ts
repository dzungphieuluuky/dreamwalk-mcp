import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as connectionLifecycle from '../../chrome-extension/src/background/connectionLifecycle';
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

interface LifecycleBackoffOptions {
  baseMs?: number;
  maxMs?: number;
}

interface DisconnectOutcome {
  wasStable: boolean;
  attempts: number;
  nextDelayMs: number;
}

interface ControllerWithStability {
  readonly isStable?: boolean;
  readonly attempts: number;
  readonly isConnecting: boolean;
  readonly isWaitingRetry: boolean;
  beginAuto(resetCounter?: boolean): number | null;
  supersede(): number;
  markConnected?(id: number): boolean;
  recordDisconnect?(): DisconnectOutcome;
  scheduleDelayedReconnect?(delayMs: number, onRetry: () => void): boolean;
}

type ControllerCtorWithOpts = new (opts?: {
  minUptimeMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  now?: () => number;
}) => ControllerWithStability;

describe('ConnectionAttemptController minUptime stability gate', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('computes capped exponential backoff with computeReconnectBackoffMs', () => {
    const computeReconnectBackoffMs = (connectionLifecycle as Record<string, unknown>).computeReconnectBackoffMs as
      ((attempts: number, opts?: LifecycleBackoffOptions) => number) | undefined;
    expect(typeof computeReconnectBackoffMs).toBe('function');

    expect(computeReconnectBackoffMs!(0)).toBe(0);
    expect(computeReconnectBackoffMs!(-3)).toBe(0);
    expect(computeReconnectBackoffMs!(1)).toBe(1_000);
    expect(computeReconnectBackoffMs!(2)).toBe(2_000);
    expect(computeReconnectBackoffMs!(3)).toBe(4_000);
    expect(computeReconnectBackoffMs!(4)).toBe(8_000);
    expect(computeReconnectBackoffMs!(5)).toBe(16_000);
    expect(computeReconnectBackoffMs!(6)).toBe(30_000);
    expect(computeReconnectBackoffMs!(1000)).toBe(30_000);
    expect(computeReconnectBackoffMs!(2, { baseMs: 250, maxMs: 600 })).toBe(500);
    expect(computeReconnectBackoffMs!(3, { baseMs: 250, maxMs: 600 })).toBe(600);
  });

  it('does not reset attempts on flapping connections and escalates delayed reconnect backoff', () => {
    let clock = 1_000;
    const Ctor = ConnectionAttemptController as unknown as ControllerCtorWithOpts;
    const ctrl = new Ctor({ minUptimeMs: 10_000, baseBackoffMs: 1_000, maxBackoffMs: 30_000, now: () => clock });
    expect(typeof ctrl.markConnected).toBe('function');
    expect(typeof ctrl.recordDisconnect).toBe('function');
    expect(typeof ctrl.scheduleDelayedReconnect).toBe('function');

    const expectedDelays = [1_000, 2_000, 4_000];
    for (let i = 0; i < expectedDelays.length; i += 1) {
      const id = ctrl.beginAuto()!;
      expect(id).not.toBeNull();
      expect(ctrl.markConnected!(id)).toBe(true);
      expect(ctrl.isStable).toBe(false);

      clock += 500;
      vi.advanceTimersByTime(500);
      const outcome = ctrl.recordDisconnect!();
      expect(outcome).toEqual({
        wasStable: false,
        attempts: i + 1,
        nextDelayMs: expectedDelays[i],
      });

      const onRetry = vi.fn();
      expect(ctrl.scheduleDelayedReconnect!(outcome.nextDelayMs, onRetry)).toBe(true);
      vi.advanceTimersByTime(expectedDelays[i]! - 1);
      expect(onRetry).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(onRetry).toHaveBeenCalledTimes(1);
    }
  });

  it('resets attempts after minUptimeMs via stability timer and via wall-clock now() jump', () => {
    let clock = 5_000;
    const Ctor = ConnectionAttemptController as unknown as ControllerCtorWithOpts;
    const ctrl = new Ctor({ minUptimeMs: 10_000, baseBackoffMs: 1_000, maxBackoffMs: 30_000, now: () => clock });
    expect(typeof ctrl.markConnected).toBe('function');
    expect(typeof ctrl.recordDisconnect).toBe('function');

    // Path 1: timer fires at minUptimeMs.
    const first = ctrl.beginAuto()!;
    expect(ctrl.markConnected!(first)).toBe(true);
    expect(ctrl.attempts).toBe(1);
    clock += 10_000;
    vi.advanceTimersByTime(10_000);
    expect(ctrl.isStable).toBe(true);
    expect(ctrl.attempts).toBe(0);
    expect(ctrl.recordDisconnect!()).toEqual({ wasStable: true, attempts: 0, nextDelayMs: 0 });

    // Path 2: wall-clock jumps past minUptimeMs before timer fires.
    const second = ctrl.beginAuto()!;
    expect(ctrl.markConnected!(second)).toBe(true);
    expect(ctrl.attempts).toBe(1);
    clock += 12_000;
    expect(ctrl.recordDisconnect!()).toEqual({ wasStable: true, attempts: 0, nextDelayMs: 0 });
    expect(ctrl.attempts).toBe(0);
  });

  it('cancels pending scheduleDelayedReconnect timers and resets attempts on manual supersede()', () => {
    let clock = 0;
    const Ctor = ConnectionAttemptController as unknown as ControllerCtorWithOpts;
    const ctrl = new Ctor({ minUptimeMs: 10_000, baseBackoffMs: 1_000, maxBackoffMs: 30_000, now: () => clock });
    expect(typeof ctrl.markConnected).toBe('function');
    expect(typeof ctrl.recordDisconnect).toBe('function');
    expect(typeof ctrl.scheduleDelayedReconnect).toBe('function');

    const id = ctrl.beginAuto()!;
    expect(ctrl.markConnected!(id)).toBe(true);
    clock += 200;
    const outcome = ctrl.recordDisconnect!();
    const onRetry = vi.fn();
    expect(ctrl.scheduleDelayedReconnect!(outcome.nextDelayMs, onRetry)).toBe(true);

    const manual = ctrl.supersede();
    expect(ctrl.attempts).toBe(0);
    expect(ctrl.isWaitingRetry).toBe(false);
    vi.advanceTimersByTime(30_000);
    expect(onRetry).not.toHaveBeenCalled();
    expect(ctrl.isConnecting).toBe(true);
    expect(manual).toBeGreaterThan(id);
  });

  it('still engages backoff when a manual connect drops quickly before minUptimeMs', () => {
    let clock = 0;
    const Ctor = ConnectionAttemptController as unknown as ControllerCtorWithOpts;
    const ctrl = new Ctor({ minUptimeMs: 10_000, baseBackoffMs: 1_000, maxBackoffMs: 30_000, now: () => clock });
    expect(typeof ctrl.markConnected).toBe('function');
    expect(typeof ctrl.recordDisconnect).toBe('function');

    const manual = ctrl.supersede();
    expect(ctrl.markConnected!(manual)).toBe(true);
    clock += 50;
    vi.advanceTimersByTime(50);

    expect(ctrl.recordDisconnect!()).toEqual({
      wasStable: false,
      attempts: 1,
      nextDelayMs: 1_000,
    });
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
