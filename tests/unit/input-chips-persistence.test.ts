// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inputChips } from '../../pages/content/src/services/input-chips';
import { loadChromeJson, saveChromeJsonImmediate } from '../../pages/content/src/stores/chromeStateStorage';
import type { AdapterPlugin } from '../../pages/content/src/plugins/adapter-controller';

const STORAGE_KEY = 'dreamwalk.stagedChips.v1';

interface PersistedChipBucket {
  updatedAt: number;
  chips: Array<{ id: string; text: string; conversationKey?: string }>;
}

interface PersistedChipsState {
  version: 1;
  buckets: Record<string, PersistedChipBucket>;
}

type InternalChipManager = {
  chips: Array<{ id: string; text: string; conversationKey?: string }>;
  persistQueue: Promise<void>;
  discardStaleResults: () => void;
  removeChip: (chipId: string) => void;
};

function setHref(href: string): void {
  const next = new URL(href);
  vi.stubGlobal('location', {
    href: next.href,
    origin: next.origin,
    protocol: next.protocol,
    host: next.host,
    hostname: next.hostname,
    port: next.port,
    pathname: next.pathname,
    search: next.search,
    hash: next.hash,
  });
}

function makeFakeAdapter(insertText: (text: string) => Promise<boolean> = async () => true): AdapterPlugin {
  const input = document.createElement('textarea');
  const form = document.createElement('form');
  form.appendChild(input);
  document.body.appendChild(form);
  return {
    name: 'TestAdapter',
    hostnames: ['chatgpt.com'],
    getChipAnchors: () => ({ input, container: form, submitButtonSelector: 'button[type="submit"]' }),
    insertText,
  } as unknown as AdapterPlugin;
}

