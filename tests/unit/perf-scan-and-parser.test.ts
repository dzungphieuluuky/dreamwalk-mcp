// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import {
  containsJSONFunctionCalls,
  extractJSONFunctionInfo,
  extractJSONParameters,
  isJSONFunctionStreaming,
  splitJSONFunctionSegments,
} from '../../pages/content/src/render_prescript/src/parser/jsonFunctionParser';

describe('PR-2 incremental streaming parser parity (V3 // @dw:run)', () => {
  it('matches full parse when streaming a // @dw:run block chunk by chunk', () => {
    const full = [
      '```js',
      '// @dw:run 9U2DT4 #7',
      'await mcp.fs.edit({ path: "src/app.ts", mode: "write", content: "export const ok = true;\\nline2" });',
      'return "done";',
      '// @dw:end 9U2DT4 #7',
      '```',
    ].join('\n');

    const chunkSize = 18;
    for (let i = chunkSize; i < full.length; i += chunkSize) {
      const prefix = full.slice(0, i);
      extractJSONFunctionInfo(prefix);
      extractJSONParameters(prefix);
      isJSONFunctionStreaming(prefix);
    }

    expect(extractJSONFunctionInfo(full)).toEqual({
      functionName: 'dreamwalk.run',
      callId: '7',
      description: null,
    });
    expect(extractJSONParameters(full)).toEqual({
      code: 'await mcp.fs.edit({ path: "src/app.ts", mode: "write", content: "export const ok = true;\\nline2" });\nreturn "done";',
    });
    expect(isJSONFunctionStreaming(full)).toBe(false);
  });

  it('handles JS payloads containing backticks, quotes, braces, and options', () => {
    const block = [
      '```js',
      '// @dw:run 9U2DT4 #42 {"timeout_ms":10000,"cwd":"/repo"}',
      'const s = `echo "hello {world}"`;',
      'return await mcp.sh({ command: s });',
      '// @dw:end 9U2DT4 #42',
      '```',
    ].join('\n');

    expect(extractJSONFunctionInfo(block)).toMatchObject({
      functionName: 'dreamwalk.run',
      callId: '42',
    });
    expect(extractJSONParameters(block)).toMatchObject({
      timeout_ms: 10000,
      cwd: '/repo',
      code: expect.stringContaining('echo "hello {world}"'),
    });
    expect(isJSONFunctionStreaming(block)).toBe(false);
  });

  it('keeps incomplete // @dw:run blocks unsplit and flags streaming state', () => {
    const incomplete = ['```js', '// @dw:run 9U2DT4 #2', 'const x = { y: "unfin'].join('\n');
    const segments = splitJSONFunctionSegments(incomplete);
    expect(segments).toEqual([incomplete]);
    expect(isJSONFunctionStreaming(segments[0]!)).toBe(true);
  });

  it('parses two separate streaming // @dw:run blocks with zero cross-talk', () => {
    const blockA = [
      '```js',
      '// @dw:run ALPHAA #101',
      'return await mcp.fs.read({ path: "alpha.ts" });',
      '// @dw:end ALPHAA #101',
      '```',
    ].join('\n');
    const blockB = [
      '```js',
      '// @dw:run BETABB #202',
      'return await mcp.fs.read({ path: "beta.ts" });',
      '// @dw:end BETABB #202',
      '```',
    ].join('\n');

    expect(extractJSONFunctionInfo(blockA)).toMatchObject({ functionName: 'dreamwalk.run', callId: '101' });
    expect(extractJSONParameters(blockA).code).toContain('alpha.ts');
    expect(isJSONFunctionStreaming(blockA)).toBe(false);

    expect(extractJSONFunctionInfo(blockB)).toMatchObject({ functionName: 'dreamwalk.run', callId: '202' });
    expect(extractJSONParameters(blockB).code).toContain('beta.ts');
    expect(isJSONFunctionStreaming(blockB)).toBe(false);
  });

  it('detects complete V3 // @dw:run blocks via containsJSONFunctionCalls', () => {
    const pre = document.createElement('pre');
    pre.textContent = ['// @dw:run TST123 #1', 'return 123;', '// @dw:end TST123 #1'].join('\n');
    expect(containsJSONFunctionCalls(pre)).toMatchObject({
      hasFunctionCalls: true,
      isComplete: true,
    });
  });

  it('rejects retired @@DW_CALL blocks cleanly', () => {
    const pre = document.createElement('pre');
    pre.textContent = '@@DW_CALL TST123 {"id":1,"tool":"sample.echo"}\n@@DW_END TST123 1';
    expect(containsJSONFunctionCalls(pre).hasFunctionCalls).toBe(false);
  });
});
