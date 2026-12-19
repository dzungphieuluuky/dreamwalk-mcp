import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';

const PLACEHOLDER_RE = /(replace|placeholder|changeme|your[-_]?token|example|dummy|sample|test[-_]?token)/i;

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
  const host = hostHeader.startsWith('[')
    ? hostHeader.slice(0, hostHeader.indexOf(']') + 1)
    : hostHeader.split(':')[0];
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

export function authenticatedProxy(token: string, exchange: (message: unknown) => Promise<unknown>) {
  assertValidToken(token);
  const expected = Buffer.from('Bearer ' + token);
  return createServer(async (req, res) => {
    if (!isAllowedHost(req.headers.host) || !isAllowedOrigin(req.headers.origin)) {
      res.writeHead(403).end();
      return;
    }
    const credential = Buffer.from(req.headers.authorization || '');
    if (credential.length !== expected.length || !timingSafeEqual(credential, expected)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end();
      return;
    }
    if (req.url !== '/mcp' || req.method !== 'POST') {
      res.writeHead(404).end();
      return;
    }
    const buffers: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 4 * 1024 * 1024) {
          res.writeHead(413).end();
          return;
        }
        buffers.push(chunk);
      }
      const reply = await exchange(JSON.parse(Buffer.concat(buffers).toString('utf8')));
      if (reply === undefined) res.writeHead(202).end();
      else res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply));
    } catch (error) {
      res.writeHead(error instanceof SyntaxError ? 400 : 502).end();
    }
  });
}
