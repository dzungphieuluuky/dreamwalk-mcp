// @vitest-environment jsdom
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  ASSISTANT_TURN_SELECTOR,
  detectSplitLiteralBlock,
  hasEnvelopeCall,
  parseLiteralDirect,
  reassembleSplitEnvelopeBlock,
} from '../../pages/content/src/render_prescript/src/parser/literalCommand';
import { diagnoseDrift } from '../../packages/core-parser/src/drift-detector';

const SEED = Number(process.env.FC_SEED ?? 20261229);
const RUNS = Number(process.env.FC_RUNS ?? 120);

const tokenArb = fc.stringMatching(/^[A-Z0-9]{6,12}(?:_[A-Z0-9]{1,4})?$/);
const idArb = fc.integer({ min: 1, max: 99999 });
const safeLineArb = fc
  .string({ maxLength: 60 })
  .filter(s => !s.includes('\n') && !s.includes('\r') && !s.includes('\0') && !s.includes('@@DW_END'));
const bodyTextArb = fc
  .array(safeLineArb, { minLength: 1, maxLength: 12 })
  .map(lines => lines.join('\n'))
  .filter(s => s.length > 0 && !s.includes('\0'));

const chunkBoundariesArb = (len: number) =>
  fc
    .array(fc.integer({ min: 1, max: Math.max(1, len - 1) }), { minLength: 1, maxLength: 16 })
    .map(xs => [...new Set(xs)].sort((a, b) => a - b));

function buildShellEnvelope(token: string, id: number, body: string, fence = '~~~'): string {
  const header = JSON.stringify({ id, tool: 'sh', timeout_ms: 10_000 });
  return `${fence}text\n@@DW_CALL ${token} ${header}\n${body}\n@@DW_END ${token} ${id}\n${fence}`;
}

function buildBase64Envelope(token: string, id: number, body: string, fence = '~~~'): string {
  const b64 = Buffer.from(body, 'utf8').toString('base64');
  const header = JSON.stringify({ id, tool: 'sh', timeout_ms: 10_000, encoding: 'base64' });
  return `${fence}text\n@@DW_CALL ${token} ${header}\n${b64}\n@@DW_END ${token} ${id}\n${fence}`;
}

