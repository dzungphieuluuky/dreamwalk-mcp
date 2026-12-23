import { describe, expect, it, vi } from 'vitest';

import { ResultArtifactStore, fetchHintMarkdown, lineIndex } from '../../pages/content/src/services/result-artifacts';

const TEXT = Array.from({ length: 500 }, (_, i) => `line ${i + 1}`).join('\n');
const SECTIONED = '# Tool result\n\n## Output\n\na\nb\n\n## Git status\n\nc\nd';

describe('ResultArtifactStore', () => {
  it('isolates lookups immediately on navigation, before another result arrives', () => {
    const location = { href: 'https://chatgpt.com/c/one' };
    vi.stubGlobal('location', location);
    try {
      const store = new ResultArtifactStore();
      store.register('104', 'mcp-104.md', TEXT);
      location.href += '?utm=campaign#top';
      expect(store.has('104')).toBe(true);
      location.href = 'https://chatgpt.com/c/two';
      expect(store.getRange('mcp-104.md')).toBeNull();
      expect(store.size).toBe(0);
      store.register('104', 'mcp-104.md', 'new chat');
      expect(store.getRange('104')?.text).toBe('new chat');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('returns the default first range and flags more below', () => {
    const store = new ResultArtifactStore();
    store.register('104', 'mcp-104.md', TEXT);
    const range = store.getRange('104');
    expect(range).not.toBeNull();
    expect(range!.totalLines).toBe(500);
    expect(range!.startLine).toBe(1);
    expect(range!.endLine).toBe(200);
    expect(range!.hasMoreAfter).toBe(true);
    expect(range!.text).toContain('line 200');
    expect(range!.text).not.toContain('line 201');
  });

  it('honors explicit ranges and clamps to the text', () => {
    const store = new ResultArtifactStore();
    store.register('7', 'mcp-7.md', TEXT);
    const tail = store.getRange('7', 450, 9999);
    expect(tail!.endLine).toBe(500);
    expect(tail!.hasMoreAfter).toBe(false);
    expect(tail!.text).toContain('line 500');
  });

  it('caps a single range at 200 lines', () => {
    const store = new ResultArtifactStore();
    store.register('7', 'mcp-7.md', TEXT);
    const range = store.getRange('7', 1, 500);
    expect(range!.endLine).toBe(200);
  });

  it('accepts file-name-shaped keys and unknown ids return null', () => {
    const store = new ResultArtifactStore();
    store.register('104', 'mcp-104.md', TEXT);
    expect(store.getRange('mcp-104.md', 1, 2)!.callId).toBe('104');
    expect(store.getRange('missing')).toBeNull();
    expect(store.getRange('')).toBeNull();
  });

  it('evicts oldest artifacts past the cap', () => {
    const store = new ResultArtifactStore();
    store.register('0', 'mcp-0.md', TEXT);
    for (let i = 1; i <= 32; i++) store.register(String(i), `mcp-${i}.md`, TEXT);
    expect(store.size).toBe(32);
    expect(store.has('0')).toBe(false);
    expect(store.has('32')).toBe(true);
  });
});

describe('lineIndex and fetchHintMarkdown', () => {
  it('maps ## sections to 1-based line spans', () => {
    const index = lineIndex(SECTIONED);
    expect(index).toEqual([
      { heading: 'Output', startLine: 3, endLine: 7 },
      { heading: 'Git status', startLine: 8, endLine: 11 },
    ]);
  });

  it('hint names the tool, call_id, totals, and sections', () => {
    const hint = fetchHintMarkdown('104', 'mcp-104.md', SECTIONED);
    expect(hint).toContain('Truncated copy');
    expect(hint).toContain('get_tool_result_range(call_id="104"');
    expect(hint).toContain('Git status (lines 8-11)');
    expect(hint).toContain('mcp-104.md');
  });
});
