// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import {
  containsJSONFunctionCalls,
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

  it('parses two interleaved streaming JSONL blocks with zero cross-talk', () => {
    const blockA = [
      '{"type":"function_call_start","name":"read_file","call_id":101}',
      '{"type":"description","text":"Read alpha"}',
      '{"type":"parameter","key":"path","value":"alpha.ts"}',
      '{"type":"parameter","key":"meta","value":{"role":"alpha","count":1}}',
      '{"type":"function_call_end","call_id":101}',
    ].join('\n');

    const blockB = [
      '{"type":"function_call_start","name":"write_file","call_id":202}',
      '{"type":"description","text":"Write beta"}',
      '{"type":"parameter","key":"path","value":"beta.ts"}',
      '{"type":"parameter","key":"content","value":"hello {beta}\\nline2"}',
      '{"type":"function_call_end","call_id":202}',
    ].join('\n');

    const chunkSize = 19;
    const maxLen = Math.max(blockA.length, blockB.length);
    for (let i = chunkSize; i < maxLen; i += chunkSize) {
      const prefixA = blockA.slice(0, Math.min(i, blockA.length));
      const prefixB = blockB.slice(0, Math.min(i, blockB.length));

      if (prefixA.includes('\n') && prefixA.length < blockA.length) {
        expect(isJSONFunctionStreaming(prefixA)).toBe(true);
      }
      if (prefixB.includes('\n') && prefixB.length < blockB.length) {
        expect(isJSONFunctionStreaming(prefixB)).toBe(true);
      }

      const infoA = extractJSONFunctionInfo(prefixA);
      const infoB = extractJSONFunctionInfo(prefixB);
      expect(infoA.functionName).not.toBe('write_file');
      expect(infoB.functionName).not.toBe('read_file');

      const paramsA = extractJSONParameters(prefixA);
      const paramsB = extractJSONParameters(prefixB);
      expect(paramsA).not.toHaveProperty('content');
      expect(paramsB).not.toHaveProperty('meta');
    }

    // Full parity against one-shot parsing (using whitespace-padded copies to avoid cache hits)
    expect(extractJSONFunctionInfo(blockA)).toEqual({
      functionName: 'read_file',
      callId: '101',
      description: 'Read alpha',
    });
    expect(extractJSONFunctionInfo(blockA)).toEqual(extractJSONFunctionInfo(`${blockA}\n`));
    expect(extractJSONParameters(blockA)).toEqual({
      path: 'alpha.ts',
      meta: { role: 'alpha', count: 1 },
    });
    expect(extractJSONParameters(blockA)).toEqual(extractJSONParameters(`${blockA}\n`));
    expect(isJSONFunctionStreaming(blockA)).toBe(false);

    expect(extractJSONFunctionInfo(blockB)).toEqual({
      functionName: 'write_file',
      callId: '202',
      description: 'Write beta',
    });
    expect(extractJSONFunctionInfo(blockB)).toEqual(extractJSONFunctionInfo(`${blockB}\n`));
    expect(extractJSONParameters(blockB)).toEqual({
      path: 'beta.ts',
      content: 'hello {beta}\nline2',
    });
    expect(extractJSONParameters(blockB)).toEqual(extractJSONParameters(`${blockB}\n`));
    expect(isJSONFunctionStreaming(blockB)).toBe(false);

    // Top-level mutation of returned params must not corrupt cached state
    const mutated = extractJSONParameters(blockA);
    mutated.path = 'corrupted.ts';
    mutated.extra = 'leaked';
    expect(extractJSONParameters(blockA)).toEqual({
      path: 'alpha.ts',
      meta: { role: 'alpha', count: 1 },
    });
  });

  it('tracks interleaved DOM elements independently via WeakMap', () => {
    const elA = document.createElement('pre');
    const elB = document.createElement('pre');
    const aChunks = [
      '{"type":"function_call_start","name":"tool_a","call_id":1}\n',
      '{"type":"parameter","key":"k","value":"va"}\n',
      '{"type":"function_call_end","call_id":1}',
    ];
    const bChunks = [
      '{"type":"function_call_start","name":"tool_b","call_id":2}\n',
      '{"type":"parameter","key":"k","value":"vb"}\n',
      '{"type":"function_call_end","call_id":2}',
    ];

    elA.textContent = aChunks[0]!;
    elB.textContent = bChunks[0]!;
    expect(containsJSONFunctionCalls(elA)).toMatchObject({
      hasFunctionCalls: true,
      invokeName: 'tool_a',
      isComplete: false,
    });
    expect(containsJSONFunctionCalls(elB)).toMatchObject({
      hasFunctionCalls: true,
      invokeName: 'tool_b',
      isComplete: false,
    });

    elA.textContent = aChunks[0]! + aChunks[1]!;
    elB.textContent = bChunks[0]! + bChunks[1]!;
    expect(containsJSONFunctionCalls(elA)).toMatchObject({
      hasFunctionCalls: true,
      hasParameters: true,
      invokeName: 'tool_a',
      isComplete: false,
    });
    expect(containsJSONFunctionCalls(elB)).toMatchObject({
      hasFunctionCalls: true,
      hasParameters: true,
      invokeName: 'tool_b',
      isComplete: false,
    });

    elA.textContent = aChunks.join('');
    elB.textContent = bChunks.join('');
    expect(containsJSONFunctionCalls(elA)).toMatchObject({
      hasFunctionCalls: true,
      hasParameters: true,
      invokeName: 'tool_a',
      isComplete: true,
    });
    expect(containsJSONFunctionCalls(elB)).toMatchObject({
      hasFunctionCalls: true,
      hasParameters: true,
      invokeName: 'tool_b',
      isComplete: true,
    });
  });

  it('handles more than 8 concurrent streaming blocks without cross-talk', () => {
    const blocks = Array.from({ length: 12 }, (_, idx) =>
      [
        `{"type":"function_call_start","name":"fn_${idx}","call_id":${idx}}`,
        `{"type":"parameter","key":"idx","value":${idx}}`,
        `{"type":"function_call_end","call_id":${idx}}`,
      ].join('\n'),
    );

    const mid = blocks.map(b => b.slice(0, b.indexOf('\n', b.indexOf('\n') + 1) + 1));
    mid.forEach((m, idx) => {
      expect(extractJSONFunctionInfo(m)).toMatchObject({ functionName: `fn_${idx}`, callId: String(idx) });
      expect(extractJSONParameters(m)).toEqual({ idx });
      expect(isJSONFunctionStreaming(m)).toBe(true);
    });
    blocks.forEach((b, idx) => {
      expect(extractJSONFunctionInfo(b)).toMatchObject({ functionName: `fn_${idx}`, callId: String(idx) });
      expect(extractJSONParameters(b)).toEqual({ idx });
      expect(isJSONFunctionStreaming(b)).toBe(false);
    });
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
