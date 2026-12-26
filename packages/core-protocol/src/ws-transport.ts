import { ProtocolError, type RpcRequest, type Transport, type Version } from './client';
import { isRecord } from './schema-sanitizer';
import { assertTransportUrl } from './streamable-http';

export interface WebSocketTransportOptions {
  protocols?: string[];
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  binaryType?: BinaryType;
}

const DEFAULT_PROTOCOLS = ['mcp-v1'];
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 300_000;

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Zero-dependency WebSocket transport for MCP JSON-RPC.
 * Shares concurrent connect() attempts via a single in-flight Promise and never
 * queues outbound messages while disconnected.
 */
export class WebSocketTransport implements Transport {
  private readonly url: string;
  private readonly options: {
    protocols: string[];
    connectTimeoutMs: number;
    requestTimeoutMs: number;
    binaryType?: BinaryType;
  };
  private ws: WebSocket | null = null;
  private connectPromise: Promise<void> | null = null;
  private closing = false;
  private readonly pending = new Map<number, PendingCall>();
  private readonly closeListeners = new Set<() => void>();
  private readonly errorListeners = new Set<(err: Error) => void>();

  constructor(url: string, options: WebSocketTransportOptions = {}) {
    assertTransportUrl(new URL(url), true);
    this.url = url;
    this.options = {
      protocols: options.protocols ?? DEFAULT_PROTOCOLS,
      connectTimeoutMs: options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
      requestTimeoutMs: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      binaryType: options.binaryType,
    };
  }

  connect(): Promise<void> {
    if (this.isConnected()) {
      return Promise.resolve();
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.closing = false;

    const promise = new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        this.connectPromise = null;
        reject(err);
      };

      const finishResolve = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        this.connectPromise = null;
        resolve();
      };

      let ws: WebSocket;
      try {
        ws = new WebSocket(this.url, this.options.protocols);
      } catch (err) {
        finishReject(err instanceof Error ? err : new Error(String(err)));
        return;
      }

      if (this.options.binaryType) {
        ws.binaryType = this.options.binaryType;
      }
      this.ws = ws;

      timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          // Ignore close errors after timeout.
        }
        if (this.ws === ws) this.ws = null;
        finishReject(new Error(`WebSocket connection timeout after ${this.options.connectTimeoutMs}ms`));
      }, this.options.connectTimeoutMs);

      ws.onopen = () => {
        finishResolve();
      };

      ws.onerror = () => {
        const err = new Error('WebSocket connection failed');
        this.errorListeners.forEach(listener => listener(err));
        if (!settled) {
          if (this.ws === ws) this.ws = null;
          finishReject(err);
        }
      };

      ws.onmessage = event => {
        void this.handleMessage(event.data);
      };

      ws.onclose = () => {
        if (this.ws === ws) this.ws = null;
        this.rejectAllPending(new ProtocolError('Connection closed'));
        if (!settled) {
          finishReject(new Error('WebSocket closed before open'));
          return;
        }
        if (!this.closing) {
          this.closeListeners.forEach(listener => listener());
        }
      };
    });

    this.connectPromise = promise;
    return promise;
  }

  private async handleMessage(data: unknown): Promise<void> {
    let text: string;
    if (typeof data === 'string') {
      text = data;
    } else if (data instanceof ArrayBuffer) {
      text = new TextDecoder().decode(data);
    } else if (typeof Blob !== 'undefined' && data instanceof Blob) {
      text = await data.text();
    } else {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }

    if (isRecord(parsed) && typeof parsed.id === 'number') {
      const entry = this.pending.get(parsed.id);
      if (entry) {
        this.pending.delete(parsed.id);
        clearTimeout(entry.timer);
        entry.resolve(parsed);
      }
    }
  }

  private rejectAllPending(error: ProtocolError): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  async send(message: RpcRequest | Record<string, unknown>): Promise<void> {
    if (!this.isConnected() || !this.ws) {
      throw new Error('WebSocket is not connected');
    }
    this.ws.send(JSON.stringify(message));
  }

  async exchange(request: RpcRequest, _version: Version): Promise<unknown> {
    if (!this.isConnected() || !this.ws) {
      throw new Error('WebSocket is not connected');
    }

    if (request.id === undefined) {
      await this.send(request);
      return undefined;
    }

    const requestId = request.id;
    const responsePromise = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new ProtocolError(`MCP request timed out after ${this.options.requestTimeoutMs}ms`, -32001));
      }, this.options.requestTimeoutMs);
      this.pending.set(requestId, { resolve, reject, timer });
    });

    try {
      this.ws.send(JSON.stringify(request));
    } catch (error) {
      const entry = this.pending.get(requestId);
      if (entry) {
        this.pending.delete(requestId);
        clearTimeout(entry.timer);
      }
      throw error;
    }

    return responsePromise;
  }

  isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  onError(listener: (err: Error) => void): () => void {
    this.errorListeners.add(listener);
    return () => {
      this.errorListeners.delete(listener);
    };
  }

  async close(): Promise<void> {
    this.closing = true;
    const ws = this.ws;
    this.ws = null;
    this.connectPromise = null;
    this.rejectAllPending(new ProtocolError('Connection closed'));
    if (ws) {
      try {
        ws.close();
      } catch {
        // Ignore close errors.
      }
    }
  }
}
