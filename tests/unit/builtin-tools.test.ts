import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BUILTIN_TOOLS, executeBuiltinTool } from '../../scripts/proxy/builtin-tools.mjs';
import { DreamwalkServerManager } from '../../scripts/proxy/server-manager.mjs';

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'dreamwalk-builtin-'));
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

describe('BUILTIN_TOOLS metadata', () => {
  it('defines read, edit, and sh with expected annotations', () => {
    expect(BUILTIN_TOOLS.map(t => t.name)).toEqual(['read', 'edit', 'sh']);
    const byName = Object.fromEntries(BUILTIN_TOOLS.map(t => [t.name, t]));
    expect(byName.read.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName.edit.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(byName.sh.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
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
});

describe('DreamwalkServerManager builtinTools integration', () => {
  it('does not register built-in tools by default', async () => {
    const manager = new DreamwalkServerManager();
    const list = (await manager.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))!;
    expect(list.result.tools).toEqual([]);
    await manager.close();
  });

  it('registers dreamwalk.read, dreamwalk.edit, dreamwalk.sh and supports prefixed and unprefixed calls', async () => {
    const manager = new DreamwalkServerManager({ builtinTools: true });
    const list = (await manager.handleRequest({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))!;
    expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual([
      'dreamwalk.read',
      'dreamwalk.edit',
      'dreamwalk.sh',
    ]);
    const byName = Object.fromEntries(
      list.result.tools.map((t: { name: string; annotations?: unknown }) => [t.name, t]),
    );
    expect(byName['dreamwalk.read'].annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(byName['dreamwalk.edit'].annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(byName['dreamwalk.sh'].annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });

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
    } finally {
      await manager.close();
    }
  });
});
