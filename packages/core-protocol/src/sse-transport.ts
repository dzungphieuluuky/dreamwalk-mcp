import { ProtocolError, type RpcRequest, type Transport, type Version } from './client';
import { isRecord } from './schema-sanitizer';
import { assertTransportUrl, isLoopback } from './streamable-http';

export interface SseTransportOptions {
  token?: string;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  maxResumeAttempts?: number;
  resumeRetryMs?: number;
  resumeConnectTimeoutMs?: number;
  minResumeUptimeMs?: number;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 300_000;
const DEFAULT_MAX_RESUME_ATTEMPTS = 3;
const DEFAULT_RESUME_RETRY_MS = 300;
const DEFAULT_MIN_RESUME_UPTIME_MS = 5_000;
const MIN_RETRY_MS = 10;
const MAX_RETRY_MS = 30_000;
const MAX_RESUME_BACKOFF_MS = 5_000;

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
  private readonly maxResumeAttempts: number;
  private readonly resumeConnectTimeoutMs: number;
  private readonly minResumeUptimeMs: number;
  private postEndpoint: string | null = null;
  private sessionId: string | null = null;
  private lastEventId: string | null = null;
  private retryMs: number;
  private resumeAttempts = 0;
  private resumeTimer: ReturnType<typeof setTimeout> | null = null;
  private cancelResumeSleep: (() => void) | null = null;
  private streamOpenedAt = 0;
  private receivedMessageOnStream = false;
  private connected = false;
  private closing = false;
  private resuming = false;
  private abortController: AbortController | null = null;
  private reader: ReadableStreamDefaultReader<string> | null = null;
  private readonly pending = new Map<number, PendingCall>();
  private readonly inFlightPosts = new Set<AbortController>();
  private readonly streamLossListeners = new Set<() => void>();
  private readonly closeListeners = new Set<() => void>();

  constructor(endpoint: string, opts: SseTransportOptions = {}) {
    this.url = new URL(endpoint);
    assertTransportUrl(this.url);
    if (opts.token && isLoopback(this.url)) this.auth.Authorization = 'Bearer ' + opts.token;
    this.connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.maxResumeAttempts = opts.maxResumeAttempts ?? DEFAULT_MAX_RESUME_ATTEMPTS;
    this.retryMs = opts.resumeRetryMs ?? DEFAULT_RESUME_RETRY_MS;
    this.resumeConnectTimeoutMs = opts.resumeConnectTimeoutMs ?? Math.min(this.connectTimeoutMs, 3_000);
    this.minResumeUptimeMs = opts.minResumeUptimeMs ?? DEFAULT_MIN_RESUME_UPTIME_MS;
  }

  getLastEventId(): string | null {
    return this.lastEventId;
  }

