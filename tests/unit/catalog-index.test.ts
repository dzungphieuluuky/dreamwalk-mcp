// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';

import {
  catalogHash,
  filterPromptTools,
  generateInstructionsCompact,
  generateInstructionsJson,
  insertionTextFor,
} from '../../pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact';

const sampleTools = [
  {
    name: 'desktop-commander.read_file',
    description: 'Read a file from disk.',
    schema: JSON.stringify({ type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }),
  },
  {
    name: 'desktop-commander.write_file',
    description: 'Write a file to disk.',
    schema: JSON.stringify({ type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }),
  },
  {
    name: 'desktop-commander.start_process',
    description: 'Start a terminal process and return output.',
    schema: JSON.stringify({
      type: 'object',
      properties: { command: { type: 'string' }, timeout_ms: { type: 'number' } },
      required: ['command', 'timeout_ms'],
    }),
  },
];

describe('Code-Mode-first instruction prompt (Compact)', () => {
  it('summarizes providers without dumping individual tool descriptions', () => {
    const text = generateInstructionsCompact(sampleTools);
    expect(text).toContain('// @dw:run');
    expect(text).toContain('Providers: desktop-commander (3)');
    expect(text).not.toContain('desktop-commander.read_file');
    expect(text).not.toContain('desktop-commander.write_file');
    expect(text).not.toContain('Read a file from disk');
  });

  it('appends a stable catalog footer hash over kept tools', () => {
    const a = generateInstructionsCompact(sampleTools);
    const b = generateInstructionsCompact([...sampleTools].reverse());
    const kept = filterPromptTools(sampleTools);
    const expected = catalogHash(kept, false, false, undefined, 'Providers: desktop-commander (3)');
    expect(/catalog:([0-9a-f]{8})/.exec(a)?.[1]).toBe(expected);
    expect(/catalog:([0-9a-f]{8})/.exec(b)?.[1]).toBe(expected);
    expect(a).toContain('· 1 tools');
  });
});

describe('Code-Mode-first instruction prompt (Json full mode)', () => {
  it('summarizes providers and appends the same catalog hash', () => {
    const text = generateInstructionsJson(sampleTools);
    const kept = filterPromptTools(sampleTools);
    const expected = catalogHash(kept, false, false, undefined, 'Providers: desktop-commander (3)');
    expect(text).toContain('[Dreamwalk Operational Instructions]');
    expect(text).toContain('Providers: desktop-commander (3)');
    expect(text).not.toContain('desktop-commander.read_file');
    expect(/catalog:([0-9a-f]{8})/.exec(text)?.[1]).toBe(expected);
  });
});

describe('insertionTextFor delta gate', () => {
  it('returns full text first, then a stub while the catalog is unchanged', () => {
    const text = generateInstructionsCompact(sampleTools);
    const hash = catalogHash(
      filterPromptTools(sampleTools),
      false,
      false,
      undefined,
      'Providers: desktop-commander (3)',
    );

    const first = insertionTextFor(text, null);
    expect(first.isDelta).toBe(false);
    expect(first.text).toBe(text);
    expect(first.hash).toBe(hash);

    const second = insertionTextFor(text, hash);
    expect(second.isDelta).toBe(true);
    expect(second.text).toContain(`catalog:${hash}`);
    expect(second.text.length).toBeLessThan(200);

    const changedTools = sampleTools.map(t =>
      t.name.endsWith('start_process') ? { ...t, description: 'Updated process runner.' } : t,
    );
    const changed = generateInstructionsCompact(changedTools);
    expect(insertionTextFor(changed, hash).isDelta).toBe(false);
  });

  it('passes text through when no catalog footer is present', () => {
    const out = insertionTextFor('plain instructions', 'whatever');
    expect(out).toEqual({ text: 'plain instructions', hash: null, isDelta: false });
  });
});
