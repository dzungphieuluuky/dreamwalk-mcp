// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { isLiteralCommandStale } from '../../pages/content/src/render_prescript/src/renderer/commandStaleness';

const BASE_CALL = [
  '// @dw:run AB23CD #1 {"timeout_ms":5000,"cwd":"/repo"}',
  'return await mcp.sample.echo({ a: 1, b: 2 });',
  '// @dw:end AB23CD #1',
].join('\n');

describe('Flaw 1: isLiteralCommandStale canonical semantic comparison', () => {
  it('treats identical commands as fresh', () => {
    expect(isLiteralCommandStale(BASE_CALL, BASE_CALL)).toBe(false);
  });

  it('ignores whitespace, trailing newlines, and JSON key reordering in options when semantics match', () => {
    const reformatted = [
      '// @dw:run AB23CD #1 {"cwd":"/repo","timeout_ms":5000}',
      'return await mcp.sample.echo({ a: 1, b: 2 });',
      '// @dw:end AB23CD #1   ',
      '',
    ].join('\n');
    expect(isLiteralCommandStale(reformatted, BASE_CALL)).toBe(false);
  });

  it('treats tampered code, options, or id on a connected source as stale', () => {
    const tamperedCode = [
      '// @dw:run AB23CD #1 {"timeout_ms":5000,"cwd":"/repo"}',
      'return await mcp.sample.echo({ a: 1, b: 999 });',
      '// @dw:end AB23CD #1',
    ].join('\n');
    const tamperedOpt = [
      '// @dw:run AB23CD #1 {"timeout_ms":9000,"cwd":"/repo"}',
      'return await mcp.sample.echo({ a: 1, b: 2 });',
      '// @dw:end AB23CD #1',
    ].join('\n');
    const tamperedId = [
      '// @dw:run AB23CD #2 {"timeout_ms":5000,"cwd":"/repo"}',
      'return await mcp.sample.echo({ a: 1, b: 2 });',
      '// @dw:end AB23CD #2',
    ].join('\n');
    expect(isLiteralCommandStale(tamperedCode, BASE_CALL)).toBe(true);
    expect(isLiteralCommandStale(tamperedOpt, BASE_CALL)).toBe(true);
    expect(isLiteralCommandStale(tamperedId, BASE_CALL)).toBe(true);
  });

  it('treats malformed or empty candidates as stale', () => {
    expect(isLiteralCommandStale('not a call', BASE_CALL)).toBe(true);
    expect(isLiteralCommandStale('', BASE_CALL)).toBe(true);
  });
});
