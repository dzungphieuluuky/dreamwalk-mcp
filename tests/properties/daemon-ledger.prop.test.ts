import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalJson } from '../../scripts/proxy/canonical-json.mjs';
import { DaemonStore, RootAccessError, computeExecutionKeys } from '../../scripts/proxy/daemon/store.mjs';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function permuteKeys(value: unknown, seed: number): unknown {
  if (Array.isArray(value)) return value.map((item, i) => permuteKeys(item, seed + i + 1));
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    const rotated = entries.length
      ? entries.slice(seed % entries.length).concat(entries.slice(0, seed % entries.length))
      : entries;
    const out: Record<string, unknown> = {};
    for (const [k, v] of rotated.reverse()) out[k] = permuteKeys(v, seed + k.length);
    return out;
  }
  return value;
}

describe('DaemonStore properties', () => {
  it('canonicalJson and computeExecutionKeys are deterministic and key-order invariant', () => {
    fc.assert(
      fc.property(
        fc.dictionary(fc.string({ minLength: 1, maxLength: 8 }), fc.jsonValue()),
        fc.integer({ min: 0, max: 100 }),
        fc.string({ minLength: 1, maxLength: 24 }),
        fc.string({ minLength: 1, maxLength: 24 }),
        (args, seed, callId, toolName) => {
          const permuted = permuteKeys(args, seed);
          expect(canonicalJson(permuted)).toBe(canonicalJson(args));

          const k1 = computeExecutionKeys({
            scopeUrl: 'https://chatgpt.com/c/prop-test?ref=1#frag',
            callId,
            toolName,
            args,
            providerKey: 'p1',
          });
          const k2 = computeExecutionKeys({
            scopeUrl: 'https://chatgpt.com/c/prop-test?ref=2#other',
            callId,
            toolName,
            args: permuted as Record<string, unknown>,
            providerKey: 'p1',
          });
          expect(k1).toEqual(k2);
          expect(k1.scopeHash).toMatch(/^[a-f0-9]{64}$/);
          expect(k1.callKey).toMatch(/^[a-f0-9]{64}$/);
          expect(k1.fingerprint).toMatch(/^[a-f0-9]{64}$/);
          expect(k1.semanticKey).toMatch(/^[a-f0-9]{64}$/);
        },
      ),
      { numRuns: 100 },
    );
  });

  it('at-most-once invariant: across N concurrent automatic claims with the same key, at most one succeeds', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 12 }),
        fc.boolean(),
        fc.string({ minLength: 1, maxLength: 16 }),
        (attempts, mutating, callId) => {
          const dir = mkdtempSync(join(tmpdir(), 'dw-prop-race-'));
          tempDirs.push(dir);
          const dbPath = join(dir, 'state.db');
          const stores = Array.from({ length: attempts }, () => new DaemonStore(dbPath));
          try {
            const keys = computeExecutionKeys({
              scopeUrl: 'https://claude.ai/chat/race',
              callId,
              toolName: 'sample.write',
              args: { callId },
              providerKey: 'http',
            });
            const results = stores.map(s => s.claimExecution({ ...keys, mutating, mode: 'automatic' }));
            const winners = results.filter(r => r.allowed);
            expect(winners).toHaveLength(1);
            for (const r of results) {
              if (!r.allowed)
                expect(['duplicate_unknown', 'duplicate_completed', 'duplicate_repeat']).toContain(r.verdict);
            }
          } finally {
            for (const s of stores) s.close();
          }
        },
      ),
      { numRuns: 20 },
    );
  });

  it('multi-root confinement blocks arbitrary ../ escapes and prefix-collision paths', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dw-prop-roots-'));
    tempDirs.push(dir);
    const root = join(dir, 'workspace');
    const sibling = join(dir, 'workspace-evil');
    const outside = join(dir, 'outside');
    mkdirSync(root);
    mkdirSync(sibling);
    mkdirSync(outside);
    writeFileSync(join(outside, 'target.txt'), 'secret');
    symlinkSync(outside, join(root, 'sym-out'));

    const store = new DaemonStore(':memory:');
    store.setMountedRoots('s1', [root]);
    try {
      fc.assert(
        fc.property(fc.integer({ min: 1, max: 5 }), fc.stringMatching(/^[a-z0-9_-]{1,12}$/), (depth, leaf) => {
          const traversal = join(root, ...Array.from({ length: depth }, () => '..'), 'outside', leaf);
          expect(() => store.assertPathInMountedRoots('s1', traversal, { allowMissingLeaf: true })).toThrow(
            RootAccessError,
          );
          expect(() => store.assertPathInMountedRoots('s1', join(sibling, leaf), { allowMissingLeaf: true })).toThrow(
            RootAccessError,
          );
          expect(() =>
            store.assertPathInMountedRoots('s1', join(root, 'sym-out', leaf), { allowMissingLeaf: true }),
          ).toThrow(RootAccessError);
          expect(store.assertPathInMountedRoots('s1', join(root, leaf), { allowMissingLeaf: true })).toBe(
            join(root, leaf),
          );
        }),
        { numRuns: 50 },
      );
    } finally {
      store.close();
    }
  });
});
