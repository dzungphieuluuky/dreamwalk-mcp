import { describe, expect, it } from 'vitest';

import { TokenLedger } from '../../pages/content/src/services/token-ledger';

describe('TokenLedger', () => {
  it('estimates tokens at chars/3 (ceil)', () => {
    const ledger = new TokenLedger();
    ledger.addChars(10);
    expect(ledger.totalChars).toBe(10);
    expect(ledger.estimatedTokens).toBe(4);
    ledger.addText('abcde');
    expect(ledger.estimatedTokens).toBe(5);
  });

  it('capScale is 1 below half budget, floors at 0.25 at budget', () => {
    const ledger = new TokenLedger();
    expect(ledger.capScale()).toBe(1);
    ledger.addChars(75_000 * 3); // exactly half of 150k tokens
    expect(ledger.capScale()).toBe(1);
    ledger.addChars(37_500 * 3); // 112.5k tokens — halfway down the ramp
    expect(ledger.capScale()).toBeCloseTo(0.625);
    ledger.addChars(37_500 * 3); // 150k tokens
    expect(ledger.capScale()).toBe(0.25);
    ledger.addChars(1_000_000);
    expect(ledger.capScale()).toBe(0.25);
  });

  it('resets when the chat path changes, not on the same path', () => {
    const ledger = new TokenLedger();
    ledger.trackPath('/c/aaa');
    ledger.addChars(3000);
    ledger.trackPath('/c/aaa');
    expect(ledger.totalChars).toBe(3000);
    ledger.trackPath('/c/bbb');
    expect(ledger.totalChars).toBe(0);
  });

  it('ignores non-positive counts', () => {
    const ledger = new TokenLedger();
    ledger.addChars(0);
    ledger.addChars(-5);
    ledger.addChars(Number.NaN);
    expect(ledger.totalChars).toBe(0);
  });
});
