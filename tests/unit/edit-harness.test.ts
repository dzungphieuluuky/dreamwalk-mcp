import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { executeBuiltinTool } from '../../scripts/proxy/builtin-tools.mjs';
import * as hashline from '../../scripts/proxy/hashline.mjs';

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'dreamwalk-edit-harness-'));
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

async function hashlineRead(path: string, range: { start?: number; end?: number } = {}) {
  const res = await executeBuiltinTool('read', { path, hashline: true, ...range });
  expect(res.isError).toBeFalsy();
  const tag = res.content[0].text.match(/#([A-F0-9]{12}) /)![1];
  return { res, tag };
}

function makeLines(count: number, prefix = 'line') {
  return Array.from({ length: count }, (_, i) => `${prefix}-${i + 1}`);
}

function extractEditedTag(text: string): string {
  const match = text.match(/Edited .*?#([A-F0-9]{12}) /);
  expect(match?.[1], `expected Edited <path>#<tag> in:\n${text}`).toMatch(/^[A-F0-9]{12}$/);
  return match![1];
}

describe('A. Self-verifying ±5-line numbered context diffs', () => {
  it('emits numbered ±5 context window and counts for single-hunk hashline edit', async () => {
    const file = join(workDir, 'single-hashline.txt');
    const resolved = resolve(file);
    writeFileSync(file, makeLines(20).join('\n') + '\n');
    const { tag } = await hashlineRead(file);

    const res = await executeBuiltinTool('edit', {
      path: file,
      mode: 'hashline',
      snapshot: tag,
      patch: 'PUT 10.=10:\n+line-10-updated',
    });
    expect(res.isError).toBeFalsy();
    const text = res.content[0].text;
    const nextTag = extractEditedTag(text);

    expect(text).toContain(`Edited ${resolved}#${nextTag} (1 hunk, +1/-1, 20 lines).`);
    expect(text).toContain(`Snapshot #${nextTag} active for follow-up edits.`);
    expect(text).toContain('@@ lines 5-15 @@');
    expect(text).toContain('5| line-5');
    expect(text).toContain('9| line-9');
    expect(text).toContain(' |-line-10');
    expect(text).toContain('10|+line-10-updated');
    expect(text).toContain('11| line-11');
    expect(text).toContain('15| line-15');
    expect(text).not.toContain('4| line-4');
    expect(text).not.toContain('16| line-16');
  });

  it('merges overlapping or adjacent ±5 windows and keeps distant windows separate', async () => {
    const file = join(workDir, 'multi-hashline.txt');
    writeFileSync(file, makeLines(40).join('\n') + '\n');
    const { tag } = await hashlineRead(file);

    const res = await executeBuiltinTool('edit', {
      path: file,
      mode: 'hashline',
      snapshot: tag,
      // Hunks at 10 (win 5-15) and 20 (win 15-25) are adjacent/overlapping -> merge into 5-25.
      // Hunk at 35 (win 30-40) is separate.
      patch: 'PUT 10.=10:\n+ten\nPUT 20.=20:\n+twenty\nPUT 35.=35:\n+thirtyfive',
    });
    expect(res.isError).toBeFalsy();
    const text = res.content[0].text;
    expect(text).toMatch(/\(3 hunks, \+3\/-3, 40 lines\)\./);
    expect(text).toContain('@@ lines 5-25 @@');
    expect(text).toContain('@@ lines 30-40 @@');
    expect(text).not.toContain('@@ lines 5-15 @@');
    expect(text).not.toContain('@@ lines 15-25 @@');
    expect(text).toContain(' |-line-10');
    expect(text).toContain('10|+ten');
    expect(text).toContain(' |-line-20');
    expect(text).toContain('20|+twenty');
    expect(text).toContain(' |-line-35');
    expect(text).toContain('35|+thirtyfive');
  });

  it('emits numbered ±5 context diffs and headers for single- and multi-hunk replace mode', async () => {
    const file = join(workDir, 'replace-diff.txt');
    const resolved = resolve(file);
    writeFileSync(file, makeLines(25).join('\n') + '\n');

    const single = await executeBuiltinTool('edit', {
      path: file,
      old: 'line-10',
      new: 'replaced-10',
    });
    expect(single.isError).toBeFalsy();
    const singleText = single.content[0].text;
    expect(singleText).toContain(`Edited ${resolved} (1 replacement, +1/-1, 25 lines).`);
    expect(singleText).not.toContain('matched via');
    expect(singleText).toContain('@@ lines 5-15 @@');
    expect(singleText).toContain('5| line-5');
    expect(singleText).toContain(' |-line-10');
    expect(singleText).toContain('10|+replaced-10');
    expect(singleText).toContain('15| line-15');

    const multi = await executeBuiltinTool('edit', {
      path: file,
      edits: [
        { old: 'line-3', new: 'replaced-3' },
        { old: 'line-12', new: 'replaced-12' },
      ],
    });
    expect(multi.isError).toBeFalsy();
    const multiText = multi.content[0].text;
    expect(multiText).toContain(`Edited ${resolved} (2 hunks, +2/-2, 25 lines).`);
    // Hunk 3 (win 1-8) and hunk 12 (win 7-17) overlap -> merged to 1-17.
    expect(multiText).toContain('@@ lines 1-17 @@');
    expect(multiText).toContain(' |-line-3');
    expect(multiText).toContain('3|+replaced-3');
    expect(multiText).toContain(' |-line-12');
    expect(multiText).toContain('12|+replaced-12');
  });

  it('emits deleted-all header when deleting the entire file in both hashline and replace modes', async () => {
    const file = join(workDir, 'delete-all.txt');
    const content = 'alpha\nbeta\ngamma\n';

    writeFileSync(file, content);
    const { tag } = await hashlineRead(file);
    const hlDel = await executeBuiltinTool('edit', {
      path: file,
      mode: 'hashline',
      snapshot: tag,
      patch: 'CUT 1.=3',
    });
    expect(hlDel.isError).toBeFalsy();
    expect(hlDel.content[0].text).toContain('@@ deleted all 3 lines @@');
    expect(hlDel.content[0].text).toContain(' |-alpha');
    expect(hlDel.content[0].text).toContain(' |-gamma');
    expect(hlDel.content[0].text).toMatch(/\(\+0\/-3, 0 lines\)|\(1 hunk, \+0\/-3, 0 lines\)/);

    writeFileSync(file, content);
    const repDel = await executeBuiltinTool('edit', {
      path: file,
      old: content,
      new: '',
    });
    expect(repDel.isError).toBeFalsy();
    expect(repDel.content[0].text).toContain('@@ deleted all 3 lines @@');
    expect(repDel.content[0].text).toContain(' |-alpha');
    expect(repDel.content[0].text).toContain(' |-beta');
  });

  it('caps diff output at MAX_DIFF_LINES = 80 and appends truncation marker', async () => {
    const file = join(workDir, 'big-diff.txt');
    writeFileSync(file, makeLines(150).join('\n') + '\n');
    const { tag } = await hashlineRead(file);

    const replacement = Array.from({ length: 100 }, (_, i) => `+added-${i + 1}`).join('\n');
    const res = await executeBuiltinTool('edit', {
      path: file,
      mode: 'hashline',
      snapshot: tag,
      patch: `PUT 5.=5:\n${replacement}`,
    });
    expect(res.isError).toBeFalsy();
    const lines = res.content[0].text.split('\n');
    expect(lines.at(-1)).toBe('... (diff truncated)');
    // Header line + at most 80 diff lines + truncation marker line.
    const diffBodyLines = lines.slice(1, -1);
    expect(diffBodyLines.length).toBeLessThanOrEqual(80);
  });
});

describe('B. Safe chainable snapshot registration on hashline edit success', () => {
  it('computes chained intervals directly via computeChainedIntervals', () => {
    const computeChainedIntervals = (
      hashline as unknown as {
        computeChainedIntervals: (
          prevIntervals: Array<[number, number]>,
          ops: Array<{ start: number; end: number; payload: string[] }>,
          afterLineCount: number,
          shownIntervals?: Array<[number, number]>,
        ) => Array<[number, number]>;
      }
    ).computeChainedIntervals;

    expect(typeof computeChainedIntervals).toBe('function');

    // 0-delta edit keeps all previously seen intervals.
    expect(computeChainedIntervals([[1, 40]], [{ start: 4, end: 5, payload: ['new'] }], 40, [[1, 10]])).toEqual([
      [1, 40],
    ]);

    // Inserting 2 lines at line 10 keeps unshifted lines strictly above line 10 + shown context.
    expect(
      computeChainedIntervals([[1, 40]], [{ start: 9, end: 10, payload: ['a', 'b', 'c'] }], 42, [[5, 17]]),
    ).toEqual([[1, 17]]);

    // Deleting 3 lines at line 10 keeps unshifted lines 1..9 and merges shown context [5, 12].
    expect(computeChainedIntervals([[1, 40]], [{ start: 9, end: 12, payload: [] }], 37, [[5, 12]])).toEqual([[1, 12]]);

    // Earlier 0-delta op + later shifted op keeps unshifted lines strictly above the first shifted op.
    expect(
      computeChainedIntervals(
        [[1, 50]],
        [
          { start: 2, end: 3, payload: ['same-len'] },
          { start: 19, end: 20, payload: ['x', 'y'] },
        ],
        51,
        [
          [1, 8],
          [15, 26],
        ],
      ),
    ).toEqual([[1, 26]]);

    // Sparse seen intervals: unshifted above stays, shifted below without shown context is dropped.
    expect(
      computeChainedIntervals(
        [
          [1, 5],
          [10, 15],
          [30, 40],
        ],
        [{ start: 9, end: 10, payload: ['a', 'b'] }],
        41,
        [[10, 16]],
      ),
    ).toEqual([
      [1, 5],
      [10, 16],
    ]);

    // Empty result always yields [].
    expect(computeChainedIntervals([[1, 5]], [{ start: 0, end: 5, payload: [] }], 0, [])).toEqual([]);
  });

  it('chains a 0-delta edit across the entire previously seen interval without re-reading', async () => {
    const file = join(workDir, 'chain-zero.txt');
    writeFileSync(file, makeLines(40).join('\n') + '\n');
    const { tag } = await hashlineRead(file);

    const first = await executeBuiltinTool('edit', {
      path: file,
      mode: 'hashline',
      snapshot: tag,
      patch: 'PUT 5.=5:\n+five-updated',
    });
    expect(first.isError).toBeFalsy();
    const nextTag = extractEditedTag(first.content[0].text);
    expect(hashline.snapshots.get(nextTag)?.intervals).toEqual([[1, 40]]);

    // Chain directly to line 30 (well outside the ±5 window of line 5).
    const second = await executeBuiltinTool('edit', {
      path: file,
      mode: 'hashline',
      snapshot: nextTag,
      patch: 'PUT 30.=30:\n+thirty-updated',
    });
    expect(second.isError).toBeFalsy();
    const content = readFileSync(file, 'utf8');
    expect(content).toContain('five-updated');
    expect(content).toContain('thirty-updated');
  });

  it('chains shifted edits for shown context and unshifted lines above, and rejects unseen lines below', async () => {
    const file = join(workDir, 'chain-shift.txt');
    writeFileSync(file, makeLines(40).join('\n') + '\n');
    const { tag } = await hashlineRead(file);

    // Insert 2 net lines at line 10 (1 line -> 3 lines).
    const ins = await executeBuiltinTool('edit', {
      path: file,
      mode: 'hashline',
      snapshot: tag,
      patch: 'PUT 10.=10:\n+ten-a\n+ten-b\n+ten-c',
    });
    expect(ins.isError).toBeFalsy();
    const insText = ins.content[0].text;
    const tagAfterIns = extractEditedTag(insText);
    expect(insText).toContain(
      `Snapshot #${tagAfterIns} active for shown context and unshifted lines above line 10; lines below shifted by +2 — reread before editing unseen lines below.`,
    );

    // Unseen line 30 (below shifted hunk and outside ±5 shown window) MUST be rejected.
    const rejected = await executeBuiltinTool('edit', {
      path: file,
      mode: 'hashline',
      snapshot: tagAfterIns,
      patch: 'PUT 30.=30:\n+should-fail',
    });
    expect(rejected.isError).toBe(true);
    expect(rejected.structuredContent).toEqual({ code: 'EDIT_UNSEEN_RANGE' });
    expect(rejected.content[0].text).toMatch(/shift|reread/i);

    // Line inside shown ±5 context (e.g., line 15 in new coordinates) MUST succeed.
    const insideShown = await executeBuiltinTool('edit', {
      path: file,
      mode: 'hashline',
      snapshot: tagAfterIns,
      patch: 'PUT 15.=15:\n+inside-shown',
    });
    expect(insideShown.isError).toBeFalsy();
    const tagAfterShown = extractEditedTag(insideShown.content[0].text);

    // Unshifted line strictly above line 10 (line 2, outside ±5 of 15) MUST also succeed.
    const above = await executeBuiltinTool('edit', {
      path: file,
      mode: 'hashline',
      snapshot: tagAfterShown,
      patch: 'PUT 2.=2:\n+two-updated',
    });
    expect(above.isError).toBeFalsy();

    // Verify negative delta deletion message too.
    const tagBeforeDel = extractEditedTag(above.content[0].text);
    const del = await executeBuiltinTool('edit', {
      path: file,
      mode: 'hashline',
      snapshot: tagBeforeDel,
      patch: 'CUT 10.=12',
    });
    expect(del.isError).toBeFalsy();
    const delText = del.content[0].text;
    const tagAfterDel = extractEditedTag(delText);
    expect(delText).toContain(
      `Snapshot #${tagAfterDel} active for shown context and unshifted lines above line 10; lines below shifted by -3 — reread before editing unseen lines below.`,
    );
    const belowDel = await executeBuiltinTool('edit', {
      path: file,
      mode: 'hashline',
      snapshot: tagAfterDel,
      patch: 'PUT 30.=30:\n+nope',
    });
    expect(belowDel.isError).toBe(true);
    expect(belowDel.structuredContent).toEqual({ code: 'EDIT_UNSEEN_RANGE' });
  });

  it('does NOT register lines from a truncated diff window in the chained snapshot', async () => {
    const file = join(workDir, 'chain-truncated.txt');
    writeFileSync(file, makeLines(120).join('\n') + '\n');
    const { tag } = await hashlineRead(file);

    // Hunk 1 at line 1 inserts 65 lines (shifting lines below AND consuming 71 of MAX_DIFF_LINES=80).
    // Hunk 2 at line 90 (13 diff lines -> 84 > 80) will have its diff window truncated and MUST NOT be authorized.
    const bigInsert = Array.from({ length: 65 }, (_, i) => `+ins-${i + 1}`).join('\n');
    const res = await executeBuiltinTool('edit', {
      path: file,
      mode: 'hashline',
      snapshot: tag,
      patch: `PUT <1:\n${bigInsert}\nPUT 90.=90:\n+edited-90`,
    });
    expect(res.isError).toBeFalsy();
    expect(res.content[0].text).toContain('... (diff truncated)');
    const nextTag = extractEditedTag(res.content[0].text);

    // Line 155 in new file corresponds to edited-90 (90 + 65 = 155), whose window was truncated.
    const attempt = await executeBuiltinTool('edit', {
      path: file,
      mode: 'hashline',
      snapshot: nextTag,
      patch: 'PUT 155.=155:\n+unseen-truncated',
    });
    expect(attempt.isError).toBe(true);
    expect(attempt.structuredContent).toEqual({ code: 'EDIT_UNSEEN_RANGE' });
  });

  it('issues an empty-file snapshot after deleting all lines, allowing immediate PUT >$:', async () => {
    const file = join(workDir, 'empty-chain.txt');
    writeFileSync(file, 'one\ntwo\nthree\n');
    const { tag } = await hashlineRead(file);

    const cutAll = await executeBuiltinTool('edit', {
      path: file,
      mode: 'hashline',
      snapshot: tag,
      patch: 'CUT 1.=3',
    });
    expect(cutAll.isError).toBeFalsy();
    const emptyTag = extractEditedTag(cutAll.content[0].text);
    expect(hashline.snapshots.get(emptyTag)?.intervals).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe('');

    const reinsert = await executeBuiltinTool('edit', {
      path: file,
      mode: 'hashline',
      snapshot: emptyTag,
      patch: 'PUT >$:\n+reborn',
    });
    expect(reinsert.isError).toBeFalsy();
    expect(readFileSync(file, 'utf8')).toBe('reborn');
  });
});

describe('C. 3-part actionable failure diagnostics', () => {
  it('preserves EDIT_STALE_SNAPSHOT contract and adds bounded read-only preview including PUT >$: tail', async () => {
    const file = join(workDir, 'stale-preview.txt');
    writeFileSync(file, makeLines(40, 'orig').join('\n') + '\n');
    const { tag: oldTag } = await hashlineRead(file);

    writeFileSync(file, makeLines(40, 'curr').join('\n') + '\n');

    // Target line 20.
    const staleMid = await executeBuiltinTool('edit', {
      path: file,
      mode: 'hashline',
      snapshot: oldTag,
      patch: 'PUT 20.=20:\n+new',
    });
    expect(staleMid.isError).toBe(true);
    const currentSnapshot = staleMid.structuredContent.currentSnapshot;
    expect(staleMid.structuredContent).toEqual({
      code: 'EDIT_STALE_SNAPSHOT',
      expectedSnapshot: oldTag,
      currentSnapshot,
    });
    expect(staleMid.content[0].text).toContain(
      `File changed from ${oldTag} to ${currentSnapshot}. Read the affected lines again and rebuild the patch.`,
    );
    expect(staleMid.content[0].text).toContain('No changes were written.');
    expect(staleMid.content[0].text).toMatch(/preview only/i);
    expect(staleMid.content[0].text).toContain('20: curr-20');

    // Must NOT register currentSnapshot in snapshots.
    expect(hashline.snapshots.get(currentSnapshot)).toBeUndefined();
    const reuse = await executeBuiltinTool('edit', {
      path: file,
      mode: 'hashline',
      snapshot: currentSnapshot,
      patch: 'PUT 20.=20:\n+new',
    });
    expect(reuse.structuredContent).toEqual({ code: 'EDIT_UNKNOWN_SNAPSHOT' });

    // PUT >$: should show tail preview.
    const staleTail = await executeBuiltinTool('edit', {
      path: file,
      mode: 'hashline',
      snapshot: oldTag,
      patch: 'PUT >$:\n+tail',
    });
    expect(staleTail.isError).toBe(true);
    expect(staleTail.structuredContent).toEqual({
      code: 'EDIT_STALE_SNAPSHOT',
      expectedSnapshot: oldTag,
      currentSnapshot,
    });
    expect(staleTail.content[0].text).toMatch(/preview only/i);
    expect(staleTail.content[0].text).toContain('40: curr-40');

    // Large range preview is bounded (~15 numbered lines).
    const staleBig = await executeBuiltinTool('edit', {
      path: file,
      mode: 'hashline',
      snapshot: oldTag,
      patch: 'CUT 1.=40',
    });
    const previewLines = staleBig.content[0].text.match(/^\d+: curr-\d+$/gm) ?? [];
    expect(previewLines.length).toBeGreaterThan(0);
    expect(previewLines.length).toBeLessThanOrEqual(16);
  });

  it('includes coordinates and strict structuredContent for hashline range/overlap/invalid errors', async () => {
    const file = join(workDir, 'hashline-errors.txt');
    writeFileSync(file, makeLines(20).join('\n') + '\n');
    const { tag } = await hashlineRead(file, { start: 3, end: 8 });

    const invalid = await executeBuiltinTool('edit', {
      path: file,
      mode: 'hashline',
      snapshot: tag,
      patch: 'CUT 25.=30',
    });
    expect(invalid.structuredContent).toEqual({ code: 'EDIT_INVALID_RANGE' });
    expect(invalid.content[0].text).toContain('Requested lines');
    expect(invalid.content[0].text).toContain('25');
    expect(invalid.content[0].text).toContain('30');
    expect(invalid.content[0].text).toContain('file has 20 lines');

    const unseen = await executeBuiltinTool('edit', {
      path: file,
      mode: 'hashline',
      snapshot: tag,
      patch: 'CUT 12.=15',
    });
    expect(unseen.structuredContent).toEqual({ code: 'EDIT_UNSEEN_RANGE' });
    expect(unseen.content[0].text).toContain('12');
    expect(unseen.content[0].text).toContain('15');
    expect(unseen.content[0].text).toContain('seen ranges:');
    expect(unseen.content[0].text).toContain('3-8');
    expect(unseen.content[0].text).toContain('20 lines');

    const overlap = await executeBuiltinTool('edit', {
      path: file,
      mode: 'hashline',
      snapshot: tag,
      patch: 'CUT 3.=6\nCUT 5.=7',
    });
    expect(overlap.structuredContent).toEqual({ code: 'EDIT_OVERLAP' });
    expect(overlap.content[0].text).toContain('3');
    expect(overlap.content[0].text).toContain('6');
    expect(overlap.content[0].text).toContain('5');
    expect(overlap.content[0].text).toContain('7');

    const badPatch = await executeBuiltinTool('edit', {
      path: file,
      mode: 'hashline',
      snapshot: tag,
      patch: 'BAD COMMAND',
    });
    expect(badPatch.structuredContent).toEqual({ code: 'EDIT_INVALID_PATCH' });
  });

  it('reports EDIT_TARGET_NOT_FOUND with closest near-match window when >= 0.45 similar, else line count', async () => {
    const file = join(workDir, 'not-found.ts');
    writeFileSync(
      file,
      [
        'export function computeTotal(items: number[]) {',
        '  let sum = 0;',
        '  for (const item of items) {',
        '    sum += item;',
        '  }',
        '  return sum;',
        '}',
      ].join('\n') + '\n',
    );

    const nearMiss = await executeBuiltinTool('edit', {
      path: file,
      old: 'export function computeSummary(values: string[]) {\n  let total = 1;\n  for (const elem of entries) {',
      new: 'export function computeTotal(items: number[]) {\n  return 0;',
    });
    expect(nearMiss.isError).toBe(true);
    expect(nearMiss.structuredContent).toEqual({ code: 'EDIT_TARGET_NOT_FOUND' });
    expect(nearMiss.content[0].text.startsWith('EDIT_TARGET_NOT_FOUND: Target text (old) not found')).toBe(true);
    expect(nearMiss.content[0].text).toMatch(/Closest match around lines \d+-\d+ \(\d+% similar\)/);
    expect(nearMiss.content[0].text).toContain('Hint:');

    const farMiss = await executeBuiltinTool('edit', {
      path: file,
      old: 'zzzzzzzzzz completely unrelated text qqqqqqqqqq',
      new: 'replacement',
    });
    expect(farMiss.isError).toBe(true);
    expect(farMiss.structuredContent).toEqual({ code: 'EDIT_TARGET_NOT_FOUND' });
    expect(farMiss.content[0].text.startsWith('EDIT_TARGET_NOT_FOUND: Target text (old) not found')).toBe(true);
    expect(farMiss.content[0].text).toContain('File has 7 lines.');
    expect(farMiss.content[0].text).not.toContain('Closest match around lines');
    expect(farMiss.content[0].text).toContain('Hint:');

    const multiMiss = await executeBuiltinTool('edit', {
      path: file,
      edits: [
        { old: 'return sum;', new: 'return 0;' },
        { old: 'completely absent token xyz', new: 'y' },
      ],
    });
    expect(multiMiss.isError).toBe(true);
    expect(multiMiss.structuredContent).toEqual({ code: 'EDIT_TARGET_NOT_FOUND' });
    expect(multiMiss.content[0].text.startsWith('EDIT_TARGET_NOT_FOUND: Target text (old) not found for hunk 1')).toBe(
      true,
    );
    expect(multiMiss.content[0].text).toContain('Hint:');
  });

  it('reports EDIT_AMBIGUOUS_TARGET with line numbers capped at 10 entries and recovery hint', async () => {
    const file = join(workDir, 'ambiguous.txt');
    writeFileSync(file, Array.from({ length: 13 }, (_, i) => `dup-target // occurrence ${i + 1}`).join('\n') + '\n');

    const res = await executeBuiltinTool('edit', {
      path: file,
      old: 'dup-target',
      new: 'unique',
    });
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toEqual({ code: 'EDIT_AMBIGUOUS_TARGET' });
    expect(res.content[0].text.startsWith('EDIT_AMBIGUOUS_TARGET: Target text (old) matched 13 times')).toBe(true);
    expect(res.content[0].text).toContain('... and 3 more');
    expect(res.content[0].text).toContain('Hint:');
    // First 10 line entries listed; 11-13 summarized.
    for (let i = 1; i <= 10; i++) {
      expect(res.content[0].text).toContain(`${i}:`);
    }

    const multiAmb = await executeBuiltinTool('edit', {
      path: file,
      edits: [{ old: 'dup-target', new: 'unique' }],
    });
    expect(multiAmb.structuredContent).toEqual({ code: 'EDIT_AMBIGUOUS_TARGET' });
    expect(
      multiAmb.content[0].text.startsWith('EDIT_AMBIGUOUS_TARGET: Target text (old) for hunk 0 matched 13 times'),
    ).toBe(true);
    expect(multiAmb.content[0].text).toContain('Hint:');
  });

  it('reports multi-hunk replace overlap with strict EDIT_OVERLAP code, hunk indices, and line ranges', async () => {
    const file = join(workDir, 'replace-overlap.txt');
    writeFileSync(file, 'line1\nline2\nline3\nline4\n');

    const res = await executeBuiltinTool('edit', {
      path: file,
      edits: [
        { old: 'line1\nline2', new: 'A' },
        { old: 'line2\nline3', new: 'B' },
      ],
    });
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toEqual({ code: 'EDIT_OVERLAP' });
    expect(res.content[0].text).toContain('EDIT_OVERLAP');
    expect(res.content[0].text).toMatch(/0.*1/);
    expect(res.content[0].text).toMatch(/lines?\s*1/i);
    expect(res.content[0].text).toMatch(/lines?\s*2/i);
  });
});

describe('D. 4-tier matching cascade in replace mode', () => {
  it('Tier 2: matches CRLF↔LF bidirectionally and ignores trailing whitespace while preserving local EOL', async () => {
    // CRLF old on LF file.
    const lfFile = join(workDir, 'lf.txt');
    writeFileSync(lfFile, 'alpha  \nbeta\t\ngamma\n');
    const crlfOnLf = await executeBuiltinTool('edit', {
      path: lfFile,
      old: 'alpha\r\nbeta',
      new: 'ALPHA\r\nBETA',
    });
    expect(crlfOnLf.isError).toBeFalsy();
    expect(crlfOnLf.content[0].text).toContain(', matched via line-ending/whitespace');
    expect(readFileSync(lfFile, 'utf8')).toBe('ALPHA\nBETA\ngamma\n');

    // LF old on CRLF file (without trailing newline).
    const crlfFile = join(workDir, 'crlf.txt');
    writeFileSync(crlfFile, 'alpha\r\nbeta \t\r\ngamma');
    const lfOnCrlf = await executeBuiltinTool('edit', {
      path: crlfFile,
      old: 'alpha\nbeta',
      new: 'ALPHA\nBETA',
    });
    expect(lfOnCrlf.isError).toBeFalsy();
    expect(lfOnCrlf.content[0].text).toContain(', matched via line-ending/whitespace');
    expect(readFileSync(crlfFile, 'utf8')).toBe('ALPHA\r\nBETA\r\ngamma');

    // Multiple trailing-whitespace matches trigger EDIT_AMBIGUOUS_TARGET unless replace_all: true.
    const dupWs = join(workDir, 'dup-ws.txt');
    writeFileSync(dupWs, 'target \nmid\ntarget\t\n');
    const amb = await executeBuiltinTool('edit', {
      path: dupWs,
      old: 'target  ',
      new: 'DONE',
    });
    expect(amb.isError).toBe(true);
    expect(amb.structuredContent).toEqual({ code: 'EDIT_AMBIGUOUS_TARGET' });
    expect(amb.content[0].text).toContain('matched 2 times');

    const all = await executeBuiltinTool('edit', {
      path: dupWs,
      old: 'target  ',
      new: 'DONE',
      replace_all: true,
    });
    expect(all.isError).toBeFalsy();
    expect(readFileSync(dupWs, 'utf8')).toBe('DONE\nmid\nDONE\n');
  });

  it('Tier 3: matches indentation-shifted code (tabs↔spaces, 2sp↔4sp), preserves relative indent and blank lines', async () => {
    const file = join(workDir, 'indent.ts');
    writeFileSync(
      file,
      [
        'class Service {',
        '    run() {',
        '        if (ready) {',
        '',
        '            return 1;',
        '        }',
        '    }',
        '}',
      ].join('\n') + '\n',
    );

    // Search uses tabs / shallower indent (2sp relative step).
    const res = await executeBuiltinTool('edit', {
      path: file,
      old: '\tif (ready) {\n\n\t  return 1;\n\t}',
      new: '\tif (ready) {\n\n\t  return 2;\n\t}',
    });
    expect(res.isError).toBeFalsy();
    expect(res.content[0].text).toContain(', matched via indentation-preserving');
    const updated = readFileSync(file, 'utf8');
    expect(updated).toContain('        if (ready) {\n\n');
    expect(updated).toContain('            return 2;\n        }');

    // Does NOT run when replace_all: true.
    const noAll = await executeBuiltinTool('edit', {
      path: file,
      old: 'if (ready) {\n\n  return 2;\n}',
      new: 'if (ready) {\n  return 3;\n}',
      replace_all: true,
    });
    expect(noAll.isError).toBe(true);
    expect(noAll.structuredContent).toEqual({ code: 'EDIT_TARGET_NOT_FOUND' });

    // Ambiguous trimmed matches reject with EDIT_AMBIGUOUS_TARGET + line numbers.
    const ambIndent = join(workDir, 'amb-indent.ts');
    writeFileSync(ambIndent, '  return 1;\n    return 1;\n');
    const amb = await executeBuiltinTool('edit', {
      path: ambIndent,
      old: 'return 1;',
      new: 'return 2;',
    });
    expect(amb.isError).toBe(true);
    expect(amb.structuredContent).toEqual({ code: 'EDIT_AMBIGUOUS_TARGET' });
    expect(amb.content[0].text).toContain('1:');
    expect(amb.content[0].text).toContain('2:');
  });

  it('Tier 4: succeeds on 3+ line >=30-char blocks with small drift (>=0.85), refuses short blocks, ties, and replace_all', async () => {
    const file = join(workDir, 'fuzzy.ts');
    const original =
      [
        'export function calculateDiscount(price: number) {',
        '    if (price > 100) {',
        '        return price * 0.9;',
        '    }',
        '    return price;',
        '}',
        'const retryLimit = 3;',
      ].join('\r\n') + '\r\n';
    writeFileSync(file, original);

    // 4-line block >= 30 trimmed chars with tiny typo/punctuation drift.
    const fuzzyOk = await executeBuiltinTool('edit', {
      path: file,
      old: ['  if (price > 100) {', '    return price * 0.9', '  }', '  return price;'].join('\n'),
      new: ['  if (price > 100) {', '    return price * 0.85;', '  }', '  return price;'].join('\n'),
    });
    expect(fuzzyOk.isError).toBeFalsy();
    expect(fuzzyOk.content[0].text).toMatch(/, matched via fuzzy \d+%/);
    const updated = readFileSync(file, 'utf8');
    expect(updated).toContain('    if (price > 100) {\r\n');
    expect(updated).toContain('return price * 0.85;\r\n');

    // NEVER runs when replace_all: true.
    const fuzzyAll = await executeBuiltinTool('edit', {
      path: file,
      old: ['  if (price > 100) {', '    return price * 0.85', '  }', '  return price;'].join('\n'),
      new: 'return 0;',
      replace_all: true,
    });
    expect(fuzzyAll.isError).toBe(true);
    expect(fuzzyAll.structuredContent).toEqual({ code: 'EDIT_TARGET_NOT_FOUND' });

    // REFUSES 1-2 line blocks (even very high similarity).
    const shortBlock = await executeBuiltinTool('edit', {
      path: file,
      old: 'const retryLimit = 4;',
      new: 'const retryLimit = 10;',
    });
    expect(shortBlock.isError).toBe(true);
    expect(shortBlock.structuredContent).toEqual({ code: 'EDIT_TARGET_NOT_FOUND' });
    expect(shortBlock.content[0].text).toMatch(/Closest match around lines 7-7/);

    // REFUSES ambiguous close ties with EDIT_AMBIGUOUS_TARGET.
    const tieFile = join(workDir, 'fuzzy-tie.ts');
    writeFileSync(
      tieFile,
      [
        'function processOrderAlpha(orderId: string) {',
        '  const normalized = orderId.trim();',
        '  return saveOrderRecord(normalized, "v1");',
        '}',
        '',
        'function processOrderBeta(orderId: string) {',
        '  const normalized = orderId.trim();',
        '  return saveOrderRecord(normalized, "v2");',
        '}',
      ].join('\n') + '\n',
    );
    const tie = await executeBuiltinTool('edit', {
      path: tieFile,
      old: [
        'function processOrderGamma(orderId: string) {',
        '  const normalized = orderId.trim();',
        '  return saveOrderRecord(normalized, "v3");',
        '}',
      ].join('\n'),
      new: 'function removed() {}',
    });
    expect(tie.isError).toBe(true);
    expect(tie.structuredContent).toEqual({ code: 'EDIT_AMBIGUOUS_TARGET' });
  });
});
