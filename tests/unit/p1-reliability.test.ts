// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  getSessionDelimiter,
  resetSessionDelimiterForTests,
} from '../../pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact';
import { extractSelfReflections } from '../../packages/core-parser/src/self-reflection';
import { parseLiteralDirect } from '../../pages/content/src/render_prescript/src/parser/literalCommand';

describe('P1 Flaw 3: session delimiter stability and token redaction', () => {
  it('keeps the same session delimiter when only location.search changes on the same pathname', () => {
    const originalUrl = window.location.pathname + window.location.search;
    try {
      resetSessionDelimiterForTests();
      window.history.pushState({}, '', '/c/chat-1?draft=1');
      const first = getSessionDelimiter();

      window.history.pushState({}, '', '/c/chat-1?draft=2&utm_source=nav');
      expect(getSessionDelimiter()).toBe(first);

      window.history.pushState({}, '', '/c/chat-2?draft=2');
      expect(getSessionDelimiter()).not.toBe(first);
    } finally {
      window.history.pushState({}, '', originalUrl || '/');
      resetSessionDelimiterForTests();
    }
  });

  it('redacts DW_END_ sentinels and variable-length envelope tokens in self-reflections', () => {
    const text = [
      '[SELF-REFLECTION]: the tool call must close with DW_END_AB23CD instead of plain text.',
      '[SELF-REFLECTION]: the tool call must match @@DW_CALL AB23CD_1 header syntax.',
    ].join('\n');

    const extracted = extractSelfReflections(text);
    expect(extracted).toHaveLength(2);
    expect(extracted[0]).not.toContain('AB23CD');
    expect(extracted[0]).toContain('DW_END_<TOKEN>');
    expect(extracted[1]).not.toContain('AB23CD_1');
    expect(extracted[1]).toContain('@@DW_CALL <TOKEN>');
  });
});

describe('P1 Flaw 4: envelope header finality on terminated malformed/multi-line headers', () => {
  it('marks a multi-line @@DW_CALL header as finalError once the line terminates', () => {
    const raw = ['@@DW_CALL AB23CD {', '  "id": 1,', '  "tool": "dreamwalk.read"', '}', '@@DW_END AB23CD 1'].join('\n');

    const parsed = parseLiteralDirect(raw);
    expect(parsed.complete).toBe(false);
    expect(parsed.error).toBe('Expected @@DW_CALL <token> <json> header.');
    expect(parsed.finalError).toBe(true);
  });

  it('keeps an unterminated streaming header partial as non-final', () => {
    const parsed = parseLiteralDirect('@@DW_CALL AB23CD {"id": 1');
    expect(parsed.complete).toBe(false);
    expect(parsed.finalError).toBe(false);
  });
});
