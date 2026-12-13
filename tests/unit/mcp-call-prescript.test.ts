// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';

import { containsFunctionCalls } from '../../pages/content/src/render_prescript/src/parser/functionParser';
import { extractFunctionParameters } from '../../pages/content/src/render_prescript/src/renderer/components';

// Original prescript parsing behavior: antml raw-text parameters are
// preserved verbatim; malformed JSON-typed values keep the raw string
// (strict JSON.parse, no repair layer).
describe('prescript antml parsing (original implementation)', () => {
  it('antml raw-text fixture (exact shell shape) survives verbatim', () => {
    const antml = `<function_calls><invoke name="desktop-commander.start_process" call_id="2"><parameter name="command">cd '/run/media/dung-pham/DATA/personal/MCP-SuperAssistant' || exit 1
git --no-optional-locks status --short --branch --untracked-files=normal
for audit_path in AGENTS.md package.json README.md; do
  if [ -f "$audit_path" ]; then
    head -v -n 200 "$audit_path"
  fi
done</parameter><parameter name="timeout_ms" type="number">10000</parameter></invoke></function_calls>`;
    const block = document.createElement('div');
    block.textContent = antml;
    const info = containsFunctionCalls(block);
    expect(info.hasFunctionCalls).toBe(true);
    expect(info.isComplete).toBe(true);

    const params = extractFunctionParameters(antml);
    expect(params.command).toContain("cd '/run/media/dung-pham/DATA/personal/MCP-SuperAssistant' || exit 1\ngit ");
    expect(params.command).toContain('[ -f "$audit_path" ]');
    expect(params.command).toContain('head -v -n 200 "$audit_path"');
    expect(params.timeout_ms).toBe(10000);
  });

  it('malformed json-typed params stay raw strings (strict parse, no repair)', () => {
    const antml =
      '<function_calls><invoke name="x" call_id="1">' +
      '<parameter name="arr" type="json">["a"\n"b",]</parameter>' +
      '</invoke></function_calls>';
    const params = extractFunctionParameters(antml);
    expect(typeof params.arr).toBe('string');
  });

  it('still detects antml invoke blocks', () => {
    const block = document.createElement('div');
    block.textContent =
      '<function_calls><invoke name="x"><parameter name="a">1</parameter></invoke></function_calls>';
    const info = containsFunctionCalls(block);
    expect(info.detectedBlockType).toBe('antml');
    expect(info.isComplete).toBe(true);
  });
});
