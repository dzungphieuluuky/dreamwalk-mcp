import { describe, expect, it } from 'vitest';

import { ResultDeltaTracker, countsSimilarity } from '../../pages/content/src/services/result-delta';

function bodyOf(lines: string[]): string {
  return lines.join('\n');
}

const BASE = Array.from({ length: 120 }, (_, i) => `output line ${i + 1} with some text`);
const BASE_BODY = bodyOf(BASE);

function mutated(): string {
  const lines = [...BASE];
  lines[10] = 'CHANGED first';
  lines[60] = 'CHANGED middle';
  lines[119] = 'CHANGED last';
  return bodyOf(lines);
}

describe('countsSimilarity', () => {
  it('scores identical multisets 1 and disjoint ones 0', () => {
    const a = new Map([
      ['x', 2],
      ['y', 1],
    ]);
    expect(countsSimilarity(a, new Map(a))).toBe(1);
    expect(countsSimilarity(a, new Map([['z', 3]]))).toBe(0);
    expect(countsSimilarity(a, new Map([['x', 1]]))).toBeCloseTo(1 / 3);
  });
});

describe('ResultDeltaTracker', () => {
  it('first delivery has no delta; near-duplicate renders a compact diff', () => {
    const tracker = new ResultDeltaTracker();
    expect(tracker.deltaFor('1', 'mcp-1.md', BASE_BODY)).toBeNull();
    tracker.record('1', 'mcp-1.md', BASE_BODY);

    const next = mutated();
    const delivery = tracker.deltaFor('2', 'mcp-2.md', next);
    expect(delivery).not.toBeNull();
    expect(delivery!.priorCallId).toBe('1');
    expect(delivery!.priorFileName).toBe('mcp-1.md');
    expect(delivery!.markdown).toContain('- output line 11 with some text');
    expect(delivery!.markdown).toContain('+ CHANGED first');
    expect(delivery!.markdown).toContain('Lines 1-10 unchanged');
    expect(delivery!.markdown.length).toBeLessThan(next.length * 0.5);
  });

  it('dissimilar bodies are delivered in full', () => {
    const tracker = new ResultDeltaTracker();
    tracker.record('1', 'mcp-1.md', BASE_BODY);
    const other = bodyOf(Array.from({ length: 120 }, (_, i) => `completely different ${i}`));
    expect(tracker.deltaFor('2', 'mcp-2.md', other)).toBeNull();
  });

  it('small bodies never delta', () => {
    const tracker = new ResultDeltaTracker();
    const small = 'alpha\nbeta\ngamma';
    tracker.record('1', 'mcp-1.md', small);
    expect(tracker.deltaFor('2', 'mcp-2.md', 'alpha\nbeta\ndelta')).toBeNull();
  });

  it('error bodies are neither recorded nor deltaed', () => {
    const tracker = new ResultDeltaTracker();
    const errorBody = `ERROR: boom\n${'x'.repeat(2000)}`;
    tracker.record('1', 'mcp-1.md', errorBody);
    expect(tracker.deltaFor('2', 'mcp-2.md', errorBody)).toBeNull();
    // a following good body must not delta against the error
    tracker.record('2', 'mcp-2.md', BASE_BODY);
    expect(tracker.deltaFor('3', 'mcp-3.md', errorBody)).toBeNull();
  });
});
