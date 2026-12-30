import * as fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EXECUTION_LEDGER_KEY,
  ExecutionLedger,
  canonicalJson,
  computeExecutionKeys,
  executeGatedToolCall,
  executionLedger,
  sha256Hex,
  type ExecutionLedgerRecord,
  type UnknownReason,
} from '../../chrome-extension/src/background/executionLedger';

const SEED = Number(process.env.FC_SEED ?? 20261229);
const RUNS = Number(process.env.FC_RUNS ?? 60);

function createBackingStorage() {
  const store = new Map<string, unknown>();
  let failWrites = false;
  return {
    store,
    setFailWrites: (v: boolean) => {
      failWrites = v;
    },
    get: async (key?: string | string[] | null) => {
      if (!key) return Object.fromEntries(store.entries());
      if (typeof key === 'string') return store.has(key) ? { [key]: structuredClone(store.get(key)) } : {};
      const out: Record<string, unknown> = {};
      for (const k of key) if (store.has(k)) out[k] = structuredClone(store.get(k));
      return out;
    },
    set: async (items: Record<string, unknown>) => {
      if (failWrites) throw new Error('quota exceeded');
      for (const [k, v] of Object.entries(items)) store.set(k, structuredClone(v));
    },
    remove: async (key: string | string[]) => {
      if (failWrites) throw new Error('quota exceeded');
      for (const k of Array.isArray(key) ? key : [key]) store.delete(k);
    },
  };
}

function shuffleKeys(value: unknown, rngSeed: number): unknown {
  if (Array.isArray(value)) return value.map((v, i) => shuffleKeys(v, rngSeed + i + 1));
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    entries.sort((a, b) => {
      const ha = Math.imul(a[0].length + rngSeed, 2654435761) ^ a[0].charCodeAt(0);
      const hb = Math.imul(b[0].length + rngSeed, 2654435761) ^ b[0].charCodeAt(0);
      return ha - hb;
    });
    const out: Record<string, unknown> = {};
    for (const [k, v] of entries) out[k] = shuffleKeys(v, rngSeed + k.length + 7);
    return out;
  }
  return value;
}

const jsonObjArb = fc.jsonValue().filter(v => v !== null && typeof v === 'object' && !Array.isArray(v));

function fakeKeys(tag: number) {
  const hex = (n: number) => n.toString(16).padStart(64, '0');
  return {
    scopeHash: hex(1),
    fingerprint: hex(tag + 10),
    callKey: hex(tag + 1000),
    semanticKey: hex(tag + 2000),
  };
}

