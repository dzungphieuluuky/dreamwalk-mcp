// @vitest-environment jsdom
import { expect, it } from 'vitest';
import {
  analyzeJSONSegment,
  containsJSONFunctionCalls,
  extractJSONParameters,
  isJSONFunctionStreaming,
  splitJSONFunctionSegments,
  literalError,
} from '../../pages/content/src/render_prescript/src/parser/jsonFunctionParser';
import { generateInstructionsCompact } from '../../pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact';
import { generateInstructionsJson } from '../../pages/content/src/components/sidebar/Instructions/instructionGeneratorJson';

import { incident, literal } from '../google-literal';

it.each([literal, literal.replace('script.sh', 'other.sh')])('rejects a repeated fenced call %#', repeat => {
  const text = incident(repeat);
  expect(complete(text)).toBe(false);
  expect(literalError(text)).toContain('only one call');
  expect(extractJSONParameters(text)).toEqual({});
  expect(isJSONFunctionStreaming(text)).toBe(false);
});

const start = '{"type":"function_call_start","name":"desktop.start_process","call_id":13}';
const timeout = '{"type":"parameter","key":"timeout_ms","value":30000}';
const header = '{"type":"parameter_start","key":"command","delimiter":"END_13"}';
const end = '{"type":"function_call_end","call_id":13}';
const body = [
  '  printf \'%s\\n\' "$HOME"  ',
  '',
  'rg "a\\s+\\w+" 文件🦀',
  "\tcat <<'EOF'",
  start,
  timeout,
  end,
  '```',
  '<invoke name="foo">',
  ' EOF ',
  'EOF',
  ' END_13',
  'END_13 ',
  'END_130',
  '',
].join('\n');
const block = [start, timeout, header, body, 'END_13', end].join('\n');
const pre = document.createElement('pre');
function complete(text: string) {
  pre.textContent = text;
  return containsJSONFunctionCalls(pre).isComplete;
}

it('keeps all shell text literal and emits exactly one group', () => {
  for (const text of [block, block.replaceAll('\n', '\r\n'), '````jsonl\n' + block + '\n````']) {
    expect(complete(text)).toBe(true);
    expect(isJSONFunctionStreaming(text)).toBe(false);
    const segments = splitJSONFunctionSegments(text);
    expect(segments).toHaveLength(1);
    for (const input of [text, segments[0]!]) {
      expect(analyzeJSONSegment(input)).toMatchObject({ isComplete: true, callId: '13' });
      expect(extractJSONParameters(input)).toEqual({ command: body, timeout_ms: 30000 });
    }
  }
});

it('never completes a streaming prefix including embedded calls', () => {
  for (let i = 0; i < block.length; i++) {
    const prefix = block.slice(0, i);
    expect(complete(prefix), String(i)).toBe(false);
    expect(splitJSONFunctionSegments(prefix).some(s => analyzeJSONSegment(s).isComplete)).toBe(false);
  }
});

it.each(
  [
    block.replace('END_13\n' + end, ' END_13\n' + end),
    block.replace('parameter_start', 'parameter_star'),
    block.replace('parameter_start', 'parameter'),
    block.replace(body, ' '),
    block.replace(body, 'a\0b'),
    block.replace(body, 'x'.repeat(1048576)),
    block.replace(body, 'echo ok\nEND_13\necho lost'),
    block + '\n' + start,
    block.replace(timeout, timeout + '\n' + timeout),
    block.replace(timeout, ''),
    block.replace(timeout, timeout.replace('30000', '"30000"')),
    block.replace('30000', '-1'),
    block.replace('30000', '1,"value":30000'),
    block.replace('30000', '30000,'),
    block.replace(header, header.replace('END_13', 'END 13')),
    block.replace(header, header.replace('command', 'path')),
    block.replace(header, '{"type":"parameter","key":"command","value":"other"}\n' + header),
    block.replace(start, start.replace('13', '0')),
    block.replace(start, start.replace('13', '14')),
    block.slice(0, -end.length) + '{"type":"function_call_end"}',
    block.replace(timeout, 'invalid line'),
    block.replace(header, header + ' trailing'),
  ].map((text, i) => [i, text] as const),
)('rejects malformed literal case %i', (_, text) => {
  expect(complete(text)).toBe(false);
  expect(literalError(text)).toBeTruthy();
  expect(extractJSONParameters(text)).toEqual({});
  expect(splitJSONFunctionSegments(text).some(s => analyzeJSONSegment(s).isComplete)).toBe(false);
});

it('supports optional shell and timeout after the command', () => {
  const text = [start, header, 'pwd', 'END_13', timeout, '{"type":"parameter","key":"shell","value":"bash"}', end].join(
    '\n',
  );
  expect(complete(text)).toBe(true);
  expect(extractJSONParameters(text)).toEqual({ command: 'pwd', timeout_ms: 30000, shell: 'bash' });
});

it('keeps legacy inline commands and multiple groups', () => {
  const inline = [
    start,
    JSON.stringify({ type: 'parameter', key: 'command', value: body + header }),
    timeout,
    end,
  ].join('\n');
  expect(complete(inline)).toBe(true);
  expect(extractJSONParameters(inline).command).toBe(body + header);
  expect(splitJSONFunctionSegments(inline + inline)).toHaveLength(2);
});

it.each([generateInstructionsCompact, generateInstructionsJson])('parses the generated shell example', generate => {
  const prompt = generate([{ name: 'desktop.start_process', schema: '{}', description: 'Run a command' }]);
  expect(prompt).toContain('Always use the exact function name "desktop.start_process"');
  expect(prompt).toContain('Never shorten it to "start_process"');
  const example = prompt.match(/```jsonl[\s\S]*?```/)![0];
  expect(complete(example)).toBe(true);
  expect(extractJSONParameters(example).command).toContain('npm test');
});

it('accepts a closing Markdown fence left in the code by the host, without ignoring more records', () => {
  for (const text of [block + '\n```', block + '\n``` 방', '```jsonl\n' + block + '\n``` 방']) {
    expect(complete(text)).toBe(true);
    expect(extractJSONParameters(text).command).toBe(body);
    expect(complete(text + '\n' + block)).toBe(false);
  }
  expect(complete(block + '\n``` && pwd')).toBe(false);
  expect(complete(block + '\n```\ninvalid')).toBe(false);
  pre.textContent = block + '\n```\n';
  const button = document.createElement('button');
  button.textContent = 'Copy code';
  pre.append(button);
  expect(containsJSONFunctionCalls(pre).isComplete).toBe(true);
});

it('detects the wrong closing ID without treating it as streaming or exposing command parameters', () => {
  const close = '{"type":"function_call_end","call_id":12}';
  const prefix = block.slice(0, -end.length);
  expect(isJSONFunctionStreaming(prefix)).toBe(true);
  expect(isJSONFunctionStreaming(prefix + close.slice(0, -1))).toBe(true);
  const malformed = prefix + close;
  expect(isJSONFunctionStreaming(malformed)).toBe(false);
  expect(literalError(malformed)).toContain(end);
  expect(complete(malformed)).toBe(false);
  expect(extractJSONParameters(malformed)).toEqual({});
  expect(splitJSONFunctionSegments(malformed).some(s => analyzeJSONSegment(s).isComplete)).toBe(false);
  expect(complete(prefix + end)).toBe(true);
});

it('allows blank metadata separators while preserving all command whitespace', () => {
  const text = [start, '', timeout, '  ', header, body, 'END_13', '', end].join('\n');
  expect(complete(text)).toBe(true);
  expect(extractJSONParameters(text)).toEqual({ command: body, timeout_ms: 30000 });
});
