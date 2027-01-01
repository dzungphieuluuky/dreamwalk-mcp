import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as builtinTools from '../../scripts/proxy/builtin-tools.mjs';

type ToolRes = {
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
};

const executeBuiltinTool = builtinTools.executeBuiltinTool as (
  name: string,
  args?: Record<string, unknown>,
) => Promise<ToolRes>;

const undoLastEdit = (
  builtinTools as unknown as {
    undoLastEdit?: (args: { path: string; snapshot: string }, options?: { now?: number }) => Promise<ToolRes>;
  }
).undoLastEdit;

describe('1-slot digest-guarded Undo buffer for editHashline', () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dw-undo-'));
    file = join(dir, 'sample.ts');
    await writeFile(file, 'line1\nline2\nline3\n', 'utf8');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reverts a just-applied hashline edit within TTL and restores exact original bytes', async () => {
    expect(typeof undoLastEdit).toBe('function');
    const readRes = await executeBuiltinTool('read', { path: file, hashline: true });
    const origSnap = String(readRes.structuredContent?.snapshot);

    const editRes = await executeBuiltinTool('edit', {
      path: file,
      mode: 'hashline',
      snapshot: origSnap,
      patch: 'PUT 2.=2:\n+line2-changed',
    });
    expect(editRes.isError).toBeFalsy();
    const newSnap = String(editRes.structuredContent?.snapshot);
    expect(await readFile(file, 'utf8')).toBe('line1\nline2-changed\nline3\n');

    const undoRes = await undoLastEdit!({ path: file, snapshot: newSnap });
    expect(undoRes.isError).toBeFalsy();
    expect(undoRes.structuredContent?.snapshot).toBe(origSnap);
    expect(await readFile(file, 'utf8')).toBe('line1\nline2\nline3\n');

    // Single-use: second undo finds nothing buffered.
    const secondUndo = await undoLastEdit!({ path: file, snapshot: newSnap });
    expect(secondUndo.isError).toBe(true);
    expect(secondUndo.structuredContent?.code).toBe('EDIT_UNDO_UNAVAILABLE');
  });

  it('drops retained content at the deadline even without an undo request', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const read = await executeBuiltinTool('read', { path: file, hashline: true });
      const edit = await executeBuiltinTool('edit', {
        path: file,
        snapshot: read.structuredContent?.snapshot,
        patch: 'PUT 1.=1:\n+changed',
      });
      expect(edit.isError).toBeFalsy();
      vi.advanceTimersByTime(10_000);
      const result = await undoLastEdit!({ path: file, snapshot: String(edit.structuredContent?.snapshot) });
      expect(result.structuredContent?.code).toBe('EDIT_UNDO_UNAVAILABLE');
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects undo after TTL expires without touching the file', async () => {
    expect(typeof undoLastEdit).toBe('function');
    const readRes = await executeBuiltinTool('read', { path: file, hashline: true });
    const origSnap = String(readRes.structuredContent?.snapshot);

    const editRes = await executeBuiltinTool('edit', {
      path: file,
      mode: 'hashline',
      snapshot: origSnap,
      patch: 'PUT 1.=1:\n+changed',
    });
    const newSnap = String(editRes.structuredContent?.snapshot);

    const expired = await undoLastEdit!({ path: file, snapshot: newSnap }, { now: Date.now() + 11_000 });
    expect(expired.isError).toBe(true);
    expect(expired.structuredContent?.code).toBe('EDIT_UNDO_EXPIRED');
    expect(await readFile(file, 'utf8')).toBe('changed\nline2\nline3\n');
  });

  it('refuses undo if the file changed externally after the edit', async () => {
    expect(typeof undoLastEdit).toBe('function');
    const readRes = await executeBuiltinTool('read', { path: file, hashline: true });
    const origSnap = String(readRes.structuredContent?.snapshot);

    const editRes = await executeBuiltinTool('edit', {
      path: file,
      mode: 'hashline',
      snapshot: origSnap,
      patch: 'PUT 1.=1:\n+agent-edit',
    });
    const newSnap = String(editRes.structuredContent?.snapshot);

    await writeFile(file, 'external-edit\nline2\nline3\n', 'utf8');
    const undoRes = await undoLastEdit!({ path: file, snapshot: newSnap });
    expect(undoRes.isError).toBe(true);
    expect(undoRes.structuredContent?.code).toBe('EDIT_STALE_SNAPSHOT');
    expect(await readFile(file, 'utf8')).toBe('external-edit\nline2\nline3\n');
  });

  it('does not expand the original read range on undo', async () => {
    const read = await executeBuiltinTool('read', { path: file, hashline: true, end: 1 });
    const edit = await executeBuiltinTool('edit', {
      path: file,
      snapshot: read.structuredContent?.snapshot,
      patch: 'PUT 1.=1:\n+changed',
    });
    const undo = await executeBuiltinTool('edit', {
      path: file,
      mode: 'undo',
      snapshot: edit.structuredContent?.snapshot,
    });
    expect(undo.isError).toBeFalsy();
    const unseen = await executeBuiltinTool('edit', {
      path: file,
      snapshot: undo.structuredContent?.snapshot,
      patch: 'PUT 3.=3:\n+unseen',
    });
    expect(unseen.isError).toBe(true);
    expect(await readFile(file, 'utf8')).toBe('line1\nline2\nline3\n');
  });

  it('replaces the single slot when a newer hashline edit succeeds', async () => {
    expect(typeof undoLastEdit).toBe('function');
    const readRes = await executeBuiltinTool('read', { path: file, hashline: true });
    const snap0 = String(readRes.structuredContent?.snapshot);

    const edit1 = await executeBuiltinTool('edit', {
      path: file,
      mode: 'hashline',
      snapshot: snap0,
      patch: 'PUT 1.=1:\n+edit1',
    });
    const snap1 = String(edit1.structuredContent?.snapshot);

    const edit2 = await executeBuiltinTool('edit', {
      path: file,
      mode: 'hashline',
      snapshot: snap1,
      patch: 'PUT 2.=2:\n+edit2',
    });
    const snap2 = String(edit2.structuredContent?.snapshot);

    const staleUndo = await undoLastEdit!({ path: file, snapshot: snap1 });
    expect(staleUndo.isError).toBe(true);
    expect(staleUndo.structuredContent?.code).toBe('EDIT_UNDO_UNAVAILABLE');

    const okUndo = await undoLastEdit!({ path: file, snapshot: snap2 });
    expect(okUndo.isError).toBeFalsy();
    expect(await readFile(file, 'utf8')).toBe('edit1\nline2\nline3\n');
  });
});
