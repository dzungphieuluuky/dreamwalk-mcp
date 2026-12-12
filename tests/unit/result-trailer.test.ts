import { describe, expect, it } from 'vitest';

import { diagnoseDrift, DriftDetector } from '../../packages/core-parser/src/drift-detector';
import { RESULT_TRAILER, withResultTrailer } from '../../pages/content/src/services/result-trailer';

describe('diagnoseDrift', () => {
  it('classifies fenced calls first', () => {
    const text = '```xml\n<mcp_call id="1" tool="read"><args>{"path":"x"}</args></mcp_call>\n```';
    expect(diagnoseDrift(text)).toContain('fenced');
  });

  it('classifies missing id', () => {
    expect(diagnoseDrift('<mcp_call tool="read"><args>{}</args></mcp_call>')).toContain('missing its id');
  });

  it('classifies malformed args JSON', () => {
    expect(diagnoseDrift('<mcp_call id="1" tool="read"><args>{not json}</args></mcp_call>')).toContain('one JSON object');
  });

  it('classifies truncated streaming calls', () => {
    expect(diagnoseDrift('<mcp_call id="1" tool="read"><args>{"path":')).toContain('truncated');
  });

  it('classifies legacy JSONL format', () => {
    expect(diagnoseDrift('{"type":"function_call_start","name":"read","call_id":1}')).toContain('JSONL');
  });

  it('returns null for a clean complete call', () => {
    expect(diagnoseDrift('<mcp_call id="1" tool="read"><args>{"path":"x"}</args></mcp_call>')).toBeNull();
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
