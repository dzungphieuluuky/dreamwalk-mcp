import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BUILTIN_TOOLS, executeBuiltinTool } from '../../scripts/proxy/builtin-tools.mjs';
import { snapshots } from '../../scripts/proxy/hashline.mjs';
import { DreamwalkServerManager } from '../../scripts/proxy/server-manager.mjs';

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'dreamwalk-builtin-'));
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

describe('BUILTIN_TOOLS metadata', () => {
  it('defines read, edit, sh, and search with expected annotations', () => {
    expect(BUILTIN_TOOLS.map(t => t.name)).toEqual(['read', 'edit', 'sh', 'search']);
    const byName = Object.fromEntries(BUILTIN_TOOLS.map(t => [t.name, t]));
    expect(byName.read.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName.edit.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(byName.sh.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(byName.search.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  });
});

describe('builtin read tool', () => {
  it('reads full file with resolved path header and 1-indexed numbered lines', async () => {
    const file = join(workDir, 'hello.txt');
    writeFileSync(file, 'alpha\nbeta\ngamma\n');
    const res = await executeBuiltinTool('read', { path: file });
    expect(res.isError).toBeFalsy();
    const text = res.content[0].text;
    expect(text).toContain(`[${resolve(file)} · lines 1-`);
    expect(text).toContain('1: alpha');
    expect(text).toContain('2: beta');
    expect(text).toContain('3: gamma');
  });

  it('issues a path-bound tag and records only complete returned rows', async () => {
    const path = join(workDir, 'source');
    const alias = join(workDir, 'alias');
    writeFileSync(path, 'one\r\n☃\r\nthree\r\nfour\r\n');
    symlinkSync(path, alias);
    const read = (args: object) => executeBuiltinTool('read', { path, hashline: true, ...args });
    expect(await read({ hashline: false })).toEqual(await executeBuiltinTool('read', { path }));
    expect((await read({ hashline: 'true' })).isError).toBe(true);
    expect((await read({ start: 2, max_bytes: 5 })).isError).toBe(true);

    const text = (await read({ start: 2, max_bytes: 6 })).content[0].text;
    const tag = text.match(/#([A-F0-9]{12}) · lines 2-2 of 4\]\n2: ☃\n\[truncated/)![1];
    expect(snapshots.get(tag)?.intervals).toEqual([[2, 2]]);
    expect((await read({ path: alias, start: 4 })).content[0].text).toContain(`#${tag} · lines 4-4 of 4]\n4: four`);
    expect(snapshots.get(tag)?.intervals).toEqual([
      [2, 2],
      [4, 4],
    ]);

    writeFileSync(path, 'one \r\n☃\r\nthree\r\nfour\r\n');
    const changed = (await read({ start: 2, end: 2 })).content[0].text;
    expect(changed).toMatch(/#[A-F0-9]{12} · lines 2-2 of 4/);
    expect(changed).not.toContain(tag);
  });

  it('never grants unseen lines on empty or past-end reads', async () => {
    const path = join(workDir, 'empty');
    for (const body of ['', 'only line']) {
      writeFileSync(path, body);
      const result = await executeBuiltinTool('read', { path, hashline: true, start: 2 });
      const tag = result.content[0].text.match(/#([A-F0-9]{12}) /)![1];
      expect(snapshots.get(tag)?.intervals).toEqual([]);
    }
  });

  it('rejects oversized, binary and invalid UTF-8 snapshots even beyond the requested range', async () => {
    const path = join(workDir, 'unsafe');
    for (const size of [8193, 10 * 1024 * 1024 + 1]) {
      const bytes = Buffer.alloc(size, 65);
      bytes[1] = 10;
      for (const last of size === 8193 ? [0, 255] : [65]) {
        bytes[size - 1] = last;
        writeFileSync(path, bytes);
        const res = await executeBuiltinTool('read', { path, hashline: true, end: 1 });
        expect(res.isError).toBe(true);
        expect(res.content[0].text).toMatch(/too large|binary|UTF-8/i);
      }
    }
  });

  it('reads an inclusive 1-indexed start/end line range', async () => {
    const file = join(workDir, 'lines.txt');
    writeFileSync(file, ['one', 'two', 'three', 'four', 'five'].join('\n'));
    const res = await executeBuiltinTool('read', { path: file, start: 2, end: 4 });
    expect(res.isError).toBeFalsy();
    const text = res.content[0].text;
    expect(text).toContain(`[${resolve(file)} · lines 2-4 of 5]`);
    expect(text).not.toContain('1: one');
    expect(text).toContain('2: two');
    expect(text).toContain('3: three');
    expect(text).toContain('4: four');
    expect(text).not.toContain('5: five');
  });

  it('truncates cleanly with a continuation note when max_bytes is exceeded', async () => {
    const file = join(workDir, 'big.txt');
    writeFileSync(file, Array.from({ length: 100 }, (_, i) => `line-${i + 1}-${'x'.repeat(20)}`).join('\n'));
    const res = await executeBuiltinTool('read', { path: file, max_bytes: 200 });
    expect(res.isError).toBeFalsy();
    const text = res.content[0].text;
    expect(text).toMatch(/truncated/i);
    expect(text).toContain('1: line-1-');
    expect(text).not.toContain('100: line-100-');
  });

  it('defaults to 250 lines without end and continues cleanly from start', async () => {
    const exact250 = join(workDir, 'exact-250.txt');
    writeFileSync(exact250, Array.from({ length: 250 }, (_, i) => `row-${i + 1}`).join('\n') + '\n');
    const exactRes = await executeBuiltinTool('read', { path: exact250 });
    expect(exactRes.isError).toBeFalsy();
    const exactText = exactRes.content[0].text;
    expect(exactText).toContain(`[${resolve(exact250)} · lines 1-250 of 250]`);
    expect(exactText).toContain('250: row-250');
    expect(exactText).not.toContain('truncated');

    const file300 = join(workDir, 'lines-300.txt');
    writeFileSync(file300, Array.from({ length: 300 }, (_, i) => `row-${i + 1}`).join('\n') + '\n');
    const firstPage = await executeBuiltinTool('read', { path: file300 });
    expect(firstPage.isError).toBeFalsy();
    const firstText = firstPage.content[0].text;
    expect(firstText).toContain(`[${resolve(file300)} · lines 1-250 of 300]`);
    expect(firstText).toContain('250: row-250');
    expect(firstText).not.toContain('251: ');
    expect(firstText).toContain('[truncated at 250 lines — continue with start: 251]');

    const secondPage = await executeBuiltinTool('read', { path: file300, start: 251 });
    expect(secondPage.isError).toBeFalsy();
    const secondText = secondPage.content[0].text;
    expect(secondText).toContain(`[${resolve(file300)} · lines 251-300 of 300]`);
    expect(secondText).toContain('251: row-251');
    expect(secondText).toContain('300: row-300');
    expect(secondText).not.toContain('truncated');

    const file400 = join(workDir, 'lines-400.txt');
    writeFileSync(file400, Array.from({ length: 400 }, (_, i) => `row-${i + 1}`).join('\n') + '\n');
    const midPage = await executeBuiltinTool('read', { path: file400, start: 100 });
    expect(midPage.isError).toBeFalsy();
    const midText = midPage.content[0].text;
    expect(midText).toContain(`[${resolve(file400)} · lines 100-349 of 400]`);
    expect(midText).toContain('[truncated at 250 lines — continue with start: 350]');
  });

  it('allows explicit end to override the default 250-line window while preserving max_bytes priority', async () => {
    const file300 = join(workDir, 'explicit-300.txt');
    writeFileSync(file300, Array.from({ length: 300 }, (_, i) => `line-${i + 1}`).join('\n') + '\n');
    const explicit = await executeBuiltinTool('read', { path: file300, start: 1, end: 300 });
    expect(explicit.isError).toBeFalsy();
    const explicitText = explicit.content[0].text;
    expect(explicitText).toContain(`[${resolve(file300)} · lines 1-300 of 300]`);
    expect(explicitText).toContain('300: line-300');
    expect(explicitText).not.toContain('truncated');

    const byteCapped = await executeBuiltinTool('read', { path: file300, max_bytes: 200 });
    expect(byteCapped.isError).toBeFalsy();
    expect(byteCapped.content[0].text).toContain('[truncated at 200 bytes — continue with start:');
  });

  it('tracks only the default 250-line snapshot interval in hashline mode', async () => {
    const file300 = join(workDir, 'hashline-300.txt');
    writeFileSync(file300, Array.from({ length: 300 }, (_, i) => `item-${i + 1}`).join('\n') + '\n');
    const first = await executeBuiltinTool('read', { path: file300, hashline: true });
    expect(first.isError).toBeFalsy();
    const tag = first.content[0].text.match(/#([A-F0-9]{12}) · lines 1-250 of 300\]/)![1];
    expect(snapshots.get(tag)?.intervals).toEqual([[1, 250]]);

    const unseen = await executeBuiltinTool('edit', {
      path: file300,
      mode: 'hashline',
      snapshot: tag,
      patch: 'PUT 251.=251:\n+edited-251',
    });
    expect(unseen.isError).toBe(true);
    expect(unseen.structuredContent).toEqual({ code: 'EDIT_UNSEEN_RANGE' });

    const ok = await executeBuiltinTool('edit', {
      path: file300,
      mode: 'hashline',
      snapshot: tag,
      patch: 'PUT 250.=250:\n+edited-250',
    });
    expect(ok.isError).toBeFalsy();

    // After edit, snapshot is fresh again; read 251-300 and verify line 251 becomes editable.
    const rest = await executeBuiltinTool('read', { path: file300, start: 251, end: 300, hashline: true });
    expect(rest.isError).toBeFalsy();
    const nextTag = rest.content[0].text.match(/#([A-F0-9]{12}) · lines 251-300 of 300\]/)![1];
    const nowAllowed = await executeBuiltinTool('edit', {
      path: file300,
      mode: 'hashline',
      snapshot: nextTag,
      patch: 'PUT 251.=251:\n+edited-251',
    });
    expect(nowAllowed.isError).toBeFalsy();
  });

  it('errors for missing file, directory, binary file, and invalid ranges', async () => {
    const missing = await executeBuiltinTool('read', { path: join(workDir, 'nope.txt') });
    expect(missing.isError).toBe(true);

    const dirRes = await executeBuiltinTool('read', { path: workDir });
    expect(dirRes.isError).toBe(true);

    const binFile = join(workDir, 'bin.dat');
    writeFileSync(binFile, Buffer.from([0x61, 0x62, 0x00, 0x63]));
    const binRes = await executeBuiltinTool('read', { path: binFile });
    expect(binRes.isError).toBe(true);

    const txtFile = join(workDir, 'range.txt');
    writeFileSync(txtFile, 'a\nb\nc\n');
    expect((await executeBuiltinTool('read', { path: txtFile, start: 3, end: 2 })).isError).toBe(true);
    expect((await executeBuiltinTool('read', { path: txtFile, start: 0 })).isError).toBe(true);
    expect((await executeBuiltinTool('read', { path: txtFile, end: -1 })).isError).toBe(true);
  });

  it('rejects binary, invalid UTF-8, and oversized line 1 in plain read mode', async () => {
    const file = join(workDir, 'plain-bounds');
    for (const hashlineOpts of [{}, { hashline: false }]) {
      const nulBytes = Buffer.alloc(9000, 65);
      nulBytes[8999] = 0;
      writeFileSync(file, nulBytes);
      const nulRes = await executeBuiltinTool('read', { path: file, max_bytes: 10, ...hashlineOpts });
      expect(nulRes.isError).toBe(true);
      expect(nulRes.content[0].text).toMatch(/binary/i);

      for (const offset of [8999, 10]) {
        const badUtf8 = Buffer.alloc(9000, 65);
        badUtf8[offset] = 0xff;
        writeFileSync(file, badUtf8);
        const utf8Res = await executeBuiltinTool('read', { path: file, ...hashlineOpts });
        expect(utf8Res.isError).toBe(true);
        expect(utf8Res.content[0].text).toMatch(/UTF-8/i);
      }

      writeFileSync(file, 'a'.repeat(100_000));
      const longLineRes = await executeBuiltinTool('read', { path: file, max_bytes: 10, ...hashlineOpts });
      expect(longLineRes.isError).toBe(true);
      expect(longLineRes.content[0].text).toMatch(/max_bytes/i);
      expect(longLineRes.content[0].text.length).toBeLessThan(1000);
    }
  });
});

describe('builtin hashline edits', () => {
  const issue = async (path: string, range = {}) => {
    const read = await executeBuiltinTool('read', { path, hashline: true, ...range });
    return read.content[0].text.match(/#([A-F0-9]{12}) /)![1];
  };

  it('rejects the entire patch on malformed, conflicting, unseen or invalid operations', async () => {
    const path = join(workDir, 'source');
    const original = Buffer.from('one\r\ntwo\r\nthree\r\nfour\r\n');
    writeFileSync(path, original);
    const snapshot = await issue(path, { start: 2, end: 3 });
    const args = { path, mode: 'hashline', snapshot };
    for (const [patch, code] of [
      ['CUT 2.=2\nPUT 3.=3:', 'INVALID_PATCH'],
      ['CUT 2.=2\n+unexpected', 'INVALID_PATCH'],
      ['PUT >2:\nmissing plus', 'INVALID_PATCH'],
      ['PUT <2:\n+\0', 'INVALID_PATCH'],
      ['PUT <2:\n+\uD800', 'INVALID_PATCH'],
      ['PUT 2.=2:\n+ok\nCUT 3.=5', 'INVALID_RANGE'],
      ['CUT 3.=2', 'INVALID_RANGE'],
      ['CUT 0.=1', 'INVALID_RANGE'],
      ['CUT 2.=3\nPUT >2:\n+inside', 'OVERLAP'],
      ['PUT >2:\n+one\nPUT <3:\n+two', 'OVERLAP'],
      ['CUT 2.=3\nCUT 3.=3', 'OVERLAP'],
      ['PUT >$:\n+end', 'UNSEEN_RANGE'],
      ['CUT 1.=2', 'UNSEEN_RANGE'],
      ['PUT <4:\n+hidden', 'UNSEEN_RANGE'],
    ]) {
      const result = await executeBuiltinTool('edit', { ...args, patch });
      expect(result.isError, patch).toBe(true);
      expect(result.content[0].text, patch).toContain('EDIT_' + code);
      expect(result.structuredContent, patch).toEqual({ code: 'EDIT_' + code });
      expect(readFileSync(path)).toEqual(original);
    }
    for (const key of ['old', 'new', 'content', 'replace_all', 'edits']) {
      expect((await executeBuiltinTool('edit', { ...args, patch: 'CUT 2.=2', [key]: false })).isError).toBe(true);
    }
    expect(readFileSync(path)).toEqual(original);
  });

  it('binds snapshots to the exact file and rejects changed bytes, including outside the range', async () => {
    const path = join(workDir, 'source');
    const other = join(workDir, 'other');
    writeFileSync(path, 'one\ntwo');
    writeFileSync(other, 'one\ntwo');
    const snapshot = await issue(path, { end: 1 });
    const args = { mode: 'hashline', snapshot, patch: 'CUT 1.=1' };
    const wrong = await executeBuiltinTool('edit', { ...args, path: other });
    expect(wrong.structuredContent).toEqual({ code: 'EDIT_UNKNOWN_SNAPSHOT' });
    expect(readFileSync(other, 'utf8')).toBe('one\ntwo');
    for (const body of ['one\ntwo ', 'one\ntwo\0', 'one\ntwo\r\n']) {
      writeFileSync(path, body);
      const stale = await executeBuiltinTool('edit', { ...args, path });
      expect(stale.isError).toBe(true);
      expect(stale.content[0].text).toMatch(/EDIT_STALE_SNAPSHOT|binary/);
      expect(readFileSync(path, 'utf8')).toBe(body);
    }
  });

  it('returns both snapshot tags through MCP without authorizing the new tag', async () => {
    const manager = new DreamwalkServerManager({ builtinTools: true });
    const path = join(workDir, 'stale');
    try {
      writeFileSync(path, 'original');
      const snapshot = await issue(path);
      writeFileSync(path, 'external');
      const call = async (id: number, snapshot: string) =>
        (await manager.handleRequest({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name: 'dreamwalk.edit', arguments: { path, mode: 'hashline', snapshot, patch: 'CUT 1.=1' } },
        }))!.result;
      const stale = await call(1, snapshot);
      expect(stale.isError).toBe(true);
      expect(stale.structuredContent).toEqual({
        code: 'EDIT_STALE_SNAPSHOT',
        expectedSnapshot: snapshot,
        currentSnapshot: expect.stringMatching(/^[A-F0-9]{12}$/),
      });
      const current = stale.structuredContent.currentSnapshot;
      expect((await call(2, current)).structuredContent.code).toBe('EDIT_UNKNOWN_SNAPSHOT');
      expect(readFileSync(path, 'utf8')).toBe('external');
      expect(await issue(path)).toBe(current);
      expect((await call(3, current)).isError).toBeFalsy();
      expect(readFileSync(path, 'utf8')).toBe('');
    } finally {
      await manager.close();
    }
  });

  it('rejects a patch that would make the file too large to read', async () => {
    const path = join(workDir, 'source');
    writeFileSync(path, 'keep\n');
    const snapshot = await issue(path);
    const patch = 'PUT >$:\n+' + 'x'.repeat(10 * 1024 * 1024);
    const result = await executeBuiltinTool('edit', { path, mode: 'hashline', snapshot, patch });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('10 MiB');
    expect(readFileSync(path, 'utf8')).toBe('keep\n');
  });

  it('requires a fresh read after eviction even if the original bytes return', async () => {
    const path = join(workDir, 'source');
    writeFileSync(path, 'original');
    const snapshot = await issue(path);
    for (let i = 0; i < snapshots.limit; i++) {
      writeFileSync(path, String(i));
      await issue(path);
    }
    writeFileSync(path, 'original');
    const args = { path, mode: 'hashline', snapshot, patch: 'PUT 1.=1:\n+updated' };
    const expired = await executeBuiltinTool('edit', args);
    expect(expired.structuredContent.code).toBe('EDIT_UNKNOWN_SNAPSHOT');
    expect(readFileSync(path, 'utf8')).toBe('original');
    expect(await issue(path)).toBe(snapshot);
    expect((await executeBuiltinTool('edit', args)).isError).toBeFalsy();
    expect(readFileSync(path, 'utf8')).toBe('updated');
  });

  it('keeps concurrent legacy appends when editing through an alias', async () => {
    const path = join(workDir, 'source');
    const alias = join(workDir, 'alias');
    writeFileSync(path, 'original\n');
    symlinkSync(path, alias);
    const snapshot = await issue(alias);
    const patch = 'PUT 1.=1:\n+updated';
    const lines = Array.from({ length: 16 }, (_, i) => 'append-' + i);
    const [edit, ...appends] = await Promise.all([
      executeBuiltinTool('edit', { path: alias, mode: 'hashline', snapshot, patch }),
      ...lines.map(line => executeBuiltinTool('edit', { path, mode: 'append', content: line + '\n' })),
    ]);
    expect(appends.every(result => !result.isError)).toBe(true);
    if (edit.isError) expect(edit.structuredContent.code).toBe('EDIT_STALE_SNAPSHOT');
    const [first, ...rest] = readFileSync(path, 'utf8').trimEnd().split('\n');
    expect(first).toBe(edit.isError ? 'original' : 'updated');
    expect(rest.sort()).toEqual(lines.sort());
  });

  it('serializes symlink aliases and rejects replay without appending twice', async () => {
    const path = join(workDir, 'source');
    const alias = join(workDir, 'alias');
    writeFileSync(path, '');
    symlinkSync(path, alias);
    const snapshot = await issue(path);
    const append = (path: string) =>
      executeBuiltinTool('edit', { path, mode: 'hashline', snapshot, patch: 'PUT >$:\n+✓' });
    const results = await Promise.all([append(path), append(alias), append(path)]);
    const successes = results.filter(result => !result.isError);
    expect(successes).toHaveLength(1);
    for (const failed of results.filter(result => result.isError)) {
      expect(failed.structuredContent.code).toBe('EDIT_STALE_SNAPSHOT');
    }
    expect(successes[0].content[0].text).toContain('#' + (await issue(path)));
    expect((await append(path)).isError).toBe(true);
    expect(readFileSync(alias, 'utf8')).toBe('✓');
  });
});

describe('builtin edit tool', () => {
  it('preserves every byte on rejected single and multi-hunk replacements', async () => {
    const path = join(workDir, 'target');
    const hunk = { old: 'needle', new: 'changed' };
    const limit = 10 * 1024 * 1024;
    for (const args of [hunk, { edits: [hunk] }]) {
      for (const offset of [0, 1, 4096, 8191, 8192, 16384, limit]) {
        for (const byte of offset === limit ? [65] : [0, 255]) {
          const original = Buffer.alloc(Math.max(offset + 1, 32), 65);
          original.write('needle', offset < 6 ? 8 : 0);
          original[offset] = byte;
          writeFileSync(path, original);
          const result = await executeBuiltinTool('edit', { path, ...args });
          expect(result.isError).toBe(true);
          expect(result.content[0].text).toMatch(offset === limit ? /too large/i : /binary|UTF-8/i);
          expect(readFileSync(path).equals(original)).toBe(true);
        }
      }
    }
  });

  it('allows a UTF-8 replacement at exactly 10 MiB', async () => {
    const path = join(workDir, 'limit');
    const original = Buffer.alloc(10 * 1024 * 1024, 65);
    original.write('needle');
    writeFileSync(path, original);
    const result = await executeBuiltinTool('edit', { path, old: 'needle', new: 'café!' });
    expect(result.isError).toBeFalsy();
    original.write('café!');
    expect(readFileSync(path).equals(original)).toBe(true);
  });

  it('replaces a single hunk verbatim and returns a compact diff snippet', async () => {
    const file = join(workDir, 'code.ts');
    const original = 'const msg = `hi $HOME`;\n  const raw = "a\\\\b";\n';
    writeFileSync(file, original);
    const res = await executeBuiltinTool('edit', {
      path: file,
      old: '  const raw = "a\\\\b";',
      new: "  const raw = 'c\\nd' + `$USER`;",
    });
    expect(res.isError).toBeFalsy();
    expect(res.content[0].text).toContain('-  const raw = "a\\\\b";');
    expect(res.content[0].text).toContain("+  const raw = 'c\\nd' + `$USER`;");
    expect(readFileSync(file, 'utf8')).toBe("const msg = `hi $HOME`;\n  const raw = 'c\\nd' + `$USER`;\n");
  });

  it('deletes matched text when new is empty string', async () => {
    const file = join(workDir, 'del.txt');
    writeFileSync(file, 'keep\nremove\nend\n');
    const res = await executeBuiltinTool('edit', { path: file, old: 'remove\n', new: '' });
    expect(res.isError).toBeFalsy();
    expect(readFileSync(file, 'utf8')).toBe('keep\nend\n');
  });

  it('errors when old is not found or matches multiple times without replace_all', async () => {
    const file = join(workDir, 'multi.txt');
    writeFileSync(file, 'foo\nbar\nfoo\n');
    const notFound = await executeBuiltinTool('edit', { path: file, old: 'baz', new: 'qux' });
    expect(notFound.isError).toBe(true);
    expect(notFound.content[0].text).toMatch(/not found/i);

    const dup = await executeBuiltinTool('edit', { path: file, old: 'foo', new: 'FOO' });
    expect(dup.isError).toBe(true);
    expect(dup.content[0].text).toContain('matched 2 times');
    expect(readFileSync(file, 'utf8')).toBe('foo\nbar\nfoo\n');

    const all = await executeBuiltinTool('edit', { path: file, old: 'foo', new: 'FOO', replace_all: true });
    expect(all.isError).toBeFalsy();
    expect(readFileSync(file, 'utf8')).toBe('FOO\nbar\nFOO\n');
  });

  it('applies multi-hunk edits atomically and rejects missing or overlapping hunks without modifying file', async () => {
    const file = join(workDir, 'atomic.txt');
    const initial = 'line1\nline2\nline3\nline4\n';
    writeFileSync(file, initial);

    const ok = await executeBuiltinTool('edit', {
      path: file,
      edits: [
        { old: 'line1', new: 'LINE_1' },
        { old: 'line3', new: 'LINE_3' },
      ],
    });
    expect(ok.isError).toBeFalsy();
    expect(readFileSync(file, 'utf8')).toBe('LINE_1\nline2\nLINE_3\nline4\n');

    const badMissing = await executeBuiltinTool('edit', {
      path: file,
      edits: [
        { old: 'LINE_1', new: 'CHANGED' },
        { old: 'MISSING', new: 'NOPE' },
      ],
    });
    expect(badMissing.isError).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('LINE_1\nline2\nLINE_3\nline4\n');

    const badOverlap = await executeBuiltinTool('edit', {
      path: file,
      edits: [
        { old: 'LINE_1\nline2', new: 'A' },
        { old: 'line2\nLINE_3', new: 'B' },
      ],
    });
    expect(badOverlap.isError).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('LINE_1\nline2\nLINE_3\nline4\n');
  });

  it('preserves CRLF line endings when old/new use LF', async () => {
    const file = join(workDir, 'crlf.txt');
    writeFileSync(file, 'one\r\ntwo\r\nthree\r\n');
    const res = await executeBuiltinTool('edit', {
      path: file,
      old: 'one\ntwo',
      new: 'ONE\nTWO',
    });
    expect(res.isError).toBeFalsy();
    expect(readFileSync(file, 'utf8')).toBe('ONE\r\nTWO\r\nthree\r\n');
  });

  it('supports mode write and append with automatic parent directory creation', async () => {
    const file = join(workDir, 'nested', 'dir', 'out.md');
    const content = '```bash\necho "$HOME" \'hi\' \\n\n```\n';
    const writeRes = await executeBuiltinTool('edit', { path: file, mode: 'write', content });
    expect(writeRes.isError).toBeFalsy();
    expect(readFileSync(file, 'utf8')).toBe(content);

    const appendRes = await executeBuiltinTool('edit', { path: file, mode: 'append', content: 'tail\n' });
    expect(appendRes.isError).toBeFalsy();
    expect(readFileSync(file, 'utf8')).toBe(content + 'tail\n');

    const appendNew = join(workDir, 'fresh', 'sub', 'log.txt');
    const appendNewRes = await executeBuiltinTool('edit', { path: appendNew, mode: 'append', content: 'first\n' });
    expect(appendNewRes.isError).toBeFalsy();
    expect(readFileSync(appendNew, 'utf8')).toBe('first\n');
  });
});

describe('builtin sh tool', () => {
  it('captures stdout and stderr with exit status and duration header', async () => {
    const res = await executeBuiltinTool('sh', {
      command: 'echo out-msg; echo err-msg >&2',
    });
    expect(res.isError).toBeFalsy();
    const text = res.content[0].text;
    expect(text).toMatch(/^\[exit 0 · \d+ms\]/);
    expect(text).toContain('out-msg');
    expect(text).toContain('err-msg');
  });

  it('sets isError true on non-zero exit code', async () => {
    const res = await executeBuiltinTool('sh', { command: 'echo fail-out; exit 7' });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/^\[exit 7 · \d+ms\]/);
    expect(res.content[0].text).toContain('fail-out');
  });

  it('respects cwd option', async () => {
    const sub = join(workDir, 'sub-dir');
    mkdirSync(sub);
    const res = await executeBuiltinTool('sh', { command: 'pwd', cwd: sub });
    expect(res.isError).toBeFalsy();
    expect(res.content[0].text).toContain(resolve(sub));
  });

  it('kills timed-out commands and sets isError with timeout note', async () => {
    const res = await executeBuiltinTool('sh', { command: 'sleep 10', timeout_ms: 150 });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/timeout|timed out/i);
  }, 5000);

  it('errors on empty or missing command', async () => {
    expect((await executeBuiltinTool('sh', {})).isError).toBe(true);
    expect((await executeBuiltinTool('sh', { command: '   ' })).isError).toBe(true);
  });

  it('scrubs secrets and credentials from child process env while preserving safe variables', async () => {
    const scrubbed: Record<string, string> = {
      GEMINI_API_KEY: 'fake-gemini-key',
      OPENROUTER_API_KEY: 'fake-openrouter-key',
      OPENCODE_API_KEY_FITUS: 'fake-fitus-key',
      CARGO_REGISTRY_TOKEN: 'fake-cargo-token',
      DREAMWALK_TOKEN: 'fake-dreamwalk-token',
      AWS_ACCESS_KEY_ID: 'AKIA1234567890ABCDEF',
      AWS_SECRET_ACCESS_KEY: 'fake-aws-secret',
      POSTGRES_PASSWORD: 'fake-pg-password',
      GOOGLE_APPLICATION_CREDENTIALS: '/tmp/fake-creds.json',
      NPM_CONFIG__AUTH: 'fake-npm-auth',
      DATABASE_URL: 'postgres://admin:secret@db.local/app',
      CUSTOM_PEM: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----',
      CUSTOM_GH: 'ghp_123456789012345678901234567890',
    };
    const preserved: Record<string, string> = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: process.env.HOME ?? '/tmp',
      PWD: process.env.PWD ?? process.cwd(),
      SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK ?? '/tmp/ssh-agent.sock',
      XAUTHORITY: process.env.XAUTHORITY ?? '/tmp/.Xauthority',
      PNPM_HOME: process.env.PNPM_HOME ?? '/tmp/pnpm-home',
      WANDB_MODE: 'offline',
      TERN_WINDOW_KEY: 'win-1',
      CLEAN_DATABASE_URL: 'postgres://localhost/dev',
      DREAMWALK_SAFE_FLAG: 'keep-me',
    };
    const allKeys = [...Object.keys(scrubbed), ...Object.keys(preserved), 'DREAMWALK_SH_PASSTHROUGH_ENV'];
    const backup = new Map<string, string | undefined>(allKeys.map(k => [k, process.env[k]]));
    const nodeBin = `'${process.execPath.replace(/'/g, "'\\''")}'`;
    const dumpCmd = `${nodeBin} -e 'const ks=${JSON.stringify(allKeys)};console.log(JSON.stringify(Object.fromEntries(ks.map(k=>[k,process.env[k]??null]))))'`;

    try {
      for (const [k, v] of Object.entries({ ...scrubbed, ...preserved })) process.env[k] = v;
      delete process.env.DREAMWALK_SH_PASSTHROUGH_ENV;

      const res = await executeBuiltinTool('sh', { command: dumpCmd });
      expect(res.isError).toBeFalsy();
      const jsonLine = res.content[0].text.split('\n').slice(1).join('\n').trim();
      const env = JSON.parse(jsonLine) as Record<string, string | null>;

      for (const key of Object.keys(scrubbed)) {
        expect(env[key], `expected ${key} to be scrubbed`).toBeNull();
      }
      for (const [key, expected] of Object.entries(preserved)) {
        expect(env[key], `expected ${key} to be preserved`).toBe(expected);
      }

      process.env.DREAMWALK_SH_PASSTHROUGH_ENV = 'GEMINI_API_KEY';
      const optInRes = await executeBuiltinTool('sh', { command: dumpCmd });
      expect(optInRes.isError).toBeFalsy();
      const optInJson = optInRes.content[0].text.split('\n').slice(1).join('\n').trim();
      const optInEnv = JSON.parse(optInJson) as Record<string, string | null>;
      expect(optInEnv.GEMINI_API_KEY).toBe('fake-gemini-key');
      expect(optInEnv.OPENROUTER_API_KEY).toBeNull();
      expect(optInEnv.DREAMWALK_SH_PASSTHROUGH_ENV).toBeNull();
    } finally {
      for (const [k, prev] of backup) {
        if (prev === undefined) delete process.env[k];
        else process.env[k] = prev;
      }
    }
  });
});

describe('DreamwalkServerManager builtinTools integration', () => {
  it('does not register built-in tools by default', async () => {
    const manager = new DreamwalkServerManager();
    const list = (await manager.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))!;
    expect(list.result.tools).toEqual([]);
    await manager.close();
  });

  it('registers dreamwalk.read, dreamwalk.edit, dreamwalk.sh, dreamwalk.search and supports prefixed and unprefixed calls', async () => {
    const manager = new DreamwalkServerManager({ builtinTools: true });
    const list = (await manager.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))!;
    expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual([
      'dreamwalk.read',
      'dreamwalk.edit',
      'dreamwalk.sh',
      'dreamwalk.search',
    ]);
    const byName = Object.fromEntries(
      list.result.tools.map((t: { name: string; annotations?: unknown }) => [t.name, t]),
    );
    expect(byName['dreamwalk.read'].inputSchema.properties.hashline.type).toBe('boolean');
    expect(byName['dreamwalk.read'].annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName['dreamwalk.edit'].inputSchema.properties).toMatchObject({
      mode: { enum: ['replace', 'write', 'append', 'hashline'] },
      snapshot: { type: 'string' },
      patch: { type: 'string' },
    });
    expect(byName['dreamwalk.edit'].annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(byName['dreamwalk.sh'].annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(byName['dreamwalk.search'].annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName['dreamwalk.search'].inputSchema.properties.query.type).toBe('string');

    const file = join(workDir, 'mgr.txt');
    const writeRes = (await manager.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'dreamwalk.edit', arguments: { path: file, mode: 'write', content: 'hello manager\n' } },
    }))!;
    expect(writeRes.result.isError).toBeFalsy();

    const readPrefixed = (await manager.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'dreamwalk.read', arguments: { path: file } },
    }))!;
    expect(readPrefixed.result.content[0].text).toContain('1: hello manager');

    const readUnprefixed = (await manager.handleRequest({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'read', arguments: { path: file } },
    }))!;
    expect(readUnprefixed.result.content[0].text).toContain('1: hello manager');

    const shUnprefixed = (await manager.handleRequest({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'sh', arguments: { command: 'echo via-mgr' } },
    }))!;
    expect(shUnprefixed.result.content[0].text).toContain('via-mgr');

    await manager.close();
  });

  it('lets an explicit mcpServers.dreamwalk override the built-in server', async () => {
    const manager = new DreamwalkServerManager({ builtinTools: true });
    const fakeServer = resolve('tests/brave/server.mjs');
    await manager.startAll({
      dreamwalk: { command: process.execPath, args: [fakeServer, workDir] },
    });
    try {
      const list = (await manager.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))!;
      const byName = Object.fromEntries(
        list.result.tools.map((t: { name: string; description?: string }) => [t.name, t]),
      );
      expect(byName['dreamwalk.echo']).toBeTruthy();
      expect(byName['dreamwalk.read']?.description).toBe('Brave test read');
      expect(byName['dreamwalk.edit']).toBeUndefined();
      expect(byName['dreamwalk.sh']).toBeUndefined();
      expect(byName['dreamwalk.search']).toBeUndefined();
    } finally {
      await manager.close();
    }
  });
});
