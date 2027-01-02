import { randomUUID } from 'node:crypto';

const DEFAULT_APPROVAL_TIMEOUT_MS = 120_000;
const DEFAULT_REVERSE_CALL_TIMEOUT_MS = 30_000;
const DEFAULT_KEEPALIVE_MS = 15_000;
const MAX_SSE_SUBSCRIBERS = 64;
const MAX_SSE_BACKPRESSURE_BYTES = 2 * 1024 * 1024;

export class DaemonEventHub {
  constructor({
    approvalTimeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS,
    reverseCallTimeoutMs = DEFAULT_REVERSE_CALL_TIMEOUT_MS,
    keepaliveMs = DEFAULT_KEEPALIVE_MS,
  } = {}) {
    this.approvalTimeoutMs = approvalTimeoutMs;
    this.reverseCallTimeoutMs = reverseCallTimeoutMs;
    this.keepaliveMs = keepaliveMs;
    /** @type {Set<{ id: string; conversationId?: string; role: string; onEvent: (event: string, data: any) => void; close?: () => void }>} */
    this._subscribers = new Set();
    /** @type {Map<string, { meta: any; resolve: (v: any) => void; timer: any; cleanupAbort?: () => void }>} */
    this._pendingApprovals = new Map();
    /** @type {Map<string, { meta: any; resolve: (v: any) => void; reject: (e: any) => void; timer: any; cleanupAbort?: () => void }>} */
    this._pendingReverseCalls = new Map();
    /** @type {((toolName: string, args: any, meta: any) => Promise<any>) | null} */
    this._reverseHandler = null;
    this._closed = false;
  }

  setReverseHandler(fn) {
    this._reverseHandler = typeof fn === 'function' ? fn : null;
  }

  hasBridgeClient() {
    if (this._reverseHandler) return true;
    for (const sub of this._subscribers) {
      if (sub.role === 'bridge') return true;
    }
    return false;
  }

  /** @param {{ conversationId?: string; role?: string; onEvent: (event: string, data: any) => void; close?: () => void }} opts */
  subscribe({ conversationId = undefined, role = 'ui', onEvent, close = undefined }) {
    const entry = {
      id: randomUUID(),
      conversationId: conversationId || undefined,
      role: role === 'bridge' ? 'bridge' : 'ui',
      onEvent,
      close,
    };
    this._subscribers.add(entry);
    return () => {
      this._subscribers.delete(entry);
    };
  }

  emit(event, data, conversationId = undefined) {
    const payload = { ...data, ...(conversationId ? { conversationId } : {}), ts: Date.now() };
    for (const sub of this._subscribers) {
      if (sub.conversationId && conversationId && sub.conversationId !== conversationId) continue;
      if (sub.conversationId && !conversationId) continue;
      try {
        sub.onEvent(event, payload);
      } catch {
        // Isolate subscriber errors so other listeners keep receiving events.
      }
    }
  }

