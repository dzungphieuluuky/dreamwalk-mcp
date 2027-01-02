import { describe, expect, it } from 'vitest';
import { diagnoseDrift } from '../../packages/core-parser/src/drift-detector';
import {
  hasEnvelopeCall,
  parseLiteralDirect,
} from '../../pages/content/src/render_prescript/src/parser/literalCommand';

describe('V3 envelope hardening & drift diagnosis', () => {
  it('diagnoses retired @@DW_CALL, <mcp_call>, <invoke>, and JSONL function_call_start', () => {
    expect(diagnoseDrift('@@DW_CALL ABC123 {"id":1,"tool":"sh"}\nls\n@@DW_END ABC123 1')).toMatch(/retired/i);
    expect(diagnoseDrift('<mcp_call name="sh"></mcp_call>')).toMatch(/retired/i);
    expect(diagnoseDrift('<invoke name="sh"></invoke>')).toMatch(/retired/i);
    expect(diagnoseDrift('{"type":"function_call_start","name":"sh"}')).toMatch(/retired/i);
  });

  it('treats complete fenced // @dw:run ... // @dw:end as clean (no drift)', () => {
    const ok = '```js\n// @dw:run ABC123 #1\nreturn await mcp.fs.read({ path: "a.ts" });\n// @dw:end ABC123 #1\n```';
    expect(diagnoseDrift(ok)).toBeNull();
  });

  it('diagnoses unfenced and truncated // @dw:run blocks', () => {
    const unfenced = '// @dw:run ABC123 #1\nreturn 1;\n// @dw:end ABC123 #1';
    expect(diagnoseDrift(unfenced)).toMatch(/fence/i);

    const truncated = '// @dw:run ABC123 #1\nreturn 1;';
    expect(diagnoseDrift(truncated)).toMatch(/truncated/i);
  });

  it('rejects null bytes in cwd and malformed option JSON strictly', () => {
    expect(
      parseLiteralDirect('```js\n// @dw:run ABC123 #1 {"cwd":"/tmp/a\\u0000b"}\nreturn 1;\n// @dw:end ABC123 #1\n```')
        .finalError,
    ).toBe(true);
    expect(
      parseLiteralDirect('```js\n// @dw:run ABC123 #1 {not json}\nreturn 1;\n// @dw:end ABC123 #1\n```').finalError,
    ).toBe(true);
    expect(hasEnvelopeCall('prose mentioning // @dw:run inline')).toBe(false);
  });
});
