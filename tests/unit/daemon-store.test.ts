import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalJson } from '../../scripts/proxy/canonical-json.mjs';
import { DaemonStore, RootAccessError, computeExecutionKeys } from '../../scripts/proxy/daemon/store.mjs';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'dw-daemon-store-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('canonicalJson', () => {
  it('deterministically sorts nested keys, handles toJSON, undefined, non-finite numbers, and rejects cycles', () => {
    const a = { z: 1, a: { c: 2, b: [1, undefined, { y: true, x: undefined }] }, skip: undefined };
    const b = { a: { b: [1, undefined, { x: undefined, y: true }], c: 2 }, z: 1 };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(canonicalJson(a)).toBe('{"a":{"b":[1,null,{"y":true}],"c":2},"z":1}');
    expect(canonicalJson({ a: Number.NaN, b: Number.POSITIVE_INFINITY, c: 'hi' })).toBe('{"a":null,"b":null,"c":"hi"}');
    expect(canonicalJson({ d: { toJSON: () => ({ b: 2, a: 1 }) } })).toBe('{"d":{"a":1,"b":2}}');

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => canonicalJson(cyclic)).toThrow(TypeError);
  });
});

describe('DaemonStore sessions & multi-root confinement', () => {
  it('mounts multiple canonical roots, adds/removes them, and persists across reopen', () => {
    const base = makeTempDir();
    const dbPath = join(base, 'state.db');
    const rootA = join(base, 'root-a');
    const rootB = join(base, 'root-b');
    const aliasA = join(base, 'alias-a');
    mkdirSync(rootA);
    mkdirSync(rootB);
    symlinkSync(rootA, aliasA);

    const store = new DaemonStore(dbPath);
    expect(store.getSession('conv-1')).toBeNull();

    const s1 = store.setMountedRoots('conv-1', [aliasA, rootB, rootA])!;
    expect(s1.mountedRoots).toHaveLength(2);
    expect(s1.mountedRoots).toContain(rootA);
    expect(s1.mountedRoots).toContain(rootB);

    store.markTainted('conv-1', 'untrusted_web_content');
    expect(store.getSession('conv-1')?.tainted).toBe(true);
    expect(store.getSession('conv-1')?.taintReason).toBe('untrusted_web_content');

    store.close();

    const reopened = new DaemonStore(dbPath);
    const loaded = reopened.getSession('conv-1');
    expect(loaded?.mountedRoots).toEqual(s1.mountedRoots);
    expect(loaded?.tainted).toBe(true);

    reopened.clearTaint('conv-1');
    expect(reopened.getSession('conv-1')?.tainted).toBe(false);
    expect(reopened.getSession('conv-1')?.taintReason).toBeNull();

    const afterRemove = reopened.removeMountedRoot('conv-1', aliasA)!;
    expect(afterRemove.mountedRoots).toEqual([rootB]);

    const afterAdd = reopened.addMountedRoot('conv-1', rootA)!;
    expect(afterAdd.mountedRoots).toEqual([rootB, rootA]);
    reopened.close();
  });

  it('allows any path when no mounted roots are configured and enforces confinement once roots are set', () => {
    const base = makeTempDir();
    const rootA = join(base, 'root-a');
    const rootAPrefix = join(base, 'root-a-evil');
    const rootB = join(base, 'root-b');
    const outside = join(base, 'outside');
    mkdirSync(rootA);
    mkdirSync(rootAPrefix);
    mkdirSync(rootB);
    mkdirSync(outside);
    writeFileSync(join(rootA, 'ok.txt'), 'ok');
    writeFileSync(join(rootAPrefix, 'evil.txt'), 'evil');
    writeFileSync(join(outside, 'secret.txt'), 'secret');
    symlinkSync(join(outside, 'secret.txt'), join(rootA, 'escape-file'));
    symlinkSync(outside, join(rootA, 'escape-dir'));
    symlinkSync(join(outside, 'future-secret.txt'), join(rootA, 'dangling-escape'));

    const store = new DaemonStore(':memory:');
    // No roots mounted -> unrestricted
    expect(store.assertPathInMountedRoots('conv-open', join(outside, 'secret.txt'))).toBe(join(outside, 'secret.txt'));

    store.setMountedRoots('conv-confined', [rootA, rootB]);

    // Allowed paths inside either root
    expect(store.assertPathInMountedRoots('conv-confined', join(rootA, 'ok.txt'))).toBe(join(rootA, 'ok.txt'));
    expect(store.assertPathInMountedRoots('conv-confined', rootB)).toBe(rootB);

    // Missing leaf inside root allowed for write/append
    const newNested = join(rootA, 'sub', 'deep', 'new.txt');
    expect(store.assertPathInMountedRoots('conv-confined', newNested, { allowMissingLeaf: true })).toBe(newNested);

    // Sibling prefix collision denied
    expect(() => store.assertPathInMountedRoots('conv-confined', join(rootAPrefix, 'evil.txt'))).toThrow(
      RootAccessError,
    );

    // Dot-dot traversal denied
    expect(() => store.assertPathInMountedRoots('conv-confined', join(rootA, '..', 'outside', 'secret.txt'))).toThrow(
      RootAccessError,
    );

    // Symlink file escape denied
    expect(() => store.assertPathInMountedRoots('conv-confined', join(rootA, 'escape-file'))).toThrow(RootAccessError);

    // Symlink dir escape with missing leaf denied
    expect(() =>
      store.assertPathInMountedRoots('conv-confined', join(rootA, 'escape-dir', 'new.txt'), { allowMissingLeaf: true }),
    ).toThrow(RootAccessError);

    // Dangling symlink pointing outside root denied
    expect(() =>
      store.assertPathInMountedRoots('conv-confined', join(rootA, 'dangling-escape'), { allowMissingLeaf: true }),
    ).toThrow(RootAccessError);

    store.close();
  });

  it('rejects non-directory or nonexistent mounted roots', () => {
    const base = makeTempDir();
    const file = join(base, 'not-a-dir.txt');
    writeFileSync(file, 'hi');
    const store = new DaemonStore(':memory:');
    expect(() => store.setMountedRoots('c1', [file])).toThrow();
    expect(() => store.setMountedRoots('c1', [join(base, 'missing')])).toThrow();
    store.close();
  });
});

