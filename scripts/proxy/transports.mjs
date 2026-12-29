import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { jsonRpcError } from './tool-utils.mjs';
import { acceptKey, createFrameDecoder, encodeFrame } from './ws-frame.mjs';

const DASHBOARD_PATHS = new Set([
  '/dashboard',
  '/dashboard/',
  '/dashboard.css',
  '/dashboard.js',
  '/dashboard-model.mjs',
  '/metrics',
  '/metrics/stream',
  '/metrics/reset',
]);
const DASHBOARD_STATIC_ASSETS = {
  '/dashboard': { file: './dashboard/index.html', contentType: 'text/html; charset=utf-8' },
  '/dashboard/': { file: './dashboard/index.html', contentType: 'text/html; charset=utf-8' },
  '/dashboard.css': { file: './dashboard/dashboard.css', contentType: 'text/css; charset=utf-8' },
  '/dashboard.js': { file: './dashboard/dashboard.js', contentType: 'text/javascript; charset=utf-8' },
  '/dashboard-model.mjs': {
    file: './dashboard/dashboard-model.mjs',
    contentType: 'application/javascript; charset=utf-8',
  },
};
const DASHBOARD_SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
};
const RECORDED_HTTP_ERRORS = new Set([400, 401, 403, 404, 408, 413, 503]);
const dashboardAssetCache = new Map();

function loadDashboardAsset(pathname) {
  const spec = DASHBOARD_STATIC_ASSETS[pathname];
  if (!spec) return null;
  if (!dashboardAssetCache.has(spec.file)) {
    dashboardAssetCache.set(spec.file, readFileSync(new URL(spec.file, import.meta.url)));
  }
  return { body: dashboardAssetCache.get(spec.file), contentType: spec.contentType };
}

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const KEEPALIVE_MS = 15_000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const OPCODE_TEXT = 0x1;
const OPCODE_CLOSE = 0x8;
const OPCODE_PONG = 0xa;
const DEFAULT_SSE_RETRY_MS = 300;
const DEFAULT_SSE_SESSION_GRACE_MS = 60_000;
const DEFAULT_SSE_RING_BUFFER_MAX_EVENTS = 256;
const DEFAULT_SSE_RING_BUFFER_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_SSE_SESSIONS = 128;
const EVENT_ID_PART_RE = /^[A-Za-z0-9_-]{8,128}$/;
const EVENT_SEQ_RE = /^(0|[1-9]\d*)$/;

const normalizeTransport = value =>
  value === 'streamable-http' || value === 'streamableHttp'
    ? 'streamableHttp'
    : value === 'websocket' || value === 'ws'
      ? 'ws'
      : value;

function extractHostname(hostHeader) {
  if (typeof hostHeader !== 'string' || !hostHeader) return '';
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    return end === -1 ? '' : trimmed.slice(1, end);
  }
  const colon = trimmed.indexOf(':');
  return colon === -1 ? trimmed : trimmed.slice(0, colon);
}

export const isLoopbackHost = host =>
  LOOPBACK_HOSTS.has(
    String(host ?? '')
      .trim()
      .toLowerCase()
      .replace(/^\[|\]$/g, ''),
  );

function isAllowedHost(hostHeader, configuredHost) {
  const hostname = extractHostname(hostHeader);
  return Boolean(hostname) && (LOOPBACK_HOSTS.has(hostname) || hostname === String(configuredHost).toLowerCase());
}

function compileCorsPattern(item) {
  if (item instanceof RegExp) {
    const safe = item.global || item.sticky ? new RegExp(item.source, item.flags.replace(/[gy]/g, '')) : item;
    return origin => safe.test(origin);
  }
  if (typeof item === 'string') {
    const match = /^\/(.+)\/([a-z]*)$/.exec(item);
    if (!match) return origin => origin === item;
    try {
      const regex = new RegExp(match[1], match[2].replace(/[gy]/g, ''));
      return origin => regex.test(origin);
    } catch (err) {
      throw new Error(`Invalid --cors regex pattern "${item}": ${err.message}`);
    }
  }
  return () => false;
}

function createOriginValidator(cors) {
  if (cors !== undefined && cors !== null && cors !== '') {
    const matchers = (Array.isArray(cors) ? cors : [cors]).map(compileCorsPattern);
    return origin => matchers.some(match => match(origin));
  }
  return origin => origin.startsWith('chrome-extension://') || origin.startsWith('moz-extension://');
}

function constantTimeEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return timingSafeEqual(
    createHash('sha256').update(a, 'utf8').digest(),
    createHash('sha256').update(b, 'utf8').digest(),
  );
}

function isAuthorized(req, url, authToken, allowQueryToken = false) {
  if (!authToken) return true;
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match && constantTimeEquals(match[1], authToken)) return true;
  }
  const queryToken = allowQueryToken && url?.searchParams.get('token');
  return Boolean(queryToken && constantTimeEquals(queryToken, authToken));
}

function setCorsHeaders(res, origin) {
  if (!origin) return;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Mcp-Session-Id, Last-Event-ID');
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req, res, bodyTimeoutMs = 30_000, onError) {
  return new Promise(resolve => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    let timer;
    const clearBodyTimer = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
    };
    const abort = (status, payload, headers) => {
      if (settled) return;
      settled = true;
      clearBodyTimer();
      chunks.length = 0;
      if (status && !res.headersSent && !res.destroyed) {
        onError?.(status, typeof payload?.error === 'string' ? payload.error : 'Body error');
        sendJson(res, status, payload, headers);
      }
      if (status) req.resume();
      resolve({ handled: true });
    };

    const declaredLength = req.headers['content-length'];
    if (declaredLength !== undefined && Number(declaredLength) > MAX_BODY_BYTES) {
      abort(413, { error: 'Payload Too Large' }, { Connection: 'close' });
      return;
    }
    if (bodyTimeoutMs > 0 && Number.isFinite(bodyTimeoutMs)) {
      timer = setTimeout(() => abort(408, { error: 'Request Timeout' }, { Connection: 'close' }), bodyTimeoutMs);
      timer.unref?.();
    }

    req.on('data', chunk => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if ((totalBytes += buf.length) > MAX_BODY_BYTES) {
        abort(413, { error: 'Payload Too Large' }, { Connection: 'close' });
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      clearBodyTimer();
      try {
        resolve({ value: JSON.parse(Buffer.concat(chunks, totalBytes).toString('utf8')) });
      } catch {
        onError?.(400, 'Parse error: invalid JSON');
        sendJson(res, 400, jsonRpcError(null, -32700, 'Parse error: invalid JSON'));
        resolve({ handled: true });
      }
    });
    req.on('error', () => abort());
    req.on('close', () => abort());
  });
}

function parseEventId(raw) {
  if (typeof raw !== 'string') return null;
  const parts = raw.trim().split(':');
  if (parts.length !== 3) return null;
  const [sessionId, streamUuid, seqStr] = parts;
  if (!EVENT_ID_PART_RE.test(sessionId) || !EVENT_ID_PART_RE.test(streamUuid) || !EVENT_SEQ_RE.test(seqStr))
    return null;
  const seq = Number(seqStr);
  return Number.isSafeInteger(seq) ? { sessionId, streamUuid, seq } : null;
}

class EventRingBuffer {
  constructor(sessionId, streamUuid, { maxEvents, maxBytes }) {
    Object.assign(this, { sessionId, streamUuid, maxEvents, maxBytes, seq: 0, entries: [], totalBytes: 0 });
  }
  push(eventName, data) {
    const entry = {
      seq: ++this.seq,
      id: `${this.sessionId}:${this.streamUuid}:${this.seq}`,
      event: eventName,
      data,
      bytes: Buffer.byteLength(data, 'utf8'),
    };
    if (entry.bytes > this.maxBytes) {
      this.entries.length = 0;
      this.totalBytes = 0;
      return entry;
    }
    this.entries.push(entry);
    this.totalBytes += entry.bytes;
    while (this.entries.length > this.maxEvents || this.totalBytes > this.maxBytes) {
      this.totalBytes -= this.entries.shift()?.bytes ?? 0;
    }
    return entry;
  }
  replayAfter(afterSeq) {
    return this.entries.filter(entry => entry.seq > afterSeq);
  }
}

const formatPrimingFrame = (sessionId, streamUuid, retryMs) =>
  `retry: ${retryMs}\nid: ${sessionId}:${streamUuid}:0\ndata:\n\n`;
const formatEventFrame = entry => `id: ${entry.id}\nevent: ${entry.event}\ndata: ${entry.data}\n\n`;

