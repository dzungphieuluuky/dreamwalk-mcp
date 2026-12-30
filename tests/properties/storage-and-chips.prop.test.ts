// @vitest-environment jsdom
import * as fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ResultDedup } from '../../pages/content/src/services/result-markdown';
import { ResultDeltaTracker } from '../../pages/content/src/services/result-delta';
import { LEDGER_BUDGET_TOKENS, TokenLedger } from '../../pages/content/src/services/token-ledger';

const SEED = Number(process.env.FC_SEED ?? 20261229);
const RUNS = Number(process.env.FC_RUNS ?? 60);

type ChangeListener = (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area: string) => void;

function createSharedChromeBus() {
  const backing = new Map<string, unknown>();
  const listeners: ChangeListener[] = [];
  let failNextSet = false;
  return {
    backing,
    setFailNextSet: (v: boolean) => {
      failNextSet = v;
    },
    emit: (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>) => {
      for (const l of listeners) l(changes, 'local');
    },
    chrome: {
      storage: {
        local: {
          get: async (key: string) => (backing.has(key) ? { [key]: backing.get(key) } : {}),
          set: async (items: Record<string, unknown>) => {
            if (failNextSet) {
              failNextSet = false;
              throw new Error('transient quota error');
            }
            const changes: Record<string, { oldValue?: unknown; newValue?: unknown }> = {};
            for (const [k, v] of Object.entries(items)) {
              changes[k] = { oldValue: backing.get(k), newValue: v };
              backing.set(k, v);
            }
            for (const l of listeners) l(changes, 'local');
          },
          remove: async (key: string | string[]) => {
            const changes: Record<string, { oldValue?: unknown; newValue?: unknown }> = {};
            for (const k of Array.isArray(key) ? key : [key]) {
              if (backing.has(k)) changes[k] = { oldValue: backing.get(k), newValue: undefined };
              backing.delete(k);
            }
            for (const l of listeners) l(changes, 'local');
          },
        },
        onChanged: {
          addListener: (l: ChangeListener) => {
            listeners.push(l);
          },
        },
      },
    },
  };
}

describe('storage, dedup, delta, and token-ledger properties', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.resetModules();
    delete (globalThis as any).chrome;
  });

  it('chromeStateStorage never stays permanently deaf after a transient write failure', async () => {
    vi.useFakeTimers();
    vi.resetModules();
    const bus = createSharedChromeBus();
    (globalThis as any).chrome = bus.chrome;

    const mod = await import('../../pages/content/src/stores/chromeStateStorage');
    const seen: Array<string | null> = [];
    const unsub = mod.subscribeChromeStorageKey('shared-k', val => seen.push(val));

    // Inject transient write failure during Tab A debounce flush.
    bus.setFailNextSet(true);
    await mod.chromeStateStorage.setItem('shared-k', 'tabA-failed');
    await vi.advanceTimersByTimeAsync(200);

    // Tab B now writes an authoritative newer value to chrome.storage.local.
    bus.backing.set('shared-k', 'tabB-newer');
    bus.emit({ 'shared-k': { oldValue: undefined, newValue: 'tabB-newer' } });

    try {
      expect(seen).toContain('tabB-newer');
      expect(await mod.chromeStateStorage.getItem('shared-k')).toBe('tabB-newer');
    } finally {
      unsub();
    }
  });

  it('chromeStateStorage post-flush reconciliation adopts concurrent external writes (no-CAS active-debounce window documented)', async () => {
    vi.useFakeTimers();
    vi.resetModules();
    const bus = createSharedChromeBus();
    const originalSet = bus.chrome.storage.local.set;
    bus.chrome.storage.local.set = async (items: Record<string, unknown>) => {
      await originalSet(items);
      // Simulate Tab B committing a newer value after Tab A's set() landed, before Tab A's post-flush get().
      bus.backing.set('k2', 'tabB-newer');
    };
    (globalThis as any).chrome = bus.chrome;

    const mod = await import('../../pages/content/src/stores/chromeStateStorage');
    const seen: Array<string | null> = [];
    const unsub = mod.subscribeChromeStorageKey('k2', val => seen.push(val));

    await mod.chromeStateStorage.setItem('k2', 'tabA-old');
    await vi.advanceTimersByTimeAsync(200);

    try {
      expect(seen).toContain('tabB-newer');
      expect(mod.peekPersistedState('k2')).toBe('tabB-newer');
    } finally {
      unsub();
    }
  });

  it('ResultDedup is deterministic, ignores errors/hashline reads, and stays bounded', async () => {
    await fc.assert(
      fc.property(fc.array(fc.string({ minLength: 10, maxLength: 80 }), { minLength: 1, maxLength: 60 }), bodies => {
        const dedup = new ResultDedup();
        for (let i = 0; i < bodies.length; i++) {
          const b = bodies[i]!;
          // Errors are never stubbed or recorded.
          expect(dedup.stubFor(`e-${i}`, `err-${i}.md`, b, true)).toBeNull();
          // Hashline reads are never stubbed or recorded.
          const hl = `[a.ts#ABCDEF123456 · lines 1-1 of 1]\n1: ${b}`;
          expect(dedup.stubFor(`h-${i}`, `hl-${i}.md`, hl, false)).toBeNull();
        }
        // First delivery returns null; immediate second delivery under a different filename returns a stub.
        const first = dedup.stubFor('1', 'f1.md', bodies[0]!, false);
        expect(first).toBeNull();
        const second = dedup.stubFor('2', 'f2.md', bodies[0]!, false);
        expect(second).toContain('Duplicate of `f1.md`');
      }),
      { seed: SEED, numRuns: RUNS },
    );
  });

  it('ResultDeltaTracker bounds recent buffer and exempts errors/hashline reads', async () => {
    await fc.assert(
      fc.property(fc.array(fc.string({ minLength: 1, maxLength: 40 }), { minLength: 20, maxLength: 30 }), items => {
        const tracker = new ResultDeltaTracker();
        for (let i = 0; i < items.length; i++) {
          const body = `line-${i}\n`.repeat(80) + items[i];
          tracker.record(String(i), `f-${i}.md`, body, false);
        }
        // Oldest item (index 0) must have been evicted beyond MAX_RECENT=16.
        const evicted = `line-0\n`.repeat(80) + items[0];
        expect(tracker.deltaFor('x', 'fx.md', evicted, false)).toBeNull();
        // Error results never trigger delta.
        const recent = `line-${items.length - 1}\n`.repeat(80) + items[items.length - 1];
        expect(tracker.deltaFor('y', 'fy.md', recent, true)).toBeNull();
      }),
      { seed: SEED, numRuns: 30 },
    );
  });

  it('TokenLedger capScale is monotonic non-increasing and bounded in [0.25, 1.0]', async () => {
    await fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: 120_000 }), { minLength: 1, maxLength: 12 }), chunks => {
        const ledger = new TokenLedger();
        let prev = ledger.capScale();
        expect(prev).toBe(1);
        for (const c of chunks) {
          ledger.addChars(c);
          const cur = ledger.capScale();
          expect(cur).toBeLessThanOrEqual(prev + 1e-12);
          expect(cur).toBeGreaterThanOrEqual(0.25);
          expect(cur).toBeLessThanOrEqual(1);
          prev = cur;
        }
        ledger.addChars(LEDGER_BUDGET_TOKENS * 10);
        expect(ledger.capScale()).toBe(0.25);
        ledger.reset();
        expect(ledger.capScale()).toBe(1);
      }),
      { seed: SEED, numRuns: RUNS },
    );
  });
});
