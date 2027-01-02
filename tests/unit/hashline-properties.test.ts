import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DaemonStore, computeExecutionKeys } from '../../scripts/proxy/daemon/store.mjs';
import { executeBuiltinTool } from '../../scripts/proxy/builtin-tools.mjs';
import { buildStaleSnapshotPreview, applyHashline } from '../../scripts/proxy/hashline.mjs';

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: () => number, min: number, max: number): number {
  return min + Math.floor(rng() * (max - min + 1));
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[randInt(rng, 0, items.length - 1)]!;
}

function shuffle<T>(rng: () => number, items: readonly T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = randInt(rng, 0, i);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

interface HashlineToolResult {
  content: Array<{ type: string; text: string }>;
  isError?: boolean;
  structuredContent?: { code?: string; expectedSnapshot?: string; currentSnapshot?: string };
}

function extractSnapshot(readResult: HashlineToolResult): string {
  expect(readResult.isError).toBeFalsy();
  const match = readResult.content[0]?.text.match(/#([A-F0-9]{12}) /);
  expect(match?.[1]).toMatch(/^[A-F0-9]{12}$/);
  return match![1]!;
}

async function readHashline(path: string, start?: number, end?: number): Promise<HashlineToolResult> {
  const args: Record<string, unknown> = { path, hashline: true };
  if (start !== undefined) args.start = start;
  if (end !== undefined) args.end = end;
  return (await executeBuiltinTool('read', args)) as HashlineToolResult;
}

async function editHashline(path: string, snapshot: string, patch: string): Promise<HashlineToolResult> {
  return (await executeBuiltinTool('edit', { path, mode: 'hashline', snapshot, patch })) as HashlineToolResult;
}

interface PatchOpSpec {
  start: number;
  end: number;
  patch: string;
  payload: string[];
}

function referenceOracle(original: string, ops: readonly PatchOpSpec[]): string {
  const bom = original.startsWith('\uFEFF') ? '\uFEFF' : '';
  const body = original.slice(bom.length);
  const terminated = body.endsWith('\n');
  const defaultEol = body.endsWith('\r') ? '\r\n' : (body.match(/\r?\n/)?.[0] ?? '\n');
  const normalized = body && !terminated ? body + defaultEol : body;

  const lines: Array<{ text: string; eol: string }> = [];
  let cursor = 0;
  while (cursor < normalized.length) {
    const nl = normalized.indexOf('\n', cursor);
    const hasCr = nl > cursor && normalized[nl - 1] === '\r';
    const eol = hasCr ? '\r\n' : '\n';
    const textEnd = hasCr ? nl - 1 : nl;
    lines.push({ text: normalized.slice(cursor, textEnd), eol });
    cursor = nl + 1;
  }

  const count = lines.length;
  const sortedDesc = [...ops].sort((a, b) => b.start - a.start || b.end - a.end);
  for (const op of sortedDesc) {
    const eolIndex = Math.min(op.start, count - 1);
    const localEol = eolIndex >= 0 ? lines[eolIndex]!.eol : defaultEol;
    const inserted = op.payload.map(text => ({ text, eol: localEol }));
    lines.splice(op.start, op.end - op.start, ...inserted);
  }

  let rebuilt = lines.map(line => line.text + line.eol).join('');
  if (!terminated) rebuilt = rebuilt.replace(/\r?\n$/, '');
  return bom + rebuilt;
}

function createMemoryStorage(initial: Record<string, unknown> = {}) {
  const data: Record<string, unknown> = { ...initial };
  return {
    data,
    get: vi.fn(async (key?: string | string[] | null) => {
      if (!key) return { ...data };
      if (typeof key === 'string') return { [key]: data[key] };
      const out: Record<string, unknown> = {};
      for (const k of key) out[k] = data[k];
      return out;
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      Object.assign(data, items);
    }),
    remove: vi.fn(async (key: string | string[]) => {
      for (const k of Array.isArray(key) ? key : [key]) delete data[k];
    }),
  };
}

let tempDir = '';

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'dw-hashline-prop-'));
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

it('merges overlapping stale preview windows in file order, skips gaps and caps the visible lines', () => {
  const source = Array.from({ length: 30 }, (_, i) => `row ${i + 1}`).join('\n');
  const preview = buildStaleSnapshotPreview(source, 'PUT >15:\nCUT 7.=7\nPUT <1:\nCUT 7.=7');
  const expected = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 12, 13, 14, 15, 16].map(i => `${i}: row ${i}`);
  expect(preview.split('\n').slice(1)).toEqual([...expected, '... (preview truncated)']);
});

