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
  it('matches full parse when streaming a multi-part @@DW_CALL envelope chunk by chunk', () => {
    const full = [
      `${CALL_TAG} 9U2DT4 {"id":7,"tool":"dreamwalk.edit","path":"src/app.ts","mode":"write"}`,
      `${CALL_TAG.replace('CALL', 'PART')} 9U2DT4 content`,
      'export const ok = true;\nline2',
      `${END_TAG} 9U2DT4 7`,
    ].join('\n');

    const chunkSize = 18;
    for (let i = chunkSize; i < full.length; i += chunkSize) {
      const prefix = full.slice(0, i);
      extractJSONFunctionInfo(prefix);
      extractJSONParameters(prefix);
      isJSONFunctionStreaming(prefix);
    }

    expect(extractJSONFunctionInfo(full)).toEqual({
      functionName: 'dreamwalk.edit',
      callId: '7',
      description: null,
    });
    expect(extractJSONParameters(full)).toEqual({
      path: 'src/app.ts',
      mode: 'write',
      content: 'export const ok = true;\nline2',
    });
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

  it('keeps multi-call @@DW_CALL blocks unsplit as a single segment and flags incomplete envelopes', () => {
    const incomplete = [`${CALL_TAG} 9U2DT4 {"id":2,"tool":"sample.b"}`, '{"y":"unfin'].join('\n');
    const segments = splitJSONFunctionSegments(incomplete);
    expect(segments).toEqual([incomplete]);
    expect(isJSONFunctionStreaming(segments[0]!)).toBe(true);
  });

  it('parses two interleaved streaming @@DW_CALL blocks with zero cross-talk', () => {
    const blockA = [
      `${CALL_TAG} ALPHAA {"id":101,"tool":"dreamwalk.read","path":"alpha.ts"}`,
      `${END_TAG} ALPHAA 101`,
    ].join('\n');

    const blockB = [
      `${CALL_TAG} BETABB {"id":202,"tool":"dreamwalk.edit","path":"beta.ts","mode":"write"}`,
      `${CALL_TAG.replace('CALL', 'PART')} BETABB content`,
      'hello {beta}\nline2',
      `${END_TAG} BETABB 202`,
    ].join('\n');

    const chunkSize = 19;
    const maxLen = Math.max(blockA.length, blockB.length);
    for (let i = chunkSize; i < maxLen; i += chunkSize) {
      const prefixA = blockA.slice(0, Math.min(i, blockA.length));
      const prefixB = blockB.slice(0, Math.min(i, blockB.length));

      expect(extractJSONFunctionInfo(prefixA).functionName).not.toBe('dreamwalk.edit');
      expect(extractJSONFunctionInfo(prefixB).functionName).not.toBe('dreamwalk.read');
      expect(extractJSONParameters(prefixA)).not.toHaveProperty('content');
      expect(extractJSONParameters(prefixB)).not.toHaveProperty('meta');
    }

    expect(extractJSONFunctionInfo(blockA)).toMatchObject({ functionName: 'dreamwalk.read', callId: '101' });
    expect(extractJSONParameters(blockA)).toEqual({ path: 'alpha.ts' });
    expect(isJSONFunctionStreaming(blockA)).toBe(false);

    expect(extractJSONFunctionInfo(blockB)).toMatchObject({ functionName: 'dreamwalk.edit', callId: '202' });
    expect(extractJSONParameters(blockB)).toEqual({
      path: 'beta.ts',
      mode: 'write',
      content: 'hello {beta}\nline2',
    });
    expect(isJSONFunctionStreaming(blockB)).toBe(false);

    const mutated = extractJSONParameters(blockA);
    mutated.path = 'corrupted.ts';
    mutated.extra = 'leaked';
    expect(extractJSONParameters(blockA)).toEqual({ path: 'alpha.ts' });
  });

  it('tracks interleaved DOM elements independently via WeakMap', () => {
    const elA = document.createElement('pre');
    const elB = document.createElement('pre');
    const aChunks = [`${CALL_TAG} TOOLAA {"id":1,"tool":"tool_a"}\n`, '{"k":"va"}\n', `${END_TAG} TOOLAA 1`];
    const bChunks = [`${CALL_TAG} TOOLBB {"id":2,"tool":"tool_b"}\n`, '{"k":"vb"}\n', `${END_TAG} TOOLBB 2`];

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
      invokeName: 'tool_a',
      isComplete: false,
    });
    expect(containsJSONFunctionCalls(elB)).toMatchObject({
      hasFunctionCalls: true,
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
    const blocks = Array.from({ length: 12 }, (_, idx) => {
      const tok = `BLK${String(idx).padStart(3, '0')}`;
      return [
        `${CALL_TAG} ${tok} {"id":${idx + 1},"tool":"fn_${idx}"}`,
        `{"idx":${idx}}`,
        `${END_TAG} ${tok} ${idx + 1}`,
      ].join('\n');
    });

    const mid = blocks.map(b => b.slice(0, b.lastIndexOf('\n')));
    mid.forEach((m, idx) => {
      expect(extractJSONFunctionInfo(m)).toMatchObject({ functionName: `fn_${idx}`, callId: String(idx + 1) });
      expect(isJSONFunctionStreaming(m)).toBe(true);
    });
    blocks.forEach((b, idx) => {
      expect(extractJSONFunctionInfo(b)).toMatchObject({ functionName: `fn_${idx}`, callId: String(idx + 1) });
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
