import { describe, it, expect } from 'vitest';
import { runTokenSyncCheck } from '../../scripts/check-tokens-sync.mjs';

describe('Geist --ma-* design token sync', () => {
  it('keeps mcpPopoverStyles.ts and render_prescript/src/renderer/styles.ts in sync with packages/shared/lib/tokens.css', () => {
    const res = runTokenSyncCheck();
    expect(res.errors, res.errors.join('\n')).toEqual([]);
    expect(res.ok).toBe(true);
  });
});
