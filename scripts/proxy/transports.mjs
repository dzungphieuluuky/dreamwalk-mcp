import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { acceptKey, createFrameDecoder, encodeFrame } from './ws-frame.mjs';

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const KEEPALIVE_MS = 15_000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const OPCODE_TEXT = 0x1;
const OPCODE_CLOSE = 0x8;
const OPCODE_PONG = 0xa;

function normalizeTransport(value) {
  if (value === 'streamable-http' || value === 'streamableHttp') return 'streamableHttp';
  if (value === 'websocket' || value === 'ws') return 'ws';
  if (value === 'sse') return 'sse';
  return value;
}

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

export function isLoopbackHost(host) {
  const normalized = String(host ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return LOOPBACK_HOSTS.has(normalized);
}

function isAllowedHost(hostHeader, configuredHost) {
  const hostname = extractHostname(hostHeader);
  if (!hostname) return false;
  return LOOPBACK_HOSTS.has(hostname) || hostname === String(configuredHost).toLowerCase();
}

function compileCorsPattern(item) {
  if (item instanceof RegExp) {
    const safe = item.global || item.sticky ? new RegExp(item.source, item.flags.replace(/[gy]/g, '')) : item;
    return origin => safe.test(origin);
  }
  if (typeof item === 'string') {
    const match = /^\/(.+)\/([a-z]*)$/.exec(item);
    if (match) {
      let regex;
      try {
        regex = new RegExp(match[1], match[2].replace(/[gy]/g, ''));
      } catch (err) {
        throw new Error(`Invalid --cors regex pattern "${item}": ${err.message}`);
      }
      return origin => regex.test(origin);
    }
    return origin => origin === item;
  }
  return () => false;
}

function createOriginValidator(cors) {
  if (cors !== undefined && cors !== null && cors !== '') {
    const items = Array.isArray(cors) ? cors : [cors];
    const matchers = items.map(compileCorsPattern);
    return origin => matchers.some(match => match(origin));
  }
  return origin => origin.startsWith('chrome-extension://') || origin.startsWith('moz-extension://');
}

function constantTimeEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const aDigest = createHash('sha256').update(a, 'utf8').digest();
  const bDigest = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(aDigest, bDigest);
}

function isAuthorized(req, url, authToken, allowQueryToken = false) {
  if (!authToken) return true;
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match && constantTimeEquals(match[1], authToken)) {
      return true;
    }
  }
  if (allowQueryToken && url) {
    const queryToken = url.searchParams.get('token');
    if (queryToken && constantTimeEquals(queryToken, authToken)) {
      return true;
    }
  }
  return false;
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

function readJsonBody(req, res, bodyTimeoutMs = 30_000) {
  return new Promise(resolve => {
    const declaredLength = req.headers['content-length'];
    if (declaredLength !== undefined) {
      const parsedLength = Number(declaredLength);
      if (Number.isFinite(parsedLength) && parsedLength > MAX_BODY_BYTES) {
        sendJson(res, 413, { error: 'Payload Too Large' }, { Connection: 'close' });
        req.resume();
        resolve({ handled: true });
        return;
      }
    }

    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    let timer;
    const clearBodyTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    if (bodyTimeoutMs > 0 && Number.isFinite(bodyTimeoutMs)) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        chunks.length = 0;
        if (!res.headersSent && !res.destroyed) {
          sendJson(res, 408, { error: 'Request Timeout' }, { Connection: 'close' });
        }
        req.resume();
        resolve({ handled: true });
      }, bodyTimeoutMs);
      timer.unref?.();
    }

    req.on('data', chunk => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > MAX_BODY_BYTES) {
        settled = true;
        clearBodyTimer();
        chunks.length = 0;
        sendJson(res, 413, { error: 'Payload Too Large' }, { Connection: 'close' });
        req.resume();
        resolve({ handled: true });
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      clearBodyTimer();
      const text = Buffer.concat(chunks, totalBytes).toString('utf8');
      try {
        resolve({ value: JSON.parse(text) });
      } catch {
        sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error: invalid JSON' },
        });
        resolve({ handled: true });
      }
    });

    req.on('error', () => {
      if (settled) return;
      settled = true;
      clearBodyTimer();
      resolve({ handled: true });
    });

    req.on('close', () => {
      clearBodyTimer();
      if (!settled) {
        settled = true;
        resolve({ handled: true });
      }
    });
  });
}

