// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';

import {
  catalogHash,
  generateInstructionsCompact,
  insertionTextFor,
} from '../../pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact';
import { generateInstructionsJson } from '../../pages/content/src/components/sidebar/Instructions/instructionGeneratorJson';

function fakeTools(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    name: `tool_${String(i).padStart(3, '0')}`,
    description: `Description number ${i} for testing`,
    schema: JSON.stringify({ type: 'object', properties: { path: { type: 'string' } } }),
  }));
}

describe('catalog index (Compact)', () => {
  it('sorts the index by tool name regardless of input order', () => {
    const tools = fakeTools(5).reverse();
    const text = generateInstructionsCompact(tools);
    const names = [...text.matchAll(/^- (tool_\d+) —/gm)].map(m => m[1]);
    expect(names).toEqual(['tool_000', 'tool_001', 'tool_002', 'tool_003', 'tool_004']);
  });

  it('describes tools at <=50 and drops descriptions above 50 (names-only tier)', () => {
    const small = generateInstructionsCompact(fakeTools(50));
    expect(small).toContain('- tool_000 — Description number 0');
    const big = generateInstructionsCompact(fakeTools(51));
    expect(big).toContain('- tool_000\n');
    expect(big).not.toContain('Description number 0 for testing');
  });

  it('appends a stable catalog footer hash (order-independent, content-sensitive)', () => {
    const tools = fakeTools(3);
    const a = generateInstructionsCompact(tools);
    const b = generateInstructionsCompact([...tools].reverse());
    expect(/catalog:([0-9a-f]{8})/.exec(a)?.[1]).toBe(catalogHash(tools));
    expect(/catalog:([0-9a-f]{8})/.exec(b)?.[1]).toBe(catalogHash(tools));
    expect(a).toContain('· 3 tools');
    const changed = tools.map(t => ({ ...t }));
    changed[0] = { ...changed[0], description: 'totally different' };
    expect(catalogHash(changed)).not.toBe(catalogHash(tools));
  });
});

describe('catalog index (Json full mode)', () => {
  it('sorts tools and appends the same catalog footer', () => {
    const tools = fakeTools(3).reverse();
    const text = generateInstructionsJson(tools);
    expect(/catalog:([0-9a-f]{8})/.exec(text)?.[1]).toBe(catalogHash(tools));
    const first = text.indexOf('tool_000');
    const last = text.indexOf('tool_002');
    expect(first).toBeGreaterThan(-1);
    expect(first).toBeLessThan(last);
  });
});

describe('insertionTextFor delta gate', () => {
  it('returns full text first, then a stub while the catalog is unchanged', () => {
    const text = generateInstructionsCompact(fakeTools(3));
    const hash = catalogHash(fakeTools(3));

    const first = insertionTextFor(text, null);
    expect(first.isDelta).toBe(false);
    expect(first.text).toBe(text);
    expect(first.hash).toBe(hash);

    const second = insertionTextFor(text, hash);
    expect(second.isDelta).toBe(true);
    expect(second.text).toContain(`catalog:${hash}`);
    expect(second.text.length).toBeLessThan(200);

    const changed = generateInstructionsCompact(fakeTools(4));
    expect(insertionTextFor(changed, hash).isDelta).toBe(false);
  });

  it('passes text through when no catalog footer is present', () => {
    const out = insertionTextFor('plain instructions', 'whatever');
    expect(out).toEqual({ text: 'plain instructions', hash: null, isDelta: false });
  });
});
