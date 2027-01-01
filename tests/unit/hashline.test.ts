import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { executeBuiltinTool } from '../../scripts/proxy/builtin-tools.mjs';
import { applyHashline, snapshotDigest, SnapshotStore } from '../../scripts/proxy/hashline.mjs';

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof fsPromises>();
  return { ...fs, rename: vi.fn(fs.rename), writeFile: vi.fn(fs.writeFile) };
});

afterEach(() => {
  vi.mocked(fsPromises.rename).mockReset();
  vi.mocked(fsPromises.writeFile).mockReset();
});

it('refuses a direct-write fallback and preserves concurrent external changes during commit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hashline-commit-'));
  const path = join(dir, 'source');
  try {
    writeFileSync(path, 'original');
    const read = await executeBuiltinTool('read', { path, hashline: true });
    const snapshot = read.content[0].text.match(/#([A-F0-9]{12}) /)![1];
    const edit = () => executeBuiltinTool('edit', { mode: 'hashline', path, snapshot, patch: 'CUT 1.=1' });
    for (const code of ['EPERM', 'EXDEV']) {
      vi.mocked(fsPromises.rename).mockRejectedValueOnce(Object.assign(new Error(code), { code }));
      expect(await edit()).toMatchObject({ isError: true, structuredContent: { code: 'EDIT_WRITE_FAILED' } });
      expect(readFileSync(path, 'utf8')).toBe('original');
      expect(readdirSync(dir)).toEqual(['source']);
    }

    const fs = await vi.importActual<typeof fsPromises>('node:fs/promises');
    vi.mocked(fsPromises.writeFile).mockImplementationOnce(async file => {
      await fs.writeFile(file, 'partial');
      throw new Error('Simulated disk full');
    });
    expect(await edit()).toMatchObject({ isError: true, structuredContent: { code: 'EDIT_WRITE_FAILED' } });
    expect(readFileSync(path, 'utf8')).toBe('original');
    expect(readdirSync(dir)).toEqual(['source']);

    vi.mocked(fsPromises.writeFile).mockImplementationOnce(async (...args) => {
      await fs.writeFile(...args);
      writeFileSync(path, 'external');
    });
    const rejected = await edit();
    expect(rejected.structuredContent).toEqual({ code: 'EDIT_FILE_CHANGED' });
    expect(rejected.content[0].text).toContain('No changes were written.');
    expect(readFileSync(path, 'utf8')).toBe('external');
    expect(readdirSync(dir)).toEqual(['source']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each(['replace', 'redirect', 'delete'])('refuses a mid-commit file change (%s)', async action => {
  const dir = mkdtempSync(join(tmpdir(), 'hashline-change-'));
  const target = join(dir, 'source');
  const alias = join(dir, 'alias');
  const other = join(dir, 'other');
  const fs = await vi.importActual<typeof fsPromises>('node:fs/promises');
  try {
    writeFileSync(target, 'same bytes');
    writeFileSync(other, 'same bytes');
    await fs.symlink(target, alias);
    const read = await executeBuiltinTool('read', { path: alias, hashline: true });
    const snapshot = read.content[0].text.match(/#([A-F0-9]{12}) /)![1];
    vi.mocked(fsPromises.writeFile).mockImplementationOnce(async (...args) => {
      await fs.writeFile(...args);
      if (action === 'replace') await fs.rename(other, target);
      if (action === 'delete') await fs.unlink(target);
      if (action === 'redirect') {
        await fs.unlink(alias);
        await fs.symlink(other, alias);
      }
    });
    const result = await executeBuiltinTool('edit', { mode: 'hashline', path: alias, snapshot, patch: 'CUT 1.=1' });
    expect(result).toMatchObject({ isError: true, structuredContent: { code: 'EDIT_FILE_CHANGED' } });
    expect(readdirSync(dir).filter(name => name.startsWith('.dw-tmp-'))).toEqual([]);
    if (action === 'delete') expect(readdirSync(dir)).not.toContain('source');
    else expect(readFileSync(target, 'utf8')).toBe('same bytes');
    if (action !== 'replace') expect(readFileSync(other, 'utf8')).toBe('same bytes');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Hashline snapshots', () => {
  it('binds tags to the canonical path and exact UTF-8 bytes', () => {
    const tags = ['a', 'a ', 'a\n', 'a\r\n', '\uFEFFa', 'é', 'e\u0301'].map(text => snapshotDigest('/a', text));
    tags.push(snapshotDigest('/b', 'a'));
    for (const digest of tags) expect(digest).toMatch(/^[A-F0-9]{64}$/);
    expect(new Set(tags.map(digest => digest.slice(0, 12))).size).toBe(tags.length);
  });

  it('merges adjacent and overlapping reads without granting gaps or mixing colliding tags', () => {
    const store = new SnapshotStore();
    const digest = snapshotDigest('/a', 'text');
    const issue = (start: number, end: number) => store.issue('/a', digest, start, end);
    const tag = issue(9, 10);
    issue(2, 3);
    issue(5, 7);
    issue(4, 6);
    expect(() => store.issue('/a', tag + '0'.repeat(52), 8, 8)).toThrow(/ambiguous/i);
    expect(store.get(tag)).toEqual({
      path: '/a',
      digest,
      intervals: [
        [2, 7],
        [9, 10],
      ],
    });
    issue(8, 8);
    expect(store.get(tag)?.intervals).toEqual([[2, 10]]);
  });

  it('bounds both sparse intervals and retained snapshots', () => {
    const store = new SnapshotStore(1);
    const digest = snapshotDigest('/a', 'text');
    const tag = store.issue('/a', digest, 1, 1);
    for (let i = 3; i <= 301; i += 2) store.issue('/a', digest, i, i);
    const intervals = store.get(tag).intervals;
    expect(intervals).toHaveLength(128);
    expect(intervals).toContainEqual([301, 301]);
    for (const [start, end] of intervals) {
      expect(start % 2).toBe(1);
      expect(end).toBe(start);
    }
    store.issue('/b', snapshotDigest('/b', 'text'), 1, 1);
    expect(store.get(tag)).toBeUndefined();
  });
});

describe('Hashline patch engine', () => {
  it('uses original coordinates independent of operation order, line endings and final newline', () => {
    for (const eol of ['\n', '\r\n']) {
      for (const suffix of ['', eol]) {
        for (let n = 6; n <= 50; n++) {
          const rows = Array.from({ length: n }, (_, i) => (i < 3 ? 'duplicate' : String(i)));
          const input = rows.join(eol) + suffix;
          const commands = ['PUT 2.=2:\n+\t雪  \n+\n++literal', 'PUT <4:\n+before', 'PUT >4:\n+after', 'CUT 5.=6'];
          const expected = ['duplicate', '\t雪  ', '', '+literal', 'duplicate', 'before', '3', 'after'];
          expected.push(...rows.slice(6));
          for (const patch of [commands.join('\n'), commands.reverse().join('\r\n') + '\r\n']) {
            expect(applyHashline(input, patch, [[1, n]]).content).toBe(expected.join(eol) + suffix);
          }
        }
      }
    }
  });

  it.each([
    ['', 'PUT >$:\n+start', 'start'],
    ['a', 'PUT >$:\n+b', 'a\nb'],
    ['a\r\nb\r\n', 'PUT >$:\n+b', 'a\r\nb\r\nb\r\n'],
    ['a\nb', 'CUT 2.=2', 'a'],
    ['a\nb\n', 'CUT 1.=2', ''],
    ['a\r\nb\nc\r\n', 'PUT 2.=2:\n+new', 'a\r\nnew\nc\r\n'],
    ['\uFEFFa\r\nb', 'PUT <1:\n+first', '\uFEFFfirst\r\na\r\nb'],
    ['a\nb\r', 'PUT 1.=1:\n+new', 'new\nb\r'],
    ['a\n', 'PUT 1.=1:\n+', '\n'],
    ['a\nb\n', 'PUT 1.=2:\n+x\n+y\n+z', 'x\ny\nz\n'],
  ])('handles boundaries in %j with %j', (input, patch, result) => {
    expect(applyHashline(input, patch, [[1, 3]]).content).toBe(result);
  });
});
