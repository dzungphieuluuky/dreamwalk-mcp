// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { evaluateCallGate } from '../../chrome-extension/src/background/callGate';
import { diagnoseDrift } from '../../packages/core-parser/src/drift-detector';
import { describeCallError } from '../../pages/content/src/render_prescript/src/renderer/functionHistory';
import { ToolResultError } from '../../pages/content/src/types/mcp';

describe('Phase 7 · #19 Literal text vs. syntax boundary (diagnoseDrift)', () => {
  it('returns null for inline code prose mentioning <mcp_call> or <invoke>', () => {
    expect(diagnoseDrift('Do not use `<mcp_call>` or `<invoke>` tags here.')).toBeNull();
  });

  it('returns null for a complete V3 // @dw:run block inside ```js whose body mentions tags', () => {
    const envelope = [
      '```js',
      '// @dw:run ABC123 #1',
      'return "mentions <mcp_call> and \\"function_call_start\\"";',
      '// @dw:end ABC123 #1',
      '```',
    ].join('\n');

    expect(diagnoseDrift(envelope)).toBeNull();
  });

  it('steers retired legacy tags and @@DW_CALL to fenced // @dw:run', () => {
    expect(diagnoseDrift('<mcp_call name="x">{}</mcp_call>')).toMatch(/<mcp_call> is retired.*Code Mode/i);
    expect(diagnoseDrift('<invoke call_id="1"></invoke>')).toMatch(/<invoke> XML is retired.*Code Mode/i);
    expect(diagnoseDrift('{"type":"function_call_start","name":"echo","call_id":1}')).toMatch(
      /function_call_start is retired.*Code Mode/i,
    );
    expect(diagnoseDrift('@@DW_CALL ABC123 {"id":1,"tool":"echo"}\nbody')).toMatch(/@@DW_CALL is retired.*Code Mode/i);
    expect(diagnoseDrift('// @dw:run ABC123 #1\nreturn 1;')).toMatch(/truncated.*@dw:end/i);
  });
});

describe('Phase 7 · #23 Typed error/control codes', () => {
  const callErrorModule = '../../packages/core-protocol/src/call-error';

  it('resolves McpCallError code via getCallErrorCode without relying on prose', async () => {
    const { McpCallError, getCallErrorCode } = await import(/* @vite-ignore */ callErrorModule);
    const err = new McpCallError('duplicate_completed', 'Custom wording with zero legacy keywords');
    expect(getCallErrorCode(err)).toBe('duplicate_completed');
  });

  it('returns structured code in describeCallError for McpCallError and ToolResultError', async () => {
    const { McpCallError } = await import(/* @vite-ignore */ callErrorModule);

    const timeout = describeCallError(new McpCallError('timeout', 'Completely custom opaque failure'));
    expect(timeout).toMatchObject({ code: 'timeout' });

    const duplicate = describeCallError(new McpCallError('duplicate_unknown', 'Opaque wording without keywords'));
    expect(duplicate).toMatchObject({ code: 'duplicate_unknown' });

    const toolErr = describeCallError(new ToolResultError('Already executed: not a dedupe signal'));
    expect(toolErr).toMatchObject({ code: 'tool_result_error', control: '' });
  });

  it('returns structured code from evaluateCallGate for all rejection classes', () => {
    const validation = evaluateCallGate({ toolName: '', storedEnablement: [] });
    expect(validation).toMatchObject({ ok: false, code: 'validation_error' });

    const disabled = evaluateCallGate({ toolName: 'sample.echo', storedEnablement: [] });
    expect(disabled).toMatchObject({ ok: false, code: 'tool_disabled' });

    const approval = evaluateCallGate({
      toolName: 'sample.start_process',
      args: { command: 'rm -rf example-dir' },
      automated: true,
      commandGuardrail: true,
      storedEnablement: ['sample.start_process'],
    });
    expect(approval).toMatchObject({ ok: false, code: 'approval_required' });

    const policyDenied = evaluateCallGate({
      toolName: 'sample.write',
      automated: true,
      commandGuardrail: true,
      bridgeMode: 'sse',
      storedEnablement: ['sample.write'],
      trustedBridges: [],
      allowedTools: [],
    });
    expect(policyDenied).toMatchObject({ ok: false, code: 'policy_denied' });
  });
});
