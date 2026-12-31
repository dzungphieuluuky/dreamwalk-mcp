import { describe, expect, it } from 'vitest';

import {
  ResultDeltaTracker,
  countsSimilarity,
  renderDeltaMarkdown,
} from '../../pages/content/src/services/result-delta';
import { toResultMarkdown } from '../../pages/content/src/services/result-markdown';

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

describe('renderDeltaMarkdown', () => {
  it('prefers deletion when two longest common subsequences tie', () => {
    expect(renderDeltaMarkdown('prior', '1', 1, ['a', 'b'], ['b', 'a'])).toContain('\n- a\n  b\n+ a\n');
  });

  it('keeps matches at 250,000 cells and replaces the whole middle above the limit', () => {
    const shared = Array.from({ length: 497 }, (_, i) => String(i));
    const oldLines = ['old', ...shared, 'end'];
    const newLines = ['new', ...shared, 'last'];
    expect(renderDeltaMarkdown('prior', '1', 0.99, oldLines, newLines)).toContain('… 493 unchanged lines …');
    const over = renderDeltaMarkdown('prior', '1', 0.99, oldLines, [...newLines, 'extra']);
    expect(over).toContain('\n- 496\n- end\n+ new\n+ 0\n');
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
    tracker.record('1', 'mcp-1.md', errorBody, true);
    expect(tracker.deltaFor('2', 'mcp-2.md', errorBody, true)).toBeNull();
    // a following good body must not delta against the error
    tracker.record('2', 'mcp-2.md', BASE_BODY);
    expect(tracker.deltaFor('3', 'mcp-3.md', errorBody, true)).toBeNull();
    // non-error bodies starting with ERROR: are still recorded and deltaed normally
    const prefixedBase = `ERROR: example\n${BASE_BODY}`;
    const prefixedMutated = `ERROR: example\n${mutated()}`;
    tracker.record('4', 'mcp-4.md', prefixedBase, false);
    const delivery = tracker.deltaFor('5', 'mcp-5.md', prefixedMutated, false);
    expect(delivery).not.toBeNull();
    expect(delivery!.priorCallId).toBe('4');
  });

  it('bypasses raw and markdown-formatted near-duplicate Hashline reads while still deltaing ordinary output', () => {
    const tracker = new ResultDeltaTracker();
    const makeRead = (tag: string, edited = false) => {
      const lines = [...BASE];
      if (edited) lines[60] = 'EDITED single line';
      return `[src/app.ts#${tag} · lines 1-120 of 120]\n${lines.map((line, i) => `${i + 1}: ${line}`).join('\n')}`;
    };

    const rawFirst = makeRead('A7F29C81D402', false);
    const rawSecond = makeRead('B8E3AD92E513', true);
    tracker.record('1', 'mcp-1.md', rawFirst);
    expect(tracker.deltaFor('2', 'mcp-2.md', rawSecond)).toBeNull();
    expect(tracker.deltaFor('2', 'mcp-2.md', rawFirst)).toBeNull();

    const mdFirst = toResultMarkdown(rawFirst);
    const mdSecond = toResultMarkdown(rawSecond);
    tracker.record('3', 'mcp-3.md', mdFirst);
    expect(tracker.deltaFor('4', 'mcp-4.md', mdSecond)).toBeNull();
    expect(tracker.deltaFor('4', 'mcp-4.md', mdFirst)).toBeNull();

    // Ordinary non-Hashline outputs still delta-compress normally.
    tracker.record('5', 'mcp-5.md', BASE_BODY);
    const ordinaryDelta = tracker.deltaFor('6', 'mcp-6.md', mutated());
    expect(ordinaryDelta).not.toBeNull();
    expect(ordinaryDelta!.priorCallId).toBe('5');
  });

  it('enforces a total character cap across cached bodies and skips oversized entries', () => {
    const tracker = new ResultDeltaTracker();
    const makeLarge = (tag: string) =>
      Array.from({ length: 12_000 }, (_, i) => `${tag} line ${String(i).padStart(5, '0')} ${'x'.repeat(30)}`).join(
        '\n',
      );
    const first = makeLarge('AAA'); // ~600k chars
    const second = makeLarge('BBB'); // ~600k chars
    const firstMutated = first.replace('AAA line 00010', 'AAA CHANGED 10');
    const secondMutated = second.replace('BBB line 00010', 'BBB CHANGED 10');

    tracker.record('1', 'a.md', first);
    tracker.record('2', 'b.md', second);
    // Combined ~1.2M chars exceeds 1 MiB-char cap, so `a.md` must be evicted while `b.md` stays.
    expect(tracker.deltaFor('3', 'a2.md', firstMutated)).toBeNull();
    expect(tracker.deltaFor('4', 'b2.md', secondMutated)?.priorCallId).toBe('2');

    // A single body above the total cap is skipped without evicting `b.md`.
    const huge = 'Z'.repeat(1_100_000);
    tracker.record('5', 'huge.md', huge);
    expect(tracker.deltaFor('6', 'b3.md', secondMutated)?.priorCallId).toBe('2');
  });
});
