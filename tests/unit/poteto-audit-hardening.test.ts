import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseTabId } from '../../chrome-extension/src/background/browser-tools/index';
import { canonicalJson as ledgerCanonicalJson } from '../../chrome-extension/src/background/executionLedger';
import { ProtocolError } from '../../packages/core-protocol/src/client';
import { canonicalJson as protocolCanonicalJson } from '../../packages/core-protocol/src/schema-sanitizer';
import { StreamableHttpTransport } from '../../packages/core-protocol/src/streamable-http';
import * as builtinTools from '../../scripts/proxy/builtin-tools.mjs';
import { runSearch } from '../../scripts/proxy/search.mjs';

const { NONINTERACTIVE_SHELL_ENV, canonicalJson: proxyCanonicalJson, sanitizeShellEnv } = builtinTools;

describe('Poteto audit hardening invariants', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('property: sanitizeShellEnv enforces NONINTERACTIVE_SHELL_ENV over any conflicting host env unless explicitly passed through', () => {
    const keys = Object.keys(NONINTERACTIVE_SHELL_ENV);
    fc.assert(
      fc.property(
        fc.dictionary(fc.constantFrom(...keys), fc.string({ minLength: 0, maxLength: 24 })),
        fc.string({ minLength: 1, maxLength: 16 }),
        (hostOverrides, customVal) => {
          const env: Record<string, string> = sanitizeShellEnv({
            PATH: '/usr/bin',
            CUSTOM_SAFE_VAR: customVal,
            ...hostOverrides,
          });
          for (const [k, value] of Object.entries(NONINTERACTIVE_SHELL_ENV)) {
            expect(env[k]).toBe(value);
          }
          expect(env.CUSTOM_SAFE_VAR).toBe(customVal);

          // Explicit passthrough opt-in still works when requested.
          const optedIn = sanitizeShellEnv({
            PAGER: 'less -R',
            GIT_EDITOR: 'vim',
            DREAMWALK_SH_PASSTHROUGH_ENV: 'PAGER',
          });
          expect(optedIn.PAGER).toBe('less -R');
          expect(optedIn.GIT_EDITOR).toBe(NONINTERACTIVE_SHELL_ENV.GIT_EDITOR);
        },
      ),
      { numRuns: 100 },
    );
  });

  it('concurrent Node fallback searches never race on a shared probe buffer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dw-search-race-'));
    const origPath = process.env.PATH;
    try {
      const fileCount = 12;
      for (let i = 0; i < fileCount; i++) {
        const pad = 'x'.repeat(256 + i * 37);
        writeFileSync(join(dir, `doc-${i}.txt`), `${pad}\nUNIQUE_TOKEN_${i}_MARKER\n${pad}\n`, 'utf8');
        // Interleave binary files with NUL bytes to catch buffer contamination.
        const bin = Buffer.alloc(1024, 0x41);
        bin[16] = 0;
        writeFileSync(join(dir, `bin-${i}.dat`), bin);
      }
      // Force Node fallback (ripgrep unavailable on empty PATH).
      process.env.PATH = '';
      const results = await Promise.all(
        Array.from({ length: fileCount }, (_, i) =>
          runSearch({ query: `UNIQUE_TOKEN_${i}_MARKER`, path: dir, fixed_strings: true }),
        ),
      );
      for (let i = 0; i < fileCount; i++) {
        const res = results[i]!;
        expect(res.isError).toBeFalsy();
        const matches = (res.structuredContent as { matches: Array<{ path: string; snippet: string }> }).matches;
        expect(matches).toHaveLength(1);
        expect(matches[0]!.path).toBe(`doc-${i}.txt`);
        expect(matches[0]!.snippet).toContain(`UNIQUE_TOKEN_${i}_MARKER`);
      }
    } finally {
      process.env.PATH = origPath;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('StreamableHttpTransport awaits response.json() so parse errors disconnect and stalled bodies time out', async () => {
    const transport = new StreamableHttpTransport('http://' + '127.0.0.1:3006/mcp');

    // 1. Malformed JSON body must run catch and mark disconnected.
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: new Headers({ 'Content-Type': 'application/json' }),
      json: async () => {
        throw new SyntaxError('Unexpected end of JSON input');
      },
    } as unknown as Response);

    await expect(
      transport.exchange({ jsonrpc: '2.0', id: 1, method: 'ping', params: {} }, '2025-03-26'),
    ).rejects.toThrow(/Unexpected end of JSON input/);
    expect(transport.isConnected()).toBe(false);

    // 2. Stalled JSON body after 200 OK headers must still be aborted by the 300s request timeout.
    vi.useFakeTimers();
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async (_url, init) => {
      const signal = init?.signal as AbortSignal;
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'Content-Type': 'application/json' }),
        json: () =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () =>
              reject(new DOMException('The operation was aborted.', 'AbortError')),
            );
          }),
      } as unknown as Response;
    });

    const pending = transport.exchange({ jsonrpc: '2.0', id: 2, method: 'ping', params: {} }, '2025-03-26');
    const caught = pending.then(
      () => null,
      err => err,
    );
    await vi.advanceTimersByTimeAsync(300_000);
    const err = await caught;
    expect(err).toBeInstanceOf(ProtocolError);
    expect((err as ProtocolError).code).toBe(-32001);
  });

  it('property: parseTabId rejects null, empty strings, booleans, arrays, objects, and non-integers, and accepts finite safe integers', () => {
    fc.assert(
      fc.property(fc.integer({ min: -1_000_000, max: 1_000_000 }), n => {
        expect(parseTabId(n)).toBe(n);
        expect(parseTabId(`  ${n}\t`)).toBe(n);
      }),
      { numRuns: 100 },
    );

    const invalidInputs: unknown[] = [
      null,
      undefined,
      '',
      '   ',
      '\t\n',
      false,
      true,
      [],
      [1],
      {},
      NaN,
      Infinity,
      -Infinity,
      1.5,
      '1.5',
      'abc',
      '12px',
    ];
    for (const v of invalidInputs) {
      expect(parseTabId(v)).toBeNull();
    }

    fc.assert(
      fc.property(
        fc.double({ noNaN: true, noDefaultInfinity: true }).filter(d => !Number.isInteger(d)),
        d => {
          expect(parseTabId(d)).toBeNull();
          expect(parseTabId(String(d))).toBeNull();
        },
      ),
      { numRuns: 100 },
    );
  });

  it('property: proxy, protocol, and ledger canonicalJson implementations are byte-identical and key-order invariant', () => {
    const arbValue: fc.Arbitrary<unknown> = fc.letrec(tie => ({
      val: fc.oneof(
        { depthSize: 'small' },
        fc.constant(undefined),
        fc.constant(null),
        fc.boolean(),
        fc.integer(),
        fc.string({ maxLength: 16 }),
        fc.array(tie('val'), { maxLength: 4 }),
        fc.dictionary(fc.string({ minLength: 1, maxLength: 8 }), tie('val'), { maxKeys: 5 }),
      ),
    })).val;

    const reverseKeys = (v: unknown): unknown => {
      if (Array.isArray(v)) return v.map(reverseKeys);
      if (v && typeof v === 'object') {
        const entries = Object.entries(v as Record<string, unknown>).reverse();
        return Object.fromEntries(entries.map(([k, val]) => [k, reverseKeys(val)]));
      }
      return v;
    };

    fc.assert(
      fc.property(arbValue, value => {
        const p = proxyCanonicalJson(value);
        const s = protocolCanonicalJson(value);
        const l = ledgerCanonicalJson(value);
        expect(p).toBe(s);
        expect(s).toBe(l);
        expect(protocolCanonicalJson(reverseKeys(value))).toBe(s);
        const native = JSON.stringify(value);
        expect(JSON.parse(s)).toEqual(native === undefined ? null : JSON.parse(native));
      }),
      { numRuns: 150 },
    );

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => proxyCanonicalJson(cyclic)).toThrow(TypeError);
    expect(() => protocolCanonicalJson(cyclic)).toThrow(TypeError);
    expect(() => ledgerCanonicalJson(cyclic)).toThrow(TypeError);
  });
});