describe('ExecutionLedger properties', () => {
  afterEach(() => {
    delete (globalThis as any).chrome;
  });

  it('canonicalJson is invariant under arbitrary object key permutations and rejects cycles', async () => {
    await fc.assert(
      fc.property(jsonObjArb, fc.integer({ min: 1, max: 10_000 }), (obj, perm) => {
        const shuffled = shuffleKeys(obj, perm);
        expect(canonicalJson(shuffled)).toBe(canonicalJson(obj));
      }),
      { seed: SEED, numRuns: RUNS * 2 },
    );
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    expect(() => canonicalJson(cyc)).toThrow(TypeError);
  });

  it('sha256Hex matches crypto.subtle.digest bit-for-bit across boundaries and arbitrary Unicode', async () => {
    const encoder = new TextEncoder();
    const subtleHex = async (s: string) => {
      const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', encoder.encode(s)));
      return Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
    };
    for (const len of [0, 1, 55, 56, 63, 64, 65, 128, 4096]) {
      const sample = 'a'.repeat(len);
      expect(await sha256Hex(sample)).toBe(await subtleHex(sample));
    }
    await fc.assert(
      fc.asyncProperty(fc.string({ maxLength: 500 }), async s => {
        expect(await sha256Hex(s)).toBe(await subtleHex(s));
      }),
      { seed: SEED, numRuns: RUNS * 2 },
    );
  });

  it('secondary indices match full-scan semantics across random status transitions', async () => {
    const backing = createBackingStorage();
    const ledger = new ExecutionLedger(backing);
    await ledger.ready;
    const shadow: ExecutionLedgerRecord[] = [];
    const effective = new Set<ExecutionLedgerRecord['status']>([
      'claimed',
      'dispatched',
      'succeeded',
      'tool_error',
      'unknown',
    ]);
    const repeat = new Set<ExecutionLedgerRecord['status']>(['claimed', 'dispatched', 'succeeded', 'unknown']);
    const newer = (a: ExecutionLedgerRecord, b: ExecutionLedgerRecord) =>
      a.updatedAt > b.updatedAt || (a.updatedAt === b.updatedAt && a.createdAt >= b.createdAt);

    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.oneof(
            fc.tuple(fc.constant('claim' as const), fc.integer({ min: 1, max: 5 }), fc.integer({ min: 1, max: 3 })),
            fc.tuple(
              fc.constant('transition' as const),
              fc.integer({ min: 0, max: 100 }),
              fc.constantFrom<'dispatched' | 'succeeded' | 'tool_error' | 'unknown' | 'failed_before_dispatch'>(
                'dispatched',
                'succeeded',
                'tool_error',
                'unknown',
                'failed_before_dispatch',
              ),
            ),
          ),
          { minLength: 1, maxLength: 30 },
        ),
        async ops => {
          await ledger.clear();
          shadow.length = 0;
          for (const op of ops) {
            if (op[0] === 'claim') {
              const keys = fakeKeys(op[1]);
              keys.semanticKey = (op[2] + 5000).toString(16).padStart(64, '0');
              const rec = ledger.claim({ ...keys, mutating: true, mode: 'automatic' });
              shadow.push(rec);
            } else if (shadow.length > 0) {
              const target = shadow[op[1] % shadow.length]!;
              const nextStatus = op[2];
              if (nextStatus === 'dispatched') await ledger.markDispatched(target.recordId);
              else if (nextStatus === 'succeeded' || nextStatus === 'tool_error')
                await ledger.markSettled(target.recordId, nextStatus);
              else if (nextStatus === 'unknown') await ledger.markUnknown(target.recordId, 'timeout');
              else await ledger.markFailedBeforeDispatch(target.recordId);
              const synced = ledger.getRecord(target.recordId);
              if (synced) Object.assign(target, synced);
            }
          }
          for (let tag = 1; tag <= 5; tag++) {
            const callKey = fakeKeys(tag).callKey;
            const expected = shadow
              .filter(r => r.callKey === callKey && effective.has(r.status))
              .reduce<ExecutionLedgerRecord | undefined>((b, r) => (!b || newer(r, b) ? r : b), undefined);
            expect(ledger.findLatestByCallKey(callKey)?.recordId).toBe(expected?.recordId);
          }
          for (let sem = 1; sem <= 3; sem++) {
            const semanticKey = (sem + 5000).toString(16).padStart(64, '0');
            const expected = shadow
              .filter(r => r.semanticKey === semanticKey && repeat.has(r.status))
              .reduce<ExecutionLedgerRecord | undefined>((b, r) => (!b || newer(r, b) ? r : b), undefined);
            expect(ledger.findRecentBySemanticKey(semanticKey)?.recordId).toBe(expected?.recordId);
          }
        },
      ),
      { seed: SEED, numRuns: 30 },
    );
  });

  it('computeExecutionKeys isolates distinct providers with identical toolName and args', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.string({ minLength: 1, maxLength: 20 }),
        fc.string({ minLength: 1, maxLength: 20 }),
        fc.string({ minLength: 1, maxLength: 20 }),
        jsonObjArb,
        async (p1, p2, toolName, args) => {
          fc.pre(p1 !== p2);
          const k1 = await computeExecutionKeys({
            scopeUrl: 'https://chatgpt.com/c/abc',
            callId: '1',
            toolName,
            args,
            providerKey: p1,
          });
          const k2 = await computeExecutionKeys({
            scopeUrl: 'https://chatgpt.com/c/abc',
            callId: '1',
            toolName,
            args,
            providerKey: p2,
          });
          expect(k1.fingerprint).not.toBe(k2.fingerprint);
          expect(k1.callKey).not.toBe(k2.callKey);
        },
      ),
      { seed: SEED, numRuns: 40 },
    );
  });

  it('model-based fc.commands: bounds, settled-immutability, and worker-restart transitions', async () => {
    interface Model {
      records: Map<string, { status: ExecutionLedgerRecord['status']; unknownReason?: UnknownReason }>;
      active: Set<string>;
      storageDown: boolean;
      backing: ReturnType<typeof createBackingStorage>;
    }

    const makeCmds = fc.commands(
      [
        fc.tuple(fc.integer({ min: 1, max: 600 }), fc.boolean()).map(([tag, mutating]) => ({
          check: () => true,
          async run(m: Model, r: ExecutionLedger) {
            const rec = r.claim({ ...fakeKeys(tag), mutating, mode: 'automatic', callId: `c-${tag}`, tabId: 1 });
            m.records.set(rec.recordId, { status: 'claimed' });
            m.active.add(rec.recordId);
          },
          toString: () => `claim(${tag},${mutating})`,
        })),
        fc.integer({ min: 0, max: 20 }).map(idx => ({
          check: (m: Readonly<Model>) => m.records.size > 0,
          async run(m: Model, r: ExecutionLedger) {
            const ids = [...m.records.keys()];
            const id = ids[idx % ids.length]!;
            const { persisted } = await r.markDispatched(id);
            const cur = m.records.get(id)!;
            cur.status = 'dispatched';
            if (!m.storageDown) expect(persisted).toBe(true);
            else expect(persisted).toBe(false);
          },
          toString: () => `dispatch(${idx})`,
        })),
        fc
          .tuple(
            fc.integer({ min: 0, max: 20 }),
            fc.constantFrom<'succeeded' | 'tool_error'>('succeeded', 'tool_error'),
          )
          .map(([idx, outcome]) => ({
            check: (m: Readonly<Model>) => m.records.size > 0,
            async run(m: Model, r: ExecutionLedger) {
              const ids = [...m.records.keys()];
              const id = ids[idx % ids.length]!;
              await r.markSettled(id, outcome);
              m.records.get(id)!.status = outcome;
              m.active.delete(id);
            },
            toString: () => `settle(${idx},${outcome})`,
          })),
        fc.integer({ min: 0, max: 20 }).map(idx => ({
          check: (m: Readonly<Model>) => m.records.size > 0,
          async run(m: Model, r: ExecutionLedger) {
            const ids = [...m.records.keys()];
            const id = ids[idx % ids.length]!;
            const before = r.getRecord(id)?.status;
            await r.markUnknown(id, 'timeout');
            const after = r.getRecord(id)?.status;
            if (before === 'succeeded' || before === 'tool_error' || before === 'failed_before_dispatch') {
              // Settled records must NEVER be downgraded to unknown.
              expect(after).toBe(before);
            }
          },
          toString: () => `markUnknown(${idx})`,
        })),
        fc.boolean().map(down => ({
          check: () => true,
          async run(m: Model, _r: ExecutionLedger) {
            m.storageDown = down;
            m.backing.setFailWrites(down);
          },
          toString: () => `setStorageDown(${down})`,
        })),
        fc.constant({
          check: () => true,
          async run(m: Model, _r: ExecutionLedger) {
            const env = m.backing.store.get(EXECUTION_LEDGER_KEY) as { records?: ExecutionLedgerRecord[] } | undefined;
            if (env?.records) {
              expect(env.records.length).toBeLessThanOrEqual(500);
              expect(JSON.stringify(env).length).toBeLessThanOrEqual(256 * 1024);
            }
            // Simulate worker restart on persisted records.
            const prevDispatched = new Set(
              (env?.records ?? []).filter(rec => rec.status === 'dispatched').map(rec => rec.recordId),
            );
            const prevClaimed = new Set(
              (env?.records ?? []).filter(rec => rec.status === 'claimed').map(rec => rec.recordId),
            );
            const prevDown = m.storageDown;
            m.backing.setFailWrites(false);
            const restarted = new ExecutionLedger(m.backing);
            await restarted.ready;
            for (const id of prevDispatched) {
              const rec = restarted.getRecord(id);
              if (rec) {
                expect(rec.status).toBe('unknown');
                expect(rec.unknownReason).toBe('worker_restarted');
              }
            }
            for (const id of prevClaimed) {
              const rec = restarted.getRecord(id);
              if (rec) expect(rec.status).toBe('failed_before_dispatch');
            }
            m.backing.setFailWrites(prevDown);
          },
          toString: () => 'checkBoundsAndRestart()',
        }),
      ],
      { maxCommands: 16 },
    );

    await fc.assert(
      fc.asyncProperty(makeCmds, async cmds => {
        const backing = createBackingStorage();
        const ledger = new ExecutionLedger(backing);
        await ledger.ready;
        const model: Model = { records: new Map(), active: new Set(), storageDown: false, backing };
        await fc.asyncModelRun(() => ({ model, real: ledger }), cmds);
      }),
      { seed: SEED, numRuns: 35 },
    );
  });

  it('at-most-once concurrent executeGatedToolCall: N concurrent identical automated mutating or same-idempotency calls dispatch <= 1 time', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 2, max: 4 }),
        fc.boolean(),
        fc.boolean(),
        async (count, sameIdempotencyKey, readOnly) => {
          fc.pre(sameIdempotencyKey || !readOnly);
          const backing = createBackingStorage();
          backing.store.set('mcp_tool_enablement', ['demo.op']);
          (globalThis as any).chrome = { storage: { local: backing } };
          await executionLedger.clear();
          let dispatchCount = 0;
          let entered = 0;
          let releaseBarrier!: () => void;
          const barrier = new Promise<void>(r => {
            releaseBarrier = r;
          });

          const calls = Array.from({ length: count }, (_, i) =>
            executeGatedToolCall({
              toolName: 'demo.op',
              args: { path: 'a.txt', content: 'hi' },
              scopeUrl: 'https://chatgpt.com/c/race-test',
              providerKey: 'demo',
              idempotencyKey: sameIdempotencyKey ? 'same-id' : `id-${i}`,
              effectiveMode: 'automatic',
              derivedAutomated: true,
              isOptionsSender: false,
              bridgeMode: 'streamable-http',
              resolveHints: async () => {
                // Force all concurrent callers to overlap inside the async gate window.
                if (++entered === count) releaseBarrier();
                await barrier;
                return { hints: { readOnly, destructive: false }, gateArgs: { path: 'a.txt', content: 'hi' } };
              },
              dispatch: async () => {
                dispatchCount++;
                await new Promise(r => setTimeout(r, 3));
                return { content: [{ type: 'text', text: 'ok' }], isError: false };
              },
              isToolError: r => r.isError,
            }).catch(err => ({ denied: String(err) })),
          );

          await Promise.all(calls);
          await executionLedger.clear();
          expect(dispatchCount).toBeLessThanOrEqual(1);
        },
      ),
      { seed: SEED, numRuns: 16 },
    );
  });
});

// Silence unused import warning if vi is used by callers extending tests
void vi;
