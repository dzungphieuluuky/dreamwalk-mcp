// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import {
  extractJSONFunctionInfo,
  extractJSONParameters,
  isJSONFunctionStreaming,
  splitJSONFunctionSegments,
} from '../../pages/content/src/render_prescript/src/parser/jsonFunctionParser';
import { checkMutatedCandidates } from '../../pages/content/src/render_prescript/src/observer/mutationObserver';
import { checkAddedNodesForResults } from '../../pages/content/src/render_prescript/src/observer/functionResultObserver';

const CALL_TAG = '@@DW_' + 'CALL';
const END_TAG = '@@DW_' + 'END';

describe('PR-2 incremental streaming parser parity', () => {
  it('matches full parse when streaming a multi-line JSONL call chunk by chunk', () => {
    const full = [
      '{"type":"function_call_start","name":"read_file","call_id":7}',
      '{"type":"description","text":"Read target file"}',
      '{"type":"parameter","key":"path","value":"src/app.ts"}',
      '{"type":"parameter","key":"lines","value":{"start":1,"end":80}}',
      '{"type":"function_call_end","call_id":7}',
    ].join('\n');

    const chunkSize = 18;
    for (let i = chunkSize; i < full.length; i += chunkSize) {
      const prefix = full.slice(0, i);
      extractJSONFunctionInfo(prefix);
      extractJSONParameters(prefix);
      isJSONFunctionStreaming(prefix);
    }

    expect(extractJSONFunctionInfo(full)).toEqual({
      functionName: 'read_file',
      callId: '7',
      description: 'Read target file',
    });
    expect(extractJSONParameters(full)).toEqual({
      path: 'src/app.ts',
      lines: { start: 1, end: 80 },
    });
    expect(isJSONFunctionStreaming(full)).toBe(false);
  });

  it('keeps multi-line pretty JSON objects intact across incremental chunks', () => {
    const full = [
      '{"type":"function_call_start","name":"save","call_id":1}',
      '{\n  "type": "parameter",\n  "key": "payload",\n  "value": "line1 {braced}\\nline2"\n}',
      '{"type":"function_call_end","call_id":1}',
    ].join('\n');

    for (let i = 10; i < full.length; i += 15) {
      extractJSONParameters(full.slice(0, i));
    }

    expect(extractJSONParameters(full)).toEqual({ payload: 'line1 {braced}\nline2' });
    expect(isJSONFunctionStreaming(full)).toBe(false);
  });

  it('parses v2 envelopes and base64 bodies consistently', () => {
    const b64 = Buffer.from('echo "hello {world}"\n').toString('base64');
    const envelope = [
      `${CALL_TAG} 9U2DT4 {"id":42,"tool":"dreamwalk.sh","timeout_ms":10000,"encoding":"base64"}`,
      b64,
      `${END_TAG} 9U2DT4 42`,
    ].join('\n');

    expect(extractJSONFunctionInfo(envelope)).toMatchObject({
      functionName: 'dreamwalk.sh',
      callId: '42',
    });
    expect(extractJSONParameters(envelope)).toMatchObject({
      command: 'echo "hello {world}"\n',
    });
    expect(isJSONFunctionStreaming(envelope)).toBe(false);
  });

  it('handles multi-call JSONL and malformed trailing lines safely', () => {
    const multi = [
      '{"type":"function_call_start","name":"a","call_id":1}',
      '{"type":"parameter","key":"x","value":"1"}',
      '{"type":"function_call_end","call_id":1}',
      '{"type":"function_call_start","name":"b","call_id":2}',
      '{"type":"parameter","key":"y","value":"unfin',
    ].join('\n');

    const segments = splitJSONFunctionSegments(multi);
    expect(segments.length).toBeGreaterThanOrEqual(2);
    expect(extractJSONParameters(segments[0]!)).toEqual({ x: '1' });
    expect(extractJSONParameters(segments[1]!)).toEqual({ y: 'unfin' });
  });
});

describe('PR-2 incremental DOM candidate scanners', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('handles empty and non-matching mutated nodes without throwing', () => {
    const div = document.createElement('div');
    div.textContent = 'plain chat text';
    document.body.appendChild(div);

    expect(checkMutatedCandidates([div], [])).toBe(0);
    expect(checkAddedNodesForResults([div])).toBe(0);
  });
});
