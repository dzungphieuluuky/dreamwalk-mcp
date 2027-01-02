// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  detectSplitLiteralBlock,
  hasEnvelopeCall,
  hasLiteralCommand,
  hasSessionEnvelope,
  isSessionSentinel,
  literalRows,
  parseLiteralDirect,
  reassembleSplitEnvelopeBlock,
} from '../../pages/content/src/render_prescript/src/parser/literalCommand';

const wrap = (code: string, token = '5WS7R5', id = 1, opts?: Record<string, unknown>, fence = '```js') => {
  const optPart = opts ? ` ${JSON.stringify(opts)}` : '';
  const close = fence.startsWith('~')
    ? '~'.repeat(fence.match(/^~+/)![0].length)
    : '`'.repeat(fence.match(/^`+/)![0].length);
  return `${fence}\n// @dw:run ${token} #${id}${optPart}\n${code}\n// @dw:end ${token} #${id}\n${close}`;
};

describe('V3 // @dw:run Code Mode wire parser', () => {
  it('parses fenced and unfenced // @dw:run ... // @dw:end blocks cleanly', () => {
    const fenced = wrap('const x = 1;\nreturn x + 1;', 'ABC123', 1);
    expect(hasEnvelopeCall(fenced)).toBe(true);
    expect(hasLiteralCommand(fenced)).toBe(true);
    expect(hasSessionEnvelope(fenced, 'ABC123')).toBe(true);
    expect(hasSessionEnvelope(fenced, 'WRONG9')).toBe(false);

    const parsed = parseLiteralDirect(fenced);
    expect(parsed.complete).toBe(true);
    expect(parsed.error).toBeNull();
    expect(parsed.tool).toBe('dreamwalk.run');
    expect(parsed.id).toBe('1');
    expect(parsed.args).toEqual({ code: 'const x = 1;\nreturn x + 1;' });
    expect(parsed.call).toEqual({ id: '1', tool: 'dreamwalk.run' });

    const bare = '// @dw:run ABC123 #2\nreturn await mcp.fs.read({ path: "a.ts" });\n// @dw:end ABC123 #2';
    const bareParsed = parseLiteralDirect(bare);
    expect(bareParsed.complete).toBe(true);
    expect(bareParsed.id).toBe('2');
    expect(bareParsed.args.code).toBe('return await mcp.fs.read({ path: "a.ts" });');
  });

  it('supports optional whitelisted timeout_ms and cwd options and rejects sandboxMode or unknown keys', () => {
    const valid = wrap('return 1;', 'TOK123', 3, { timeout_ms: 45_000, cwd: '/repo' });
    const ok = parseLiteralDirect(valid);
    expect(ok.complete).toBe(true);
    expect(ok.args).toEqual({ code: 'return 1;', timeout_ms: 45_000, cwd: '/repo' });

    const sbx = wrap('return 1;', 'TOK123', 4, { sandboxMode: 'unsandboxed' });
    const bad = parseLiteralDirect(sbx);
    expect(bad.complete).toBe(false);
    expect(bad.finalError).toBe(true);
    expect(bad.error).toMatch(/sandboxMode/i);

    const unknown = wrap('return 1;', 'TOK123', 5, { extra: true });
    expect(parseLiteralDirect(unknown)).toMatchObject({ complete: false, finalError: true });

    const dupKey =
      '```js\n// @dw:run TOK123 #6 {"timeout_ms":1000,"timeout_ms":2000}\nreturn 1;\n// @dw:end TOK123 #6\n```';
    expect(parseLiteralDirect(dupKey).finalError).toBe(true);
    expect(parseLiteralDirect(dupKey).error).toMatch(/duplicate/i);

    const badTimeout = wrap('return 1;', 'TOK123', 7, { timeout_ms: 10 });
    expect(parseLiteralDirect(badTimeout).finalError).toBe(true);

    const badCwd = wrap('return 1;', 'TOK123', 8, { cwd: '  ' });
    expect(parseLiteralDirect(badCwd).finalError).toBe(true);
  });

  it('handles JS payloads containing backticks, triple tildes, quotes, and Unicode verbatim', () => {
    const code = 'const tpl = `hello ${"world"} ~~~ 🚀`;\nconst inner = "```js\\n// fake\\n```";\nreturn tpl + inner;';
    const parsed = parseLiteralDirect(wrap(code, 'UNI999', 9, undefined, '~~~~js'));
    expect(parsed.complete).toBe(true);
    expect(parsed.error).toBeNull();
    expect(parsed.args.code).toBe(code);
  });

  it('reports streaming state until matching // @dw:end arrives and validates mismatches', () => {
    const streaming = '```js\n// @dw:run STREAM #1\nconst a = 1;';
    const res = parseLiteralDirect(streaming);
    expect(res.complete).toBe(false);
    expect(res.finalError).toBe(false);
    expect(res.missingDelimiter).toBe('// @dw:end STREAM #1');
    expect(isSessionSentinel(res.missingDelimiter!)).toBe(true);

    const mismatched = '```js\n// @dw:run AAA111 #1\nreturn 1;\n// @dw:end BBB222 #1\n```';
    expect(parseLiteralDirect(mismatched)).toMatchObject({ complete: false, finalError: true });

    const wrongId = '```js\n// @dw:run AAA111 #1\nreturn 1;\n// @dw:end AAA111 #2\n```';
    expect(parseLiteralDirect(wrongId)).toMatchObject({ complete: false, finalError: true });

    const empty = '```js\n// @dw:run AAA111 #1\n   \n// @dw:end AAA111 #1\n```';
    expect(parseLiteralDirect(empty)).toMatchObject({ complete: false, finalError: true });
  });

  it('rejects retired @@DW_CALL envelopes in parseLiteralDirect', () => {
    const legacy = '~~~text\n@@DW_CALL ABC123 {"id":1,"tool":"dreamwalk.read","path":"a.ts"}\n@@DW_END ABC123 1\n~~~';
    expect(hasEnvelopeCall(legacy)).toBe(false);
    expect(hasLiteralCommand(legacy)).toBe(false);
    expect(parseLiteralDirect(legacy)).toMatchObject({ complete: false, finalError: true });
  });

  it('detects duplicate, conflicting, and unexpected trailing // @dw:run blocks', () => {
    const dup = `${wrap('return 1;', 'ABC123', 1)}\n${wrap('return 1;', 'ABC123', 1)}`;
    expect(parseLiteralDirect(dup).trailing).toEqual({
      id: '1',
      tool: 'dreamwalk.run',
      repeated: true,
      kind: 'duplicate',
    });

    const conflict = `${wrap('return 1;', 'ABC123', 1)}\n${wrap('return 2;', 'ABC123', 1)}`;
    expect(parseLiteralDirect(conflict)).toMatchObject({
      complete: false,
      finalError: true,
      error: 'Conflicting calls detected in this block.',
      trailing: {
        id: '1',
        tool: 'dreamwalk.run',
        repeated: false,
        kind: 'conflicting',
      },
    });

    const next = `${wrap('return 1;', 'ABC123', 1)}\n${wrap('return 2;', 'ABC123', 2)}`;
    expect(parseLiteralDirect(next).trailing).toEqual({
      id: '2',
      tool: 'dreamwalk.run',
      repeated: false,
      kind: 'unexpected',
    });
  });

  it('emits compatible literalRows records and stitches split DOM blocks', () => {
    const rows = literalRows(wrap('return 42;', 'ROW123', 1));
    expect(rows.error).toBeUndefined();
    expect(rows.call).toEqual({ id: '1', tool: 'dreamwalk.run' });
    expect(rows.records.map(r => JSON.parse(r))).toEqual([
      { type: 'function_call_start', name: 'dreamwalk.run', call_id: 1 },
      { type: 'parameter', key: 'code', value: 'return 42;' },
      { type: 'function_call_end', call_id: 1 },
    ]);

    document.body.innerHTML = `
      <div data-testid="assistant-message">
        <pre><code>// @dw:run SPL123 #1\nconst a = 1;</code></pre>
        <p>const b = 2;\nreturn a + b;\n// @dw:end SPL123 #1</p>
      </div>
    `;
    const first = document.querySelector('pre') as HTMLElement;
    const raw = first.textContent!;
    expect(detectSplitLiteralBlock(first, raw)).toEqual({
      reason: 'tail-match',
      delimiter: '// @dw:end SPL123 #1',
    });
    const stitched = reassembleSplitEnvelopeBlock(first, raw);
    expect(stitched).not.toBeNull();
    expect(stitched!.consumed).toHaveLength(1);
    expect(parseLiteralDirect(stitched!.stitched)).toMatchObject({
      complete: true,
      id: '1',
      tool: 'dreamwalk.run',
    });
  });
});
