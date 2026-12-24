import { McpCallError } from '../../../../packages/core-protocol/src/call-error';
import type { RpcRequest, Transport } from '../../../../packages/core-protocol/src/client';

const REQUEST_TIMEOUT_MS = 300_000;
const MAX_NATIVE_MESSAGE_BYTES = 4 * 1024 * 1024;

export class NativeMessagingTransport implements Transport {
  private readonly port = chrome.runtime.connectNative('ai.dreamwalk.bridge');
  private readonly pending = new Map<
    string | number,
    { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }
  >();
  private closed = false;
  private readonly onDisconnect?: () => void;

  constructor(onDisconnect?: () => void) {
    this.onDisconnect = onDisconnect;
    this.port.onMessage.addListener(msg => {
      if (!msg) return;
      if (typeof msg.id === 'number' || typeof msg.id === 'string') {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        clearTimeout(entry.timer);
        this.pending.delete(msg.id);
        entry.resolve(msg);
        return;
      }
      // Only correlate an uncorrelated (id: null or missing id) protocol error when a single request is in flight.
      // When multiple requests are pending, we cannot know which one failed: fail all
      // in-flight calls explicitly as ambiguous and tear down the port so nothing hangs.
      if ((msg.id === null || msg.id === undefined) && msg.error) {
        if (this.pending.size === 1) {
          const [[matchId, entry]] = Array.from(this.pending.entries());
          clearTimeout(entry.timer);
          this.pending.delete(matchId);
          entry.resolve({ ...msg, id: matchId });
        } else if (this.pending.size > 1) {
          const detail =
            typeof msg.error?.message === 'string' && msg.error.message
              ? msg.error.message
              : 'Uncorrelated native protocol error';
          this.teardown(
            new McpCallError(
              'unknown_outcome',
              `Ambiguous native protocol error while multiple requests were in flight (outcome unknown; do not retry automatically): ${detail}`,
            ),
            true,
          );
        }
      }
    });
    this.port.onDisconnect.addListener(() => {
      const error = new Error(chrome.runtime.lastError?.message || 'Native host disconnected');
      this.teardown(error, false);
    });
  }

  private teardown(error: Error, disconnectPort: boolean) {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    if (disconnectPort) {
      try {
        this.port.disconnect();
      } catch {
        /* ignore */
      }
    }
    this.onDisconnect?.();
  }

  async exchange(message: RpcRequest) {
    if (this.closed) {
      throw new Error('Native host transport is closed');
    }
    const serializedBytes = new TextEncoder().encode(JSON.stringify(message)).byteLength;
    if (serializedBytes > MAX_NATIVE_MESSAGE_BYTES) {
      throw new Error(`Native request exceeds ${MAX_NATIVE_MESSAGE_BYTES} byte limit`);
    }
    if (message.id === undefined) {
      this.port.postMessage(message);
      return;
    }
    const id = message.id;
    if (this.pending.has(id)) {
      throw new Error(`Duplicate in-flight native request id: ${id}`);
    }
    return new Promise((resolve, reject) => {
      const entry = {
        resolve,
        reject,
        timer: setTimeout(() => {
          if (this.pending.get(id) === entry) {
            this.pending.delete(id);
            reject(new McpCallError('timeout', `Native host request timed out after ${REQUEST_TIMEOUT_MS}ms`));
          }
        }, REQUEST_TIMEOUT_MS),
      };
      this.pending.set(id, entry);
      try {
        this.port.postMessage(message);
      } catch (error) {
        clearTimeout(entry.timer);
        if (this.pending.get(id) === entry) this.pending.delete(id);
        reject(error);
      }
    });
  }

  close() {
    this.teardown(new Error('Native host transport closed'), true);
  }
}

let pendingToken: Promise<string> | undefined;
export function installationToken() {
  pendingToken ??= chrome.storage.local
    .get('mcpLoopbackToken')
    .then(async stored => {
      if (typeof stored.mcpLoopbackToken === 'string' && stored.mcpLoopbackToken) return stored.mcpLoopbackToken;
      const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), byte =>
        byte.toString(16).padStart(2, '0'),
      ).join('');
      await chrome.storage.local.set({ mcpLoopbackToken: token });
      return token;
    })
    .finally(() => {
      pendingToken = undefined;
    });
  return pendingToken;
}
