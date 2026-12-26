import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { renameMock } = vi.hoisted(() => ({
  renameMock: vi.fn(),
}));

vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rename: renameMock,
  };
});

import { executeBuiltinTool } from '../../scripts/proxy/builtin-tools.mjs';

let workDir: string;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'dreamwalk-atomic-write-'));
  renameMock.mockReset();
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

describe('atomicWriteFile rename failure handling', () => {
  for (const code of ['EPERM', 'EXDEV'] as const) {
    describe(`when rename fails with ${code}`, () => {
      const makeErr = () => {
        const err = new Error(`mock rename failure (${code})`) as NodeJS.ErrnoException;
        err.code = code;
        return err;
      };

      it('returns an error, preserves original bytes, and cleans up temp file on replace edit', async () => {
        const file = join(workDir, 'target.txt');
        writeFileSync(file, 'before', 'utf8');
        renameMock.mockRejectedValueOnce(makeErr());

        const res = await executeBuiltinTool('edit', { path: file, old: 'before', new: 'after' });

        expect(renameMock).toHaveBeenCalledTimes(1);
        expect(res.isError).toBe(true);
        expect(res.content[0].text).toContain(`mock rename failure (${code})`);
        expect(readFileSync(file, 'utf8')).toBe('before');
        expect(readdirSync(workDir).filter(f => f.startsWith('.dw-tmp-'))).toEqual([]);
      });

      it('returns an error, preserves original bytes, and cleans up temp file on mode: write', async () => {
        const file = join(workDir, 'target.txt');
        writeFileSync(file, 'before', 'utf8');
        renameMock.mockRejectedValueOnce(makeErr());

        const res = await executeBuiltinTool('edit', { path: file, mode: 'write', content: 'after' });

        expect(renameMock).toHaveBeenCalledTimes(1);
        expect(res.isError).toBe(true);
        expect(res.content[0].text).toContain(`mock rename failure (${code})`);
        expect(readFileSync(file, 'utf8')).toBe('before');
        expect(readdirSync(workDir).filter(f => f.startsWith('.dw-tmp-'))).toEqual([]);
      });
    });
  }
});
