import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { parseLiteralDirect } from '../../pages/content/src/render_prescript/src/parser/literalCommand';

const tokenArb = fc.stringMatching(/^[A-Z0-9]{6}$/);
const idArb = fc.integer({ min: 1, max: 999 });
const safeJsLineArb = fc
  .string({ minLength: 1, maxLength: 60 })
  .filter(s => !s.includes('\n') && !s.includes('\r') && !s.includes('@dw:end') && !s.includes('@dw:run'));

describe('V3 // @dw:run parser property tests', () => {
  it('round-trips arbitrary JS bodies containing backticks, triple tildes, quotes, and Unicode verbatim', () => {
    fc.assert(
      fc.property(
        tokenArb,
        idArb,
        fc.array(safeJsLineArb, { minLength: 1, maxLength: 10 }),
        fc.constantFrom('```js', '~~~~js', '```javascript', '~~~'),
        (token, id, lines, fence) => {
          const code = lines.join('\n');
          fc.pre(code.trim().length > 0);
          const fenceChar = fence[0]!;
          const fenceLen = fence.match(/^[`~]+/)![0].length;
          const block = `${fence}\n// @dw:run ${token} #${id}\n${code}\n// @dw:end ${token} #${id}\n${fenceChar.repeat(fenceLen)}`;
          const parsed = parseLiteralDirect(block);
          expect(parsed.complete).toBe(true);
          expect(parsed.error).toBeNull();
          expect(parsed.tool).toBe('dreamwalk.run');
          expect(parsed.id).toBe(String(id));
          expect(parsed.args.code).toBe(code);
        },
      ),
      { numRuns: 100 },
    );
  });

  it('always rejects disallowed header option keys including sandboxMode', () => {
    fc.assert(
      fc.property(
        tokenArb,
        idArb,
        fc.stringMatching(/^[a-zA-Z_][a-zA-Z0-9_]{0,12}$/).filter(k => k !== 'timeout_ms' && k !== 'cwd'),
        (token, id, badKey) => {
          const block = `\`\`\`js\n// @dw:run ${token} #${id} ${JSON.stringify({ [badKey]: 'x' })}\nreturn 1;\n// @dw:end ${token} #${id}\n\`\`\``;
          const parsed = parseLiteralDirect(block);
          expect(parsed.complete).toBe(false);
          expect(parsed.finalError).toBe(true);
        },
      ),
      { numRuns: 50 },
    );
  });
});