describe('DaemonStore execution_ledger durability & crash recovery', () => {
  it('recovers pre-existing claimed -> failed_before_dispatch and dispatched -> unknown (daemon_restarted) on reopen', () => {
    const base = makeTempDir();
    const dbPath = join(base, 'state.db');
    const store1 = new DaemonStore(dbPath);

    const kClaimed = computeExecutionKeys({
      scopeUrl: 'https://chatgpt.com/c/abc',
      callId: 'call-claimed',
      toolName: 'sample.echo',
      args: { message: 'one' },
      providerKey: 'http:127.0.0.1:3006',
    });
    const kDispatched = computeExecutionKeys({
      scopeUrl: 'https://chatgpt.com/c/abc',
      callId: 'call-dispatched',
      toolName: 'sample.slow',
      args: { message: 'two' },
      providerKey: 'http:127.0.0.1:3006',
    });
    const kDone = computeExecutionKeys({
      scopeUrl: 'https://chatgpt.com/c/abc',
      callId: 'call-done',
      toolName: 'sample.echo',
      args: { message: 'three' },
      providerKey: 'http:127.0.0.1:3006',
    });

    const c1 = store1.claimExecution({ ...kClaimed, mutating: true, mode: 'automatic' });
    const c2 = store1.claimExecution({ ...kDispatched, mutating: true, mode: 'automatic' });
    const c3 = store1.claimExecution({ ...kDone, mutating: true, mode: 'automatic' });
    expect(c1.allowed && c2.allowed && c3.allowed).toBe(true);

    store1.markDispatched(c2.record.recordId);
    store1.markDispatched(c3.record.recordId);
    store1.markSettled(c3.record.recordId, 'succeeded');
    store1.close();

    const store2 = new DaemonStore(dbPath);
    expect(store2.recoveryStats).toEqual({ failedBeforeDispatch: 1, markedUnknown: 1 });
    expect(store2.getRecord(c1.record.recordId)?.status).toBe('failed_before_dispatch');
    expect(store2.getRecord(c2.record.recordId)?.status).toBe('unknown');
    expect(store2.getRecord(c2.record.recordId)?.unknownReason).toBe('daemon_restarted');
    expect(store2.getRecord(c3.record.recordId)?.status).toBe('succeeded');

    // Replaying dispatched-then-crashed call automatically must be blocked as duplicate_unknown
    const replayUnknown = store2.claimExecution({ ...kDispatched, mutating: true, mode: 'automatic' });
    expect(replayUnknown).toMatchObject({ allowed: false, verdict: 'duplicate_unknown' });

    // Replaying claimed-never-dispatched call automatically is allowed to proceed
    const replayClaimed = store2.claimExecution({ ...kClaimed, mutating: true, mode: 'automatic' });
    expect(replayClaimed.allowed).toBe(true);

    // Replaying completed call automatically must be blocked as duplicate_completed
    const replayDone = store2.claimExecution({ ...kDone, mutating: true, mode: 'automatic' });
    expect(replayDone).toMatchObject({ allowed: false, verdict: 'duplicate_completed' });

    store2.close();
  });

  it('stores only SHA-256 hashes (no raw urls, tool names, or secret args)', () => {
    const base = makeTempDir();
    const dbPath = join(base, 'state.db');
    const store = new DaemonStore(dbPath);
    const sentinel = 'SUPER_SECRET_SENTINEL_12345';
    const keys = computeExecutionKeys({
      scopeUrl: 'https://chatgpt.com/c/private-chat',
      callId: 'secret-call-id',
      toolName: 'sample.echo',
      args: { message: sentinel },
      providerKey: 'streamable-http:http://127.0.0.1:3006/mcp',
    });
    const claim = store.claimExecution({ ...keys, mutating: true, mode: 'automatic' });
    expect(claim.allowed).toBe(true);
    store.markSettled(claim.record.recordId, 'succeeded');
    store.close();

    const db = new DatabaseSync(dbPath);
    const dump = JSON.stringify(db.prepare('SELECT * FROM execution_ledger').all());
    db.close();
    expect(dump).toContain('scope_hash');
    expect(dump).not.toContain(sentinel);
    expect(dump).not.toContain('sample.echo');
    expect(dump).not.toContain('chatgpt.com');
    expect(dump).not.toContain('private-chat');
    expect(dump).not.toContain('secret-call-id');
  });

  it('never downgrades a settled record to unknown and enforces semantic repeat protection', () => {
    const store = new DaemonStore(':memory:');
    const baseTime = 1_700_000_000_000;
    const k1 = computeExecutionKeys({
      scopeUrl: 'https://chatgpt.com/c/1',
      callId: 'id-1',
      toolName: 'sample.start_process',
      args: { command: 'rm temp' },
      providerKey: 'loopback',
    });
    const k2 = computeExecutionKeys({
      scopeUrl: 'https://chatgpt.com/c/1',
      callId: 'id-2',
      toolName: 'sample.start_process',
      args: { command: 'rm temp' },
      providerKey: 'loopback',
    });

    const first = store.claimExecution({ ...k1, mutating: true, mode: 'automatic', now: baseTime });
    expect(first.allowed).toBe(true);
    store.markDispatched(first.record.recordId, baseTime + 1);
    store.markSettled(first.record.recordId, 'succeeded', baseTime + 2);
    expect(store.markUnknown(first.record.recordId, 'timeout', baseTime + 3)).toBe(false);
    expect(store.getRecord(first.record.recordId)?.status).toBe('succeeded');

    // Different callId, identical mutating command within repeat window -> blocked
    const second = store.claimExecution({ ...k2, mutating: true, mode: 'automatic', now: baseTime + 1000 });
    expect(second).toMatchObject({ allowed: false, verdict: 'duplicate_repeat' });

    // Manual mode is allowed
    const manual = store.claimExecution({ ...k2, mutating: true, mode: 'manual', now: baseTime + 1001 });
    expect(manual.allowed).toBe(true);
    store.close();
  });

  it('prunes expired TTL records and returns batch execution statuses', () => {
    const store = new DaemonStore(':memory:', { ttlMs: 1000, maxLedgerRecords: 50 });
    const keys = computeExecutionKeys({
      scopeUrl: 'https://chatgpt.com/c/ttl',
      callId: 'old-call',
      toolName: 'sample.echo',
      args: { a: 1 },
      providerKey: 'p',
    });
    const c = store.claimExecution({ ...keys, mutating: true, mode: 'automatic', now: 10_000 });
    expect(c.allowed).toBe(true);
    store.markSettled(c.record.recordId, 'succeeded', 10_000);

    const before = store.getExecutionStatusBatch({
      scopeUrl: 'https://chatgpt.com/c/ttl',
      defaultProviderKey: 'p',
      calls: [{ callId: 'old-call', toolName: 'sample.echo', args: { a: 1 } }],
      now: 10_500,
    });
    expect(before[0]).toMatchObject({ callId: 'old-call', status: 'succeeded', mutatingRepeat: true });

    store.pruneLedger(12_000);
    expect(store.getRecord(c.record.recordId)).toBeNull();
    store.close();
  });
});