  attachSseResponse({ req, res, conversationId = undefined, role = 'ui' }) {
    if (this._closed) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Daemon event hub is closed' }));
      return () => {};
    }
    if (this._subscribers.size >= MAX_SSE_SUBSCRIBERS) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Too many active event subscribers' }));
      return () => {};
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'X-Content-Type-Options': 'nosniff',
      Connection: 'keep-alive',
    });
    res.flushHeaders?.();
    let closed = false;
    let unsubscribe = () => {};
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(keepalive);
      unsubscribe();
      if (!res.destroyed && !res.writableEnded) res.end();
    };
    const write = frame => {
      if (closed || res.destroyed || res.writableEnded) return;
      if ((res.writableLength ?? 0) > MAX_SSE_BACKPRESSURE_BYTES) {
        cleanup();
        return;
      }
      res.write(frame);
    };
    const sendEvent = (event, data) => {
      write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    sendEvent('ready', { ok: true, role: role === 'bridge' ? 'bridge' : 'ui', ts: Date.now() });
    const keepalive = setInterval(() => write(': keepalive\n\n'), this.keepaliveMs);
    keepalive.unref?.();
    unsubscribe = this.subscribe({ conversationId, role, onEvent: sendEvent, close: cleanup });
    req.on('close', cleanup);
    res.on('close', cleanup);
    return cleanup;
  }

  /** @param {{ conversationId?: string; runId?: string; toolName: string; args?: Record<string, unknown>; reason?: string; tainted?: boolean; timeoutMs?: number; signal?: AbortSignal }} opts */
  requestApproval({
    conversationId,
    runId,
    toolName,
    args = {},
    reason = 'approval_required',
    tainted = false,
    timeoutMs = this.approvalTimeoutMs,
    signal = undefined,
  }) {
    if (this._closed) return Promise.resolve({ approved: false, reason: 'daemon_closed' });
    if (signal?.aborted) return Promise.resolve({ approved: false, reason: 'aborted' });

    const id = randomUUID();
    const meta = {
      id,
      conversationId,
      runId,
      toolName,
      args,
      reason,
      tainted: Boolean(tainted),
      createdAt: Date.now(),
    };
    return new Promise(resolve => {
      const finish = value => {
        const entry = this._pendingApprovals.get(id);
        if (!entry) return;
        this._pendingApprovals.delete(id);
        clearTimeout(entry.timer);
        entry.cleanupAbort?.();
        this.emit('approval_resolved', { id, runId, toolName, approved: Boolean(value.approved), reason: value.reason }, conversationId);
        resolve(value);
      };
      const timer = setTimeout(() => finish({ approved: false, reason: 'approval_timeout' }), timeoutMs);
      timer.unref?.();
      let cleanupAbort;
      if (signal) {
        const onAbort = () => finish({ approved: false, reason: 'aborted' });
        signal.addEventListener('abort', onAbort, { once: true });
        cleanupAbort = () => signal.removeEventListener('abort', onAbort);
      }
      this._pendingApprovals.set(id, { meta, resolve: finish, timer, cleanupAbort });
      this.emit('approval_needed', meta, conversationId);
    });
  }

  /** @param {string} id @param {{ approved?: boolean; reason?: string }} [opts] */
  resolveApproval(id, { approved = false, reason = undefined } = {}) {
    const entry = this._pendingApprovals.get(id);
    if (!entry) return null;
    const ok = Boolean(approved);
    entry.resolve({ approved: ok, ...(reason ? { reason } : ok ? {} : { reason: 'user_denied' }) });
    return { ok: true, id, approved: ok };
  }

  /** @param {string} [conversationId] */
  listApprovals(conversationId = undefined) {
    const out = [];
    for (const entry of this._pendingApprovals.values()) {
      if (conversationId && entry.meta.conversationId !== conversationId) continue;
      out.push({ ...entry.meta });
    }
    return out;
  }

  /** @param {{ conversationId?: string; runId?: string; toolName: string; args?: Record<string, unknown>; timeoutMs?: number; signal?: AbortSignal }} opts */
  requestBrowserTool({
    conversationId,
    runId,
    toolName,
    args = {},
    timeoutMs = this.reverseCallTimeoutMs,
    signal = undefined,
  }) {
    if (this._closed) {
      return Promise.reject(Object.assign(new Error('Daemon event hub is closed'), { code: 'browser_bridge_unavailable' }));
    }
    if (this._reverseHandler) {
      return Promise.resolve().then(() => this._reverseHandler(toolName, args, { conversationId, runId }));
    }
    if (!this.hasBridgeClient()) {
      return Promise.reject(
        Object.assign(
          new Error('No extension browser bridge is connected to execute browser tools.'),
          { code: 'browser_bridge_unavailable' },
        ),
      );
    }
    if (signal?.aborted) {
      return Promise.reject(Object.assign(new Error('Reverse browser tool call aborted'), { code: 'aborted' }));
    }
    const id = randomUUID();
    const meta = { id, conversationId, runId, toolName, args, createdAt: Date.now() };
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        const entry = this._pendingReverseCalls.get(id);
        if (!entry) return false;
        this._pendingReverseCalls.delete(id);
        clearTimeout(entry.timer);
        entry.cleanupAbort?.();
        return true;
      };
      const timer = setTimeout(() => {
        if (cleanup()) {
          reject(Object.assign(new Error(`Browser tool "${toolName}" timed out after ${timeoutMs}ms`), { code: 'timeout' }));
        }
      }, timeoutMs);
      timer.unref?.();
      let cleanupAbort;
      if (signal) {
        const onAbort = () => {
          if (cleanup()) {
            reject(Object.assign(new Error(`Browser tool "${toolName}" aborted`), { code: 'aborted' }));
          }
        };
        signal.addEventListener('abort', onAbort, { once: true });
        cleanupAbort = () => signal.removeEventListener('abort', onAbort);
      }
      this._pendingReverseCalls.set(id, {
        meta,
        resolve: val => {
          if (cleanup()) resolve(val);
        },
        reject: err => {
          if (cleanup()) reject(err);
        },
        timer,
        cleanupAbort,
      });
      // Deliver reverse_call to a single active bridge owner (most recently connected
      // healthy bridge) so mutating browser actions never execute in duplicate.
      const bridges = [...this._subscribers].filter(sub => sub.role === 'bridge');
      let delivered = false;
      for (let i = bridges.length - 1; i >= 0; i -= 1) {
        try {
          bridges[i].onEvent('reverse_call', { ...meta, ts: Date.now() });
          delivered = true;
          break;
        } catch {
          // Try next healthy bridge subscriber.
        }
      }
      if (!delivered && cleanup()) {
        reject(
          Object.assign(
            new Error('No healthy extension browser bridge accepted the reverse call.'),
            { code: 'browser_bridge_unavailable' },
          ),
        );
      }
    });
  }

  resolveReverseCall(id, { result = undefined, error = undefined } = {}) {
    const entry = this._pendingReverseCalls.get(id);
    if (!entry) return null;
    if (error) {
      const msg = typeof error === 'string' ? error : String(error?.message ?? error);
      const err = Object.assign(new Error(msg), error?.code ? { code: error.code } : {});
      entry.reject(err);
    } else {
      entry.resolve(result);
    }
    return { ok: true, id };
  }

  close() {
    if (this._closed) return;
    this._closed = true;
    for (const entry of Array.from(this._pendingApprovals.values())) {
      entry.resolve({ approved: false, reason: 'daemon_closed' });
    }
    for (const entry of Array.from(this._pendingReverseCalls.values())) {
      entry.reject(Object.assign(new Error('Daemon event hub closed'), { code: 'daemon_closed' }));
    }
    for (const sub of Array.from(this._subscribers)) {
      try {
        sub.close?.();
      } catch {
        // Ignore subscriber cleanup errors.
      }
    }
    this._subscribers.clear();
  }
}
