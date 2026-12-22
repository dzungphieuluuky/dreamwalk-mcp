import { describe, expect, it } from 'vitest';
import {
  cleanupCandidates,
  parseTokenCount,
  shouldClean,
} from '../../pages/content/src/plugins/adapters/aistudio-cleanup';

describe('AI Studio context usage', () => {
  it.each([
    ['271,423 tokens', 'en-US', 271423],
    ['270.943 tokens', 'de-DE', 270943],
    ['271\u202f423 tokens', 'fr-FR', 271423],
    ['0 tokens', 'en-US', 0],
  ] as const)('reads %s in %s', (text, locale, count) => {
    expect(parseTokenCount(text, locale)).toBe(count);
  });

  it.each(['', '271k', '-100 tokens', '25,00 tokens', '10.5 tokens', '12 / 25 tokens', '9007199254740992 tokens'])(
    'rejects ambiguous or unsafe token text %j',
    text => {
      expect(parseTokenCount(text, 'en-US')).toBeUndefined();
    },
  );

  const limits = { trigger: 250000, target: 200000 };
  it('starts at the trigger, continues below it, and stops exactly at the target', () => {
    expect(shouldClean(249999, limits, false)).toBe(false);
    expect(shouldClean(250000, limits, false)).toBe(true);
    expect(shouldClean(200001, limits, true)).toBe(true);
    expect(shouldClean(200000, limits, true)).toBe(false);
  });

  it.each([
    [0, 0],
    [1, 2],
    [20, 20],
    [100, -1],
    [1.5, 1],
    [Infinity, 1],
  ])('fails closed for invalid limits %s / %s', (trigger, target) => {
    expect(shouldClean(300000, { trigger, target }, true)).toBe(false);
  });
});

describe('AI Studio exchange selection', () => {
  const groups = Array.from({ length: 10 }, (_, i) => ({
    id: 'g' + i,
    turnIds: ['user' + i, 'model' + i],
    complete: true,
    pinned: false,
  }));

  it('orders by position, protects the first and last five, and caps each pass at three', () => {
    const input = groups.map((g, i) =>
      i === 1 ? { ...g, id: 'z', turnIds: ['a', 'b', 'text', 'thinking', 'response'] } : g,
    );
    expect(cleanupCandidates(input, 5)).toEqual([
      { id: 'z', turnIds: ['response', 'thinking', 'text', 'b', 'a'] },
      { id: 'g2', turnIds: ['model2', 'user2'] },
      { id: 'g3', turnIds: ['model3', 'user3'] },
    ]);
    expect(input[1].turnIds[0]).toBe('a');
  });

  it('skips a known pin and never consumes the recent window', () => {
    const input = groups.slice(0, 8).map((g, i) => ({ ...g, pinned: i === 1 }));
    expect(cleanupCandidates(input, 5)).toEqual([{ id: 'g2', turnIds: ['model2', 'user2'] }]);
    expect(cleanupCandidates(groups.slice(0, 6), 5)).toEqual([]);
  });

  it.each([{ complete: false }, { id: 'g0' }, { turnIds: ['user0'] }, { turnIds: [] }, { id: '' }])(
    'never advances past an ambiguous oldest candidate %j',
    patch => {
      const input = groups.map((g, i) => (i === 1 ? { ...g, ...patch } : g));
      expect(cleanupCandidates(input, 5)).toEqual([]);
    },
  );
});