describe('parser properties (@@DW_CALL v2)', () => {
  it('chunking monotonicity & equivalence: progressive prefixes stay incomplete until @@DW_END, final parse matches one-shot', async () => {
    await fc.assert(
      fc.property(
        tokenArb,
        idArb,
        bodyTextArb.filter(b => !/^@@DW_CALL\b/m.test(b) && !/^@@DW_PART\b/m.test(b) && !/^[`~]{3,}/m.test(b)),
        fc.constantFrom('~~~', '````', '```'),
        fc.boolean(),
        fc.array(fc.integer({ min: 1, max: 100 }), { minLength: 2, maxLength: 12 }),
        (token, id, body, fence, useBase64, weights) => {
          const full = useBase64
            ? buildBase64Envelope(token, id, body, fence)
            : buildShellEnvelope(token, id, body, fence);
          const expected = parseLiteralDirect(full);
          expect(expected.error).toBeNull();
          expect(expected.complete).toBe(true);
          expect(expected.tool).toBe('sh');
          expect(expected.id).toBe(String(id));

          // Walk prefix boundaries that end strictly before @@DW_END line.
          const endMarkerIdx = full.indexOf(`@@DW_END ${token} ${id}`);
          const totalW = weights.reduce((a, b) => a + b, 0);
          let cursor = 0;
          for (const w of weights) {
            cursor = Math.min(endMarkerIdx - 1, cursor + Math.max(1, Math.floor((endMarkerIdx * w) / totalW)));
            if (cursor <= 0 || cursor >= endMarkerIdx) break;
            const prefix = full.slice(0, cursor);
            if (!hasEnvelopeCall(prefix)) continue;
            const partial = parseLiteralDirect(prefix);
            expect(partial.complete).toBe(false);
          }

          const finalParsed = parseLiteralDirect(full);
          expect(finalParsed).toEqual(expected);
        },
      ),
      { seed: SEED, numRuns: RUNS },
    );
  });

  it('sentinel isolation: fake @@DW_END with wrong token/id, quotes, braces, unicode never terminates early', async () => {
    await fc.assert(
      fc.property(
        tokenArb,
        tokenArb,
        idArb,
        idArb,
        safeLineArb,
        safeLineArb,
        (realToken, otherToken, realId, otherId, head, tail) => {
          const fakeToken = otherToken === realToken ? `${realToken}X` : otherToken;
          const fakeId = otherId === realId ? realId + 1 : otherId;
          const payload = [
            `echo "${head.replace(/"/g, '\\"')}"`,
            `@@DW_END ${fakeToken} ${realId}`,
            `@@DW_END ${realToken} ${fakeId}`,
            `{"nested":{"a":[1,2,3]}}`,
            `unicode: 日本語 🚀 \u200B`,
            tail,
          ].join('\n');
          const b64Payload = Buffer.from(payload, 'utf8').toString('base64');
          const env = buildBase64Envelope(realToken, realId, payload, '~~~~');
          const parsed = parseLiteralDirect(env);
          expect(parsed.error).toBeNull();
          expect(parsed.complete).toBe(true);
          expect(parsed.id).toBe(String(realId));
          expect(parsed.args.command).toBe(payload);
          expect(b64Payload.length).toBeGreaterThan(0);

          // Plain UTF-8 ignores wrong-token fake terminators and fails closed on same-token wrong-id lines.
          const wrongTokenOnly = [
            `echo "${head.replace(/"/g, '\\"')}"`,
            `@@DW_END ${fakeToken} ${realId}`,
            `{"nested":{"a":[1,2,3]}}`,
            `unicode: 日本語 🚀`,
            tail,
          ].join('\n');
          const plainParsed = parseLiteralDirect(buildShellEnvelope(realToken, realId, wrongTokenOnly, '~~~~'));
          expect(plainParsed.error).toBeNull();
          expect(plainParsed.complete).toBe(true);
          expect(plainParsed.args.command).toBe(wrongTokenOnly);

          // Same session token with wrong id in plain UTF-8 must fail closed (never execute early or mis-attribute).
          const wrongIdPlain = parseLiteralDirect(buildShellEnvelope(realToken, realId, payload, '~~~~'));
          expect(wrongIdPlain.complete).toBe(false);
          expect(wrongIdPlain.error).toMatch(/Mismatched closing id/);
        },
      ),
      { seed: SEED, numRuns: RUNS },
    );
  });

  it('fail-closed header & payload fuzzing: invalid ids, duplicate keys, bad base64, NULs never succeed or throw', async () => {
    const badHeaderArb = fc.oneof(
      fc
        .tuple(tokenArb, fc.constantFrom(0, -1, -999, 1.5, '1', null, Number.MAX_SAFE_INTEGER + 1))
        .map(([t, badId]) => `@@DW_CALL ${t} {"id":${JSON.stringify(badId)},"tool":"sh"}`),
      fc
        .tuple(tokenArb, fc.constantFrom('', '   ', 42, null))
        .map(([t, badTool]) => `@@DW_CALL ${t} {"id":1,"tool":${JSON.stringify(badTool)}}`),
      fc.tuple(tokenArb, idArb).map(([t, id]) => `@@DW_CALL ${t} {"id":${id},"id":${id + 1},"tool":"sh"}`),
      fc.tuple(tokenArb, idArb).map(([t, id]) => `@@DW_CALL ${t} {"id":${id},"tool":"sh","extra_unknown":true}`),
      fc
        .tuple(tokenArb, idArb)
        .map(
          ([t, id]) =>
            `@@DW_CALL ${t} {"id":${id},"tool":"sh","encoding":"base64"}\n!!!not-base64!!!\n@@DW_END ${t} ${id}`,
        ),
      fc
        .tuple(tokenArb, idArb)
        .map(
          ([t, id]) =>
            `@@DW_CALL ${t} {"id":${id},"tool":"sh","encoding":"base64"}\n${Buffer.from('ok\0bad', 'utf8').toString('base64')}\n@@DW_END ${t} ${id}`,
        ),
    );

    await fc.assert(
      fc.property(badHeaderArb, input => {
        const res = parseLiteralDirect(input);
        expect(res.complete).toBe(false);
        expect(res.error).toBeTruthy();
      }),
      { seed: SEED, numRuns: RUNS },
    );
  });

  it('total fuzz safety: arbitrary strings never throw in parseLiteralDirect or diagnoseDrift', async () => {
    await fc.assert(
      fc.property(fc.string({ maxLength: 400 }), text => {
        const parsed = parseLiteralDirect(text);
        expect(typeof parsed.complete).toBe('boolean');
        expect(Array.isArray(parsed.items)).toBe(true);
        const drift = diagnoseDrift(text);
        expect(drift === null || typeof drift === 'string').toBe(true);
      }),
      { seed: SEED, numRuns: RUNS * 2 },
    );
  });

  it('split-block reassembly never merges two separate @@DW_CALL blocks', async () => {
    await fc.assert(
      fc.property(tokenArb, idArb, idArb, safeLineArb, (token, id1, id2, cmd) => {
        const otherId = id2 === id1 ? id1 + 1 : id2;
        const container = document.createElement('div');
        container.setAttribute('data-testid', 'assistant-message');
        expect(container.matches(ASSISTANT_TURN_SELECTOR)).toBe(true);

        const pre1 = document.createElement('pre');
        const headText = `@@DW_CALL ${token} {"id":${id1},"tool":"sh"}\necho ${cmd || 'hi'}`;
        pre1.textContent = headText;

        const pre2 = document.createElement('pre');
        pre2.textContent = `@@DW_CALL ${token} {"id":${otherId},"tool":"sh"}\necho other\n@@DW_END ${token} ${otherId}`;

        container.append(pre1, pre2);
        document.body.appendChild(container);
        try {
          expect(reassembleSplitEnvelopeBlock(pre1, headText)).toBeNull();
          const split = detectSplitLiteralBlock(pre1, headText);
          expect(split?.reason).not.toBe('tail-match');
        } finally {
          container.remove();
        }
      }),
      { seed: SEED, numRuns: 60 },
    );
  });
});

// Export helper check to ensure chunkBoundariesArb stays tree-shaken/documented if needed.
export { chunkBoundariesArb };
