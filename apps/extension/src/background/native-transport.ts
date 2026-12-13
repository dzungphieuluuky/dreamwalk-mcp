import type { RpcRequest, Transport } from '../../../../packages/core-protocol/src/client';

const REQUEST_TIMEOUT_MS = 300_000;

export class NativeMessagingTransport implements Transport {
  private readonly port = chrome.runtime.connectNative('ai.mcpsuperassistant.bridge');
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
  constructor() {
    this.port.onMessage.addListener(msg => {
      if (!msg || typeof msg.id !== 'number') return;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      entry.resolve(msg);
      this.pending.delete(msg.id);
    });
    this.port.onDisconnect.addListener(() => {
      const error = new Error(chrome.runtime.lastError?.message || 'Native host disconnected');
      for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
      this.pending.clear();
    });
  }
  async exchange(message: RpcRequest) {
    if (message.id === undefined) { this.port.postMessage(message); return; }
    const id = message.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`Native host request timed out after ${REQUEST_TIMEOUT_MS}ms`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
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
