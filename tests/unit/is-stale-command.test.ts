// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { isLiteralCommandStale } from '../../pages/content/src/render_prescript/src/renderer/commandStaleness';

const BASE_CALL = ['@@DW_CALL AB23CD {"id":1,"tool":"sample.echo","args":{"a":1,"b":2}}', '@@DW_END AB23CD 1'].join(
  '\n',
);

describe('Flaw 1: isLiteralCommandStale canonical semantic comparison', () => {
  it('treats identical commands as fresh', () => {
    expect(isLiteralCommandStale(BASE_CALL, BASE_CALL)).toBe(false);
  });

  it('ignores whitespace, trailing newlines, and JSON key reordering when semantics match', () => {
    const reformatted = [
      '@@DW_CALL AB23CD {"tool":"sample.echo","args":{"b":2,"a":1},"id":1}',
      '@@DW_END AB23CD 1   ',
      '',
    ].join('\n');
    expect(isLiteralCommandStale(reformatted, BASE_CALL)).toBe(false);
  });

  it('treats tampered args, tool, or id on a connected source as stale', () => {
    const tamperedArgs = [
      '@@DW_CALL AB23CD {"id":1,"tool":"sample.echo","args":{"a":1,"b":999}}',
      '@@DW_END AB23CD 1',
    ].join('\n');
    const tamperedTool = [
      '@@DW_CALL AB23CD {"id":1,"tool":"sample.delete","args":{"a":1,"b":2}}',
      '@@DW_END AB23CD 1',
    ].join('\n');
    const tamperedId = [
      '@@DW_CALL AB23CD {"id":2,"tool":"sample.echo","args":{"a":1,"b":2}}',
      '@@DW_END AB23CD 2',
    ].join('\n');
    expect(isLiteralCommandStale(tamperedArgs, BASE_CALL)).toBe(true);
    expect(isLiteralCommandStale(tamperedTool, BASE_CALL)).toBe(true);
    expect(isLiteralCommandStale(tamperedId, BASE_CALL)).toBe(true);
  });

  it('treats an empty/missing current text from a detached source as non-stale when sourceConnected is false', () => {
    expect(isLiteralCommandStale('', BASE_CALL, false)).toBe(false);
    // When connected, empty text means the host cleared/mutated the command -> still stale!
    expect(isLiteralCommandStale('', BASE_CALL, true)).toBe(true);
  });
});
