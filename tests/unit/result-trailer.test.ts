import { describe, expect, it } from 'vitest';

import { diagnoseDrift, DriftDetector } from '../../packages/core-parser/src/drift-detector';
import { RESULT_TRAILER, withResultTrailer } from '../../pages/content/src/services/result-trailer';

describe('diagnoseDrift', () => {
  it('steers legacy <mcp_call> failures to antml raw-text', () => {
    const text = '```xml\n<mcp_call id="1" tool="read"><args>{"path":"x"}</args></mcp_call>\n```';
    expect(diagnoseDrift(text)).toContain('antml');
  });

  it('classifies malformed <mcp_call> args JSON', () => {
    expect(diagnoseDrift('<mcp_call id="1" tool="read"><args>{not json}</args></mcp_call>')).toContain('antml');
  });

  it('classifies truncated <mcp_call> streaming calls', () => {
    expect(diagnoseDrift('<mcp_call id="1" tool="read"><args>{"path":')).toContain('antml');
  });

  it('classifies legacy JSONL format', () => {
    expect(diagnoseDrift('{"type":"function_call_start","name":"read","call_id":1}')).toContain('antml');
  });

  it('returns null for clean complete calls in either format', () => {
    expect(diagnoseDrift('<mcp_call id="1" tool="read"><args>{"path":"x"}</args></mcp_call>')).toBeNull();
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

  it('classifies invoke/parameter missing name', () => {
    expect(diagnoseDrift('<invoke call_id="1"></invoke>')).toContain('missing its name');
    expect(diagnoseDrift('<invoke name="read"><parameter>x</parameter></invoke>')).toContain('missing its name');
  });
});

describe('DriftDetector suffix semantics', () => {
  it('appends the diagnosis after the result, once', () => {
    const detector = new DriftDetector();
    detector.observeFinal('```\n<mcp_call id="1" tool="read"><args>{}</args></mcp_call>\n```');
    const reminded = detector.nextResult('result body');
    expect(reminded.startsWith('result body\nFormat fix:')).toBe(true);
    expect(detector.nextResult('result body')).toBe('result body');
  });
});

describe('withResultTrailer', () => {
  it('orders confirmation, diagnosis, trailer', () => {
    expect(withResultTrailer('File attached successfully: mcp-1.md', 'Format fix: fenced')).toBe(
      `File attached successfully: mcp-1.md\nFormat fix: fenced\n${RESULT_TRAILER}`,
    );
  });

  it('omits the diagnosis line when absent', () => {
    expect(withResultTrailer('ok')).toBe(`ok\n${RESULT_TRAILER}`);
    expect(withResultTrailer('ok', '  ')).toBe(`ok\n${RESULT_TRAILER}`);
  });
});
