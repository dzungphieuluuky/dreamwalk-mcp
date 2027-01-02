import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { handleDaemonHttpRequest } from './daemon/api.mjs';
import { jsonRpcError } from './tool-utils.mjs';

const DASHBOARD_PATHS = new Set([
  '/dashboard',
  '/dashboard/',
  '/dashboard.css',
  '/dashboard.js',
  '/dashboard-model.mjs',
  '/favicon.svg',
  '/favicon.ico',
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
  '/favicon.svg': { file: './dashboard/favicon.svg', contentType: 'image/svg+xml' },
  '/favicon.ico': { file: './dashboard/favicon.svg', contentType: 'image/svg+xml' },
};
const DASHBOARD_SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
};
const RECORDED_HTTP_ERRORS = new Set([400, 401, 403, 404, 405, 408, 413, 503]);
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

function isAuthorized(req, authTokenHash) {
  if (!authTokenHash) return true;
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match) {
      return timingSafeEqual(createHash('sha256').update(match[1], 'utf8').digest(), authTokenHash);
    }
  }
  return false;
}

function setCorsHeaders(res, origin, req) {
  if (!origin) return;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version, Mcp-Method, Mcp-Name, Last-Event-ID',
  );
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, MCP-Protocol-Version');
  if (req?.headers?.['access-control-request-private-network'] === 'true') {
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
  }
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
        const raw = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes);
        resolve({ value: JSON.parse(raw.toString('utf8')) });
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

/** @param {{ manager: any; host?: string; port?: number; cors?: string | RegExp | Array<string | RegExp>; authToken?: string; maxHttpSessions?: number; bodyTimeoutMs?: number; httpSessionTtlMs?: number; metrics?: any; dashboard?: boolean; maxDashboardStreams?: number; logger?: any }} options */
export function createProxyServer({
  manager,
  host = '127.0.0.1',
  port = 3006,
  cors = undefined,
  authToken = undefined,
  maxHttpSessions = 1024,
  bodyTimeoutMs = 30_000,
  httpSessionTtlMs = 24 * 60 * 60 * 1000,
  metrics = manager?.metrics ?? null,
  dashboard = true,
  maxDashboardStreams = 16,
  logger = undefined,
}) {
  if (!isLoopbackHost(host) && !(typeof authToken === 'string' && authToken.trim())) {
    throw new Error(`Refusing to bind non-loopback host "${host}" without --token (or DREAMWALK_TOKEN).`);
  }

  const authTokenHash = authToken ? createHash('sha256').update(authToken, 'utf8').digest() : null;
  const isAllowedOrigin = createOriginValidator(cors);
  const httpSessions = new Map();
  const openDashboardStreams = new Set();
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

  const buildSnapshot = precomputedBase => {
    const base = precomputedBase ?? metrics.snapshot();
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
        transport: 'streamableHttp',
        httpSessions: httpSessions.size,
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

  const server = http.createServer(async (req, res) => {
    const check = checkHostOriginUrl(req);
    if (check.error) {
      sendError(res, check.status, String(req.url || '/').split('?')[0], { error: check.error });
      return;
    }
    const { url, origin } = check;
    setCorsHeaders(res, origin, req);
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

      if (!isAuthorized(req, authTokenHash)) {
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
        let blocked = false;
        const write = frame => {
          if (blocked || res.destroyed || res.writableEnded) return;
          if (!res.write(frame)) {
            blocked = true;
            res.once('drain', () => {
              blocked = false;
            });
          }
        };
        const keepalive = setInterval(() => write(': keepalive\n\n'), KEEPALIVE_MS);
        keepalive.unref?.();
        const stream = { res, keepalive, unsubscribe: null, cleaned: false };
        openDashboardStreams.add(stream);
        const writeEvent = (name, data) => {
          write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
        };
        writeEvent('snapshot', buildSnapshot());
        stream.unsubscribe = metrics.subscribe(ev => {
          // The next full tick replaces any updates missed while the client was blocked.
          if (!ev || blocked || res.destroyed || res.writableEnded) return;
          if (ev.type === 'tick' || ev.type === 'reset') {
            writeEvent(ev.type, buildSnapshot(ev.data));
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

    if (!isAuthorized(req, authTokenHash)) {
      sendError(res, 401, url.pathname, { error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
      return;
    }

    if (url.pathname.startsWith('/v1/')) {
      const handled = await handleDaemonHttpRequest({
        req,
        res,
        url,
        store: manager?.store,
        eventHub: manager?.eventHub,
        runCodeMode: manager?.runCodeMode ? opts => manager.runCodeMode(opts) : null,
        defaultMountedRoots: manager?.defaultMountedRoots ?? [],
        defaultSandboxMode: manager?.defaultSandboxMode,
        version: manager?.version,
        readJsonBody: (r, rs) => readJsonBody(r, rs, bodyTimeoutMs, (s, reason) => recordHttpError(s, url.pathname, reason)),
        sendJson,
        sendError,
      });
      if (handled) return;
    }

    if (url.pathname === '/mcp') {
      if (req.method === 'GET') {
        sendError(res, 405, url.pathname, { error: 'Method Not Allowed' }, { Allow: 'POST, DELETE, OPTIONS' });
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
          void manager.handleRequest(message, { clientId: sessionId }).catch(() => {});
          return;
        }
        const reply = await manager.handleRequest(message, { clientId: sessionId });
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
      const url = `http://${host}:${actualPort}/mcp`;
      const dashboardUrl = dashboard && metrics ? `http://${host}:${actualPort}/dashboard` : undefined;
      logger?.info?.(`Listening on http://${host}:${actualPort}`);
      if (dashboardUrl) logger?.info?.(`Dashboard endpoint: ${dashboardUrl}`);
      logger?.info?.(`StreamableHttp endpoint: ${url}`);
      return { host, port: actualPort, endpoint: url, ...(dashboardUrl ? { dashboardUrl } : {}) };
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const stream of Array.from(openDashboardStreams)) tearDownDashboardStream(stream);
      openDashboardStreams.clear();
      httpSessions.clear();
      if (!server.listening) return;
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(() => resolve()));
    },
  };
}