  async connect(): Promise<void> {
    if (this.isConnected()) return;

    this.closing = false;
    this.sessionId = null;
    this.lastEventId = null;
    this.resumeAttempts = 0;
    this.receivedMessageOnStream = false;
    this.streamOpenedAt = 0;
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
          this.sessionId = response.headers.get('Mcp-Session-Id');
          this.streamOpenedAt = Date.now();
          this.receivedMessageOnStream = false;
          this.resumeAttempts = 0;
          const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
          this.reader = reader;

          void this.readLoop(reader, succeed, fail, false);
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
    isResume = false,
  ): Promise<void> {
    let buffer = '';
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += chunk.value;
        const sep = /\r?\n\r?\n/g;
        let cursor = 0;
        sep.lastIndex = 0;
        let shouldReturn = false;
        for (;;) {
          const separator = sep.exec(buffer);
          if (!separator) break;
          const frame = buffer.slice(cursor, separator.index);
          cursor = separator.index + separator[0].length;
          if (!this.handleFrame(frame, onEndpoint, onConnectFail, isResume)) {
            shouldReturn = true;
            break;
          }
        }
        if (cursor > 0) buffer = buffer.slice(cursor);
        if (shouldReturn) {
          await reader.cancel().catch(() => {});
          if (isResume && this.connected && !this.closing) {
            this.handleUnexpectedStreamLoss(new ProtocolError('SSE session endpoint changed during resume'));
          }
          return;
        }
      }
      // Stream ended cleanly from server side.
      if (!this.closing) {
        if (!this.connected) {
          onConnectFail(new ProtocolError('SSE stream closed before endpoint event'));
        } else {
          this.onStreamDropped(new ProtocolError('SSE stream closed unexpectedly'));
        }
      }
    } catch (error) {
      if (!this.closing) {
        if (!this.connected) {
          onConnectFail(error);
        } else {
          this.onStreamDropped(error instanceof ProtocolError ? error : new ProtocolError('SSE stream error'));
        }
      }
    } finally {
      if (this.reader === reader) this.reader = null;
    }
  }

  private onStreamDropped(error: ProtocolError): void {
    if (this.lastEventId === null || this.maxResumeAttempts <= 0) {
      this.handleUnexpectedStreamLoss(error);
      return;
    }
    if (this.receivedMessageOnStream || Date.now() - this.streamOpenedAt >= this.minResumeUptimeMs) {
      this.resumeAttempts = 0;
    }
    void this.attemptResume(error);
  }

  private sleepForResume(delayMs: number): Promise<boolean> {
    if (this.closing) return Promise.resolve(false);
    return new Promise<boolean>(resolve => {
      let settled = false;
      const done = (proceed: boolean) => {
        if (settled) return;
        settled = true;
        if (this.resumeTimer !== null) {
          clearTimeout(this.resumeTimer);
          this.resumeTimer = null;
        }
        if (this.cancelResumeSleep === cancel) {
          this.cancelResumeSleep = null;
        }
        resolve(proceed);
      };
      const cancel = () => done(false);
      this.cancelResumeSleep = cancel;
      this.resumeTimer = setTimeout(() => done(!this.closing), delayMs);
    });
  }

  private async attemptResume(initialError: ProtocolError): Promise<void> {
    if (this.resuming || this.closing || !this.connected) return;
    this.resuming = true;
    this.abortController = null;
    this.reader = null;
    let lastErr = initialError;

    try {
      while (!this.closing && this.resumeAttempts < this.maxResumeAttempts) {
        const lastEventId = this.lastEventId;
        if (lastEventId === null) break;

        this.resumeAttempts += 1;
        const delayMs = Math.min(this.retryMs * this.resumeAttempts, MAX_RESUME_BACKOFF_MS);
        const shouldProceed = await this.sleepForResume(delayMs);
        if (!shouldProceed || this.closing || !this.connected) return;

        const controller = new AbortController();
        this.abortController = controller;
        const timeout = setTimeout(() => controller.abort(), this.resumeConnectTimeoutMs);

        try {
          const response = await fetch(this.url.toString(), {
            method: 'GET',
            headers: {
              ...this.auth,
              Accept: 'text/event-stream',
              'Last-Event-ID': lastEventId,
            },
            redirect: 'error',
            credentials: 'omit',
            cache: 'no-store',
            signal: controller.signal,
          });

          if (!response.ok) {
            await response.body?.cancel().catch(() => {});
            lastErr = new ProtocolError(`SSE resume failed with HTTP ${response.status}`);
            if (response.status === 401 || response.status === 403 || response.status === 404) {
              break;
            }
            continue;
          }

          const resumedSession = response.headers.get('Mcp-Session-Id');
          if (this.sessionId !== null && resumedSession !== this.sessionId) {
            await response.body?.cancel().catch(() => {});
            lastErr = new ProtocolError('SSE session changed during resume');
            break;
          }

          if (!response.body) {
            lastErr = new ProtocolError('SSE resume response missing body stream');
            continue;
          }

          if (this.closing || !this.connected) {
            await response.body.cancel().catch(() => {});
            return;
          }

          this.streamOpenedAt = Date.now();
          this.receivedMessageOnStream = false;
          const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
          this.reader = reader;
          void this.readLoop(
            reader,
            () => {},
            () => {},
            true,
          );
          return;
        } catch (error) {
          if (this.closing) return;
          lastErr = error instanceof ProtocolError ? error : new ProtocolError('SSE resume failed');
        } finally {
          clearTimeout(timeout);
          if (this.abortController === controller && !this.reader) {
            this.abortController = null;
          }
        }
      }

      if (!this.closing && this.connected) {
        this.handleUnexpectedStreamLoss(lastErr);
      }
    } finally {
      this.resuming = false;
    }
  }

  private handleFrame(
    frame: string,
    onEndpoint: (resolved: string) => void,
    onConnectFail: (err: unknown) => void,
    isResume = false,
  ): boolean {
    let eventName = 'message';
    const dataLines: string[] = [];

    for (const line of frame.split(/\r?\n/)) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('id:')) {
        const rawId = line.slice(3).trimStart();
        if (!rawId.includes('\0')) {
          this.lastEventId = rawId;
        }
      } else if (line.startsWith('retry:')) {
        const rawRetry = line.slice(6).trim();
        if (/^\d+$/.test(rawRetry)) {
          this.retryMs = Math.max(MIN_RETRY_MS, Math.min(MAX_RETRY_MS, Number(rawRetry)));
        }
      } else if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }

    if (dataLines.length === 0) return true;
    const data = dataLines.join('\n');

    if (eventName === 'endpoint') {
      if (this.postEndpoint !== null) {
        if (!isResume) return true;
        let resumedUrl: URL;
        try {
          resumedUrl = new URL(data.trim(), this.url);
        } catch {
          return false;
        }
        if (
          (resumedUrl.protocol !== 'http:' && resumedUrl.protocol !== 'https:') ||
          resumedUrl.origin !== this.url.origin ||
          resumedUrl.toString() !== this.postEndpoint
        ) {
          return false;
        }
        return true;
      }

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
        this.receivedMessageOnStream = true;
        this.resumeAttempts = 0;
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
    for (const controller of this.inFlightPosts) {
      controller.abort();
    }
    this.inFlightPosts.clear();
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
    const postController = new AbortController();
    this.inFlightPosts.add(postController);
    let postTimedOut = false;
    let notificationTimer: ReturnType<typeof setTimeout> | null = null;

    let responsePromise: Promise<unknown> | undefined;
    if (typeof requestId === 'number') {
      responsePromise = new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => {
          postTimedOut = true;
          postController.abort();
          this.pending.delete(requestId);
          reject(new ProtocolError(`MCP request timed out after ${this.requestTimeoutMs}ms`, -32001));
        }, this.requestTimeoutMs);
        this.pending.set(requestId, { resolve, reject, timer });
      });
      // Prevent unhandled rejection if POST itself fails before awaiting responsePromise.
      responsePromise.catch(() => {});
    } else {
      notificationTimer = setTimeout(() => {
        postTimedOut = true;
        postController.abort();
      }, this.requestTimeoutMs);
    }

    const clearPending = () => {
      if (typeof requestId === 'number') {
        const entry = this.pending.get(requestId);
        if (entry) {
          this.pending.delete(requestId);
          clearTimeout(entry.timer);
        }
      }
    };

    const normalizePostError = (error: unknown): unknown => {
      clearPending();
      if (postTimedOut) {
        return new ProtocolError(`MCP request timed out after ${this.requestTimeoutMs}ms`, -32001);
      }
      if (this.closing || !this.connected) {
        return new ProtocolError('Connection closed');
      }
      return error;
    };

    let response: Response;
    let jsonResult: { value: unknown } | undefined;
    try {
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
          signal: postController.signal,
        });
      } catch (error) {
        throw normalizePostError(error);
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        clearPending();
        throw new ProtocolError(`HTTP ${response.status}`);
      }

      if (requestId === undefined) {
        await response.body?.cancel().catch(() => {});
        return undefined;
      }

      const contentType = response.headers.get('Content-Type') ?? '';
      if (response.status === 200 && contentType.includes('application/json')) {
        try {
          const data = await response.json();
          clearPending();
          jsonResult = { value: data };
        } catch (error) {
          throw normalizePostError(error);
        }
      } else {
        await response.body?.cancel().catch(() => {});
      }
    } finally {
      if (notificationTimer !== null) {
        clearTimeout(notificationTimer);
      }
      this.inFlightPosts.delete(postController);
    }

    if (jsonResult) {
      return jsonResult.value;
    }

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
    if (
      this.closing &&
      !this.connected &&
      !this.abortController &&
      !this.reader &&
      this.resumeTimer === null &&
      this.cancelResumeSleep === null &&
      this.inFlightPosts.size === 0
    ) {
      return;
    }
    this.closing = true;
    const wasConnected = this.connected;
    this.connected = false;
    this.postEndpoint = null;
    this.sessionId = null;
    this.lastEventId = null;
    this.resumeAttempts = 0;
    this.receivedMessageOnStream = false;
    this.streamOpenedAt = 0;

    if (this.resumeTimer !== null) {
      clearTimeout(this.resumeTimer);
      this.resumeTimer = null;
    }
    if (this.cancelResumeSleep) {
      const cancel = this.cancelResumeSleep;
      this.cancelResumeSleep = null;
      cancel();
    }

    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }

    for (const controller of this.inFlightPosts) {
      controller.abort();
    }
    this.inFlightPosts.clear();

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
