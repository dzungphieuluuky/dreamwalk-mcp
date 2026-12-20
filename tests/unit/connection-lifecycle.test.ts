import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ConnectionAttemptController,
  DEFAULT_SSE_URL,
  DEFAULT_STREAMABLE_HTTP_URL,
  DEFAULT_WEBSOCKET_URL,
  defaultServerUrlFor,
  resolveServerConfig,
} from '../../chrome-extension/src/background/connectionLifecycle';

describe('server config resolution', () => {
  it('derives the default URL from the resolved transport type', () => {
    expect(defaultServerUrlFor('sse')).toBe(DEFAULT_SSE_URL);
    expect(defaultServerUrlFor('websocket')).toBe(DEFAULT_WEBSOCKET_URL);
    expect(defaultServerUrlFor('streamable-http')).toBe(DEFAULT_STREAMABLE_HTTP_URL);

    // Stored connectionType overrides fallbackType AND drives the default URL when uri is unset.
    expect(resolveServerConfig({ mcpConnectionType: 'streamable-http' }, 'sse')).toEqual({
      uri: DEFAULT_STREAMABLE_HTTP_URL,
      connectionType: 'streamable-http',
    });
    expect(resolveServerConfig({ mcpConnectionType: 'websocket' }, 'sse')).toEqual({
      uri: DEFAULT_WEBSOCKET_URL,
      connectionType: 'websocket',
    });
    expect(resolveServerConfig({}, 'streamable-http')).toEqual({
      uri: DEFAULT_STREAMABLE_HTTP_URL,
      connectionType: 'streamable-http',
    });
    expect(
      resolveServerConfig({ mcpServerUrl: 'http://127.0.0.1:4000/mcp', mcpConnectionType: 'streamable-http' }, 'sse'),
    ).toEqual({
      uri: 'http://127.0.0.1:4000/mcp',
      connectionType: 'streamable-http',
    });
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
