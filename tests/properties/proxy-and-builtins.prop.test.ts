import * as fc from 'fast-check';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { executeBuiltinTool } from '../../scripts/proxy/builtin-tools.mjs';
import { createProxyServer } from '../../scripts/proxy/transports.mjs';

const SEED = Number(process.env.FC_SEED ?? 20261229);
const RUNS = Number(process.env.FC_RUNS ?? 40);

describe('proxy security, builtin bounds, and edit atomicity properties', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'dw-prop-proxy-'));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it('createProxyServer refuses any non-loopback host without a non-empty auth token', async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom('0.0.0.0', '::', '192.168.1.10', '10.0.0.5', 'example.com'),
        fc.constantFrom(undefined, '', '   '),
        (host, authToken) => {
          expect(() =>
            createProxyServer({
              manager: { handleRequest: async () => null },
              host,
              port: 0,
              cors: undefined,
              authToken,
              dashboard: false,
              logger: undefined,
            }),
          ).toThrow(/Refusing to bind non-loopback/);
        },
      ),
      { seed: SEED, numRuns: 20 },
    );
  });

  it('proxy Streamable HTTP rejects forged Host/Origin/unauthenticated requests', async () => {
    const proxy = createProxyServer({
      manager: { handleRequest: async () => ({ jsonrpc: '2.0', id: 1, result: {} }) },
      host: '127.0.0.1',
      port: 0,
      cors: undefined,
      authToken: 'tok-secret-1234',
      dashboard: false,
      logger: undefined,
    });
    const info = await proxy.start();
    try {
      // Missing token -> 401
      const noAuth = await fetch(info.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      expect(noAuth.status).toBe(401);

      // Wrong token -> 401
      const badAuth = await fetch(info.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      expect(badAuth.status).toBe(401);

      // Disallowed Origin -> 403
      const badOrigin = await fetch(info.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer tok-secret-1234',
          Origin: 'https://evil.example',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      expect(badOrigin.status).toBe(403);

      // Valid request creates session; DELETE removes it; subsequent POST gets 404.
      const ok = await fetch(info.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-secret-1234' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
      });
      expect(ok.status).toBe(200);
      const sessionId = ok.headers.get('Mcp-Session-Id')!;
      expect(sessionId).toBeTruthy();

      const del = await fetch(info.endpoint, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer tok-secret-1234', 'Mcp-Session-Id': sessionId },
      });
      expect(del.status).toBe(204);

      const afterDel = await fetch(info.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer tok-secret-1234',
          'Mcp-Session-Id': sessionId,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
      });
      expect(afterDel.status).toBe(404);
    } finally {
      await proxy.close();
    }
  });

  it('read builtin enforces max_bytes and rejects binary NUL / invalid UTF-8 beyond 8 KiB', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 16, max: 200 }),
        fc.array(
          fc.string({ maxLength: 40 }).filter(s => !s.includes('\n') && !s.includes('\r') && !s.includes('\0')),
          {
            minLength: 3,
            maxLength: 30,
          },
        ),
        fc.boolean(),
        async (maxBytes, lines, hashline) => {
          const p = join(tmp, 'sample.txt');
          writeFileSync(p, lines.join('\n'), 'utf8');
          const res = (await executeBuiltinTool('read', { path: p, max_bytes: maxBytes, hashline })) as {
            isError?: boolean;
            content: Array<{ text: string }>;
          };
          if (!res.isError) {
            const text = res.content[0]!.text;
            const body = text
              .split('\n')
              .slice(1)
              .filter(l => !l.startsWith('[truncated at '))
              .join('\n');
            expect(Buffer.byteLength(body, 'utf8')).toBeLessThanOrEqual(maxBytes);
          }
        },
      ),
      { seed: SEED, numRuns: RUNS },
    );

    // Binary NUL past 8 KiB probe window must always fail.
    const binPath = join(tmp, 'nul-late.txt');
    const nulBuf = Buffer.alloc(10_000, 0x41);
    nulBuf[9500] = 0;
    writeFileSync(binPath, nulBuf);
    const nulRes = (await executeBuiltinTool('read', { path: binPath, max_bytes: 50 })) as { isError?: boolean };
    expect(nulRes.isError).toBe(true);

    // Invalid UTF-8 past 8 KiB must always fail.
    const utfPath = join(tmp, 'utf-bad.txt');
    const badUtf = Buffer.alloc(10_000, 0x41);
    badUtf[9500] = 0xff;
    badUtf[9501] = 0xfe;
    writeFileSync(utfPath, badUtf);
    const utfRes = (await executeBuiltinTool('read', { path: utfPath, max_bytes: 50 })) as { isError?: boolean };
    expect(utfRes.isError).toBe(true);
  });

  it('runEdit serializes concurrent edits, isolates errors, and leaves zero .dw-tmp-* files', async () => {
    const p = join(tmp, 'target.txt');
    writeFileSync(p, 'alpha\nbeta\ngamma\n', 'utf8');

    const [bad, good] = await Promise.all([
      executeBuiltinTool('edit', { path: p, mode: 'hashline', snapshot: '000000000000', patch: 'PUT 1.=1:\n+x' }),
      executeBuiltinTool('edit', { path: p, mode: 'write', content: 'alpha\nBETA\ngamma\n' }),
    ]);
    expect((bad as { isError?: boolean }).isError).toBe(true);
    expect((good as { isError?: boolean }).isError).toBeFalsy();
    const leftovers = readdirSync(tmp).filter(name => name.startsWith('.dw-tmp-'));
    expect(leftovers).toEqual([]);
  });
});
