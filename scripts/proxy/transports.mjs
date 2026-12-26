import { randomUUID, timingSafeEqual } from 'node:crypto';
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
  if (item instanceof RegExp) return origin => item.test(origin);
  if (typeof item === 'string') {
    const match = /^\/(.+)\/([a-z]*)$/.exec(item);
    if (match) {
      let regex;
      try {
        regex = new RegExp(match[1], match[2]);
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
  const aBuf = Buffer.from(a, 'utf8');
  const bBuf = Buffer.from(b, 'utf8');
  if (aBuf.length !== bBuf.length) return false;
  return timingSafeEqual(aBuf, bBuf);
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
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req, res) {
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

    req.on('data', chunk => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > MAX_BODY_BYTES) {
        settled = true;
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
      resolve({ handled: true });
    });
  });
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
  httpSessionTtlMs = 24 * 60 * 60 * 1000,
  logger,
}) {
  const hasToken = typeof authToken === 'string' && authToken.trim().length > 0;
  if (!isLoopbackHost(host) && !hasToken) {
    throw new Error(`Refusing to bind non-loopback host "${host}" without --token (or DREAMWALK_TOKEN).`);
  }

  const transport = normalizeTransport(outputTransport);
  const isAllowedOrigin = createOriginValidator(cors);

  const sseSessions = new Map();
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

  const openSse = (req, res, onCleanup) => {
    if (openSseStreams.size >= maxSseStreams) {
      sendJson(res, 503, { error: 'Too many active event streams' });
      return null;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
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

    const cleanup = () => {
      clearInterval(keepalive);
      openSseStreams.delete(stream);
      onCleanup?.();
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
        const sessionId = randomUUID();
        const stream = openSse(req, res, () => {
          if (sseSessions.delete(sessionId)) {
            logger?.info?.('SSE connection closed');
          }
        });
        if (!stream) return;
        sseSessions.set(sessionId, stream);
        logger?.info?.('New SSE connection');
        res.write(`event: endpoint\ndata: /message?sessionId=${sessionId}\n\n`);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/message') {
        const sessionId = url.searchParams.get('sessionId');
        const session = sessionId ? sseSessions.get(sessionId) : undefined;
        if (!session) {
          sendJson(res, 404, { error: 'Session not found' });
          return;
        }
        const parsed = await readJsonBody(req, res);
        if (parsed.handled) return;

        res.writeHead(202, { 'Content-Type': 'text/plain' });
        res.end('Accepted');

        Promise.resolve()
          .then(() => manager.handleRequest(parsed.value))
          .then(reply => {
            if (reply === undefined) return;
            if (!session.res.destroyed && !session.res.writableEnded) {
              session.res.write(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);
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
        openSse(req, res);
        return;
      }

      if (req.method === 'DELETE') {
        const sessionId = req.headers['mcp-session-id'];
        if (typeof sessionId === 'string' && sessionId) {
          httpSessions.delete(sessionId);
        }
        res.writeHead(204);
        res.end();
        return;
      }

      if (req.method === 'POST') {
        const parsed = await readJsonBody(req, res);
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
      for (const stream of openSseStreams) {
        clearInterval(stream.keepalive);
        if (!stream.res.destroyed && !stream.res.writableEnded) {
          stream.res.end();
        }
        stream.res.destroy();
      }
      openSseStreams.clear();
      sseSessions.clear();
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