describe('DaemonStore artifacts & policies', () => {
  it('stores artifacts, slices line ranges, evicts by count/bytes, and persists across reopen', () => {
    const base = makeTempDir();
    const dbPath = join(base, 'state.db');
    const store = new DaemonStore(dbPath, { maxArtifactsPerConversation: 2, maxArtifactTotalBytes: 200 });

    const a1 = store.putArtifact({
      conversationId: 'conv-1',
      fileName: 'a1.txt',
      body: 'line1\nline2\nline3\nline4',
      sourceChars: 23,
    });
    const range = store.getArtifactRange(a1.id, 2, 3);
    expect(range).toMatchObject({
      id: a1.id,
      fileName: 'a1.txt',
      startLine: 2,
      endLine: 3,
      totalLines: 4,
      text: 'line2\nline3',
    });

    const a2 = store.putArtifact({ conversationId: 'conv-1', fileName: 'a2.txt', body: 'x'.repeat(20) });
    const a3 = store.putArtifact({ conversationId: 'conv-1', fileName: 'a3.txt', body: 'y'.repeat(20) });
    // Evicts oldest (a1) due to maxArtifactsPerConversation = 2
    expect(store.getArtifactRange(a1.id, 1, 2)).toBeNull();
    expect(store.listArtifacts('conv-1').map(a => a.id)).toEqual([a2.id, a3.id]);
    store.close();

    const reopened = new DaemonStore(dbPath);
    expect(reopened.listArtifacts('conv-1').map(a => a.id)).toEqual([a2.id, a3.id]);
    reopened.clearArtifacts('conv-1');
    expect(reopened.listArtifacts('conv-1')).toEqual([]);
    reopened.close();
  });

  it('persists policies with partial patches and WAL mode enabled', () => {
    const base = makeTempDir();
    const dbPath = join(base, 'state.db');
    const store = new DaemonStore(dbPath);
    expect(store.getPolicy('global')).toBeNull();

    store.setPolicy('global', {
      enabledTools: ['dreamwalk.read', 'dreamwalk.search'],
      sandboxMode: 'strict',
    });
    const patched = store.setPolicy('global', {
      allowNetHosts: ['example.com'],
    });
    expect(patched).toMatchObject({
      scopeKey: 'global',
      enabledTools: ['dreamwalk.read', 'dreamwalk.search'],
      sandboxMode: 'strict',
      allowNetHosts: ['example.com'],
    });
    store.close();

    const db = new DatabaseSync(dbPath);
    const mode = db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
    expect(mode.journal_mode.toLowerCase()).toBe('wal');
    db.close();
  });

  it('truncates oversized single artifacts UTF-8 safely instead of self-deleting them', () => {
    const store = new DaemonStore(':memory:', { maxArtifactsPerConversation: 5, maxArtifactTotalBytes: 10 });
    const saved = store.putArtifact({
      conversationId: 'conv-big',
      fileName: 'big.txt',
      body: 'abcédefghijklm',
    });
    expect(saved.truncatedAtStoreCap).toBe(true);
    const fetched = store.getArtifactRange(saved.id, 1, 10);
    expect(fetched).not.toBeNull();
    expect(fetched!.truncatedAtStoreCap).toBe(true);
    expect(Buffer.byteLength(fetched!.text, 'utf8')).toBeLessThanOrEqual(10);
    expect(fetched!.text).not.toContain('\uFFFD');
    expect(fetched!.sourceChars).toBe('abcédefghijklm'.length);
    store.close();
  });

  it('prunes execution_ledger during steady-state claims to enforce maxLedgerRecords', () => {
    const store = new DaemonStore(':memory:', { maxLedgerRecords: 5, pruneEveryClaims: 3 });
    for (let i = 0; i < 12; i++) {
      const claim = store.claimExecution({
        scopeUrl: 'https://chatgpt.com/c/prune-runtime',
        callId: `c-${i}`,
        toolName: 'sample.echo',
        args: { i },
        providerKey: 'p',
        mutating: false,
        mode: 'automatic',
        now: 1000 + i,
      });
      expect(claim.allowed).toBe(true);
      if (claim.allowed) store.markSettled(claim.record.recordId, 'succeeded', 1000 + i);
    }
    // Check live row count before reopen via internal query or SQLite file
    const kept = Array.from({ length: 12 }, (_, i) => {
      const k = computeExecutionKeys({
        scopeUrl: 'https://chatgpt.com/c/prune-runtime',
        callId: `c-${i}`,
        toolName: 'sample.echo',
        args: { i },
        providerKey: 'p',
      });
      return store.findLatestByCallKey(k.callKey);
    }).filter(Boolean);
    expect(kept.length).toBeLessThanOrEqual(7);
    store.close();
  });

  it('rejects invalid sandboxMode values in setPolicy', () => {
    const store = new DaemonStore(':memory:');
    expect(() => store.setPolicy('global', { sandboxMode: 'yolo' })).toThrow(/sandboxMode/i);
    expect(store.setPolicy('global', { sandboxMode: 'readonly' })?.sandboxMode).toBe('readonly');
    expect(store.setPolicy('global', { sandboxMode: 'unsandboxed' })?.sandboxMode).toBe('unsandboxed');
    expect(store.setPolicy('global', { sandboxMode: null })?.sandboxMode).toBeNull();
    store.close();
  });

  it('normalizes URL conversationIds consistently across setMountedRoots and assertPathInMountedRoots', () => {
    const base = makeTempDir();
    const root = join(base, 'ws');
    const outside = join(base, 'outside');
    mkdirSync(root);
    mkdirSync(outside);
    writeFileSync(join(root, 'ok.txt'), 'ok');
    writeFileSync(join(outside, 'no.txt'), 'no');

    const store = new DaemonStore(':memory:');
    store.setMountedRoots('https://chatgpt.com/c/abc?utm=1#top', [root]);
    expect(store.getSession('https://chatgpt.com/c/abc?utm=2#bot')?.mountedRoots).toEqual([root]);
    expect(() => store.assertPathInMountedRoots('https://chatgpt.com/c/abc?other=9', join(outside, 'no.txt'))).toThrow(
      RootAccessError,
    );
    expect(store.assertPathInMountedRoots('https://chatgpt.com/c/abc', join(root, 'ok.txt'))).toBe(
      join(root, 'ok.txt'),
    );
    store.close();
  });
});
