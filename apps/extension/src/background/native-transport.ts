import type { RpcRequest, Transport } from '../../../../packages/core-protocol/src/client';

const REQUEST_TIMEOUT_MS = 300_000;
const MAX_NATIVE_MESSAGE_BYTES = 4 * 1024 * 1024;

export class NativeMessagingTransport implements Transport {
  private readonly port = chrome.runtime.connectNative('ai.mcpsuperassistant.bridge');
  private readonly pending = new Map<
    number,
    { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout>; bytes: number }
  >();
  constructor(onDisconnect?: () => void) {
    this.port.onMessage.addListener(msg => {
      if (!msg) return;
      if (typeof msg.id === 'number') {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        clearTimeout(entry.timer);
        entry.resolve(msg);
        this.pending.delete(msg.id);
        return;
      }
      // If the native host rejects an oversize/malformed frame with id: null, match
      // the oversize request first (if code === -32600), otherwise the most recently
      // dispatched request (the one parsed synchronously on stdin), not an older healthy call.
      if (msg.id === null && msg.error && this.pending.size > 0) {
        const entries = Array.from(this.pending.entries());
        let matchEntry =
          msg.error.code === -32600
            ? entries.find(([, v]) => v.bytes > MAX_NATIVE_MESSAGE_BYTES)
            : undefined;
        if (!matchEntry) {
          matchEntry = entries[entries.length - 1];
        }
        if (matchEntry) {
          const [matchId, entry] = matchEntry;
          clearTimeout(entry.timer);
          this.pending.delete(matchId);
          entry.resolve({ ...msg, id: matchId });
        }
      }
    });
    this.port.onDisconnect.addListener(() => {
      const error = new Error(chrome.runtime.lastError?.message || 'Native host disconnected');
      for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
      this.pending.clear();
      onDisconnect?.();
    });
  }
  async exchange(message: RpcRequest) {
    const serializedBytes = new TextEncoder().encode(JSON.stringify(message)).byteLength;
    if (serializedBytes > MAX_NATIVE_MESSAGE_BYTES) {
      throw new Error(`Native request exceeds ${MAX_NATIVE_MESSAGE_BYTES} byte limit`);
    }
    if (message.id === undefined) { this.port.postMessage(message); return; }
    const id = message.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`Native host request timed out after ${REQUEST_TIMEOUT_MS}ms`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer, bytes: serializedBytes });
      try { this.port.postMessage(message); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }
  close() { this.port.disconnect(); }
}

let pendingToken: Promise<string> | undefined;
export function installationToken() {
  pendingToken ??= chrome.storage.local.get('mcpLoopbackToken').then(async stored => {
    if (typeof stored.mcpLoopbackToken === 'string' && stored.mcpLoopbackToken) return stored.mcpLoopbackToken;
    const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('');
    await chrome.storage.local.set({ mcpLoopbackToken: token });
    return token;
  }).finally(() => { pendingToken = undefined; });
  return pendingToken;
}
