import { describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { assertValidToken, authenticatedProxy } from '../../apps/native-host/src/proxy';

const VALID_TOKEN = 'a8f3k9p2m7x4q1v6b5n0c8d2e9r7t3y1w4z6';

function sendReq(
  port: number,
  headers: Record<string, string>,
  body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  method = 'POST',
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: '/mcp', method, headers: { 'Content-Type': 'application/json', ...headers } },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    req.on('error', reject);
    if (method === 'OPTIONS') req.end();
    else req.end(body);
  });
}

describe('authenticatedProxy security', () => {
  it('rejects short, placeholder, and low-entropy tokens', () => {
    expect(() => assertValidToken('short')).toThrow();
    expect(() => assertValidToken('replace-with-your-32-char-token-here')).toThrow();
    expect(() => assertValidToken('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')).toThrow();
    expect(() => assertValidToken(VALID_TOKEN)).not.toThrow();
  });

  it('enforces Host, Origin, and timing-safe Bearer authentication', async () => {
    const server = authenticatedProxy(VALID_TOKEN, async msg => ({ jsonrpc: '2.0', id: 1, result: { ok: true, msg } }));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;

    try {
      // Bad Host (DNS rebinding) -> 403
      const badHost = await sendReq(port, { Host: 'evil.com', Authorization: `Bearer ${VALID_TOKEN}` });
      expect(badHost.status).toBe(403);

      // Bad Origin -> 403
      const badOrigin = await sendReq(port, {
        Host: `127.0.0.1:${port}`,
        Origin: 'https://evil.com',
        Authorization: `Bearer ${VALID_TOKEN}`,
      });
      expect(badOrigin.status).toBe(403);

      // Missing/wrong Bearer token -> 401
      const noAuth = await sendReq(port, { Host: `127.0.0.1:${port}`, Origin: 'chrome-extension://abc123' });
      expect(noAuth.status).toBe(401);

      // Valid Host + extension Origin + Bearer token -> 200
      const ok = await sendReq(port, {
        Host: `127.0.0.1:${port}`,
        Origin: 'chrome-extension://abc123',
        Authorization: `Bearer ${VALID_TOKEN}`,
      });
      expect(ok.status).toBe(200);
      expect(JSON.parse(ok.body).result.ok).toBe(true);

      // OPTIONS preflight from allowed extension origin succeeds without Authorization
      const preflight = await sendReq(
        port,
        {
          Host: `127.0.0.1:${port}`,
          Origin: 'chrome-extension://abc123',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'content-type, mcp-protocol-version, authorization',
          'Access-Control-Request-Private-Network': 'true',
        },
        '',
        'OPTIONS',
      );
      expect(preflight.status).toBe(204);
      expect(preflight.headers['access-control-allow-origin']).toBe('chrome-extension://abc123');
      expect(preflight.headers['access-control-allow-headers']).toMatch(/mcp-protocol-version/i);
      expect(preflight.headers['access-control-allow-headers']).toMatch(/authorization/i);
      expect(preflight.headers['access-control-expose-headers']).toMatch(/mcp-protocol-version/i);
      expect(preflight.headers['access-control-allow-private-network']).toBe('true');

      // OPTIONS preflight from evil origin -> 403
      const badPreflight = await sendReq(
        port,
        {
          Host: `127.0.0.1:${port}`,
          Origin: 'https://evil.com',
          'Access-Control-Request-Method': 'POST',
        },
        '',
        'OPTIONS',
      );
      expect(badPreflight.status).toBe(403);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
