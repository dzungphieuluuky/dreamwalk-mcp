// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';

import * as components from '../../pages/content/src/render_prescript/src/renderer/components';

type ScentFn = (
  functionName: string,
  parameters?: Record<string, unknown>,
  rawText?: string,
  structuredContent?: unknown,
) => string | null;

const formatResultScent = (components as unknown as { formatResultScent?: ScentFn }).formatResultScent;

describe('information-scent collapsed result header', () => {
  it('formats hashline edit diffs with basename and +/- counts', () => {
    expect(typeof formatResultScent).toBe('function');
    const scent = formatResultScent!(
      'dreamwalk.edit',
      { path: 'src/utils/foo.ts' },
      'Edited /repo/src/utils/foo.ts#A7F29C81D402 (1 hunk, +14/-3, 80 lines).',
      { mode: 'hashline', path: '/repo/src/utils/foo.ts', added: 14, removed: 3 },
    );
    expect(scent).toBe('Edited foo.ts (+14/-3)');
  });

  it('formats non-hashline edits with basename fallback', () => {
    expect(formatResultScent!('dreamwalk.edit', { path: '/repo/README.md' }, 'Wrote /repo/README.md.')).toBe(
      'Edited README.md',
    );
  });

  it('formats file reads with line range from header or args', () => {
    expect(
      formatResultScent!(
        'dreamwalk.read',
        { path: 'pages/content/src/app.ts' },
        '[/repo/pages/content/src/app.ts#ABCDEF012345 · lines 1-80 of 200]\n1: const a = 1;',
      ),
    ).toBe('Read app.ts:1-80');

    expect(formatResultScent!('dreamwalk.read', { path: 'src/a.ts', start: 10, end: 40 }, 'plain')).toBe(
      'Read a.ts:10-40',
    );

    expect(formatResultScent!('dreamwalk.read', { path: 'src/a.ts' }, 'plain')).toBe('Read a.ts');
  });

  it('formats search results with query and match count', () => {
    expect(
      formatResultScent!(
        'dreamwalk.search',
        { query: 'makeSummaryHeader' },
        '[search "makeSummaryHeader" in /repo/pages · 2 of 2 matches across 1 file]\n...',
      ),
    ).toBe('Search "makeSummaryHeader" (2 matches)');

    expect(
      formatResultScent!('dreamwalk.search', { query: 'needle' }, '[search "needle" in /repo · 1 match]\n...'),
    ).toBe('Search "needle" (1 match)');

    expect(
      formatResultScent!('dreamwalk.search', { query: 'missing' }, '[search "missing" in /repo · 0 matches]'),
    ).toBe('Search "missing" (0 matches)');
  });

  it('surfaces test counts and vacuous warnings on shell output', () => {
    expect(
      formatResultScent!(
        'dreamwalk.sh',
        {},
        'test result: ok. 12 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.42s',
      ),
    ).toBe('Tests: 12 passed, 0 failed, 1 ignored (finished in 0.42s)');

    expect(formatResultScent!('dreamwalk.sh', {}, 'No test files found, exiting with code 0')).toBe(
      'Tests: No test files found, exiting with code 0 — WARNING: 0 tests ran',
    );
  });

  it('returns null when no target-specific scent applies', () => {
    expect(formatResultScent!('dreamwalk.sh', {}, 'hello world')).toBeNull();
    expect(formatResultScent!('custom.tool', {}, 'ok')).toBeNull();
  });

  it('renders the scent in displayResult collapsed summary header', () => {
    const host = document.createElement('div');
    const panel = document.createElement('div');
    panel.className = 'function-results-panel';
    panel.setAttribute('data-call-id', '42');
    panel.setAttribute('data-function-name', 'dreamwalk.edit');
    host.appendChild(panel);
    const loading = document.createElement('div');
    panel.appendChild(loading);

    components.displayResult(
      panel,
      loading,
      true,
      {
        content: [{ type: 'text', text: 'Edited /repo/src/a.ts#A7F29C81D402 (1 hunk, +3/-1, 10 lines).' }],
        structuredContent: { mode: 'hashline', path: '/repo/src/a.ts', added: 3, removed: 1 },
      },
      120,
      false,
      { path: 'src/a.ts' },
    );

    expect(panel.classList.contains('collapsed')).toBe(true);
    expect(panel.querySelector('.result-label')?.textContent).toBe('Edited a.ts (+3/-1)');
  });
});
