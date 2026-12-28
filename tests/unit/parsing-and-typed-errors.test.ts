// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { evaluateCallGate } from '../../chrome-extension/src/background/callGate';
import { diagnoseDrift } from '../../packages/core-parser/src/drift-detector';
import { callGroups, parameterScanner } from '../../packages/core-rust/src';
import { extractFunctionParameters } from '../../pages/content/src/render_prescript/src/renderer/components';
import { describeCallError } from '../../pages/content/src/render_prescript/src/renderer/functionHistory';
import { ToolResultError } from '../../pages/content/src/types/mcp';

const extractWithSchema = extractFunctionParameters as (
  rawContent: string,
  inputSchema?: Record<string, unknown>,
) => Record<string, unknown>;

describe('Phase 7 · #21 XML parameter typing', () => {
  it('preserves exact verbatim strings for explicit type="string" parameters', () => {
    const xml = [
      '<invoke name="sample.echo" call_id="1">',
      '<parameter name="id" type="string">007</parameter>',
      '<parameter name="flag" type="string">true</parameter>',
      '<parameter name="raw" type="string">{"a":1}</parameter>',
      '<parameter name="padded" type="string">  spaced  </parameter>',
      '</invoke>',
    ].join('\n');

    expect(extractFunctionParameters(xml)).toEqual({
      id: '007',
      flag: 'true',
      raw: '{"a":1}',
      padded: '  spaced  ',
    });
  });

  it('keeps untyped leading-zero identifiers as strings while preserving canonical untyped numbers', () => {
    const xml = [
      '<invoke name="sample.echo" call_id="2">',
      '<parameter name="zip">007</parameter>',
      '<parameter name="n">42</parameter>',
      '</invoke>',
    ].join('\n');

    expect(extractFunctionParameters(xml)).toEqual({
      zip: '007',
      n: 42,
    });
  });

  it('respects inputSchema string properties for untyped XML parameters', () => {
    const xml = [
      '<invoke name="sample.echo" call_id="3">',
      '<parameter name="code">42</parameter>',
      '<parameter name="flag">true</parameter>',
      '</invoke>',
    ].join('\n');

    const schema = {
      type: 'object',
      properties: {
        code: { type: 'string' },
        flag: { type: 'string' },
      },
    };

    expect(extractWithSchema(xml, schema)).toEqual({
      code: '42',
      flag: 'true',
    });
  });
});

describe('Phase 7 · #20 Scanner/parser parity & non-wildcard call_id', () => {
  it('does not allow function_call_end without call_id to close a call_id-tagged start', () => {
    const groups = callGroups([
      { parsed: { type: 'function_call_start', call_id: 1 } },
      { parsed: { type: 'parameter', key: 'message' } },
      { parsed: { type: 'function_call_end' } },
    ]);

    expect(groups).toHaveLength(1);
    expect(groups[0]!.complete).toBe(false);
  });

  it('does not allow function_call_end with call_id to close an untagged start', () => {
    const groups = callGroups([
      { parsed: { type: 'function_call_start' } },
      { parsed: { type: 'parameter', key: 'message' } },
      { parsed: { type: 'function_call_end', call_id: 99 } },
    ]);

    expect(groups).toHaveLength(1);
    expect(groups[0]!.complete).toBe(false);
  });

  it('still closes cleanly when both start and end omit call_id', () => {
    const groups = callGroups([
      { parsed: { type: 'function_call_start' } },
      { parsed: { type: 'parameter', key: 'message' } },
      { parsed: { type: 'function_call_end' } },
    ]);

    expect(groups).toHaveLength(1);
    expect(groups[0]!.complete).toBe(true);
  });

  it('scans nested and whitespace-delimited parameter tags consistently for both inInvoke modes', () => {
    const cases: Array<[string, boolean, 'first' | 'last' | 'none']> = [
      ['hello <parameter name="inner">nested</parameter> after</parameter>', true, 'last'],
      ['hello <parameter name="inner">nested</parameter> after</parameter>', false, 'last'],
      ['val <parameter\tname="tab">t</parameter> end</parameter>', true, 'last'],
      ['val <parameter\tname="tab">t</parameter> end</parameter>', false, 'first'],
      ['val <parameter\nname="nl">n</parameter> end</parameter>', true, 'last'],
      ['val <parameter\nname="nl">n</parameter> end</parameter>', false, 'first'],
      ['val <parameter\r\nname="crlf">c</parameter> end</parameter>', true, 'last'],
      ['val <parameter\r\nname="crlf">c</parameter> end</parameter>', false, 'first'],
      ['partial </invoke><invoke name="next"></invoke>', true, 'none'],
      ['partial </invoke><invoke name="next"></invoke>', false, 'none'],
      ['inside </invoke>   </function_calls>', true, 'none'],
      ['inside </invoke>   </function_calls>', false, 'none'],
      ['mid </invoke> literal prose remains', true, 'none'],
      ['mid </invoke> literal prose remains', false, 'none'],
      ['first </parameter> second <parameter name="x">y</parameter></parameter>', true, 'first'],
      ['first </parameter> second <parameter name="x">y</parameter></parameter>', false, 'first'],
    ];

    for (const [sample, inInvoke, kind] of cases) {
      const expected =
        kind === 'none' ? -1 : kind === 'first' ? sample.indexOf('</parameter>') : sample.lastIndexOf('</parameter>');
      expect(parameterScanner(sample, inInvoke)(0), `inInvoke=${inInvoke} on ${JSON.stringify(sample)}`).toBe(expected);
    }
  });
});

describe('Phase 7 · #19 Literal text vs. syntax boundary (diagnoseDrift)', () => {
  it('returns null for inline code prose mentioning <mcp_call> or <invoke>', () => {
    expect(diagnoseDrift('Do not use `<mcp_call>` or `<invoke>` tags here.')).toBeNull();
  });

  it('returns null for a complete v2 @@DW_CALL envelope inside ~~~text whose body mentions tags', () => {
    const envelope = [
      '~~~text',
      '@@DW_CALL v=2 id="c1" tool="sample.echo"',
      '{"message":"mentions <mcp_call> and \\"function_call_start\\""}',
      '@@END_DW_CALL',
      '~~~',
    ].join('\n');

    expect(diagnoseDrift(envelope)).toBeNull();
  });

  it('still diagnoses real unquoted malformed tags and truncated JSONL/ANTML', () => {
    expect(diagnoseDrift('<mcp_call name="x">{}</mcp_call>')).toMatch(/<mcp_call>/i);
    expect(diagnoseDrift('<invoke call_id="1"></invoke>')).toMatch(/missing its name/i);
    expect(diagnoseDrift('{"type":"function_call_start","name":"echo","call_id":1}')).toMatch(/truncated/i);
    expect(diagnoseDrift('<invoke name="echo"><parameter name="m">hi')).toMatch(/truncated/i);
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
      bridgeMode: 'sse',
      storedEnablement: ['sample.write'],
      trustedBridges: [],
      allowedTools: [],
    });
    expect(policyDenied).toMatchObject({ ok: false, code: 'policy_denied' });
  });
});