describe('Hashline property invariants (real FS)', () => {
  it('1. stale snapshot: 36 files × random 1-byte external mutations are rejected with 0 bytes changed', async () => {
    const rng = createMulberry32(0x1001);
    const mutations = ['prefix', 'middle', 'suffix', 'trailing-space', 'eol-swap'] as const;

    for (let i = 0; i < 36; i++) {
      const file = join(tempDir, `stale-${i}.txt`);
      const eol = i % 2 === 0 ? '\n' : '\r\n';
      const lineCount = randInt(rng, 4, 15);
      const lines = Array.from({ length: lineCount }, (_, idx) => `item-${i}-line-${idx + 1}`);
      const original = lines.join(eol) + (rng() < 0.7 ? eol : '');
      writeFileSync(file, original);

      const snapshot = extractSnapshot(await readHashline(file));
      const mutation = mutations[i % mutations.length]!;
      let mutated = original;
      if (mutation === 'prefix') mutated = 'X' + original;
      else if (mutation === 'middle') {
        const pos = randInt(rng, 1, Math.max(1, original.length - 2));
        const ch = original[pos] === 'a' ? 'b' : 'a';
        mutated = original.slice(0, pos) + ch + original.slice(pos + 1);
      } else if (mutation === 'suffix') mutated = original + 'Z';
      else if (mutation === 'trailing-space') mutated = original.replace(eol, ` ${eol}`);
      else mutated = eol === '\n' ? original.replace('\n', '\r\n') : original.replace('\r\n', '\n');
      if (mutated === original) mutated = original + '!';

      writeFileSync(file, mutated);
      const expectedBytes = readFileSync(file);

      const targetLine = randInt(rng, 1, lineCount);
      const res = await editHashline(file, snapshot, `PUT ${targetLine}.=${targetLine}:\n+updated-${i}`);
      expect(res.isError).toBe(true);
      expect(['EDIT_STALE_SNAPSHOT', 'EDIT_FILE_CHANGED']).toContain(res.structuredContent?.code);
      expect(Buffer.compare(readFileSync(file), expectedBytes)).toBe(0);
    }
  });

  it('2. invalid operation: 36 valid multi-op patches with 1 injected invalid op reject atomically', async () => {
    const rng = createMulberry32(0x1002);
    const invalidKinds = ['malformed-header', 'missing-plus', 'out-of-bounds', 'unseen-line'] as const;

    for (let i = 0; i < 36; i++) {
      const file = join(tempDir, `invalid-${i}.txt`);
      const lineCount = randInt(rng, 8, 16);
      const original = Array.from({ length: lineCount }, (_, idx) => `row-${idx + 1}`).join('\n') + '\n';
      writeFileSync(file, original);
      const expectedBytes = readFileSync(file);

      const seenEnd = lineCount - 2;
      const snapshot = extractSnapshot(await readHashline(file, 1, seenEnd));

      const validOps = ['PUT 1.=1:\n+first-new', 'PUT >2:\n+inserted', `CUT ${seenEnd}.=${seenEnd}`];
      const kind = invalidKinds[i % invalidKinds.length]!;
      let badOp: string;
      let expectedCode: string;
      if (kind === 'malformed-header') {
        badOp = 'REPLACE 3.=3:\n+oops';
        expectedCode = 'EDIT_INVALID_PATCH';
      } else if (kind === 'missing-plus') {
        badOp = 'PUT 3.=3:\nmissing-plus-prefix';
        expectedCode = 'EDIT_INVALID_PATCH';
      } else if (kind === 'out-of-bounds') {
        badOp = `CUT ${lineCount + 1}.=${lineCount + 1}`;
        expectedCode = 'EDIT_INVALID_RANGE';
      } else {
        badOp = `PUT ${lineCount}.=${lineCount}:\n+unseen`;
        expectedCode = 'EDIT_UNSEEN_RANGE';
      }

      const insertAt = randInt(rng, 0, validOps.length);
      validOps.splice(insertAt, 0, badOp);

      const res = await editHashline(file, snapshot, validOps.join('\n'));
      expect(res.isError).toBe(true);
      expect(res.structuredContent?.code).toBe(expectedCode);
      expect(Buffer.compare(readFileSync(file), expectedBytes)).toBe(0);
    }
  });

  it('3. overlapping ranges: 42 generated pairs across all conflict shapes reject with EDIT_OVERLAP', async () => {
    const rng = createMulberry32(0x1003);
    const shapes = [
      'partial',
      'containment',
      'identical',
      'adjacent-boundary-insert',
      'duplicate-put-before',
      'duplicate-put-after',
      'insert-inside-range',
    ] as const;

    for (let i = 0; i < 42; i++) {
      const file = join(tempDir, `overlap-${i}.txt`);
      const lineCount = randInt(rng, 8, 18);
      const original = Array.from({ length: lineCount }, (_, idx) => `L${idx + 1}`).join('\n') + '\n';
      writeFileSync(file, original);
      const expectedBytes = readFileSync(file);
      const snapshot = extractSnapshot(await readHashline(file));

      const shape = shapes[i % shapes.length]!;
      const k = randInt(rng, 2, lineCount - 4);
      let ops: [string, string];
      if (shape === 'partial') {
        ops = [`CUT ${k}.=${k + 2}`, `PUT ${k + 1}.=${k + 3}:\n+overlap`];
      } else if (shape === 'containment') {
        ops = [`CUT ${k}.=${k + 3}`, `PUT ${k + 1}.=${k + 2}:\n+inner`];
      } else if (shape === 'identical') {
        ops = [`CUT ${k}.=${k + 1}`, `PUT ${k}.=${k + 1}:\n+same`];
      } else if (shape === 'adjacent-boundary-insert') {
        ops = [`PUT >${k}:\n+a`, `PUT <${k + 1}:\n+b`];
      } else if (shape === 'duplicate-put-before') {
        ops = [`PUT <${k}:\n+a`, `PUT <${k}:\n+b`];
      } else if (shape === 'duplicate-put-after') {
        ops = [`PUT >${k}:\n+a`, `PUT >${k}:\n+b`];
      } else {
        ops = [`CUT ${k}.=${k + 2}`, `PUT >${k}:\n+inside`];
      }

      const patch = (i % 2 === 0 ? ops : [ops[1], ops[0]]).join('\n');
      const res = await editHashline(file, snapshot, patch);
      expect(res.isError).toBe(true);
      expect(res.structuredContent?.code).toBe('EDIT_OVERLAP');
      expect(Buffer.compare(readFileSync(file), expectedBytes)).toBe(0);
    }
  });

  it('4. independent operations: 40 files × 2–6 disjoint ops produce identical bytes across 4 permutations', async () => {
    const rng = createMulberry32(0x1004);

    for (let i = 0; i < 40; i++) {
      const lineCount = randInt(rng, 18, 36);
      const eol = i % 3 === 0 ? '\r\n' : '\n';
      const suffix = rng() < 0.7 ? eol : '';
      const original = Array.from({ length: lineCount }, (_, idx) => `base-${idx + 1}`).join(eol) + suffix;

      const targetOps = randInt(rng, 2, 6);
      const ops: PatchOpSpec[] = [];
      let cursor = 1;
      for (let slot = 0; slot < targetOps && cursor <= lineCount - 2; slot++) {
        const remainingSlots = targetOps - slot - 1;
        const maxStart = lineCount - remainingSlots * 3 - 1;
        if (maxStart < cursor) break;
        const line = randInt(rng, cursor, maxStart);
        const kind = randInt(rng, 0, 4);
        if (kind === 0) {
          const endLine = Math.min(line + randInt(rng, 0, 1), maxStart);
          const payload = Array.from({ length: randInt(rng, 1, 2) }, (_, p) => `put-${i}-${slot}-${p}`);
          ops.push({
            start: line - 1,
            end: endLine,
            patch: `PUT ${line}.=${endLine}:\n${payload.map(x => '+' + x).join('\n')}`,
            payload,
          });
          cursor = endLine + 2;
        } else if (kind === 1) {
          const payload = [`before-${i}-${slot}`];
          ops.push({ start: line - 1, end: line - 1, patch: `PUT <${line}:\n+${payload[0]}`, payload });
          cursor = line + 2;
        } else if (kind === 2) {
          const payload = [`after-${i}-${slot}`];
          ops.push({ start: line, end: line, patch: `PUT >${line}:\n+${payload[0]}`, payload });
          cursor = line + 2;
        } else if (kind === 3 && slot === targetOps - 1 && line < lineCount) {
          const payload = [`tail-${i}`];
          ops.push({ start: lineCount, end: lineCount, patch: `PUT >$:\n+${payload[0]}`, payload });
          cursor = lineCount + 1;
        } else {
          const endLine = Math.min(line + randInt(rng, 0, 1), maxStart);
          ops.push({ start: line - 1, end: endLine, patch: `CUT ${line}.=${endLine}`, payload: [] });
          cursor = endLine + 2;
        }
      }
      if (ops.length < 2) {
        ops.push({ start: lineCount, end: lineCount, patch: `PUT >$:\n+tail-${i}`, payload: [`tail-${i}`] });
      }

      const expected = referenceOracle(original, ops);
      const permutations = [
        [...ops].sort((a, b) => a.start - b.start || a.end - b.end),
        [...ops].sort((a, b) => b.start - a.start || b.end - a.end),
        shuffle(rng, ops),
        shuffle(rng, ops),
      ];

      const expectedBuf = Buffer.from(expected, 'utf8');
      for (const [pIdx, perm] of permutations.entries()) {
        const file = join(tempDir, `indep-${i}-${pIdx}.txt`);
        writeFileSync(file, original);
        const snapshot = extractSnapshot(await readHashline(file));
        const patch = perm.map(op => op.patch).join('\n');
        const res = await editHashline(file, snapshot, patch);
        expect(res.isError).toBeFalsy();
        expect(Buffer.compare(readFileSync(file), expectedBuf)).toBe(0);
      }
    }
  });

  it('5. snapshot binding: 24 identical-content file pairs reject cross-file snapshots', async () => {
    const rng = createMulberry32(0x1005);

    for (let i = 0; i < 24; i++) {
      const fileA = join(tempDir, `bind-${i}-a.txt`);
      const fileB = join(tempDir, `bind-${i}-b.txt`);
      const content = Array.from({ length: randInt(rng, 2, 10) }, (_, idx) => `same-${i}-${idx}`).join('\n') + '\n';
      writeFileSync(fileA, content);
      writeFileSync(fileB, content);

      const snapshotA = extractSnapshot(await readHashline(fileA));
      const beforeB = readFileSync(fileB);
      const res = await editHashline(fileB, snapshotA, 'PUT 1.=1:\n+hijack');
      expect(res.isError).toBe(true);
      expect(res.structuredContent?.code).toBe('EDIT_UNKNOWN_SNAPSHOT');
      expect(Buffer.compare(readFileSync(fileB), beforeB)).toBe(0);
    }
  });

  it('6. partial reads: 32 files reject unseen gaps/outside ranges and allow merged seen intervals', async () => {
    const rng = createMulberry32(0x1006);

    for (let i = 0; i < 32; i++) {
      const file = join(tempDir, `partial-${i}.txt`);
      const lineCount = randInt(rng, 16, 26);
      const lines = Array.from({ length: lineCount }, (_, idx) => `p-${idx + 1}`);
      writeFileSync(file, lines.join('\n') + '\n');
      const expectedBytes = readFileSync(file);

      const a1 = randInt(rng, 2, 4);
      const b1 = a1 + randInt(rng, 2, 3);
      const gapSize = randInt(rng, 2, 3);
      const a2 = b1 + gapSize + 1;
      const b2 = Math.min(lineCount - 1, a2 + randInt(rng, 2, 3));
      const gapLine = b1 + 1;

      const tag1 = extractSnapshot(await readHashline(file, a1, b1));
      const tag2 = extractSnapshot(await readHashline(file, a2, b2));
      expect(tag2).toBe(tag1);

      // Gap and outside-window ops must fail with EDIT_UNSEEN_RANGE.
      for (const patch of [
        `CUT ${gapLine}.=${gapLine}`,
        `PUT ${b1}.=${a2}:\n+span`,
        `PUT 1.=1:\n+before`,
        `CUT ${lineCount}.=${lineCount}`,
      ]) {
        const failRes = await editHashline(file, tag1, patch);
        expect(failRes.isError).toBe(true);
        expect(failRes.structuredContent?.code).toBe('EDIT_UNSEEN_RANGE');
        expect(Buffer.compare(readFileSync(file), expectedBytes)).toBe(0);
      }

      // Bridge the gap so intervals merge into [a1, b2]; editing across the bridge must now succeed.
      const tagMerged = extractSnapshot(await readHashline(file, b1 + 1, a2 - 1));
      expect(tagMerged).toBe(tag1);
      const okRes = await editHashline(file, tagMerged, `PUT ${gapLine}.=${gapLine}:\n+bridged`);
      expect(okRes.isError).toBeFalsy();
      const updated = readFileSync(file, 'utf8').trimEnd().split('\n');
      expect(updated[gapLine - 1]).toBe('bridged');
    }
  });

  it('7. duplicate lines: 25 files mutate only the targeted line k among identical copies', async () => {
    const rng = createMulberry32(0x1007);

    for (let i = 0; i < 25; i++) {
      const file = join(tempDir, `dup-${i}.txt`);
      const lineCount = randInt(rng, 5, 16);
      const repeated = `const value = ${i};`;
      const lines = Array.from({ length: lineCount }, () => repeated);
      writeFileSync(file, lines.join('\n') + '\n');

      const k = randInt(rng, 1, lineCount);
      const snapshot = extractSnapshot(await readHashline(file));
      if (i % 2 === 0) {
        const res = await editHashline(file, snapshot, `PUT ${k}.=${k}:\n+const value = ${i}_edited;`);
        expect(res.isError).toBeFalsy();
        const after = readFileSync(file, 'utf8').slice(0, -1).split('\n');
        expect(after).toHaveLength(lineCount);
        for (let idx = 0; idx < lineCount; idx++) {
          expect(after[idx]).toBe(idx === k - 1 ? `const value = ${i}_edited;` : repeated);
        }
      } else {
        const res = await editHashline(file, snapshot, `CUT ${k}.=${k}`);
        expect(res.isError).toBeFalsy();
        const after = readFileSync(file, 'utf8').slice(0, -1).split('\n');
        expect(after).toHaveLength(lineCount - 1);
        expect(after.every(row => row === repeated)).toBe(true);
      }
    }
  });

  it('8. unicode: 25 files with CJK, emoji/ZWJ, combining marks, RTL, BOM, tabs, and trailing spaces round-trip byte-exact', async () => {
    const rng = createMulberry32(0x1008);
    const snippets = [
      '日本語テスト漢字',
      '👨‍👩‍👧‍👦 family',
      '🦀 rustacean',
      'cafe\u0301',
      'café',
      'مرحبا بالعالم',
      '\tindented\tcolumn  ',
      'trailing spaces   ',
    ];

    for (let i = 0; i < 25; i++) {
      const file = join(tempDir, `unicode-${i}.txt`);
      const bom = i % 2 === 0 ? '\uFEFF' : '';
      const eol = i % 3 === 0 ? '\r\n' : '\n';
      const rows = Array.from({ length: randInt(rng, 4, 9) }, () => pick(rng, snippets));
      const original = bom + rows.join(eol) + eol;
      writeFileSync(file, original, 'utf8');

      const read1 = await readHashline(file);
      const snap1 = extractSnapshot(read1);
      for (const [idx, row] of rows.entries()) {
        expect(read1.content[0]!.text).toContain(`${idx + 1}: ${idx === 0 ? bom + row : row}`);
      }

      const targetLine = randInt(rng, 1, rows.length);
      const replacement = `${pick(rng, snippets)} · ${pick(rng, snippets)}`;
      const editRes = await editHashline(file, snap1, `PUT ${targetLine}.=${targetLine}:\n+${replacement}`);
      expect(editRes.isError).toBeFalsy();

      const expectedRows = [...rows];
      expectedRows[targetLine - 1] = replacement;
      const expected = bom + expectedRows.join(eol) + eol;
      expect(Buffer.compare(readFileSync(file), Buffer.from(expected, 'utf8'))).toBe(0);

      const read2 = await readHashline(file);
      extractSnapshot(read2);
      expect(read2.content[0]!.text).toContain(`${targetLine}: ${targetLine === 1 ? bom + replacement : replacement}`);
    }
  });

  it('9. CRLF: 27 LF-only, CRLF-only, and mixed-EOL files preserve existing line-ending behavior', async () => {
    const rng = createMulberry32(0x1009);

    for (let i = 0; i < 27; i++) {
      const mode = i % 3; // 0: LF, 1: CRLF, 2: mixed
      const file = join(tempDir, `eol-${i}.txt`);
      const lineCount = randInt(rng, 5, 10);
      const eols = Array.from({ length: lineCount }, (_, idx) => {
        if (mode === 0) return '\n';
        if (mode === 1) return '\r\n';
        return idx % 2 === 0 ? '\r\n' : '\n';
      });
      const rows = Array.from({ length: lineCount }, (_, idx) => `eol-${idx + 1}`);
      const original = rows.map((row, idx) => row + eols[idx]).join('');
      writeFileSync(file, original);

      const k = randInt(rng, 2, lineCount - 1);
      const ops: PatchOpSpec[] = [
        { start: k - 1, end: k, patch: `PUT ${k}.=${k}:\n+repl-${i}`, payload: [`repl-${i}`] },
      ];
      const expected = referenceOracle(original, ops);
      const snapshot = extractSnapshot(await readHashline(file));
      const res = await editHashline(file, snapshot, ops[0]!.patch);
      expect(res.isError).toBeFalsy();
      expect(Buffer.compare(readFileSync(file), Buffer.from(expected, 'utf8'))).toBe(0);
      if (mode === 0) expect(readFileSync(file, 'utf8')).not.toContain('\r');
      if (mode === 1) expect(readFileSync(file, 'utf8').replace(/\r\n/g, '')).not.toContain('\n');
    }
  });

  it('10. final newline: 30 files preserve final-newline presence unless entire file is deleted', async () => {
    const rng = createMulberry32(0x100a);
    const shapes = [
      '',
      'solo',
      'solo\n',
      'solo\r\n',
      'a\nb\nc',
      'a\nb\nc\n',
      'a\r\nb\r\nc',
      'a\r\nb\r\nc\r\n',
    ] as const;

    for (let i = 0; i < 30; i++) {
      const original = shapes[i % shapes.length]!;
      const file = join(tempDir, `final-nl-${i}.txt`);
      writeFileSync(file, original);

      const hadFinalLf = original.endsWith('\n');
      const hadFinalCrlf = original.endsWith('\r\n');
      const lines = original === '' ? 0 : original.replace(/\r?\n$/, '').split(/\r?\n/).length;

      let patch: string;
      let deletesAll = false;
      if (lines === 0) {
        patch = 'PUT >$:\n+first';
      } else {
        const choice = randInt(rng, 0, 3);
        if (choice === 0) patch = 'PUT <1:\n+head';
        else if (choice === 1) patch = 'PUT >$:\n+tail';
        else if (choice === 2) patch = 'PUT 1.=1:\n+replaced';
        else {
          patch = `CUT 1.=${lines}`;
          deletesAll = true;
        }
      }

      const snapshot = extractSnapshot(await readHashline(file));
      const res = await editHashline(file, snapshot, patch);
      expect(res.isError).toBeFalsy();
      const after = readFileSync(file, 'utf8');
      if (deletesAll) {
        expect(after).toBe('');
      } else {
        expect(after.endsWith('\n')).toBe(hadFinalLf);
        if (hadFinalCrlf) expect(after.endsWith('\r\n')).toBe(true);
      }
      // Also cross-check direct engine output matches filesystem.
      expect(applyHashline(original, patch, [[1, Math.max(1, lines)]]).content).toBe(after);
    }
  });

  it('11. binary / invalid UTF-8: 24 buffers (including offsets > 8 KiB) are rejected with 0 bytes modified', async () => {
    const rng = createMulberry32(0x100b);

    for (let i = 0; i < 24; i++) {
      const file = join(tempDir, `binary-${i}.dat`);
      const pastProbe = i % 2 === 0;
      const size = pastProbe ? 8192 + randInt(rng, 64, 1024) : randInt(rng, 64, 1024);
      const buf = Buffer.alloc(size, 0x61); // 'a'
      const offset = pastProbe ? randInt(rng, 8192, size - 4) : randInt(rng, 0, size - 4);
      if (i % 4 < 2) {
        buf[offset] = 0x00; // NUL byte
      } else {
        buf[offset] = 0xc3;
        buf[offset + 1] = 0x28; // invalid UTF-8 continuation
      }
      writeFileSync(file, buf);

      const readRes = await readHashline(file);
      expect(readRes.isError).toBe(true);
      expect(readRes.content[0]!.text).toMatch(/binary|invalid UTF-8/i);
      expect(Buffer.compare(readFileSync(file), buf)).toBe(0);

      // Even if a snapshot existed before corruption, edit must reject and preserve bytes.
      const cleanFile = join(tempDir, `binary-corrupt-${i}.txt`);
      writeFileSync(cleanFile, 'clean line\n');
      const snap = extractSnapshot(await readHashline(cleanFile));
      writeFileSync(cleanFile, buf);
      const editRes = await editHashline(cleanFile, snap, 'PUT 1.=1:\n+overwrite');
      expect(editRes.isError).toBe(true);
      expect(Buffer.compare(readFileSync(cleanFile), buf)).toBe(0);
    }
  });

  it('12. concurrent edits: 16 rounds of 4–6 competing canonical+symlink edits have exactly 1 winner and 0 temp leftovers', async () => {
    const rng = createMulberry32(0x100c);

    for (let round = 0; round < 16; round++) {
      const roundDir = join(tempDir, `race-${round}`);
      const canonical = join(roundDir, 'target.txt');
      const alias = join(roundDir, 'alias.txt');
      const { mkdirSync } = await import('node:fs');
      mkdirSync(roundDir);
      writeFileSync(canonical, 'line 1\nline 2\nline 3\n');
      symlinkSync(canonical, alias);

      const snap = extractSnapshot(await readHashline(canonical));
      const contenders = randInt(rng, 4, 6);
      const patches = Array.from({ length: contenders }, (_, idx) => `PUT 2.=2:\n+winner-${round}-${idx}`);
      const results = await Promise.all(
        patches.map((patch, idx) => editHashline(idx % 2 === 0 ? canonical : alias, snap, patch)),
      );

      const winners = results.map((res, idx) => ({ res, idx })).filter(({ res }) => !res.isError);
      const losers = results.filter(res => res.isError);

      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(contenders - 1);
      for (const loser of losers) {
        expect(loser.structuredContent?.code).toBe('EDIT_STALE_SNAPSHOT');
      }

      const winnerIdx = winners[0]!.idx;
      expect(readFileSync(canonical, 'utf8')).toBe(`line 1\nwinner-${round}-${winnerIdx}\nline 3\n`);
      expect(readdirSync(roundDir).filter(name => name.startsWith('.dw-tmp-'))).toEqual([]);
    }
  });

  it('13. execution replay: DaemonStore blocks duplicate Hashline dreamwalk.edit before and after reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dw-hl-replay-'));
    const dbPath = join(dir, 'state.db');
    try {
      const store = new DaemonStore(dbPath);
      const callInput = {
        scopeUrl: 'https://chatgpt.com/c/hashline-replay-1',
        providerKey: 'http://127.0.0.1:3006/mcp',
        toolName: 'dreamwalk.edit',
        callId: 'call-hashline-42',
        args: {
          path: '/tmp/demo.ts',
          mode: 'hashline',
          snapshot: 'ABCDEF012345',
          patch: 'PUT 2.=2:\n+updated',
        },
      };
      const keys = computeExecutionKeys(callInput);
      const claimed = store.claimExecution({ ...keys, mutating: true, mode: 'automatic' });
      expect(claimed.allowed).toBe(true);
      if (claimed.allowed) {
        store.markDispatched(claimed.record.recordId);
        store.markSettled(claimed.record.recordId, 'succeeded');
      }

      expect(store.checkDuplicate(keys, { mutating: true, mode: 'automatic' })).toBe('duplicate_completed');
      store.close();

      // Reopen fresh DaemonStore from SQLite file; replay remains blocked.
      const reloaded = new DaemonStore(dbPath);
      const replayedKeys = computeExecutionKeys({
        ...callInput,
        args: {
          patch: 'PUT 2.=2:\n+updated',
          snapshot: 'ABCDEF012345',
          mode: 'hashline',
          path: '/tmp/demo.ts',
        },
      });
      expect(replayedKeys.callKey).toBe(keys.callKey);
      expect(reloaded.checkDuplicate(replayedKeys, { mutating: true, mode: 'automatic' })).toBe('duplicate_completed');
      reloaded.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('McpClient.appendSchemaHint structured EDIT_* suppression', () => {
  const EDIT_CODES = [
    'EDIT_INVALID_RANGE',
    'EDIT_UNSEEN_RANGE',
    'EDIT_STALE_SNAPSHOT',
    'EDIT_OVERLAP',
    'EDIT_INVALID_PATCH',
    'EDIT_UNKNOWN_SNAPSHOT',
    'EDIT_FILE_CHANGED',
    'EDIT_WRITE_FAILED',
  ] as const;

  async function withMcpClient(
    run: (ctx: {
      callTool: (toolName: string, args: Record<string, unknown>) => Promise<unknown>;
      sendSpy: {
        mockResolvedValueOnce: (value: unknown) => unknown;
        mockRejectedValueOnce: (value: unknown) => unknown;
      };
      ToolResultErrorCtor: new (...args: never[]) => Error;
    }) => Promise<void>,
  ): Promise<void> {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals.window;
    const prevLocation = globals.location;
    const prevDocument = globals.document;
    const prevChrome = globals.chrome;
    const prevMutationObserver = globals.MutationObserver;
    const fakeLocation = { href: 'https://chatgpt.com/c/test-schema-hint', hostname: 'chatgpt.com' };
    globals.MutationObserver = class {
      observe() {}
      disconnect() {}
    };
    globals.chrome = {
      runtime: {
        id: 'test-ext',
        getManifest: () => ({ version: '0.7.3' }),
        onMessage: { addListener: () => {} },
        sendMessage: () => {},
      },
      storage: {
        local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
        onChanged: { addListener: () => {} },
      },
    };
    globals.location = fakeLocation;
    globals.window = {
      location: fakeLocation,
      setInterval,
      clearInterval,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    globals.document = {
      addEventListener: () => {},
      removeEventListener: () => {},
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    try {
      const mod = await import('../../pages/content/src/core/runtime-bridge');
      const { useAppState } = await import('../../pages/content/src/stores/appState');
      const { runtimeBridge } = await import('../../pages/content/src/core/runtime-bridge');
      const { ToolResultError } = await import('../../pages/content/src/types/mcp');
      const client = (
        mod as unknown as {
          runtimeBridge: {
            isInitialized: boolean;
            callTool: (n: string, a: Record<string, unknown>) => Promise<unknown>;
            cleanup?: () => void;
          };
        }
      ).runtimeBridge;
      client.isInitialized = true;

      useAppState.getState().setConnected(Date.now());
      useAppState.setState({
        isLoadingEnablement: true,
        availableTools: [
          {
            name: 'dreamwalk.edit',
            providerId: 'dreamwalk',
            input_schema: {
              type: 'object',
              properties: {
                path: { type: 'string' },
                mode: { type: 'string', enum: ['replace', 'write', 'append', 'hashline'] },
                snapshot: { type: 'string' },
                patch: { type: 'string' },
              },
              required: ['path'],
            },
          },
        ],
      } as never);
      const sendSpy = vi.spyOn(runtimeBridge, 'sendMessage');
      try {
        await run({
          callTool: (toolName, args) => client.callTool(toolName, args),
          sendSpy,
          ToolResultErrorCtor: ToolResultError as unknown as new (...args: never[]) => Error,
        });
      } finally {
        sendSpy.mockRestore();
        client.cleanup?.();
      }
    } finally {
      if (prevChrome === undefined) delete globals.chrome;
      else globals.chrome = prevChrome;
      if (prevWindow === undefined) delete globals.window;
      else globals.window = prevWindow;
      if (prevLocation === undefined) delete globals.location;
      else globals.location = prevLocation;
      if (prevDocument === undefined) delete globals.document;
      else globals.document = prevDocument;
      if (prevMutationObserver === undefined) delete globals.MutationObserver;
      else globals.MutationObserver = prevMutationObserver;
    }
  }

  it('suppresses Expected signature and Expected input_schema for structured EDIT_* error codes while keeping errorCode', async () => {
    await withMcpClient(async ({ callTool, sendSpy, ToolResultErrorCtor }) => {
      for (const code of EDIT_CODES) {
        sendSpy.mockResolvedValueOnce({
          isError: true,
          content: [
            {
              type: 'text',
              text: `${code}: Invalid line state or expected snapshot mismatch. No changes were written.`,
            },
          ],
          structuredContent: { code },
        });
        let caught: (Error & { errorCode?: string }) | undefined;
        try {
          await callTool('dreamwalk.edit', {
            path: '/tmp/a.ts',
            mode: 'hashline',
            snapshot: 'ABCDEF012345',
            patch: 'CUT 1.=1',
          });
        } catch (err) {
          caught = err as Error & { errorCode?: string };
        }
        expect(caught).toBeInstanceOf(ToolResultErrorCtor);
        expect(caught?.errorCode).toBe(code);
        expect(caught?.message).not.toContain('Expected input_schema');
        expect(caught?.message).not.toContain('Expected signature:');
      }
    });
  });

  it('appends compact Expected signature (not pretty JSON) for non-EDIT_* validation errors', async () => {
    await withMcpClient(async ({ callTool, sendSpy, ToolResultErrorCtor }) => {
      sendSpy.mockResolvedValueOnce({
        isError: true,
        content: [{ type: 'text', text: 'Invalid parameter: path must be a string' }],
      });
      let caught: Error | undefined;
      try {
        await callTool('dreamwalk.edit', { path: 123 });
      } catch (err) {
        caught = err as Error;
      }
      expect(caught).toBeInstanceOf(ToolResultErrorCtor);
      expect(caught?.message).toContain('Expected signature: dreamwalk.edit(');
      expect(caught?.message).toContain('(replace|write|append|hashline)');
      expect(caught?.message).not.toContain('Expected input_schema');
      expect(caught?.message).not.toContain('"properties": {');

      // Does not duplicate Expected signature: when already present in the result text.
      sendSpy.mockResolvedValueOnce({
        isError: true,
        content: [
          { type: 'text', text: 'Invalid parameter: path\n\nExpected signature: dreamwalk.edit(path: string*)' },
        ],
      });
      let dup: Error | undefined;
      try {
        await callTool('dreamwalk.edit', { path: 123 });
      } catch (err) {
        dup = err as Error;
      }
      expect(dup?.message.match(/Expected signature:/g)).toHaveLength(1);
    });
  });

  it('appends compact Expected signature (without duplication) on rejected callTool validation_error', async () => {
    await withMcpClient(async ({ callTool, sendSpy }) => {
      const rejected = Object.assign(new Error('Invalid parameter: path must be a string'), {
        code: 'validation_error',
      });
      sendSpy.mockRejectedValueOnce(rejected);
      let caught: Error | undefined;
      try {
        await callTool('dreamwalk.edit', { path: 123 });
      } catch (err) {
        caught = err as Error;
      }
      expect(caught?.message).toContain('Expected signature: dreamwalk.edit(');
      expect(caught?.message).toContain('(replace|write|append|hashline)');
      expect(caught?.message).not.toContain('Expected input_schema');
      expect(caught?.message).not.toContain('"properties": {');

      const alreadyHinted = Object.assign(
        new Error('Invalid parameter: path\n\nExpected signature: dreamwalk.edit(path: string*)'),
        { code: 'validation_error' },
      );
      sendSpy.mockRejectedValueOnce(alreadyHinted);
      let dup: Error | undefined;
      try {
        await callTool('dreamwalk.edit', { path: 123 });
      } catch (err) {
        dup = err as Error;
      }
      expect(dup?.message.match(/Expected signature:/g)).toHaveLength(1);
    });
  });
});
