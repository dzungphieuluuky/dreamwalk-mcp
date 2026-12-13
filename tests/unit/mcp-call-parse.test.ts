import { describe, expect, it } from 'vitest';

import { parseTurnCalls } from '../../packages/core-parser/src/xml-stream-parser';

// Regression fixture: LLM emitted literal (unescaped) newlines inside the
// JSON string value of <args>. Strict JSON.parse rejects control chars in
// strings, so the call was classified malformed and never executed.
const CALL_WITH_LITERAL_NEWLINES = `<mcp_call id="2" tool="desktop-commander.start_process"><args>{"command":"ls -la '/run/media/dung-pham/DATA/personal/MCP-SuperAssistant'
git --no-optional-locks -C '/run/media/dung-pham/DATA/personal/MCP-SuperAssistant' status --short --branch
git --no-optional-locks -C '/run/media/dung-pham/DATA/personal/MCP-SuperAssistant' log -5 --date=short --format='%h %ad %s'
rg --files --hidden -g '!.git' '/run/media/dung-pham/DATA/personal/MCP-SuperAssistant' | head -n 240","timeout_ms":10000}</args></mcp_call>`;

describe('parseTurnCalls <args> JSON repair', () => {
  it('executes a call whose args JSON has literal newlines inside strings', () => {
    const calls = parseTurnCalls(CALL_WITH_LITERAL_NEWLINES);
    expect(calls).toHaveLength(1);
    expect(calls[0].status).toBe('complete');
    expect(calls[0].tool).toBe('desktop-commander.start_process');
    expect(calls[0].id).toBe('2');
    const command = (calls[0].args?.command as string) ?? '';
    expect(command).toContain("ls -la '/run/media/dung-pham/DATA/personal/MCP-SuperAssistant'");
    expect(command).toContain('git --no-optional-locks');
    expect(command).toContain('head -n 240');
    // Newlines preserved as content, not whitespace-collapsed away.
    expect(command.split('\n')).toHaveLength(4);
    expect(calls[0].args?.timeout_ms).toBe(10000);
  });

  it('still parses strictly-valid JSON unchanged', () => {
    const text = '<mcp_call id="1" tool="t"><args>{"command":"a\\nb","n":1}</args></mcp_call>';
    const calls = parseTurnCalls(text);
    expect(calls[0].status).toBe('complete');
    expect(calls[0].args).toEqual({ command: 'a\nb', n: 1 });
  });

  it('repair preserves escaped quotes and tabs inside strings', () => {
    const text = '<mcp_call id="1" tool="t"><args>{"command":"echo \\"hi\\"\n\techo tab"}</args></mcp_call>';
    const calls = parseTurnCalls(text);
    expect(calls[0].status).toBe('complete');
    expect(calls[0].args?.command).toBe('echo "hi"\n\techo tab');
  });

  it('genuinely broken JSON is never executable (unterminated string stays streaming)', () => {
    const text = '<mcp_call id="1" tool="t"><args>{"command":"unterminated}</args></mcp_call>';
    const calls = parseTurnCalls(text);
    expect(calls[0].status).not.toBe('complete');
    expect(calls[0].args).toBeUndefined();
  });
});
