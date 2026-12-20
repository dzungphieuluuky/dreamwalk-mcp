import { afterEach, expect, it, vi } from 'vitest';
import { ContextBridge } from '../../pages/content/src/core/context-bridge';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each([['mcp:call-tool', 1], ['ping', 2]] as const)('dispatch count after a lost %s reply', async (type, count) => {
  vi.useFakeTimers();
  const sendMessage = vi.fn();
  const onMessage = { addListener: vi.fn(), removeListener: vi.fn() };
  vi.stubGlobal('chrome', { runtime: { id: 'test', getManifest: vi.fn(), onMessage, sendMessage } });
  const bridge = new ContextBridge({ maxRetries: 1 });
  bridge.initialize();
  const failure = expect(bridge.sendMessage('background', type, {}, { timeout: 100 })).rejects.toThrow(/timeout/);
  await vi.advanceTimersByTimeAsync(2000);
  await failure;
  expect(sendMessage).toHaveBeenCalledTimes(count);
  bridge.cleanup();
  expect(onMessage.removeListener).toHaveBeenCalledWith(onMessage.addListener.mock.calls[0][0]);
  expect(vi.getTimerCount()).toBe(0);
});
