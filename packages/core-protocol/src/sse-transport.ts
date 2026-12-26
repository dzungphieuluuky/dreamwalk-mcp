import { ProtocolError, type RpcRequest, type Transport, type Version } from './client';
import { isRecord } from './schema-sanitizer';
import { assertTransportUrl, isLoopback } from './streamable-http';

export interface SseTransportOptions {
  token?: string;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 300_000;

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Legacy MCP HTTP+SSE transport (zero external dependencies).
 * Opens a GET text/event-stream for server->client events and POSTs JSON-RPC
 * requests to the URL announced by the initial `event: endpoint` frame.
 */
export class SseTransport implements Transport {
  private readonly url: URL;
  private readonly auth: Record<string, string> = {};
  private readonly connectTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private postEndpoint: string | null = null;
  private connected = false;
  private closing = false;
  private abortController: AbortController | null = null;
  private reader: ReadableStreamDefaultReader<string> | null = null;
  private readonly pending = new Map<number, PendingCall>();
  private readonly streamLossListeners = new Set<() => void>();
  private readonly closeListeners = new Set<() => void>();

  constructor(endpoint: string, opts: SseTransportOptions = {}) {
    this.url = new URL(endpoint);
    assertTransportUrl(this.url);
    if (opts.token && isLoopback(this.url)) this.auth.Authorization = 'Bearer ' + opts.token;
    this.connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  async connect(): Promise<void> {
    if (this.isConnected()) return;

    this.closing = false;
    const controller = new AbortController();
    this.abortController = controller;

    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    let connectSettled = false;

    const endpointPromise = new Promise<string>((resolve, reject) => {
      connectTimer = setTimeout(() => {
        if (connectSettled) return;
        connectSettled = true;
        controller.abort();
        reject(new ProtocolError(`SSE connection timed out after ${this.connectTimeoutMs}ms`, -32001));
      }, this.connectTimeoutMs);

      const fail = (err: unknown) => {
        if (connectSettled) return;
        connectSettled = true;
        clearTimeout(connectTimer);
        controller.abort();
        reject(err instanceof Error ? err : new ProtocolError(String(err)));
      };

      const succeed = (resolvedEndpoint: string) => {
        if (connectSettled) return;
        connectSettled = true;
        clearTimeout(connectTimer);
        resolve(resolvedEndpoint);
      };

      fetch(this.url.toString(), {
        method: 'GET',
        headers: { ...this.auth, Accept: 'text/event-stream' },
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
        signal: controller.signal,
      })
        .then(async response => {
          if (!response.ok) {
            throw new ProtocolError(`SSE connection failed with HTTP ${response.status}`);
          }
          if (!response.body) {
            throw new ProtocolError('SSE response missing body stream');
          }
          const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
          this.reader = reader;

          void this.readLoop(reader, succeed, fail);
        })
        .catch(fail);
    });

    try {
      const resolved = await endpointPromise;
      this.postEndpoint = resolved;
      this.connected = true;
    } catch (error) {
      this.connected = false;
      this.postEndpoint = null;
      if (this.abortController === controller) {
        this.abortController = null;
      }
      throw error;
    }
  }

  private async readLoop(
    reader: ReadableStreamDefaultReader<string>,
    onEndpoint: (resolved: string) => void,
    onConnectFail: (err: unknown) => void,
  ): Promise<void> {
    let buffer = '';
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += chunk.value;
        for (;;) {
          const separator = /\r?\n\r?\n/.exec(buffer);
          if (!separator) break;
          const frame = buffer.slice(0, separator.index);
          buffer = buffer.slice(separator.index + separator[0].length);
          if (!this.handleFrame(frame, onEndpoint, onConnectFail)) {
            await reader.cancel().catch(() => {});
            return;
          }
        }
      }
      // Stream ended cleanly from server side.
      if (!this.closing) {
        if (!this.connected) {
          onConnectFail(new ProtocolError('SSE stream closed before endpoint event'));
        } else {
          this.handleUnexpectedStreamLoss(new ProtocolError('SSE stream closed unexpectedly'));
        }
      }
    } catch (error) {
      if (!this.closing) {
        if (!this.connected) {
          onConnectFail(error);
        } else {
          this.handleUnexpectedStreamLoss(
            error instanceof ProtocolError ? error : new ProtocolError('SSE stream error'),
          );
        }
      }
    } finally {
      if (this.reader === reader) this.reader = null;
    }
  }

  private handleFrame(
    frame: string,
    onEndpoint: (resolved: string) => void,
    onConnectFail: (err: unknown) => void,
  ): boolean {
    let eventName = 'message';
    const dataLines: string[] = [];

    for (const line of frame.split(/\r?\n/)) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }

