import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCodeMode } from '../../scripts/proxy/daemon/code-mode-runner.mjs';
import { DaemonEventHub } from '../../scripts/proxy/daemon/events.mjs';
import { probeSandbox } from '../../scripts/proxy/daemon/sandbox.mjs';
import { DaemonStore } from '../../scripts/proxy/daemon/store.mjs';
import { handleDaemonOp } from '../../scripts/proxy/daemon/api.mjs';
import { DreamwalkServerManager } from '../../scripts/proxy/server-manager.mjs';

const tempDirs: string[] = [];
const makeTempDir = (prefix = 'dw-ckpt-') => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const linuxProbe = probeSandbox();

async function setupManager(dbPath = ':memory:') {
  const store = new DaemonStore(dbPath);
  const eventHub = new DaemonEventHub();
  const manager = new DreamwalkServerManager({
    builtinTools: true,
    enableCodeMode: true,
    store,
    eventHub,
    metrics: false,
  });
  return { store, eventHub, manager };
}

describe('durable multi-file turn checkpoints', () => {
  it('captures pre-edit state across multiple mounted roots, persists across reopen, diffs, and rolls back', async () => {
    const base = makeTempDir('dw-ckpt-multi-');
    const dbPath = join(base, 'state.db');
    const rootA = join(base, 'root-a');
    const rootB = join(base, 'root-b');
    mkdirSync(rootA);
    mkdirSync(rootB);

    const fileA = join(rootA, 'created.txt');
    const fileB = join(rootA, 'mod-a.txt');
    const fileC = join(rootB, 'mod-b.txt');
    writeFileSync(fileB, 'orig-B\nline2\n');
    writeFileSync(fileC, 'orig-C');

    const convId = 'conv-ckpt-1';
    const { store, eventHub, manager } = await setupManager(dbPath);
    store.setMountedRoots(convId, [rootA, rootB]);

    const res = await runCodeMode({
      conversationId: convId,
      code: `
        await mcp.fs.edit({ mode: 'write', path: ${JSON.stringify(fileA)}, content: 'brand-new' });
        await mcp.fs.edit({ mode: 'write', path: ${JSON.stringify(fileB)}, content: 'updated-B' });
        await mcp.fs.edit({ mode: 'write', path: ${JSON.stringify(fileB)}, content: 'updated-B-twice' });
        await mcp.fs.edit({ mode: 'write', path: ${JSON.stringify(fileC)}, content: 'updated-C-longer' });
        return 'ok';
      `,
      store,
      eventHub,
      tools: manager.getCodeModeToolCatalog(),
      executeTool: (tool, args, ctx) => manager.executeCodeModeSubcall(tool, args, ctx),
      sandboxMode: linuxProbe.available ? 'strict' : 'unsandboxed',
    });

    expect(res.ok, res.error).toBe(true);
    expect(res.checkpointId).toBeTruthy();
    const checkpointId = res.checkpointId!;
    expect(readFileSync(fileA, 'utf8')).toBe('brand-new');
    expect(readFileSync(fileB, 'utf8')).toBe('updated-B-twice');
    expect(readFileSync(fileC, 'utf8')).toBe('updated-C-longer');

    // Reopen SQLite file to verify durability
    await manager.close();
    const reopened = new DaemonStore(dbPath);
    try {
      const list = handleDaemonOp(reopened, { op: 'checkpoint.list', conversationId: convId }) as {
        checkpoints: Array<{ id: string; fileCount: number }>;
      };
      expect(list.checkpoints).toHaveLength(1);
      expect(list.checkpoints[0]).toMatchObject({ id: checkpointId, fileCount: 3 });

      const diff = handleDaemonOp(reopened, { op: 'checkpoint.diff', id: checkpointId }) as {
        id: string;
        files: Array<{ path: string; kind: string; originalBytes: number; currentBytes: number | null }>;
      };
      const byPath = new Map(diff.files.map(f => [f.path, f]));
      expect(byPath.get(fileA)?.kind).toBe('created');
      expect(byPath.get(fileA)?.originalBytes).toBe(0);
      expect(byPath.get(fileB)?.kind).toBe('modified');
      expect(byPath.get(fileB)?.originalBytes).toBe(Buffer.byteLength('orig-B\nline2\n'));
      expect(byPath.get(fileC)?.kind).toBe('modified');

      const rb = handleDaemonOp(reopened, { op: 'checkpoint.rollback', id: checkpointId }) as {
        ok: boolean;
        removed: string[];
        restored: string[];
      };
      expect(rb.ok).toBe(true);
      expect(rb.removed).toContain(fileA);
      expect(rb.restored).toEqual(expect.arrayContaining([fileB, fileC]));
      expect(() => readFileSync(fileA)).toThrow();
      expect(readFileSync(fileB, 'utf8')).toBe('orig-B\nline2\n');
      expect(readFileSync(fileC, 'utf8')).toBe('orig-C');
    } finally {
      reopened.close();
    }
  });

  it('refuses rollback with root_denied if a path now escapes mounted roots via symlink', async () => {
    const base = makeTempDir('dw-ckpt-sym-');
    const rootA = join(base, 'root-a');
    const outside = join(base, 'outside');
    mkdirSync(rootA);
    mkdirSync(outside);
    const victim = join(outside, 'secret.txt');
    writeFileSync(victim, 'DO-NOT-TOUCH');
    const target = join(rootA, 'file.txt');
    writeFileSync(target, 'original');

    const convId = 'conv-ckpt-sym';
    const { store, eventHub, manager } = await setupManager();
    store.setMountedRoots(convId, [rootA]);

    const res = await runCodeMode({
      conversationId: convId,
      code: `
        await mcp.fs.edit({ mode: 'write', path: ${JSON.stringify(target)}, content: 'edited' });
        return 'ok';
      `,
      store,
      eventHub,
      tools: manager.getCodeModeToolCatalog(),
      executeTool: (tool, args, ctx) => manager.executeCodeModeSubcall(tool, args, ctx),
      sandboxMode: linuxProbe.available ? 'strict' : 'unsandboxed',
    });
    expect(res.ok, res.error).toBe(true);

    // Replace file with symlink escaping outside rootA
    unlinkSync(target);
    symlinkSync(victim, target);

    expect(() => handleDaemonOp(store, { op: 'checkpoint.rollback', id: res.checkpointId })).toThrow(/outside|root/i);
    expect(readFileSync(victim, 'utf8')).toBe('DO-NOT-TOUCH');
    await manager.close();
  });

  it('evicts oldest checkpoints beyond 20 per conversation', () => {
    const store = new DaemonStore(':memory:');
    try {
      for (let i = 0; i < 25; i++) {
        store.putCheckpoint({
          id: `cp-${i}`,
          conversationId: 'conv-evict',
          runId: `run-${i}`,
          files: [{ path: `/tmp/f-${i}.txt`, existed: false }],
          now: 1000 + i,
        });
      }
      const list = store.listCheckpoints('conv-evict') as Array<{ id: string }>;
      expect(list).toHaveLength(20);
      expect(list.map(c => c.id)).toContain('cp-24');
      expect(list.map(c => c.id)).not.toContain('cp-0');
      expect(list.map(c => c.id)).not.toContain('cp-4');
    } finally {
      store.close();
    }
  });
});
