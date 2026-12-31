import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ExecutionLedger,
  canonicalJson,
  checkExecutionDuplicate,
  computeExecutionKeys,
  normalizeExecutionScope,
  sha256Hex,
  type ExecutionLedgerRecord,
} from '../../chrome-extension/src/background/executionLedger';
import { isProcessTool } from '../../chrome-extension/src/background/callGate';
import { canAutoRunProcess } from '../../chrome-extension/src/background/processCommand';

function createMemoryStorage(initial: Record<string, unknown> = {}) {
  const data: Record<string, unknown> = { ...initial };
  const get = vi.fn(async (key?: string | string[] | null) => {
    if (!key) return { ...data };
    if (typeof key === 'string') return { [key]: data[key] };
    const out: Record<string, unknown> = {};
    for (const k of key) out[k] = data[k];
    return out;
  });
  const set = vi.fn(async (items: Record<string, unknown>) => {
    Object.assign(data, items);
  });
  const remove = vi.fn(async (key: string | string[]) => {
    for (const k of Array.isArray(key) ? key : [key]) delete data[k];
  });
  return { data, get, set, remove };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-21T16:00:00.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('execution ledger pure helpers', () => {
  it('canonicalJson deterministically sorts nested keys and matches JSON.stringify for undefined/arrays', () => {
    const a = { z: 1, a: { d: undefined, c: 2, b: [1, undefined, { y: true, x: null }] } };
    const b = { a: { b: [1, undefined, { x: null, y: true }], c: 2 }, z: 1 };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(canonicalJson(a)).toBe('{"a":{"b":[1,null,{"x":null,"y":true}],"c":2},"z":1}');
    expect(canonicalJson({ a: Number.NaN, b: Number.POSITIVE_INFINITY, c: 'hi' })).toBe('{"a":null,"b":null,"c":"hi"}');
  });

  it('normalizeExecutionScope strips hashes and non-stable queries, preserves q/udm on Google Search', () => {
    expect(normalizeExecutionScope('https://chatgpt.com/c/abc-123?utm=foo#bottom')).toBe(
      'https://chatgpt.com/c/abc-123',
    );
    expect(normalizeExecutionScope('https://gemini.google.com/app/xyz?hl=en#reply')).toBe(
      'https://gemini.google.com/app/xyz',
    );
    expect(normalizeExecutionScope('https://www.google.com/search?udm=50&ved=junk&q=hello+world#top')).toBe(
      'https://www.google.com/search?q=hello+world&udm=50',
    );
    expect(normalizeExecutionScope('https://www.google.com/search?q=hello+world')).toBe(
      'https://www.google.com/search?q=hello+world',
    );
  });

  it('computeExecutionKeys distinguishes different args under the same callId and hides raw data in hashes', async () => {
    const k1 = await computeExecutionKeys({
      scopeUrl: 'https://chatgpt.com/c/123?token=SECRET_URL',
      callId: '7',
      toolName: 'sample.write',
      args: { message: 'SECRET_ARGS_ONE', nested: { b: 2, a: 1 } },
    });
    const k2 = await computeExecutionKeys({
      scopeUrl: 'https://chatgpt.com/c/123',
      callId: '7',
      toolName: 'sample.write',
      args: { nested: { a: 1, b: 2 }, message: 'SECRET_ARGS_ONE' },
    });
    const k3 = await computeExecutionKeys({
      scopeUrl: 'https://chatgpt.com/c/123',
      callId: '7',
      toolName: 'sample.write',
      args: { message: 'SECRET_ARGS_TWO' },
    });

    expect(k1).toEqual(k2);
    expect(k1.callKey).not.toBe(k3.callKey);
    expect(k1.fingerprint).not.toBe(k3.fingerprint);
    expect(k1.scopeHash).toBe(await sha256Hex('https://chatgpt.com/c/123'));
    const serialized = JSON.stringify(k1);
    expect(serialized).not.toMatch(/SECRET_URL|SECRET_ARGS|chatgpt\.com|sample\.write/);
  });

  it('checks guardrail eligibility independently of repeat protection', () => {
    expect(isProcessTool('sample.start_process')).toBe(true);
    expect(canAutoRunProcess({ command: 'pwd' }, true)).toBe(true);
    expect(canAutoRunProcess({ command: 'git status --short && ls -la' }, true)).toBe(true);
    expect(canAutoRunProcess({ command: 'git status --short && pnpm test' }, true)).toBe(false);
    expect(canAutoRunProcess({ command: 'cd /tmp/evil && make' }, true)).toBe(false);
    expect(canAutoRunProcess({ command: "echo 'rm -rf is text'" }, true)).toBe(true);
    expect(canAutoRunProcess({ command: 'rm -rf example-dir' }, true)).toBe(false);
    expect(canAutoRunProcess({ command: 'bash script.sh' }, true)).toBe(false);
    expect(canAutoRunProcess({ command: 'npm install left-pad' }, true)).toBe(false);
  });
});

describe('ExecutionLedger WAL, restart sweep, scope promotion, privacy, and eviction', () => {
  it('persists WAL transitions claimed -> dispatched -> succeeded / tool_error / unknown / failed_before_dispatch', async () => {
    const storage = createMemoryStorage();
    const ledger = new ExecutionLedger(storage);
    await ledger.ready;

    const k1 = await computeExecutionKeys({
      scopeUrl: 'https://chatgpt.com/c/1',
      callId: 'c1',
      toolName: 'sample.echo',
      args: { m: '1' },
    });
    const r1 = ledger.claim({ ...k1, mutating: false, mode: 'automatic', tabId: 1, callId: 'c1' });
    expect(r1.status).toBe('claimed');

    const d1 = await ledger.markDispatched(r1.recordId);
    expect(d1.persisted).toBe(true);
    expect(storage.set).toHaveBeenCalledTimes(1);
    expect((storage.data.mcp_execution_ledger_v1 as { records: ExecutionLedgerRecord[] }).records[0].status).toBe(
      'dispatched',
    );

    await ledger.markSettled(r1.recordId, 'succeeded');
    expect(ledger.findLatestByCallKey(k1.callKey)?.status).toBe('succeeded');

    const k2 = await computeExecutionKeys({
      scopeUrl: 'https://chatgpt.com/c/1',
      callId: 'c2',
      toolName: 'sample.fail',
      args: { m: '2' },
    });
    const r2 = ledger.claim({ ...k2, mutating: false, mode: 'automatic', tabId: 1, callId: 'c2' });
    await ledger.markDispatched(r2.recordId);
    await ledger.markSettled(r2.recordId, 'tool_error');
    expect(ledger.findLatestByCallKey(k2.callKey)?.status).toBe('tool_error');

    const k3 = await computeExecutionKeys({
      scopeUrl: 'https://chatgpt.com/c/1',
      callId: 'c3',
      toolName: 'sample.slow',
      args: { m: '3' },
    });
    const r3 = ledger.claim({ ...k3, mutating: true, mode: 'automatic', tabId: 1, callId: 'c3' });
    await ledger.markDispatched(r3.recordId);
    await ledger.markUnknown(r3.recordId, 'timeout');
    expect(ledger.findLatestByCallKey(k3.callKey)).toMatchObject({ status: 'unknown', unknownReason: 'timeout' });

    const k4 = await computeExecutionKeys({
      scopeUrl: 'https://chatgpt.com/c/1',
      callId: 'c4',
      toolName: 'sample.write',
      args: { m: '4' },
    });
    const r4 = ledger.claim({ ...k4, mutating: true, mode: 'automatic', tabId: 1, callId: 'c4' });
    await ledger.markFailedBeforeDispatch(r4.recordId);
    expect(ledger.findLatestByCallKey(k4.callKey)).toBeUndefined();
    expect(ledger.getRecord(r4.recordId)?.status).toBe('failed_before_dispatch');
  });

  it('sweeps claimed -> failed_before_dispatch and dispatched -> unknown (worker_restarted) on reload and drops malformed rows', async () => {
    const storage = createMemoryStorage();
    const first = new ExecutionLedger(storage);
    await first.ready;

    const kClaimed = await computeExecutionKeys({
      scopeUrl: 'https://chatgpt.com/c/1',
      callId: 'claimed-1',
      toolName: 'sample.write',
      args: { m: 'SECRET_CLAIMED' },
    });
    const rClaimed = first.claim({ ...kClaimed, mutating: true, mode: 'automatic', tabId: 1, callId: 'claimed-1' });
    // Force-persist claimed state to simulate crash between claim and dispatch
    const kDispatched = await computeExecutionKeys({
      scopeUrl: 'https://chatgpt.com/c/1',
      callId: 'disp-1',
      toolName: 'sample.slow',
      args: { m: 'SECRET_DISP' },
    });
    const rDispatched = first.claim({ ...kDispatched, mutating: true, mode: 'automatic', tabId: 1, callId: 'disp-1' });
    await first.markDispatched(rDispatched.recordId);

    const raw = storage.data.mcp_execution_ledger_v1 as { version: number; records: unknown[] };
    raw.records.push({ bad: 'row', command: 'SECRET_BAD' });

    // Simulate worker restart with fresh ledger instance against same storage
    const restarted = new ExecutionLedger(storage);
    await restarted.ready;

    expect(restarted.getRecord(rClaimed.recordId)?.status).toBe('failed_before_dispatch');
    expect(restarted.getRecord(rDispatched.recordId)).toMatchObject({
      status: 'unknown',
      unknownReason: 'worker_restarted',
    });
    expect(restarted.findLatestByCallKey(kDispatched.callKey)).toMatchObject({
      status: 'unknown',
      unknownReason: 'worker_restarted',
    });
    const dump = JSON.stringify(storage.data.mcp_execution_ledger_v1);
    expect(dump).not.toMatch(/SECRET_CLAIMED|SECRET_DISP|SECRET_BAD|sample\.write|sample\.slow|chatgpt\.com/);
  });

  it('promotes recent records from ephemeral new-chat routes to concrete conversation URLs within the same tab', async () => {
    const storage = createMemoryStorage();
    const ledger = new ExecutionLedger(storage);
    await ledger.ready;

    const ephemeralUrls = [
      ['https://chatgpt.com/', 'https://chatgpt.com/c/conv-1'],
      ['https://chatgpt.com/new', 'https://chatgpt.com/c/conv-2'],
      ['https://gemini.google.com/app', 'https://gemini.google.com/app/conv-3'],
      ['https://aistudio.google.com/prompts/new_chat', 'https://aistudio.google.com/prompts/conv-4'],
    ] as const;

    for (const [index, [oldUrl, newUrl]] of ephemeralUrls.entries()) {
      const kOld = await computeExecutionKeys({
        scopeUrl: oldUrl,
        callId: `c-${index}`,
        toolName: 'sample.write',
        args: { message: `m-${index}` },
      });
      const rec = ledger.claim({ ...kOld, mutating: true, mode: 'automatic', tabId: 10 + index, callId: `c-${index}` });
      await ledger.markDispatched(rec.recordId);
      await ledger.markSettled(rec.recordId, 'succeeded');

      // Different tab must NOT promote records belonging to another tab
      const wrongTabPromoted = await ledger.promoteScope(oldUrl, newUrl, 999);
      expect(wrongTabPromoted).toBe(0);

      // Same tab promotes cleanly
      const promoted = await ledger.promoteScope(oldUrl, newUrl, 10 + index);
      expect(promoted).toBe(1);

      const kNew = await computeExecutionKeys({
        scopeUrl: newUrl,
        callId: `c-${index}`,
        toolName: 'sample.write',
        args: { message: `m-${index}` },
      });
      expect(ledger.findLatestByCallKey(kNew.callKey)?.status).toBe('succeeded');
      expect(ledger.findRecentBySemanticKey(kNew.semanticKey)?.status).toBe('succeeded');
    }
  });

  it('still blocks exact replay of a completed v1 record after load', async () => {
    const callId = 'legacy-call-id';
    const keys = await computeExecutionKeys({
      scopeUrl: 'https://chatgpt.com/c/legacy',
      callId,
      toolName: 'sample.write',
      args: {},
    });
    const { scopeHash, fingerprint, semanticKey } = keys;
    const legacy: ExecutionLedgerRecord = {
      version: 1,
      recordId: crypto.randomUUID(),
      scopeHash,
      fingerprint,
      semanticKey,
      callKey: await sha256Hex(`${scopeHash}\0${callId}\0${fingerprint}`),
      status: 'succeeded',
      mutating: true,
      mode: 'automatic',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const storage = createMemoryStorage({ mcp_execution_ledger_v1: { version: 1, records: [legacy] } });
    const ledger = new ExecutionLedger(storage);
    await ledger.ready;
    expect(checkExecutionDuplicate(ledger, keys, { mutating: true, mode: 'automatic', includeSemantic: false })).toBe(
      'duplicate_completed',
    );
  });

  async function settledNewChat() {
    const storage = createMemoryStorage();
    const ledger = new ExecutionLedger(storage);
    await ledger.ready;
    const oldUrl = 'https://chatgpt.com/new';
    const newUrl = 'https://chatgpt.com/c/promoted';
    const call = { callId: 'private-call-id', toolName: 'sample.write', args: {} };
    const keys = await computeExecutionKeys({ ...call, scopeUrl: oldUrl });
    const record = ledger.claim({ ...keys, mutating: true, mode: 'automatic', tabId: 42, callId: call.callId });
    await ledger.markDispatched(record.recordId);
    await ledger.markSettled(record.recordId, 'succeeded');
    const target = await computeExecutionKeys({ ...call, scopeUrl: newUrl });
    return { storage, ledger, oldUrl, newUrl, call, target };
  }

  it('never restores cleared records when promotion is in flight', async () => {
    const { storage, ledger, oldUrl, newUrl, target } = await settledNewChat();
    const promotion = ledger.promoteScope(oldUrl, newUrl, 42);
    // Let promotion finish scope lookup so clear runs while the destination keys are pending.
    await Promise.all([ledger.ready]);
    await ledger.clear();
    await promotion;
    expect(ledger.findLatestByCallKey(target.callKey)).toBeUndefined();
    expect(ledger.findRecentBySemanticKey(target.semanticKey)).toBeUndefined();
    const restarted = new ExecutionLedger(storage);
    await restarted.ready;
    expect(restarted.findLatestByCallKey(target.callKey)).toBeUndefined();
  });

  it.each(['worker restart', 'metadata eviction'])('preserves tab-scoped promotion after %s', async scenario => {
    const session = createMemoryStorage();
    vi.stubGlobal('chrome', { storage: { session } });
    const { storage, ledger, oldUrl, newUrl, call, target } = await settledNewChat();
    const active = scenario === 'worker restart' ? new ExecutionLedger(storage) : ledger;
    await active.ready;
    if (scenario === 'metadata eviction') {
      for (let i = 0; i < 200; i++) {
        const callId = `other-${i}`;
        const keys = await computeExecutionKeys({ ...call, callId, scopeUrl: 'https://chatgpt.com/c/other' });
        active.claim({ ...keys, mutating: false, mode: 'automatic', tabId: 99, callId });
      }
    }
    expect(JSON.stringify(storage.data)).not.toContain(call.callId);
    expect(await active.promoteScope(oldUrl, newUrl, 99)).toBe(0);
    expect(await active.promoteScope(oldUrl, newUrl, 42)).toBe(1);
    expect(active.findLatestByCallKey(target.callKey)?.status).toBe('succeeded');
    expect(active.findRecentBySemanticKey(target.semanticKey)?.status).toBe('succeeded');
    expect(JSON.stringify(storage.data)).not.toContain(call.callId);
  });

  it('rejects reuse of a tab number in a new browser session', async () => {
    const session = createMemoryStorage();
    vi.stubGlobal('chrome', { storage: { session } });
    const { storage, oldUrl, newUrl, target } = await settledNewChat();
    await session.remove(Object.keys(session.data));
    const restarted = new ExecutionLedger(storage);
    await restarted.ready;
    expect(await restarted.promoteScope(oldUrl, newUrl, 42)).toBe(0);
    expect(restarted.findLatestByCallKey(target.callKey)).toBeUndefined();
  });

  it('tracks semantic repeat protection inside 15m window and links manual reruns via rerunOf', async () => {
    const storage = createMemoryStorage();
    const ledger = new ExecutionLedger(storage);
    await ledger.ready;

    const k1 = await computeExecutionKeys({
      scopeUrl: 'https://chatgpt.com/c/r1',
      callId: 'call-1',
      toolName: 'sample.write',
      args: { message: 'hello' },
    });
    const r1 = ledger.claim({ ...k1, mutating: true, mode: 'automatic', tabId: 1, callId: 'call-1' });
    await ledger.markDispatched(r1.recordId);
    await ledger.markSettled(r1.recordId, 'succeeded');

    // New callId, same semanticKey -> detected as recent semantic repeat
    const k2 = await computeExecutionKeys({
      scopeUrl: 'https://chatgpt.com/c/r1',
      callId: 'call-2',
      toolName: 'sample.write',
      args: { message: 'hello' },
    });
    expect(k2.callKey).not.toBe(k1.callKey);
    expect(k2.semanticKey).toBe(k1.semanticKey);
    expect(ledger.findRecentBySemanticKey(k2.semanticKey)?.recordId).toBe(r1.recordId);

    // Manual rerun creates new record linked via rerunOf
    const rRerun = ledger.claim({
      ...k1,
      mutating: true,
      mode: 'rerun',
      rerunOf: r1.recordId,
      tabId: 1,
      callId: 'call-1',
    });
    await ledger.markDispatched(rRerun.recordId);
    await ledger.markSettled(rRerun.recordId, 'succeeded');
    expect(rRerun.rerunOf).toBe(r1.recordId);
    expect(rRerun.mode).toBe('rerun');
    expect(ledger.findLatestByCallKey(k1.callKey)?.recordId).toBe(rRerun.recordId);

    // Beyond 15 min window, semantic repeat expires
    vi.advanceTimersByTime(16 * 60 * 1000);
    expect(ledger.findRecentBySemanticKey(k2.semanticKey)).toBeUndefined();
  });

  it('persists a status change without serializing unchanged records or mutating earlier snapshots', async () => {
    const storage = createMemoryStorage();
    const ledger = new ExecutionLedger(storage);
    await ledger.ready;
    const records = [];
    for (let i = 0; i < 64; i++) {
      const keys = await computeExecutionKeys({
        scopeUrl: 'https://chatgpt.com/c/warm',
        callId: String(i),
        toolName: 'sample.echo',
        args: { i },
      });
      records.push(ledger.claim({ ...keys, mutating: false, mode: 'automatic' }));
    }
    const target = records.pop()!;
    await ledger.markDispatched(target.recordId);
    const snapshot = () => (storage.data.mcp_execution_ledger_v1 as { records: ExecutionLedgerRecord[] }).records;
    const dispatched = snapshot();
    const stringify = vi.spyOn(JSON, 'stringify');
    await ledger.markSettled(target.recordId, 'succeeded');
    const serialized = stringify.mock.results.map(result => result.value).join('');
    stringify.mockRestore();

    expect(dispatched.find(r => r.recordId === target.recordId)?.status).toBe('dispatched');
    expect(snapshot().find(r => r.recordId === target.recordId)?.status).toBe('succeeded');
    expect(snapshot()).toHaveLength(64);
    expect(records.filter(r => serialized.includes(r.recordId))).toHaveLength(0);
  });

  it('enforces TTL, max 500 records, and 256 KB cap while prioritizing dispatched and recent unknown records', async () => {
    const storage = createMemoryStorage();
    const ledger = new ExecutionLedger(storage);
    await ledger.ready;

    // Create a dispatched record and a recent unknown record first (oldest timestamps)
    const kDisp = await computeExecutionKeys({
      scopeUrl: 'https://chatgpt.com/c/e',
      callId: 'keep-disp',
      toolName: 'sample.slow',
      args: { i: -2 },
    });
    const rDisp = ledger.claim({ ...kDisp, mutating: true, mode: 'automatic', tabId: 1, callId: 'keep-disp' });
    await ledger.markDispatched(rDisp.recordId);

    const kUnk = await computeExecutionKeys({
      scopeUrl: 'https://chatgpt.com/c/e',
      callId: 'keep-unk',
      toolName: 'sample.slow',
      args: { i: -1 },
    });
    const rUnk = ledger.claim({ ...kUnk, mutating: true, mode: 'automatic', tabId: 1, callId: 'keep-unk' });
    await ledger.markDispatched(rUnk.recordId);
    await ledger.markUnknown(rUnk.recordId, 'timeout');

    // Add 510 settled records
    for (let i = 0; i < 510; i++) {
      vi.advanceTimersByTime(10);
      const k = await computeExecutionKeys({
        scopeUrl: 'https://chatgpt.com/c/e',
        callId: `s-${i}`,
        toolName: 'sample.echo',
        args: { i },
      });
      const r = ledger.claim({ ...k, mutating: false, mode: 'automatic', tabId: 1, callId: `s-${i}` });
      await ledger.markDispatched(r.recordId);
      await ledger.markSettled(r.recordId, 'succeeded');
    }

    const persisted = storage.data.mcp_execution_ledger_v1 as { records: ExecutionLedgerRecord[] };
    expect(persisted.records.length).toBeLessThanOrEqual(500);
    expect(JSON.stringify(persisted).length).toBeLessThanOrEqual(256 * 1024);
    expect(persisted.records.some(r => r.recordId === rDisp.recordId)).toBe(true);
    expect(persisted.records.some(r => r.recordId === rUnk.recordId)).toBe(true);

    // Advance past 14-day TTL -> old settled records expire on next persist/prune
    vi.advanceTimersByTime(15 * 24 * 60 * 60 * 1000);
    const kFresh = await computeExecutionKeys({
      scopeUrl: 'https://chatgpt.com/c/e',
      callId: 'fresh',
      toolName: 'sample.echo',
      args: { fresh: true },
    });
    const rFresh = ledger.claim({ ...kFresh, mutating: false, mode: 'automatic', tabId: 1, callId: 'fresh' });
    await ledger.markDispatched(rFresh.recordId);
    await ledger.markSettled(rFresh.recordId, 'succeeded');

    const afterTtl = storage.data.mcp_execution_ledger_v1 as { records: ExecutionLedgerRecord[] };
    expect(afterTtl.records.length).toBeLessThanOrEqual(2);
    expect(afterTtl.records.some(r => r.recordId === rFresh.recordId)).toBe(true);
  });

  it('degrades safely when chrome.storage.local.set rejects without losing in-memory dedupe state', async () => {
    const storage = createMemoryStorage();
    storage.set.mockRejectedValue(new Error('SECRET_QUOTA_ERROR'));
    const ledger = new ExecutionLedger(storage);
    await ledger.ready;

    const k = await computeExecutionKeys({
      scopeUrl: 'https://chatgpt.com/c/q',
      callId: 'q1',
      toolName: 'sample.write',
      args: { m: 'x' },
    });
    const r = ledger.claim({ ...k, mutating: true, mode: 'automatic', tabId: 1, callId: 'q1' });
    const res = await ledger.markDispatched(r.recordId);

    expect(res.persisted).toBe(false);
    expect(ledger.notice).toContain('unavailable');
    expect(ledger.notice).not.toContain('SECRET_QUOTA_ERROR');
    expect(ledger.findLatestByCallKey(k.callKey)?.status).toBe('dispatched');

    await ledger.markFailedBeforeDispatch(r.recordId);
    expect(ledger.getRecord(r.recordId)?.status).toBe('failed_before_dispatch');
  });
});