const DEFAULT_SSE_RETRY_MS = 300;
const DEFAULT_SSE_SESSION_GRACE_MS = 60_000;
const DEFAULT_SSE_RING_BUFFER_MAX_EVENTS = 256;
const DEFAULT_SSE_RING_BUFFER_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_SSE_SESSIONS = 128;
const EVENT_ID_PART_RE = /^[A-Za-z0-9_-]{8,128}$/;
const EVENT_SEQ_RE = /^(0|[1-9]\d*)$/;

function parseEventId(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(':');
  if (parts.length !== 3) return null;
  const [sessionId, streamUuid, seqStr] = parts;
  if (!EVENT_ID_PART_RE.test(sessionId) || !EVENT_ID_PART_RE.test(streamUuid) || !EVENT_SEQ_RE.test(seqStr)) {
    return null;
  }
  const seq = Number(seqStr);
  if (!Number.isSafeInteger(seq)) return null;
  return { sessionId, streamUuid, seq };
}

class EventRingBuffer {
  constructor(sessionId, streamUuid, { maxEvents, maxBytes }) {
    this.sessionId = sessionId;
    this.streamUuid = streamUuid;
    this.maxEvents = maxEvents;
    this.maxBytes = maxBytes;
    this.seq = 0;
    this.entries = [];
    this.totalBytes = 0;
  }

  push(eventName, data) {
    this.seq += 1;
    const entry = {
      seq: this.seq,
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
      const removed = this.entries.shift();
      if (removed) this.totalBytes -= removed.bytes;
    }
    return entry;
  }

  replayAfter(afterSeq) {
    return this.entries.filter(entry => entry.seq > afterSeq);
  }
}

function formatPrimingFrame(sessionId, streamUuid, retryMs) {
  return `retry: ${retryMs}\nid: ${sessionId}:${streamUuid}:0\ndata:\n\n`;
}

