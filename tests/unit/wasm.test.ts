// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { autoRun, jsonObjects, parseTurnCalls, stableHash } from '../../packages/core-rust/src';
import {
  analyzeJSONSegment,
  extractJSONParameters,
  isJSONFunctionStreaming,
  splitJSONFunctionSegments,
} from '../../pages/content/src/render_prescript/src/parser/jsonFunctionParser';

it('retains the persisted UTF-8 FNV-1a identifiers, including malformed UTF-16', () => {
  for (const text of ['', 'a', '🦀', '\ud800', 'a\udcffb', '字'.repeat(100000)]) {
    let hash = 0xcbf29ce484222325n;
    for (const b of new TextEncoder().encode(text)) hash = BigInt.asUintN(64, (hash ^ BigInt(b)) * 0x100000001b3n);
    expect(stableHash(text)).toBe(hash.toString(16).padStart(16, '0'));
  }
});

it('keeps XML and JSON ranges valid after memory growth and a switch between parsers', () => {
  const id = '🦀';
  const text = 'a'.repeat(800000) + '\ud800';
  const body = JSON.stringify({ text });
  expect(jsonObjects(body)).toEqual([body]);
  const xml = '<mcp_call tool="read" id="' + id + '"><args>' + body + '</args></mcp_call>';
  expect(parseTurnCalls(xml)).toEqual([{ id, tool: 'read', status: 'complete', args: { text } }]);
  expect(jsonObjects('{}\n'.repeat(100000))).toHaveLength(100000);
  expect(parseTurnCalls('<mcp_call id="a" id="b" tool="read">')[0]?.status).toBe('malformed');
  expect(parseTurnCalls('<mcp_call id="a" tool="read"><args>[]</args></mcp_call>')[0]?.status).toBe('malformed');
});

it('groups adjacent, pretty and incomplete calls without splitting quoted braces', () => {
  const start = '{"type":"function_call_start","name":"save","call_id":1}';
  const end = '{"type":"function_call_end","call_id":1}';
  const value = { nested: ['🦀 }{ " \\', 123] };
  const param = JSON.stringify({ type: 'parameter', key: 'a', value }, null, 2);
  const input = '复制代码' + start + param + end + start + '{"type":"parameter","key":"b","value":"unfinished';
  const parts = splitJSONFunctionSegments(input);
  expect(parts).toHaveLength(2);
  expect(analyzeJSONSegment(parts[0]!)).toMatchObject({ callId: '1', isComplete: true });
  expect(extractJSONParameters(parts[0]!)).toEqual({ a: value });
  expect(extractJSONParameters(parts[1]!)).toEqual({ b: 'unfinished' });
  expect(isJSONFunctionStreaming(input)).toBe(true);
  expect(isJSONFunctionStreaming(end + start)).toBe(true);
  expect(isJSONFunctionStreaming(start + end)).toBe(false);
});

it('gates autoRun strictly by execute, discovery, and meta tool name', () => {
  expect(autoRun('tool_lookup', false, true)).toBe(true);
  expect(autoRun('batch_call', false, true)).toBe(false);
  expect(autoRun('batch_call', true, false)).toBe(true);
  expect(autoRun('write', false, true)).toBe(false);
});
