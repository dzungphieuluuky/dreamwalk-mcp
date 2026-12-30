import { createServer, type IncomingMessage } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';

const PLACEHOLDER_RE = /(replace|placeholder|changeme|your[-_]?token|example|dummy|sample|test[-_]?token)/i;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const SEC_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
};

export function assertValidToken(token: string): void {
  if (typeof token !== 'string' || token.length < 32) {
    throw new Error('Pair with a 32+ character installation token before starting the proxy');
  }
  if (PLACEHOLDER_RE.test(token) || new Set(token).size < 10) {
    throw new Error('Refusing to start proxy with a placeholder or low-entropy token');
  }
}

function isAllowedHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const normalized = hostHeader.trim().toLowerCase();
  const host = normalized.startsWith('[') ? normalized.slice(0, normalized.indexOf(']') + 1) : normalized.split(':')[0];
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
}

function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol === 'chrome-extension:' || parsed.protocol === 'moz-extension:') return true;
    return (
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]')
    );
  } catch {
    return false;
  }
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

type BodyReadResult =
  { status: 'ok'; buffer: Buffer } | { status: 'too_large' } | { status: 'timeout' } | { status: 'error' };

function readRequestBody(req: IncomingMessage, maxBytes: number, bodyTimeoutMs: number): Promise<BodyReadResult> {
  return new Promise(resolve => {
    const declaredLength = req.headers['content-length'];
    if (declaredLength !== undefined) {
      const parsedLength = Number(declaredLength);
      if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
        resolve({ status: 'too_large' });
        return;
      }
    }

    const buffers: Buffer[] = [];
    let size = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    if (bodyTimeoutMs > 0 && Number.isFinite(bodyTimeoutMs)) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        buffers.length = 0;
        resolve({ status: 'timeout' });
      }, bodyTimeoutMs);
      timer.unref?.();
    }

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > maxBytes) {
        settled = true;
        cleanup();
        buffers.length = 0;
        resolve({ status: 'too_large' });
        return;
      }
      buffers.push(buf);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ status: 'ok', buffer: Buffer.concat(buffers, size) });
    });

    req.on('error', () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ status: 'error' });
    });

    req.on('close', () => {
      cleanup();
      if (!settled) {
        settled = true;
        resolve({ status: 'error' });
      }
    });
  });
}

export function authenticatedProxy(
  token: string,
  exchange: (message: unknown) => Promise<unknown>,
  { bodyTimeoutMs = 30_000 }: { bodyTimeoutMs?: number } = {},
) {
  assertValidToken(token);
  const expectedHash = sha256('Bearer ' + token);
  const server = createServer(async (req, res) => {
    if (!isAllowedHost(req.headers.host) || !isAllowedOrigin(req.headers.origin)) {
      res.writeHead(403, SEC_HEADERS).end();
      return;
    }
    const origin = req.headers.origin;
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version, Mcp-Method, Mcp-Name, Last-Event-ID',
      );
      res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, MCP-Protocol-Version');
      if (req.headers['access-control-request-private-network'] === 'true') {
        res.setHeader('Access-Control-Allow-Private-Network', 'true');
      }
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204, SEC_HEADERS).end();
      return;
    }
    const credentialHash = sha256(req.headers.authorization || '');
    if (!timingSafeEqual(credentialHash, expectedHash)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer', ...SEC_HEADERS }).end();
      return;
    }
    if (req.url !== '/mcp' || req.method !== 'POST') {
      res.writeHead(404, SEC_HEADERS).end();
      return;
    }
    const body = await readRequestBody(req, MAX_BODY_BYTES, bodyTimeoutMs);
    if (body.status === 'too_large') {
      res.writeHead(413, { Connection: 'close', ...SEC_HEADERS }).end();
      req.resume();
      return;
    }
    if (body.status === 'timeout') {
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(408, { Connection: 'close', ...SEC_HEADERS }).end();
      }
      req.resume();
      return;
    }
    if (body.status === 'error') {
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(400, SEC_HEADERS).end();
      }
      return;
    }
    try {
      const reply = await exchange(JSON.parse(body.buffer.toString('utf8')));
      if (reply === undefined) res.writeHead(202, SEC_HEADERS).end();
      else res.writeHead(200, { 'Content-Type': 'application/json', ...SEC_HEADERS }).end(JSON.stringify(reply));
    } catch (error) {
      res.writeHead(error instanceof SyntaxError ? 400 : 502, SEC_HEADERS).end();
    }
  });
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  return server;
}