export function createProxyServer({
  manager,
  host = '127.0.0.1',
  port = 3006,
  outputTransport = 'sse',
  cors,
  authToken,
  maxHttpSessions = 1024,
  maxSseStreams = 64,
  maxWsConnections = 64,
  bodyTimeoutMs = 30_000,
  httpSessionTtlMs = 24 * 60 * 60 * 1000,
  sseRetryMs = DEFAULT_SSE_RETRY_MS,
  sseSessionGraceMs = DEFAULT_SSE_SESSION_GRACE_MS,
  sseRingBufferMaxEvents = DEFAULT_SSE_RING_BUFFER_MAX_EVENTS,
  sseRingBufferMaxBytes = DEFAULT_SSE_RING_BUFFER_MAX_BYTES,
  maxSseSessions = DEFAULT_MAX_SSE_SESSIONS,
  metrics = manager?.metrics ?? null,
  dashboard = true,
  maxDashboardStreams = 16,
  logger,
}) {
  if (!isLoopbackHost(host) && !(typeof authToken === 'string' && authToken.trim())) {
    throw new Error(`Refusing to bind non-loopback host "${host}" without --token (or DREAMWALK_TOKEN).`);
  }

  const transport = normalizeTransport(outputTransport);
  const isAllowedOrigin = createOriginValidator(cors);
  const sseSessions = new Map();
  const httpStreamBuffers = new Map();
  const httpSessions = new Map();
  const openSseStreams = new Set();
  const openDashboardStreams = new Set();
  const wsSockets = new Set();
  let closed = false;

  const recordHttpError = (status, path, reason) => {
    if (!RECORDED_HTTP_ERRORS.has(status)) return;
    metrics?.onHttpError?.({ status, path, reason });
  };

  const sendError = (res, status, path, payload, extraHeaders = {}) => {
    const reason =
      typeof payload?.error === 'string'
        ? payload.error
        : typeof payload?.error?.message === 'string'
          ? payload.error.message
          : '';
    recordHttpError(status, path, reason);
    sendJson(res, status, payload, extraHeaders);
  };

  const buildSnapshot = () => {
    const base = metrics.snapshot();
    const prevByName = new Map((base.upstreams ?? []).map(u => [u.name, u]));
    const upstreams = manager?.servers
      ? Array.from(manager.servers.entries()).map(([name, entry]) => {
          const prev = prevByName.get(name);
          const connected = Boolean(entry.connected);
          const status =
            prev && prev.connected === connected && prev.status
              ? prev.status
              : connected
                ? 'connected'
                : entry.reconnectTimer
                  ? 'reconnecting'
                  : 'disconnected';
          const uptimeHistory =
            Array.isArray(prev?.uptimeHistory) && prev.uptimeHistory.length > 0
              ? prev.uptimeHistory
              : [{ ts: base.now, up: connected, status }];
          return {
            name,
            connected,
            tools: Array.isArray(entry.tools) ? entry.tools.length : 0,
            pending: entry.pending?.size ?? 0,
            reconnectAttempts: entry.reconnectAttempts ?? 0,
            builtin: Boolean(entry.builtin),
            status,
            uptimeHistory,
          };
        })
      : base.upstreams;
    return {
      ...base,
      upstreams,
      connections: {
        transport,
        sseSessions: sseSessions.size,
        httpSessions: httpSessions.size,
        openSseStreams: openSseStreams.size,
        wsSockets: wsSockets.size,
        dashboardStreams: openDashboardStreams.size,
      },
    };
  };

  const tearDownDashboardStream = stream => {
    if (stream.cleaned) return;
    stream.cleaned = true;
    clearInterval(stream.keepalive);
    stream.unsubscribe?.();
    openDashboardStreams.delete(stream);
    if (!stream.res.destroyed && !stream.res.writableEnded) stream.res.end();
    stream.res.destroy();
  };

  const checkHostOriginUrl = req => {
    if (!isAllowedHost(req.headers.host, host)) return { status: 403, error: 'Forbidden host' };
    let url;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host}`);
    } catch {
      return { status: 400, error: 'Invalid URL' };
    }
    const origin = req.headers.origin;
    if (origin !== undefined) {
      const sameOrigin = DASHBOARD_PATHS.has(url.pathname) && origin === `http://${req.headers.host}`;
      if (!sameOrigin && !isAllowedOrigin(origin)) return { status: 403, error: 'Forbidden origin' };
    }
    return { url, origin };
  };

  const pruneHttpSessions = now => {
    for (const [id, entry] of httpSessions) {
      if (now - entry.lastSeenAt > httpSessionTtlMs) httpSessions.delete(id);
      else break;
    }
  };

  const createHttpSession = now => {
    pruneHttpSessions(now);
    while (httpSessions.size >= maxHttpSessions) httpSessions.delete(httpSessions.keys().next().value);
    const id = randomUUID();
    httpSessions.set(id, { createdAt: now, lastSeenAt: now });
    return id;
  };

  const clearGraceTimer = entry => {
    if (entry.graceTimer !== null) {
      clearTimeout(entry.graceTimer);
      entry.graceTimer = null;
    }
  };

  const scheduleSessionExpiry = (map, key, entry) => {
    clearGraceTimer(entry);
    entry.graceTimer = setTimeout(() => {
      entry.graceTimer = null;
      if (map.get(key) === entry && entry.activeStream === null) map.delete(key);
    }, sseSessionGraceMs);
    entry.graceTimer.unref?.();
  };

  const evictOldestDetached = (map, limit) => {
    while (map.size >= limit) {
      let oldestKey;
      let oldestEntry;
      for (const [key, entry] of map) {
        if (entry.activeStream !== null) continue;
        if (oldestEntry === undefined || (entry.detachedAt ?? 0) < (oldestEntry.detachedAt ?? 0)) {
          [oldestKey, oldestEntry] = [key, entry];
        }
      }
      if (!oldestEntry) break;
      clearGraceTimer(oldestEntry);
      map.delete(oldestKey);
    }
  };

  const tearDownStream = stream => {
    clearInterval(stream.keepalive);
    openSseStreams.delete(stream);
    if (!stream.res.destroyed && !stream.res.writableEnded) stream.res.end();
    stream.res.destroy();
  };

  const openSse = (req, res, onCleanup, extraHeaders = {}) => {
    if (openSseStreams.size >= maxSseStreams) {
      sendError(res, 503, req.url || '/', { error: 'Too many active event streams' });
      return null;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'X-Content-Type-Options': 'nosniff',
      Connection: 'keep-alive',
      ...extraHeaders,
    });
    res.flushHeaders?.();
    const keepalive = setInterval(() => {
      if (!res.destroyed && !res.writableEnded) res.write(': keepalive\n\n');
    }, KEEPALIVE_MS);
    keepalive.unref?.();
    const stream = { res, keepalive };
    openSseStreams.add(stream);
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(keepalive);
      openSseStreams.delete(stream);
      onCleanup?.(stream);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    return stream;
  };

  const newStreamEntry = (sessionId, streamUuid, extra = {}) => ({
    sessionId,
    streamUuid,
    ringBuffer: new EventRingBuffer(sessionId, streamUuid, {
      maxEvents: sseRingBufferMaxEvents,
      maxBytes: sseRingBufferMaxBytes,
    }),
    activeStream: null,
    graceTimer: null,
    detachedAt: null,
    ...extra,
  });

  const attachSseStream = (req, res, map, key, entry, { resumeSeq = null, onDetach } = {}) => {
    if (resumeSeq !== null) {
      clearGraceTimer(entry);
      const oldStream = entry.activeStream;
      if (oldStream) {
        entry.activeStream = null;
        tearDownStream(oldStream);
      }
    }
    const stream = openSse(
      req,
      res,
      closedStream => {
        if (entry.activeStream !== closedStream) return;
        entry.activeStream = null;
        entry.detachedAt = Date.now();
        scheduleSessionExpiry(map, key, entry);
        onDetach?.();
      },
      { 'Mcp-Session-Id': entry.sessionId },
    );
    if (!stream) {
      if (resumeSeq !== null) {
        entry.detachedAt = Date.now();
        scheduleSessionExpiry(map, key, entry);
      }
      return false;
    }
    entry.activeStream = stream;
    entry.detachedAt = null;
    if (resumeSeq !== null) {
      res.write(`retry: ${sseRetryMs}\n\n`);
      for (const ev of entry.ringBuffer.replayAfter(resumeSeq)) {
        if (!res.destroyed && !res.writableEnded) res.write(formatEventFrame(ev));
      }
    } else {
      map.set(key, entry);
      res.write(formatPrimingFrame(entry.sessionId, entry.streamUuid, sseRetryMs));
    }
    return true;
  };

  const clearStreamMap = map => {
    for (const entry of map.values()) {
      clearGraceTimer(entry);
      entry.activeStream = null;
    }
    map.clear();
  };

  const server = http.createServer(async (req, res) => {
    const check = checkHostOriginUrl(req);
    if (check.error) {
      sendError(res, check.status, String(req.url || '/').split('?')[0], { error: check.error });
      return;
    }
    const { url, origin } = check;
    setCorsHeaders(res, origin);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (dashboard && metrics && DASHBOARD_PATHS.has(url.pathname)) {
      if (req.method === 'GET' && Object.prototype.hasOwnProperty.call(DASHBOARD_STATIC_ASSETS, url.pathname)) {
        const asset = loadDashboardAsset(url.pathname);
        if (!asset) {
          sendError(res, 404, url.pathname, { error: 'Not found' });
          return;
        }
        res.writeHead(200, {
          'Content-Type': asset.contentType,
          'Content-Length': asset.body.length,
          ...DASHBOARD_SECURITY_HEADERS,
        });
        res.end(asset.body);
        return;
      }

      if (!isAuthorized(req, url, authToken, false)) {
        sendError(res, 401, url.pathname, { error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/metrics') {
        sendJson(res, 200, buildSnapshot());
        return;
      }

      if (req.method === 'GET' && url.pathname === '/metrics/stream') {
        if (openDashboardStreams.size >= maxDashboardStreams) {
          sendError(res, 503, url.pathname, { error: 'Too many active dashboard streams' });
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          'X-Content-Type-Options': 'nosniff',
          Connection: 'keep-alive',
        });
        res.flushHeaders?.();
        const keepalive = setInterval(() => {
          if (!res.destroyed && !res.writableEnded) res.write(': keepalive\n\n');
        }, KEEPALIVE_MS);
        keepalive.unref?.();
        const stream = { res, keepalive, unsubscribe: null, cleaned: false };
        openDashboardStreams.add(stream);
        const writeEvent = (name, data) => {
          if (!res.destroyed && !res.writableEnded) res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
        };
        writeEvent('snapshot', buildSnapshot());
        stream.unsubscribe = metrics.subscribe(ev => {
          if (!ev || res.destroyed || res.writableEnded) return;
          if (ev.type === 'tick' || ev.type === 'reset') {
            writeEvent(ev.type, buildSnapshot());
          } else {
            writeEvent(ev.type, ev.data);
          }
        });
        const cleanup = () => tearDownDashboardStream(stream);
        req.on('close', cleanup);
        res.on('close', cleanup);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/metrics/reset') {
        metrics.reset();
        sendJson(res, 200, { ok: true });
        return;
      }

      sendError(res, 404, url.pathname, { error: 'Not found' });
      return;
    }

    const allowQueryToken = transport === 'sse' && req.method === 'GET' && url.pathname === '/sse';
    if (!isAuthorized(req, url, authToken, allowQueryToken)) {
      sendError(res, 401, url.pathname, { error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
      return;
    }

    if (transport === 'sse') {
      if (req.method === 'GET' && url.pathname === '/sse') {
        const parsedId = parseEventId(req.headers['last-event-id']);
        const existing = parsedId ? sseSessions.get(parsedId.sessionId) : undefined;
        const onDetach = () => logger?.info?.('SSE connection closed');
        if (existing && existing.streamUuid === parsedId.streamUuid && parsedId.seq <= existing.ringBuffer.seq) {
          if (
            attachSseStream(req, res, sseSessions, existing.sessionId, existing, { resumeSeq: parsedId.seq, onDetach })
          ) {
            logger?.info?.('SSE connection resumed');
          }
          return;
        }
        evictOldestDetached(sseSessions, maxSseSessions);
        const sessionId = randomUUID();
        const session = newStreamEntry(sessionId, randomUUID());
        if (!attachSseStream(req, res, sseSessions, sessionId, session, { onDetach })) return;
        logger?.info?.('New SSE connection');
        res.write(formatEventFrame(session.ringBuffer.push('endpoint', `/message?sessionId=${sessionId}`)));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/message') {
        const sessionId = url.searchParams.get('sessionId');
        const session = sessionId ? sseSessions.get(sessionId) : undefined;
        if (!session) {
          sendError(res, 404, url.pathname, { error: 'Session not found' });
          return;
        }
        const parsed = await readJsonBody(req, res, bodyTimeoutMs, (s, r) => recordHttpError(s, url.pathname, r));
        if (parsed.handled) return;
        res.writeHead(202, { 'Content-Type': 'text/plain' });
        res.end('Accepted');
        Promise.resolve()
          .then(() => manager.handleRequest(parsed.value))
          .then(reply => {
            if (reply === undefined || sseSessions.get(sessionId) !== session) return;
            const entry = session.ringBuffer.push('message', JSON.stringify(reply));
            const active = session.activeStream;
            if (active && !active.res.destroyed && !active.res.writableEnded) active.res.write(formatEventFrame(entry));
          })
          .catch(() => {});
        return;
      }
    }

    if (transport === 'streamableHttp' && url.pathname === '/mcp') {
      if (req.method === 'GET') {
        const incomingSession =
          typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'].trim() : '';
        const parsedId = parseEventId(req.headers['last-event-id']);
        const bufKey = parsedId ? `${parsedId.sessionId}:${parsedId.streamUuid}` : '';
        const existing = bufKey ? httpStreamBuffers.get(bufKey) : undefined;
        if (
          existing &&
          parsedId.seq <= existing.ringBuffer.seq &&
          (!incomingSession || incomingSession === parsedId.sessionId) &&
          (!existing.boundToHttpSession || httpSessions.has(parsedId.sessionId))
        ) {
          attachSseStream(req, res, httpStreamBuffers, bufKey, existing, { resumeSeq: parsedId.seq });
          return;
        }
        const boundToHttpSession = Boolean(incomingSession && httpSessions.has(incomingSession));
        const sessionId = boundToHttpSession ? incomingSession : randomUUID();
        const streamUuid = randomUUID();
        evictOldestDetached(httpStreamBuffers, maxSseSessions);
        attachSseStream(
          req,
          res,
          httpStreamBuffers,
          `${sessionId}:${streamUuid}`,
          newStreamEntry(sessionId, streamUuid, { boundToHttpSession }),
        );
        return;
      }

      if (req.method === 'DELETE') {
        const sessionId = req.headers['mcp-session-id'];
        if (typeof sessionId === 'string' && sessionId) {
          httpSessions.delete(sessionId);
          for (const [key, buf] of httpStreamBuffers) {
            if (buf.sessionId !== sessionId) continue;
            clearGraceTimer(buf);
            const active = buf.activeStream;
            buf.activeStream = null;
            if (active) tearDownStream(active);
            httpStreamBuffers.delete(key);
          }
        }
        res.writeHead(204);
        res.end();
        return;
      }

      if (req.method === 'POST') {
        const parsed = await readJsonBody(req, res, bodyTimeoutMs, (s, r) => recordHttpError(s, url.pathname, r));
        if (parsed.handled) return;
        const message = parsed.value;
        const incomingSession = req.headers['mcp-session-id'];
        const isInit = !Array.isArray(message) && message?.method === 'initialize';
        const now = Date.now();
        pruneHttpSessions(now);
        let sessionId;
        if (typeof incomingSession === 'string' && incomingSession) {
          const existing = httpSessions.get(incomingSession);
          if (existing) {
            sessionId = incomingSession;
            httpSessions.delete(incomingSession);
            httpSessions.set(incomingSession, { createdAt: existing.createdAt, lastSeenAt: now });
          } else if (isInit) sessionId = createHttpSession(now);
          else {
            sendError(res, 404, url.pathname, { error: 'Session not found' });
            return;
          }
        } else sessionId = createHttpSession(now);

        if (message && !Array.isArray(message) && message.id === undefined) {
          res.writeHead(202, { 'Mcp-Session-Id': sessionId });
          res.end();
          void manager.handleRequest(message).catch(() => {});
          return;
        }
        const reply = await manager.handleRequest(message);
        if (reply === undefined) {
          res.writeHead(202, { 'Mcp-Session-Id': sessionId });
          res.end();
          return;
        }
        sendJson(res, 200, reply, { 'Mcp-Session-Id': sessionId });
        return;
      }
    }

    sendError(res, 404, url.pathname, { error: 'Not found' });
  });

  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;

  server.on('upgrade', (req, socket, head) => {
    const reject = statusLine => {
      socket.write(`HTTP/1.1 ${statusLine}\r\n\r\n`);
      socket.destroy();
    };
    if (transport !== 'ws') return reject('404 Not Found');
    const check = checkHostOriginUrl(req);
    if (check.error) return reject(check.status === 400 ? '400 Bad Request' : '403 Forbidden');
    if (check.url.pathname !== '/message') return reject('404 Not Found');
    if (!isAuthorized(req, check.url, authToken, true)) return reject('401 Unauthorized\r\nWWW-Authenticate: Bearer');
    const wsKey = req.headers['sec-websocket-key'];
    if (String(req.headers.upgrade ?? '').toLowerCase() !== 'websocket' || typeof wsKey !== 'string' || !wsKey) {
      return reject('400 Bad Request');
    }
    if (wsSockets.size >= maxWsConnections) {
      socket.write(
        'HTTP/1.1 503 Service Unavailable\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nToo many active WebSocket connections',
      );
      socket.destroy();
      return;
    }

    const headers = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey(wsKey)}`,
    ];
    if (
      String(req.headers['sec-websocket-protocol'] ?? '')
        .split(',')
        .map(p => p.trim())
        .includes('mcp-v1')
    ) {
      headers.push('Sec-WebSocket-Protocol: mcp-v1');
    }
    socket.write(headers.join('\r\n') + '\r\n\r\n');
    wsSockets.add(socket);
    logger?.info?.('New WebSocket connection');

    const safeWrite = frame => {
      if (!socket.destroyed && socket.writable) socket.write(frame);
    };
    const sendClose = code => {
      const payload = Buffer.alloc(2);
      payload.writeUInt16BE(code, 0);
      safeWrite(encodeFrame(OPCODE_CLOSE, payload));
    };

    const decode = createFrameDecoder({
      maxPayloadBytes: MAX_BODY_BYTES,
      onMessage(text) {
        let message;
        try {
          message = JSON.parse(text);
        } catch {
          safeWrite(encodeFrame(OPCODE_TEXT, JSON.stringify(jsonRpcError(null, -32700, 'Parse error: invalid JSON'))));
          return;
        }
        Promise.resolve()
          .then(() => manager.handleRequest(message))
          .then(reply => {
            if (reply !== undefined) safeWrite(encodeFrame(OPCODE_TEXT, JSON.stringify(reply)));
          })
          .catch(() => {});
      },
      onPing(payload) {
        safeWrite(encodeFrame(OPCODE_PONG, payload));
      },
      onClose() {
        sendClose(1000);
        socket.end();
      },
      onError() {
        sendClose(1009);
        socket.destroy();
      },
    });

    if (head?.length) decode(head);
    socket.on('data', chunk => decode(chunk));
    const cleanup = () => {
      if (wsSockets.delete(socket)) logger?.info?.('WebSocket connection closed');
    };
    socket.on('end', () => {
      cleanup();
      socket.end();
    });
    socket.on('close', cleanup);
    socket.on('error', cleanup);
  });

  const endpointFor = boundPort =>
    transport === 'streamableHttp'
      ? { label: 'StreamableHttp', url: `http://${host}:${boundPort}/mcp` }
      : transport === 'ws'
        ? { label: 'WebSocket', url: `ws://${host}:${boundPort}/message` }
        : { label: 'SSE', url: `http://${host}:${boundPort}/sse` };

  return {
    server,
    async start() {
      await new Promise((resolve, reject) => {
        const onError = err => {
          server.off('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.off('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host);
      });
      const address = server.address();
      const actualPort = typeof address === 'object' && address ? address.port : port;
      const { label, url } = endpointFor(actualPort);
      const dashboardUrl = dashboard && metrics ? `http://${host}:${actualPort}/dashboard` : undefined;
      logger?.info?.(`Listening on http://${host}:${actualPort}`);
      if (dashboardUrl) logger?.info?.(`Dashboard endpoint: ${dashboardUrl}`);
      logger?.info?.(`${label} endpoint: ${url}`);
      return { host, port: actualPort, endpoint: url, ...(dashboardUrl ? { dashboardUrl } : {}) };
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const stream of Array.from(openDashboardStreams)) tearDownDashboardStream(stream);
      openDashboardStreams.clear();
      for (const stream of Array.from(openSseStreams)) tearDownStream(stream);
      openSseStreams.clear();
      clearStreamMap(sseSessions);
      clearStreamMap(httpStreamBuffers);
      httpSessions.clear();
      for (const socket of wsSockets) {
        if (!socket.destroyed && socket.writable) socket.end();
        const t = setTimeout(() => socket.destroy(), 200);
        t.unref?.();
        socket.once('close', () => clearTimeout(t));
      }
      wsSockets.clear();
      if (!server.listening) return;
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(() => resolve()));
    },
  };
}