describe('InputChipManager staged-chip persistence', () => {
  const mgr = inputChips as unknown as InternalChipManager;

  beforeEach(async () => {
    document.body.innerHTML = '';
    vi.stubGlobal('CSS', { supports: () => false });
    setHref('https://chatgpt.com/c/chat-a');
    await inputChips.clearPersistedForTests();
  });

  afterEach(async () => {
    await inputChips.clearPersistedForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('restores staged chips for the matching conversation after reload and leaves other chats empty', async () => {
    const adapter = makeFakeAdapter();
    expect(
      inputChips.tryCapture(adapter, '<function_result call_id="1">one</function_result>', { source: 'tool-result' }),
    ).toBe(true);
    expect(
      inputChips.tryCapture(adapter, '<function_result call_id="2">two</function_result>', { source: 'tool-result' }),
    ).toBe(true);
    expect(
      inputChips.tryCapture(adapter, '<function_result call_id="3">three</function_result>', { source: 'tool-result' }),
    ).toBe(true);
    await mgr.persistQueue;

    // Simulate page reload on Chat A
    inputChips.teardown();
    expect(mgr.chips).toHaveLength(0);
    const restoredA = await inputChips.restoreForAdapter(adapter);
    expect(restoredA).toBe(3);
    expect(mgr.chips.map(c => c.text)).toEqual([
      '<function_result call_id="1">one</function_result>',
      '<function_result call_id="2">two</function_result>',
      '<function_result call_id="3">three</function_result>',
    ]);

    // Simulate page reload on Chat B
    inputChips.teardown();
    setHref('https://chatgpt.com/c/chat-b');
    const restoredB = await inputChips.restoreForAdapter(adapter);
    expect(restoredB).toBe(0);
    expect(mgr.chips).toHaveLength(0);
  });

  it('shelves chips when switching Chat A -> Chat B and restores them when switching back to Chat A', async () => {
    const adapter = makeFakeAdapter();
    inputChips.tryCapture(adapter, '<function_result call_id="10">alpha</function_result>', { source: 'tool-result' });
    await mgr.persistQueue;

    setHref('https://chatgpt.com/c/chat-b');
    const restoredB = await inputChips.restoreForAdapter(adapter);
    expect(restoredB).toBe(0);
    expect(mgr.chips).toHaveLength(0);

    setHref('https://chatgpt.com/c/chat-a');
    const restoredA = await inputChips.restoreForAdapter(adapter);
    expect(restoredA).toBe(1);
    expect(mgr.chips[0]?.text).toContain('alpha');
  });

  it('migrates persisted bucket on ephemeral promotion (/new -> /c/chat-1)', async () => {
    const adapter = makeFakeAdapter();
    setHref('https://chatgpt.com/new');
    inputChips.tryCapture(adapter, '<function_result call_id="20">draft-result</function_result>', {
      source: 'tool-result',
    });
    await mgr.persistQueue;

    setHref('https://chatgpt.com/c/chat-1');
    mgr.discardStaleResults();
    await mgr.persistQueue;

    const stored = await loadChromeJson<PersistedChipsState>(STORAGE_KEY);
    expect(stored?.buckets['https://chatgpt.com/new']).toBeUndefined();
    expect(stored?.buckets['https://chatgpt.com/c/chat-1']?.chips).toHaveLength(1);

    inputChips.teardown();
    const restored = await inputChips.restoreForAdapter(adapter);
    expect(restored).toBe(1);
    expect(mgr.chips[0]?.text).toContain('draft-result');
  });

  it('removes manually dismissed chips from storage so reload does not resurrect them', async () => {
    const adapter = makeFakeAdapter();
    inputChips.tryCapture(adapter, '<function_result call_id="30">keep</function_result>', { source: 'tool-result' });
    inputChips.tryCapture(adapter, '<function_result call_id="31">drop</function_result>', { source: 'tool-result' });
    await mgr.persistQueue;

    const dropId = mgr.chips[1]!.id;
    mgr.removeChip(dropId);
    await mgr.persistQueue;

    inputChips.teardown();
    const restored = await inputChips.restoreForAdapter(adapter);
    expect(restored).toBe(1);
    expect(mgr.chips).toHaveLength(1);
    expect(mgr.chips[0]?.text).toContain('keep');

    // Dismiss last remaining chip
    mgr.removeChip(mgr.chips[0]!.id);
    await mgr.persistQueue;
    const stored = await loadChromeJson<PersistedChipsState>(STORAGE_KEY);
    expect(stored?.buckets['https://chatgpt.com/c/chat-a']).toBeUndefined();
  });

  it('clears persisted chips on successful flushBeforeSubmit and retains them on failed flush', async () => {
    // Failure path first
    const failingAdapter = makeFakeAdapter(async () => false);
    inputChips.tryCapture(failingAdapter, '<function_result call_id="40">retry-me</function_result>', {
      source: 'tool-result',
    });
    await mgr.persistQueue;

    const failed = await inputChips.flushBeforeSubmit(failingAdapter);
    expect(failed).toBe(false);
    await mgr.persistQueue;

    inputChips.teardown();
    const restoredAfterFail = await inputChips.restoreForAdapter(failingAdapter);
    expect(restoredAfterFail).toBe(1);
    expect(mgr.chips[0]?.text).toContain('retry-me');

    // Success path
    const okAdapter = makeFakeAdapter(async () => true);
    inputChips.teardown();
    await inputChips.restoreForAdapter(okAdapter);
    const flushed = await inputChips.flushBeforeSubmit(okAdapter);
    expect(flushed).toBe(true);
    await mgr.persistQueue;

    inputChips.teardown();
    const restoredAfterOk = await inputChips.restoreForAdapter(okAdapter);
    expect(restoredAfterOk).toBe(0);
    expect(mgr.chips).toHaveLength(0);
  });

  it('serializes rapid back-to-back mutations through persistQueue without dropping chips', async () => {
    const adapter = makeFakeAdapter();
    for (let i = 0; i < 8; i++) {
      inputChips.tryCapture(adapter, `<function_result call_id="${i}">payload-${i}</function_result>`, {
        source: 'tool-result',
      });
    }
    await mgr.persistQueue;

    inputChips.teardown();
    const restored = await inputChips.restoreForAdapter(adapter);
    expect(restored).toBe(8);
    expect(mgr.chips).toHaveLength(8);
  });

  it('prunes expired buckets older than 7 days TTL', async () => {
    const adapter = makeFakeAdapter();
    const staleUpdatedAt = Date.now() - 8 * 24 * 60 * 60 * 1000;
    await saveChromeJsonImmediate(STORAGE_KEY, {
      version: 1,
      buckets: {
        'https://chatgpt.com/c/chat-a': {
          updatedAt: staleUpdatedAt,
          chips: [
            {
              id: 'expired-1',
              label: 'Tool result #1',
              text: '<function_result call_id="1">old</function_result>',
              source: 'tool-result',
              conversationKey: 'https://chatgpt.com/c/chat-a',
            },
          ],
        },
        'https://chatgpt.com/c/chat-fresh': {
          updatedAt: Date.now(),
          chips: [
            {
              id: 'fresh-1',
              label: 'Tool result #2',
              text: '<function_result call_id="2">fresh</function_result>',
              source: 'tool-result',
              conversationKey: 'https://chatgpt.com/c/chat-fresh',
            },
          ],
        },
      },
    });

    const restoredExpired = await inputChips.restoreForAdapter(adapter);
    expect(restoredExpired).toBe(0);

    // Capturing on a new chat triggers writeBucket -> prunePersistedState, dropping the expired bucket
    setHref('https://chatgpt.com/c/chat-c');
    inputChips.tryCapture(adapter, '<function_result call_id="3">new</function_result>', { source: 'tool-result' });
    await mgr.persistQueue;

    const stored = await loadChromeJson<PersistedChipsState>(STORAGE_KEY);
    expect(stored?.buckets['https://chatgpt.com/c/chat-a']).toBeUndefined();
    expect(stored?.buckets['https://chatgpt.com/c/chat-fresh']?.chips).toHaveLength(1);
    expect(stored?.buckets['https://chatgpt.com/c/chat-c']?.chips).toHaveLength(1);
  });

  it('captures batched options.blocks as independent chips with one render and one persist write', async () => {
    const adapter = makeFakeAdapter();
    const blocks = Array.from(
      { length: 8 },
      (_, i) => `<function_result call_id="${i + 1}">batch-${i + 1}</function_result>`,
    );
    const renderSpy = vi.spyOn(inputChips as any, 'renderBar');
    const writeSpy = vi.spyOn(inputChips as any, 'writeBucket');

    const ok = inputChips.tryCapture(adapter, blocks.join('\n\n'), {
      source: 'tool-result',
      blocks,
    } as any);
    expect(ok).toBe(true);
    await mgr.persistQueue;

    expect(mgr.chips).toHaveLength(8);
    expect(renderSpy).toHaveBeenCalledTimes(1);
    expect(writeSpy).toHaveBeenCalledTimes(1);

    // Remove middle chip (#4, index 3) and verify reload preserves the other 7
    const middleId = mgr.chips[3]!.id;
    mgr.removeChip(middleId);
    await mgr.persistQueue;

    inputChips.teardown();
    const restored = await inputChips.restoreForAdapter(adapter);
    expect(restored).toBe(7);
    expect(mgr.chips.map(c => c.text)).toEqual(blocks.filter((_, i) => i !== 3));

    let flushedText = '';
    const flushAdapter = makeFakeAdapter(async (text: string) => {
      flushedText = text;
      return true;
    });
    inputChips.teardown();
    await inputChips.restoreForAdapter(flushAdapter);
    expect(await inputChips.flushBeforeSubmit(flushAdapter)).toBe(true);
    expect(flushedText).toContain(blocks.filter((_, i) => i !== 3).join('\n\n'));
    expect(flushedText).not.toContain('batch-4');
  });
});
