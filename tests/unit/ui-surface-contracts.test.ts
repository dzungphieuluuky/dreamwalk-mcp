import { describe, expect, it } from 'vitest';
import { runUiSurfaceContractCheck } from '../../scripts/check-tokens-sync.mjs';

describe('UI surface & host-luminance theme contracts', () => {
  it('defines every referenced --ma-* var, forbids @media (prefers-color-scheme) in content scripts, and preserves rendering-context boundaries', () => {
    const res = runUiSurfaceContractCheck();
    expect(res.errors, res.errors.join('\n')).toEqual([]);
    expect(res.ok).toBe(true);
  });
});
