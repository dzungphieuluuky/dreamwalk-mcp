import type { RpcRequest, Transport } from '../../../../packages/core-protocol/src/client';

export class NativeMessagingTransport implements Transport {
  private readonly port = chrome.runtime.connectNative('ai.mcpsuperassistant.bridge');
  private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  constructor() {
    this.port.onMessage.addListener(msg => {
      if (!msg || typeof msg.id !== 'number') return;
      this.pending.get(msg.id)?.resolve(msg);
      this.pending.delete(msg.id);
    });
    this.port.onDisconnect.addListener(() => {
      const error = new Error(chrome.runtime.lastError?.message || 'Native host disconnected');
      for (const pending of this.pending.values()) pending.reject(error);
      this.pending.clear();
    });
  }
  async exchange(message: RpcRequest) {
    if (message.id === undefined) { this.port.postMessage(message); return; }
    const id = message.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try { this.port.postMessage(message); }
      catch (error) { this.pending.delete(id); reject(error); }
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