    if (dataLines.length === 0) return true;
    const data = dataLines.join('\n');

    if (eventName === 'endpoint') {
      // Ignore subsequent endpoint frames so a mid-session event cannot hijack postEndpoint.
      if (this.postEndpoint !== null) return true;

      let resolvedUrl: URL;
      try {
        resolvedUrl = new URL(data.trim(), this.url);
      } catch {
        if (!this.connected) {
          onConnectFail(new ProtocolError('Invalid SSE endpoint URL'));
          return false;
        }
        return true;
      }

      if (
        (resolvedUrl.protocol !== 'http:' && resolvedUrl.protocol !== 'https:') ||
        resolvedUrl.origin !== this.url.origin
      ) {
        if (!this.connected) {
          onConnectFail(new ProtocolError(`Disallowed SSE endpoint URL: ${resolvedUrl.toString()}`));
          return false;
        }
        return true;
      }

      const resolved = resolvedUrl.toString();
      this.postEndpoint = resolved;
      onEndpoint(resolved);
      return true;
    }

    if (eventName === 'message') {
      try {
        const parsed: unknown = JSON.parse(data);
        if (isRecord(parsed) && typeof parsed.id === 'number') {
          const entry = this.pending.get(parsed.id);
          if (entry) {
            this.pending.delete(parsed.id);
            clearTimeout(entry.timer);
            entry.resolve(parsed);
          }
        }
      } catch {
        // Ignore malformed JSON frames.
      }
    }

    return true;
  }

  private handleUnexpectedStreamLoss(error: ProtocolError): void {
    this.connected = false;
    this.postEndpoint = null;
    this.abortController = null;
    this.rejectAllPending(error);
    this.streamLossListeners.forEach(listener => listener());
    this.closeListeners.forEach(listener => listener());
  }

  private rejectAllPending(error: ProtocolError): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  async exchange(request: RpcRequest, _version: Version): Promise<unknown> {
    if (!this.connected || !this.postEndpoint) {
      throw new Error('SSE transport is not connected');
    }

    const endpoint = this.postEndpoint;
    const requestId = request.id;

    let responsePromise: Promise<unknown> | undefined;
    if (typeof requestId === 'number') {
      responsePromise = new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(requestId);
          reject(new ProtocolError(`MCP request timed out after ${this.requestTimeoutMs}ms`, -32001));
        }, this.requestTimeoutMs);
        this.pending.set(requestId, { resolve, reject, timer });
      });
      // Prevent unhandled rejection if POST itself fails before awaiting responsePromise.
      responsePromise.catch(() => {});
    }

    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          ...this.auth,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify(request),
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
      });
    } catch (error) {
      if (typeof requestId === 'number') {
        const entry = this.pending.get(requestId);
        if (entry) {
          this.pending.delete(requestId);
          clearTimeout(entry.timer);
        }
      }
      throw error;
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (typeof requestId === 'number') {
        const entry = this.pending.get(requestId);
        if (entry) {
          this.pending.delete(requestId);
          clearTimeout(entry.timer);
        }
      }
      throw new ProtocolError(`HTTP ${response.status}`);
    }

    if (requestId === undefined) {
      await response.body?.cancel().catch(() => {});
      return undefined;
    }

    const contentType = response.headers.get('Content-Type') ?? '';
    if (response.status === 200 && contentType.includes('application/json')) {
      const entry = this.pending.get(requestId);
      if (entry) {
        this.pending.delete(requestId);
        clearTimeout(entry.timer);
      }
      return response.json();
    }

    await response.body?.cancel().catch(() => {});
    return responsePromise;
  }

  onStreamLoss(listener: () => void): () => void {
    this.streamLossListeners.add(listener);
    return () => {
      this.streamLossListeners.delete(listener);
    };
  }

  onClose(listener: () => void): () => void {
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  isConnected(): boolean {
    return this.connected && this.postEndpoint !== null;
  }

  async close(): Promise<void> {
    if (this.closing && !this.connected && !this.abortController && !this.reader) {
      return;
    }
    this.closing = true;
    const wasConnected = this.connected;
    this.connected = false;
    this.postEndpoint = null;

    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }

    if (this.reader) {
      const reader = this.reader;
      this.reader = null;
      await reader.cancel().catch(() => {});
    }

    this.rejectAllPending(new ProtocolError('Connection closed'));

    if (wasConnected) {
      this.closeListeners.forEach(listener => listener());
    }
  }
}