function formatEventFrame(entry) {
  return `id: ${entry.id}\nevent: ${entry.event}\ndata: ${entry.data}\n\n`;
}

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
  logger,
}) {
  const hasToken = typeof authToken === 'string' && authToken.trim().length > 0;
  if (!isLoopbackHost(host) && !hasToken) {
    throw new Error(`Refusing to bind non-loopback host "${host}" without --token (or DREAMWALK_TOKEN).`);
  }

  const transport = normalizeTransport(outputTransport);
  const isAllowedOrigin = createOriginValidator(cors);

  const sseSessions = new Map();
  const httpStreamBuffers = new Map();
  const httpSessions = new Map();
  const openSseStreams = new Set();
  const wsSockets = new Set();

  let actualPort = port;
  let closed = false;

  const pruneHttpSessions = now => {
    for (const [id, entry] of httpSessions) {
      if (now - entry.lastSeenAt > httpSessionTtlMs) {
        httpSessions.delete(id);
      } else {
        break;
      }
    }
  };

  const createHttpSession = now => {
    pruneHttpSessions(now);
    while (httpSessions.size >= maxHttpSessions) {
      const oldest = httpSessions.keys().next().value;
      if (oldest === undefined) break;
      httpSessions.delete(oldest);
    }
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
      if (map.get(key) === entry && entry.activeStream === null) {
        map.delete(key);
      }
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
          oldestKey = key;
          oldestEntry = entry;
        }
      }
      if (oldestEntry === undefined) break;
      clearGraceTimer(oldestEntry);
      map.delete(oldestKey);
    }
  };

  const tearDownStream = stream => {
    clearInterval(stream.keepalive);
    openSseStreams.delete(stream);
    if (!stream.res.destroyed && !stream.res.writableEnded) {
      stream.res.end();
    }
    stream.res.destroy();
  };

  const openSse = (req, res, onCleanup, extraHeaders = {}) => {
    if (openSseStreams.size >= maxSseStreams) {
      sendJson(res, 503, { error: 'Too many active event streams' });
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
      if (!res.destroyed && !res.writableEnded) {
        res.write(': keepalive\n\n');
      }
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

  const server = http.createServer(async (req, res) => {
    if (!isAllowedHost(req.headers.host, host)) {
      sendJson(res, 403, { error: 'Forbidden host' });
      return;
    }

    const origin = req.headers.origin;
    if (origin !== undefined) {
      if (!isAllowedOrigin(origin)) {
        sendJson(res, 403, { error: 'Forbidden origin' });
        return;
      }
      setCorsHeaders(res, origin);
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    let url;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host}`);
    } catch {
      sendJson(res, 400, { error: 'Invalid URL' });
      return;
    }

    const allowQueryToken = transport === 'sse' && req.method === 'GET' && url.pathname === '/sse';
    if (!isAuthorized(req, url, authToken, allowQueryToken)) {
      sendJson(res, 401, { error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
      return;
    }

    if (transport === 'sse') {
      if (req.method === 'GET' && url.pathname === '/sse') {
        const parsedId = parseEventId(req.headers['last-event-id']);
        const existing = parsedId ? sseSessions.get(parsedId.sessionId) : undefined;
        if (existing && existing.streamUuid === parsedId.streamUuid && parsedId.seq <= existing.ringBuffer.seq) {
          clearGraceTimer(existing);
          const oldStream = existing.activeStream;
          if (oldStream) {
            existing.activeStream = null;
            tearDownStream(oldStream);
          }
          const stream = openSse(
            req,
            res,
            closedStream => {
              if (existing.activeStream === closedStream) {
                existing.activeStream = null;
                existing.detachedAt = Date.now();
                scheduleSessionExpiry(sseSessions, existing.sessionId, existing);
                logger?.info?.('SSE connection closed');
              }
            },
            { 'Mcp-Session-Id': existing.sessionId },
          );
          if (!stream) {
            existing.detachedAt = Date.now();
            scheduleSessionExpiry(sseSessions, existing.sessionId, existing);
            return;
          }
          existing.activeStream = stream;
          existing.detachedAt = null;
          logger?.info?.('SSE connection resumed');
          res.write(`retry: ${sseRetryMs}\n\n`);
          for (const entry of existing.ringBuffer.replayAfter(parsedId.seq)) {
            if (!res.destroyed && !res.writableEnded) {
              res.write(formatEventFrame(entry));
            }
          }
          return;
        }

        evictOldestDetached(sseSessions, maxSseSessions);
        const sessionId = randomUUID();
        const streamUuid = randomUUID();
        const ringBuffer = new EventRingBuffer(sessionId, streamUuid, {
          maxEvents: sseRingBufferMaxEvents,
          maxBytes: sseRingBufferMaxBytes,
        });
        const session = {
          sessionId,
          streamUuid,
          ringBuffer,
          activeStream: null,
          graceTimer: null,
          detachedAt: null,
        };
        const stream = openSse(
          req,
          res,
          closedStream => {
            if (session.activeStream === closedStream) {
              session.activeStream = null;
              session.detachedAt = Date.now();
              scheduleSessionExpiry(sseSessions, sessionId, session);
              logger?.info?.('SSE connection closed');
            }
          },
          { 'Mcp-Session-Id': sessionId },
        );
        if (!stream) return;
        session.activeStream = stream;
        sseSessions.set(sessionId, session);
        logger?.info?.('New SSE connection');
        res.write(formatPrimingFrame(sessionId, streamUuid, sseRetryMs));
        const endpointEntry = ringBuffer.push('endpoint', `/message?sessionId=${sessionId}`);
        res.write(formatEventFrame(endpointEntry));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/message') {
        const sessionId = url.searchParams.get('sessionId');
        const session = sessionId ? sseSessions.get(sessionId) : undefined;
        if (!session) {
          sendJson(res, 404, { error: 'Session not found' });
          return;
        }
        const parsed = await readJsonBody(req, res, bodyTimeoutMs);
        if (parsed.handled) return;

        res.writeHead(202, { 'Content-Type': 'text/plain' });
        res.end('Accepted');

        Promise.resolve()
          .then(() => manager.handleRequest(parsed.value))
          .then(reply => {
            if (reply === undefined || sseSessions.get(sessionId) !== session) return;
            const entry = session.ringBuffer.push('message', JSON.stringify(reply));
            const active = session.activeStream;
            if (active && !active.res.destroyed && !active.res.writableEnded) {
              active.res.write(formatEventFrame(entry));
            }
          })
          .catch(() => {
            // Errors are converted into JSON-RPC errors by manager.handleRequest.
          });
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
        const canResume =
          existing &&
          parsedId.seq <= existing.ringBuffer.seq &&
          (!incomingSession || incomingSession === parsedId.sessionId) &&
          (!existing.boundToHttpSession || httpSessions.has(parsedId.sessionId));

        if (canResume) {
          clearGraceTimer(existing);
          const oldStream = existing.activeStream;
          if (oldStream) {
            existing.activeStream = null;
            tearDownStream(oldStream);
          }
          const stream = openSse(
            req,
            res,
            closedStream => {
              if (existing.activeStream === closedStream) {
                existing.activeStream = null;
                existing.detachedAt = Date.now();
                scheduleSessionExpiry(httpStreamBuffers, bufKey, existing);
              }
            },
            { 'Mcp-Session-Id': existing.sessionId },
          );
          if (!stream) {
            existing.detachedAt = Date.now();
            scheduleSessionExpiry(httpStreamBuffers, bufKey, existing);
            return;
          }
          existing.activeStream = stream;
          existing.detachedAt = null;
          res.write(`retry: ${sseRetryMs}\n\n`);
          for (const entry of existing.ringBuffer.replayAfter(parsedId.seq)) {
            if (!res.destroyed && !res.writableEnded) {
              res.write(formatEventFrame(entry));
            }
          }
          return;
        }

        const boundToHttpSession = Boolean(incomingSession && httpSessions.has(incomingSession));
        const sessionId = boundToHttpSession ? incomingSession : randomUUID();
        const streamUuid = randomUUID();
        const newKey = `${sessionId}:${streamUuid}`;
        evictOldestDetached(httpStreamBuffers, maxSseSessions);
        const ringBuffer = new EventRingBuffer(sessionId, streamUuid, {
          maxEvents: sseRingBufferMaxEvents,
          maxBytes: sseRingBufferMaxBytes,
        });
        const buf = {
          sessionId,
          streamUuid,
          boundToHttpSession,
          ringBuffer,
          activeStream: null,
          graceTimer: null,
          detachedAt: null,
        };
        const stream = openSse(
          req,
          res,
          closedStream => {
            if (buf.activeStream === closedStream) {
              buf.activeStream = null;
              buf.detachedAt = Date.now();
              scheduleSessionExpiry(httpStreamBuffers, newKey, buf);
            }
          },
          { 'Mcp-Session-Id': sessionId },
        );
        if (!stream) return;
        buf.activeStream = stream;
        httpStreamBuffers.set(newKey, buf);
        res.write(formatPrimingFrame(sessionId, streamUuid, sseRetryMs));
        return;
      }

      if (req.method === 'DELETE') {
        const sessionId = req.headers['mcp-session-id'];
        if (typeof sessionId === 'string' && sessionId) {
          httpSessions.delete(sessionId);
          for (const [key, buf] of httpStreamBuffers) {
            if (buf.sessionId === sessionId) {
              clearGraceTimer(buf);
              const active = buf.activeStream;
              buf.activeStream = null;
              if (active) tearDownStream(active);
              httpStreamBuffers.delete(key);
            }
          }
        }
        res.writeHead(204);
        res.end();
        return;
      }

      if (req.method === 'POST') {
        const parsed = await readJsonBody(req, res, bodyTimeoutMs);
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
          } else if (isInit) {
            sessionId = createHttpSession(now);
          } else {
            sendJson(res, 404, { error: 'Session not found' });
            return;
          }
        } else {
          sessionId = createHttpSession(now);
        }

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

    sendJson(res, 404, { error: 'Not found' });
  });

  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;

  server.on('upgrade', (req, socket, head) => {
    if (transport !== 'ws') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    if (!isAllowedHost(req.headers.host, host)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    const origin = req.headers.origin;
    if (origin !== undefined && !isAllowedOrigin(origin)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    let url;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host}`);
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    if (url.pathname !== '/message') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    if (!isAuthorized(req, url, authToken, true)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Bearer\r\n\r\n');
      socket.destroy();
      return;
    }

    const wsKey = req.headers['sec-websocket-key'];
    if (String(req.headers.upgrade ?? '').toLowerCase() !== 'websocket' || typeof wsKey !== 'string' || !wsKey) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    if (wsSockets.size >= maxWsConnections) {
      socket.write(
        'HTTP/1.1 503 Service Unavailable\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nToo many active WebSocket connections',
      );
      socket.destroy();
      return;
    }

    const responseHeaders = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey(wsKey)}`,
    ];

    const offeredProtocols = String(req.headers['sec-websocket-protocol'] ?? '')
      .split(',')
      .map(p => p.trim())
      .filter(Boolean);
    if (offeredProtocols.includes('mcp-v1')) {
      responseHeaders.push('Sec-WebSocket-Protocol: mcp-v1');
    }

    socket.write(responseHeaders.join('\r\n') + '\r\n\r\n');
    wsSockets.add(socket);
    logger?.info?.('New WebSocket connection');

    const safeWrite = frame => {
      if (!socket.destroyed && socket.writable) {
        socket.write(frame);
      }
    };

    const decode = createFrameDecoder({
      maxPayloadBytes: MAX_BODY_BYTES,
      onMessage(text) {
        let message;
        try {
          message = JSON.parse(text);
        } catch {
          safeWrite(
            encodeFrame(
              OPCODE_TEXT,
              JSON.stringify({
                jsonrpc: '2.0',
                id: null,
                error: { code: -32700, message: 'Parse error: invalid JSON' },
              }),
            ),
          );
          return;
        }
        Promise.resolve()
          .then(() => manager.handleRequest(message))
          .then(reply => {
            if (reply !== undefined) {
              safeWrite(encodeFrame(OPCODE_TEXT, JSON.stringify(reply)));
            }
          })
          .catch(() => {
            // Errors are converted into JSON-RPC errors by manager.handleRequest.
          });
      },
      onPing(payload) {
        safeWrite(encodeFrame(OPCODE_PONG, payload));
      },
      onClose() {
        const closePayload = Buffer.alloc(2);
        closePayload.writeUInt16BE(1000, 0);
        safeWrite(encodeFrame(OPCODE_CLOSE, closePayload));
        socket.end();
      },
      onError() {
        const closePayload = Buffer.alloc(2);
        closePayload.writeUInt16BE(1009, 0);
        safeWrite(encodeFrame(OPCODE_CLOSE, closePayload));
        socket.destroy();
      },
    });

    if (head && head.length > 0) {
      decode(head);
    }

    socket.on('data', chunk => decode(chunk));
    const cleanup = () => {
      if (wsSockets.delete(socket)) {
        logger?.info?.('WebSocket connection closed');
      }
    };
    socket.on('end', () => {
      cleanup();
      socket.end();
    });
    socket.on('close', cleanup);
    socket.on('error', cleanup);
  });

  const endpointFor = boundPort => {
    if (transport === 'streamableHttp') return { label: 'StreamableHttp', url: `http://${host}:${boundPort}/mcp` };
    if (transport === 'ws') return { label: 'WebSocket', url: `ws://${host}:${boundPort}/message` };
    return { label: 'SSE', url: `http://${host}:${boundPort}/sse` };
  };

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
      actualPort = typeof address === 'object' && address ? address.port : port;
      const { label, url } = endpointFor(actualPort);
      logger?.info?.(`Listening on http://${host}:${actualPort}`);
      logger?.info?.(`${label} endpoint: ${url}`);
      return { host, port: actualPort, endpoint: url };
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const stream of Array.from(openSseStreams)) {
        tearDownStream(stream);
      }
      openSseStreams.clear();
      for (const session of sseSessions.values()) {
        clearGraceTimer(session);
        session.activeStream = null;
      }
      sseSessions.clear();
      for (const buf of httpStreamBuffers.values()) {
        clearGraceTimer(buf);
        buf.activeStream = null;
      }
      httpStreamBuffers.clear();
      httpSessions.clear();

      for (const socket of wsSockets) {
        if (!socket.destroyed && socket.writable) {
          socket.end();
        }
        const destroyTimer = setTimeout(() => socket.destroy(), 200);
        destroyTimer.unref?.();
        socket.once('close', () => clearTimeout(destroyTimer));
      }
      wsSockets.clear();

      if (!server.listening) return;
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(() => resolve()));
    },
  };
}
