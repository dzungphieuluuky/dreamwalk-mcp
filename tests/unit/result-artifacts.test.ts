import { describe, expect, it, vi } from 'vitest';

import * as resultArtifactsModule from '../../pages/content/src/services/result-artifacts';
import { ResultArtifactStore, fetchHintMarkdown, lineIndex } from '../../pages/content/src/services/result-artifacts';
import { parseLiteralDirect } from '../../pages/content/src/render_prescript/src/parser/literalCommand';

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
    for (let i = 1; i <= 10; i++) store.register(String(i), `mcp-${i}.md`, TEXT);
    expect(store.size).toBe(10);
    expect(store.has('0')).toBe(false);
    expect(store.has('10')).toBe(true);
  });

  it('strips Hashline snapshot tag when register truncates over the 1 MiB store cap', () => {
    const store = new ResultArtifactStore();
    const tag = 'A7F29C81D402';
    const notice = ' (snapshot omitted: output truncated — reread a smaller start/end range with hashline:true)';
    const header = `[src/huge.ts#${tag} · lines 1-2000 of 2000]`;
    const body = Array.from({ length: 2000 }, (_, i) => `${i + 1}: ${'x'.repeat(540)}`).join('\n');
    const oversized = `${header}\n${body}`;
    expect(oversized.length).toBeGreaterThan(1024 * 1024);

    const stored = store.register('50', 'mcp-50.md', oversized);
    expect(stored).not.toContain(`#${tag}`);
    expect(stored).toContain(notice);

    const firstSlice = store.getRange('50', 1, 5);
    expect(firstSlice).not.toBeNull();
    expect(firstSlice!.text).not.toContain(`#${tag}`);
    expect(firstSlice!.text).toContain(notice);
    expect(firstSlice!.truncatedAtStoreCap).toBe(true);
  });

  it('strips Hashline snapshot tag on partial getRange and preserves it on full non-truncated read', () => {
    const store = new ResultArtifactStore();
    const tag = 'A7F29C81D402';
    const notice = ' (snapshot omitted: output truncated — reread a smaller start/end range with hashline:true)';

    const makeRead = (count: number, path: string) =>
      `[${path}#${tag} · lines 1-${count} of ${count}]\n` +
      Array.from({ length: count }, (_, i) => `${i + 1}: row ${i + 1}`).join('\n');

    // 250-line file -> totalLines = 251 (header + 250 rows)
    const longRead = makeRead(250, 'src/long.ts');
    store.register('60', 'mcp-60.md', longRead);

    const headSlice = store.getRange('60', 1, 200);
    expect(headSlice).not.toBeNull();
    expect(headSlice!.hasMoreAfter).toBe(true);
    expect(headSlice!.text).not.toContain(`#${tag}`);
    expect(headSlice!.text).toContain(notice);

    const midSlice = store.getRange('60', 50, 251);
    expect(midSlice).not.toBeNull();
    expect(midSlice!.startLine).toBe(50);
    expect(midSlice!.text).not.toMatch(/#[A-F0-9]{12}/);

    // 100-line file -> totalLines = 101 (fits in one full read)
    const shortRead = makeRead(100, 'src/short.ts');
    store.register('61', 'mcp-61.md', shortRead);

    const fullSlice = store.getRange('61', 1, 101);
    expect(fullSlice).not.toBeNull();
    expect(fullSlice!.startLine).toBe(1);
    expect(fullSlice!.endLine).toBe(fullSlice!.totalLines);
    expect(fullSlice!.hasMoreAfter).toBe(false);
    expect(fullSlice!.text).toContain(`[src/short.ts#${tag} · lines 1-100 of 100]`);
    expect(fullSlice!.text).not.toContain(notice);

    // Markdown-formatted Hashline read: partial strips tag, full preserves tag.
    const mdShort = `# Tool result\n\n\`\`\`text\n${shortRead}\n\`\`\`\n`;
    store.register('62', 'mcp-62.md', mdShort);
    const mdPartial = store.getRange('62', 1, 20);
    expect(mdPartial!.text).not.toContain(`#${tag}`);
    expect(mdPartial!.text).toContain(notice);
    const mdFull = store.getRange('62', 1, 200);
    expect(mdFull!.text).toContain(`[src/short.ts#${tag} · lines 1-100 of 100]`);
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

  it('exports MAX_ARTIFACTS = 10 and MAX_RANGE_LINES = 200', () => {
    const mod = resultArtifactsModule as typeof resultArtifactsModule & {
      MAX_ARTIFACTS?: number;
      MAX_RANGE_LINES?: number;
    };
    expect(mod.MAX_ARTIFACTS).toBe(10);
    expect(mod.MAX_RANGE_LINES).toBe(200);
  });

  it('never emits placeholder N/M, defaults to 1..min(totalLines, 200), and clamps explicit continuation', () => {
    const hintFn = fetchHintMarkdown as (
      callId: string,
      fileName: string,
      storedText: string,
      truncated?: boolean,
      sourceChars?: number,
      continuation?: { startLine: number; endLine: number },
      sessionToken?: string,
    ) => string;

    const defaultLong = hintFn('104', 'mcp-104.md', TEXT);
    expect(defaultLong).not.toContain('start_line=N');
    expect(defaultLong).not.toContain('end_line=M');
    expect(defaultLong).toContain(
      'Fetch more with `get_tool_result_range(call_id="104", start_line=1, end_line=200)` ' +
        '(call via `@@DW_CALL <token> {"id":1,"tool":"get_tool_result_range","call_id":"104","start_line":1,"end_line":200}`; max 200 lines per call).',
    );

    const defaultShort = hintFn('105', 'mcp-105.md', SECTIONED);
    expect(defaultShort).toContain('get_tool_result_range(call_id="105", start_line=1, end_line=11)');

    const clampedSpan = hintFn('104', 'mcp-104.md', TEXT, true, undefined, { startLine: 120, endLine: 400 }, 'AB23CD');
    expect(clampedSpan).toContain(
      'Fetch more with `get_tool_result_range(call_id="104", start_line=120, end_line=319)` ' +
        '(call via `@@DW_CALL AB23CD {"id":1,"tool":"get_tool_result_range","call_id":"104","start_line":120,"end_line":319}`; max 200 lines per call).',
    );

    const clampedEnd = hintFn('104', 'mcp-104.md', TEXT, true, undefined, { startLine: 450, endLine: 999 }, 'AB23CD');
    expect(clampedEnd).toContain('get_tool_result_range(call_id="104", start_line=450, end_line=500)');

    const snippetMatch = /`((?:@@DW_CALL) [^`]+)`/.exec(clampedSpan);
    expect(snippetMatch).not.toBeNull();
    const parsed = parseLiteralDirect(`~~~text\n${snippetMatch![1]}\n@@DW_END AB23CD 1\n~~~`);
    expect(parsed.complete).toBe(true);
    expect(parsed.tool).toBe('get_tool_result_range');
    expect(parsed.args).toMatchObject({ call_id: '104', start_line: 120, end_line: 319 });
  });
});

describe('Phase 7 — semantic hashline edit compression and exact recovery', () => {
  type Phase7ArtifactsModule = typeof resultArtifactsModule & {
    compressHashlineEditInline?: (
      raw: string,
      options: {
        callId: string;
        fileName: string;
        boundary: { headerEnd: number; diffStartLine: number; diffLineCount: number };
        sessionToken?: string;
        lookupAvailable?: boolean;
        controlPayload: string;
        maxDeliveredChars?: number;
      },
    ) => {
      compressed: boolean;
      payload: string;
      originalBody: string;
      originalBytes: number;
      deliveredBytes: number;
    };
  };
  const p7 = resultArtifactsModule as Phase7ArtifactsModule;
  const utf8Bytes = (s: string) => new TextEncoder().encode(s).byteLength;

  function makeEditFixture(opts: {
    callId: string;
    path?: string;
    snapshot?: string;
    diffLines: string[];
    crlf?: boolean;
    trailingNewline?: boolean;
    chainNote?: string;
    hunks?: number;
  }) {
    const path = opts.path ?? '/tmp/project/café-日本語.ts';
    const snapshot = opts.snapshot ?? 'A7F29C81D402';
    const chainNote =
      opts.chainNote ??
      `Snapshot #${snapshot} active for shown context and unshifted lines above line 10; lines below shifted by +5 — reread before editing unseen lines below.`;
    const hunks = opts.hunks ?? 2;
    const eol = opts.crlf ? '\r\n' : '\n';
    const diff = opts.diffLines.join(eol) + (opts.trailingNewline ? eol : '');
    const header = `Edited ${path}#${snapshot} (${hunks} hunks, +20/-5, 300 lines). ${chainNote}`;
    const body = `${header}\n${diff}`;
    const wrapped = `<function_result call_id="${opts.callId}">\n${body}\n</function_result>`;
    const boundary = {
      headerEnd: header.length,
      diffStartLine: header.split('\n').length + 1,
      diffLineCount: diff.split('\n').length,
    };
    return { path, snapshot, chainNote, header, diff, body, wrapped, boundary };
  }

  it('compresses a 2-4 KiB multi-hunk Unicode edit by >=50% UTF-8 bytes with valid lookup', () => {
    expect(typeof p7.compressHashlineEditInline).toBe('function');
    const diffLines = Array.from(
      { length: 50 },
      (_, i) => `+${i + 10}| export const entry_${i} = "payload-${'x'.repeat(24)}";`,
    );
    const fx = makeEditFixture({ callId: '901', diffLines });
    const origBytes = utf8Bytes(fx.wrapped);
    expect(origBytes).toBeGreaterThanOrEqual(2048);
    expect(origBytes).toBeLessThanOrEqual(4096);

    const res = p7.compressHashlineEditInline!(fx.wrapped, {
      callId: '901',
      fileName: 'dw-result-901-dreamwalk-edit.txt',
      boundary: fx.boundary,
      sessionToken: 'AB23CD',
      controlPayload: fx.wrapped,
    });

    expect(res.compressed).toBe(true);
    expect(res.originalBody).toBe(fx.body);
    expect(res.originalBytes).toBe(origBytes);
    expect(res.deliveredBytes).toBe(utf8Bytes(res.payload));
    expect(res.deliveredBytes).toBeLessThanOrEqual(Math.floor(origBytes * 0.5));

    // Preserves exact header, Unicode path, snapshot, counts, chain note, and single wrapper
    expect(res.payload).toContain(fx.header);
    expect(res.payload.match(/<function_result\b/g)).toHaveLength(1);
    expect(res.payload.match(/<\/function_result>/g)).toHaveLength(1);
    expect(res.payload).not.toContain('export const entry_0');
    expect(res.payload).toContain('Diff omitted');

    // Emits a valid parseable get_tool_result_range call referencing the original call ID
    const snippetMatch = /`((?:@@DW_CALL) [^`]+)`/.exec(res.payload);
    expect(snippetMatch).not.toBeNull();
    const parsed = parseLiteralDirect(`~~~text\n${snippetMatch![1]}\n@@DW_END AB23CD 1\n~~~`);
    expect(parsed.complete).toBe(true);
    expect(parsed.tool).toBe('get_tool_result_range');
    expect(parsed.args).toMatchObject({ call_id: '901', start_line: 2, end_line: 51 });
  });

  it('counts CRLF and trailing blank lines without repeatedly splitting large edits', () => {
    const fx = makeEditFixture({
      callId: '912',
      chainNote: 'First line\nSecond line',
      diffLines: Array.from({ length: 100 }, (_, i) => `+${i}| a long replacement line`),
      crlf: true,
      trailingNewline: true,
    });
    const split = vi.spyOn(String.prototype, 'split');
    try {
      const result = p7.compressHashlineEditInline!(fx.wrapped, {
        callId: '912',
        fileName: 'edit.txt',
        boundary: fx.boundary,
        controlPayload: fx.wrapped,
        sessionToken: 'AB23CD',
      });
      const largeSplits = split.mock.contexts.filter(text => text === fx.body || text === fx.diff);
      expect(result.payload).toContain('Diff omitted (101 lines, lines 3-103)');
      expect(result.payload).toContain('"start_line":3,"end_line":103');
      // One split is sufficient to index Markdown headings for the fetch hint.
      expect(largeSplits.length).toBeLessThanOrEqual(1);
    } finally {
      split.mockRestore();
    }
  });

  it('leaves tiny diffs and equal-byte-cost edits byte-identical to the control payload', () => {
    expect(typeof p7.compressHashlineEditInline).toBe('function');
    const tiny = makeEditFixture({ callId: '902', diffLines: ['@@ lines 1-3 @@', '-2| old', '+2| new'] });
    const tinyRes = p7.compressHashlineEditInline!(tiny.wrapped, {
      callId: '902',
      fileName: 'dw-result-902-dreamwalk-edit.txt',
      boundary: tiny.boundary,
      sessionToken: 'AB23CD',
      controlPayload: tiny.wrapped,
    });
    expect(tinyRes.compressed).toBe(false);
    expect(tinyRes.payload).toBe(tiny.wrapped);

    // Construct an edit whose summarized candidate has the exact same UTF-8 byte count as controlPayload
    const large = makeEditFixture({
      callId: '903',
      diffLines: Array.from({ length: 40 }, (_, i) => `+${i}| ${'y'.repeat(50)}`),
    });
    const sample = p7.compressHashlineEditInline!(large.wrapped, {
      callId: '903',
      fileName: 'dw-result-903-dreamwalk-edit.txt',
      boundary: large.boundary,
      sessionToken: 'AB23CD',
      controlPayload: large.wrapped,
    });
    expect(sample.compressed).toBe(true);
    const equalControl = 'z'.repeat(sample.deliveredBytes);
    const eqRes = p7.compressHashlineEditInline!(large.wrapped, {
      callId: '903',
      fileName: 'dw-result-903-dreamwalk-edit.txt',
      boundary: large.boundary,
      sessionToken: 'AB23CD',
      controlPayload: equalControl,
    });
    expect(eqRes.compressed).toBe(false);
    expect(eqRes.payload).toBe(equalControl);
  });

  it('skips compression when lookup is unavailable or original body exceeds store cap', () => {
    expect(typeof p7.compressHashlineEditInline).toBe('function');
    const fx = makeEditFixture({
      callId: '904',
      diffLines: Array.from({ length: 50 }, (_, i) => `+${i}| ${'a'.repeat(50)}`),
    });
    const noLookup = p7.compressHashlineEditInline!(fx.wrapped, {
      callId: '904',
      fileName: 'dw-result-904-dreamwalk-edit.txt',
      boundary: fx.boundary,
      sessionToken: 'AB23CD',
      lookupAvailable: false,
      controlPayload: fx.wrapped,
    });
    expect(noLookup.compressed).toBe(false);
    expect(noLookup.payload).toBe(fx.wrapped);

    // Oversized (> 1 MiB) cannot be retained exactly
    const hugeDiff = Array.from({ length: 1200 }, (_, i) => `+${i}| ${'q'.repeat(1000)}`);
    const huge = makeEditFixture({ callId: '905', diffLines: hugeDiff });
    const hugeRes = p7.compressHashlineEditInline!(huge.wrapped, {
      callId: '905',
      fileName: 'dw-result-905-dreamwalk-edit.txt',
      boundary: huge.boundary,
      sessionToken: 'AB23CD',
      controlPayload: huge.wrapped,
    });
    expect(hugeRes.compressed).toBe(false);
    expect(hugeRes.payload).toBe(huge.wrapped);
  });

  it('reconstructs >200-line CRLF + trailing-newline edit bodies byte-for-byte and isolates conversations', () => {
    const location = { href: '[https://chatgpt.com/c/p7-one](https://chatgpt.com/c/p7-one)' };
    vi.stubGlobal('location', location);
    try {
      const store = new ResultArtifactStore() as ResultArtifactStore & {
        hasExact?: (callId: string, expectedText: string) => boolean;
      };
      expect(typeof store.hasExact).toBe('function');

      const fx = makeEditFixture({
        callId: '910',
        diffLines: Array.from({ length: 260 }, (_, i) => `+${i + 1}| const line_${i + 1} = "val-${i + 1}";`),
        crlf: true,
        trailingNewline: true,
      });
      store.register('910', 'dw-result-910-dreamwalk-edit.txt', fx.body);
      expect(store.hasExact!('910', fx.body)).toBe(true);
      expect(store.hasExact!('910', `${fx.body}extra`)).toBe(false);

      // Reconstruct across 200-line page boundaries
      const page1 = store.getRange('910', 1, 200);
      expect(page1).not.toBeNull();
      expect(page1!.hasMoreAfter).toBe(true);
      const page2 = store.getRange('910', 201, 400);
      expect(page2).not.toBeNull();
      expect(page2!.hasMoreAfter).toBe(false);
      expect(`${page1!.text}\n${page2!.text}`).toBe(fx.body);

      // Second edit in same batch retrieved independently
      const fx2 = makeEditFixture({
        callId: '911',
        path: '/tmp/other.ts',
        snapshot: 'B8E30D92E513',
        diffLines: Array.from({ length: 40 }, (_, i) => `-${i}| old_${i}`),
      });
      store.register('911', 'dw-result-911-dreamwalk-edit.txt', fx2.body);
      expect(store.hasExact!('910', fx.body)).toBe(true);
      expect(store.hasExact!('911', fx2.body)).toBe(true);
      expect(store.getRange('911', 1, 200)?.text).toBe(fx2.body);

      // Navigation clears and fails expired lookups explicitly
      location.href = '[https://chatgpt.com/c/p7-two](https://chatgpt.com/c/p7-two)';
      expect(store.getRange('910', 1, 200)).toBeNull();
      expect(store.hasExact!('910', fx.body)).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
