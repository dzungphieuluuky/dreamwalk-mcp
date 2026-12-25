import { describe, expect, it } from 'vitest';

import { diagnoseDrift, DriftDetector } from '../../packages/core-parser/src/drift-detector';
import { ATTACHMENT_PROMPTS, RESULT_TRAILER, withResultTrailer } from '../../pages/content/src/services/result-trailer';

describe('diagnoseDrift', () => {
  it('steers legacy <mcp_call> output to jsonl (not read by prescript)', () => {
    expect(diagnoseDrift('<mcp_call id="1" tool="read"><args>{"path":"x"}</args></mcp_call>')).toContain(
      'not read here',
    );
    expect(diagnoseDrift('<mcp_call tool="read"><args>{}</args></mcp_call>')).toContain('jsonl');
  });

  it('classifies truncated jsonl (missing function_call_end)', () => {
    expect(diagnoseDrift('{"type":"function_call_start","name":"read","call_id":1}')).toContain('truncated');
  });

  it('returns null for clean complete jsonl and antml calls', () => {
    const jsonl =
      '{"type":"function_call_start","name":"read","call_id":1}\n' +
      '{"type":"parameter","key":"path","value":"x"}\n' +
      '{"type":"function_call_end","call_id":1}';
    expect(diagnoseDrift(jsonl)).toBeNull();
    expect(
      diagnoseDrift(
        '<function_calls><invoke name="read" call_id="1"><parameter name="path">x</parameter></invoke></function_calls>',
      ),
    ).toBeNull();
  });

  it('classifies truncated antml (missing </invoke>)', () => {
    expect(diagnoseDrift('<function_calls><invoke name="read" call_id="1"><parameter name="path">x')).toContain(
      'truncated',
    );
  });

  it('classifies invoke missing name', () => {
    expect(diagnoseDrift('<invoke call_id="1"></invoke>')).toContain('missing its name');
  });
});

describe('DriftDetector suffix semantics', () => {
  it('appends the diagnosis after the result, once', () => {
    const detector = new DriftDetector();
    detector.observeFinal('<mcp_call id="1" tool="read"><args>{}</args></mcp_call>');
    const reminded = detector.nextResult('result body');
    expect(reminded.startsWith('result body\nFormat fix:')).toBe(true);
    expect(detector.nextResult('result body')).toBe('result body');
  });
});

it('offers five distinct search instructions for attached results', () => {
  expect(ATTACHMENT_PROMPTS).toHaveLength(5);
  expect(new Set(ATTACHMENT_PROMPTS).size).toBe(5);
  for (const prompt of ATTACHMENT_PROMPTS) expect(prompt).toMatch(/search/i);
});

describe('withResultTrailer', () => {
  it('orders confirmation, diagnosis, trailer', () => {
    expect(withResultTrailer('result body', 'Format fix: fenced')).toBe(
      `result body\nFormat fix: fenced\n${RESULT_TRAILER}`,
    );
  });

  it('omits the diagnosis line when absent', () => {
    expect(withResultTrailer('ok')).toBe(`ok\n${RESULT_TRAILER}`);
    expect(withResultTrailer('ok', '  ')).toBe(`ok\n${RESULT_TRAILER}`);
  });

  it('preserves inline results with only a short next-step reminder', () => {
    const result = '<function_result call_id="7">\nhello\n</function_result>';
    expect(withResultTrailer(result)).toBe(`${result}\nAnswer from the result or make the next tool call.`);
  });
});
