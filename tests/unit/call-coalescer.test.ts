// @vitest-environment jsdom
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import * as fc from 'fast-check';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_TOOLS } from '../../scripts/proxy/builtin-tools.mjs';
import { renderReadOutput, type ReadOutput } from '../../packages/core-protocol/src/schemas/builtin-tools';
import { validateToolOutput } from '../../packages/core-protocol/src/tool-args';
import { generateInstructionsCompact } from '../../pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact';
import { getMetaToolSchema, runMetaTool } from '../../pages/content/src/core/metaTools';
import { AutomationBatch } from '../../pages/content/src/services/automation-batch';

interface CoalesceToolInfo {
  name?: string;
  providerId?: string;
  isConcurrencySafe?: boolean;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
  };
  input_schema?: unknown;
  inputSchema?: unknown;
  schema?: unknown;
}

interface CoalesceCallItem {
  index: number;
  toolName: string;
  args: Record<string, unknown>;
  toolInfo?: CoalesceToolInfo;
  invalidError?: string;
}

interface ExecutionWave {
  kind: 'concurrent' | 'serial';
  items: CoalesceCallItem[];
}

interface CoalescedReadGroup {
  key: string;
  start: number;
  end: number;
  items: CoalesceCallItem[];
}

interface CoalescedCallOutcome {
  index: number;
  toolName: string;
  result?: any;
  error?: unknown;
  isError?: boolean;
  coalesced?: 'deduped' | 'merged_read';
}

interface ExecuteWavesOptions {
  maxConcurrency?: number;
  remoteMaxConcurrency?: number;
  defaultMaxLines?: number;
  executor: (item: CoalesceCallItem, callId?: string) => Promise<any>;
  parentCallId?: string;
}

interface CoalescerModule {
  isCallConcurrencySafe: (toolName: string, args?: Record<string, unknown>, toolInfo?: CoalesceToolInfo) => boolean;
  resourceLaneKey: (toolName: string, args?: Record<string, unknown>) => string | null;
  isRemoteMcpTool: (toolName: string) => boolean;
  canonicalCallKey: (toolName: string, args: Record<string, unknown>) => string;
  planExecutionWaves: (items: readonly CoalesceCallItem[]) => ExecutionWave[];
  coalesceReadRanges: (items: readonly CoalesceCallItem[], defaultMaxLines?: number) => CoalescedReadGroup[];
  sliceMergedReadResult: (
    mergedResult: unknown,
    origStart: number,
    origEnd: number,
  ) => { content: Array<{ type: 'text'; text: string }>; structuredContent: ReadOutput } | null;
  executeCoalescedWaves: (
    items: readonly CoalesceCallItem[],
    opts: ExecuteWavesOptions,
  ) => Promise<CoalescedCallOutcome[]>;
}

const COALESCER_SPECIFIER = '../../packages/core-protocol/src/call-coalescer';
const COALESCER_PATH = resolve(process.cwd(), 'packages/core-protocol/src/call-coalescer.ts');

async function loadCoalescer(): Promise<CoalescerModule> {
  return (await import(/* @vite-ignore */ COALESCER_SPECIFIER)) as CoalescerModule;
}

function deferred<T = void>() {
  let resolveFn!: (value: T | PromiseLike<T>) => void;
  let rejectFn!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolveFn = res;
    rejectFn = rej;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

function makeReadResult(
  path: string,
  start: number,
  end: number,
  totalLines: number,
  options?: { snapshot?: string; truncated?: boolean; truncationReason?: 'bytes' | 'lines'; maxBytes?: number },
) {
  const exceedsLength = totalLines > 0 && start > totalLines;
  const effectiveEnd = totalLines === 0 ? 0 : exceedsLength ? start : Math.min(end, totalLines);
  const effectiveStart = totalLines === 0 ? 0 : start;
  const lines =
    totalLines === 0 || exceedsLength
      ? []
      : Array.from(
          { length: effectiveEnd - effectiveStart + 1 },
          (_, i) => `${effectiveStart + i}: line ${effectiveStart + i}`,
        );
  const structuredContent: ReadOutput = {
    path,
    ...(options?.snapshot ? { snapshot: options.snapshot } : {}),
    start: effectiveStart,
    end: effectiveEnd,
    totalLines,
    lines,
    truncated: Boolean(options?.truncated),
    ...(options?.truncationReason ? { truncationReason: options.truncationReason } : {}),
    ...(options?.maxBytes ? { maxBytes: options.maxBytes } : {}),
    ...(exceedsLength ? { exceedsLength: true } : {}),
  };
  return {
    isError: false,
    content: renderReadOutput({ path }, structuredContent),
    structuredContent,
  };
}

let mockAppState: {
  availableTools: Array<{
    name: string;
    description?: string;
    input_schema?: unknown;
    inputSchema?: unknown;
    providerId?: string;
    isConcurrencySafe?: boolean;
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
  }>;
  serverConfig: { connectionType: string };
  isToolEnabled?: (name: string) => boolean;
  isLoadingEnablement?: boolean;
} = {
  availableTools: [],
  serverConfig: { connectionType: 'streamable-http' },
};

vi.mock('../../pages/content/src/stores/appState', () => ({
  useAppState: { getState: () => mockAppState },
}));

describe('call-coalescer pure classification and planning', () => {
  it('classifies concurrency safety conservatively with destructiveHint overriding isConcurrencySafe', async () => {
    const { isCallConcurrencySafe } = await loadCoalescer();

    // Explicit destructiveHint always wins even if isConcurrencySafe is true
    expect(
      isCallConcurrencySafe('custom.read', {}, { isConcurrencySafe: true, annotations: { destructiveHint: true } }),
    ).toBe(false);
    expect(isCallConcurrencySafe('custom.read', {}, { isConcurrencySafe: true })).toBe(true);
    expect(
      isCallConcurrencySafe('custom.read', {}, { isConcurrencySafe: true, annotations: { destructiveHint: false } }),
    ).toBe(true);

    // Read-only meta-tools
    for (const tool of ['tool_lookup', 'get_tool_schema', 'get_tool_result_range']) {
      expect(isCallConcurrencySafe(tool, {}), tool).toBe(true);
    }

    // Local browser read tools
    for (const tool of ['browser_list_tabs', 'browser_read_tab', 'browser_snapshot_tab', 'browser_get_selection']) {
      expect(isCallConcurrencySafe(tool, { tabId: 1 }), tool).toBe(true);
    }

    // Dreamwalk builtin read/search
    expect(isCallConcurrencySafe('dreamwalk.read', { path: 'a.ts' })).toBe(true);
    expect(isCallConcurrencySafe('dreamwalk.search', { query: 'foo' })).toBe(true);
    expect(isCallConcurrencySafe('read', { path: 'a.ts' }, { providerId: 'dreamwalk' })).toBe(true);
    expect(isCallConcurrencySafe('search', { query: 'foo' }, { providerId: 'dreamwalk' })).toBe(true);

    // Non-concurrent tools
    for (const tool of [
      'dreamwalk.edit',
      'dreamwalk.sh',
      'start_process',
      'batch_call',
      'browser_wait',
      'browser_open_tab',
      'browser_navigate',
      'browser_focus_tab',
      'browser_close_tab',
      'browser_interact_tab',
    ]) {
      expect(isCallConcurrencySafe(tool, {}), tool).toBe(false);
    }

    // Unannotated third-party tools stay serial even with readOnlyHint: true
    expect(isCallConcurrencySafe('sample.slow', {}, { annotations: { readOnlyHint: true } })).toBe(false);
    expect(isCallConcurrencySafe('sample.echo', {}, { annotations: { readOnlyHint: true } })).toBe(false);
  });

  it('computes per-tab resourceLaneKey only for tab-reading browser tools', async () => {
    const { resourceLaneKey } = await loadCoalescer();

    for (const tool of ['browser_read_tab', 'browser_snapshot_tab', 'browser_get_selection']) {
      expect(resourceLaneKey(tool, { tabId: 7 }), tool).toBe('browser-tab:7');
      expect(resourceLaneKey(tool, { tabId: '42' }), tool).toBe('browser-tab:42');
      expect(resourceLaneKey(tool, {}), tool).toBe('browser-tab:active');
      expect(resourceLaneKey(tool, { tabId: null }), tool).toBe('browser-tab:active');
      expect(resourceLaneKey(tool, undefined), tool).toBe('browser-tab:active');
    }

    for (const tool of ['browser_list_tabs', 'browser_navigate', 'dreamwalk.read', 'sample.slow']) {
      expect(resourceLaneKey(tool, { tabId: 7 }), tool).toBeNull();
    }
  });

  it('identifies local meta/browser tools vs remote MCP tools', async () => {
    const { isRemoteMcpTool } = await loadCoalescer();

    for (const localTool of [
      'tool_lookup',
      'get_tool_schema',
      'get_tool_result_range',
      'batch_call',
      'browser_list_tabs',
      'browser_read_tab',
      'browser_snapshot_tab',
      'browser_get_selection',
      'browser_wait',
      'browser_open_tab',
      'browser_navigate',
      'browser_focus_tab',
      'browser_close_tab',
      'browser_interact_tab',
    ]) {
      expect(isRemoteMcpTool(localTool), localTool).toBe(false);
    }

    for (const remoteTool of ['dreamwalk.read', 'dreamwalk.search', 'dreamwalk.edit', 'dreamwalk.sh', 'sample.slow']) {
      expect(isRemoteMcpTool(remoteTool), remoteTool).toBe(true);
    }
  });

  it('produces deterministic canonicalCallKey across key reorderings while preserving array order', async () => {
    const { canonicalCallKey } = await loadCoalescer();

    const a = canonicalCallKey('dreamwalk.search', {
      b: 2,
      a: { z: true, y: [1, 2, { k2: 'v2', k1: 'v1' }] },
    });
    const b = canonicalCallKey('dreamwalk.search', {
      a: { y: [1, 2, { k1: 'v1', k2: 'v2' }], z: true },
      b: 2,
    });
    expect(a).toBe(b);

    const reorderedArray = canonicalCallKey('dreamwalk.search', {
      b: 2,
      a: { z: true, y: [2, 1, { k1: 'v1', k2: 'v2' }] },
    });
    expect(reorderedArray).not.toBe(a);
    expect(canonicalCallKey('other.search', { b: 2, a: { z: true, y: [1, 2, { k1: 'v1', k2: 'v2' }] } })).not.toBe(a);
  });

  it('partitions contiguous safe items into concurrent waves and isolates non-concurrent or invalid items', async () => {
    const { planExecutionWaves } = await loadCoalescer();

    const items: CoalesceCallItem[] = [
      { index: 0, toolName: 'dreamwalk.read', args: { path: 'a.ts' } },
      { index: 1, toolName: 'dreamwalk.search', args: { query: 'x' } },
      { index: 2, toolName: 'dreamwalk.edit', args: { path: 'a.ts', mode: 'write', content: 'hi' } },
      { index: 3, toolName: 'dreamwalk.read', args: { path: 'b.ts' } },
      { index: 4, toolName: 'dreamwalk.read', args: { path: 'bad.ts' }, invalidError: 'bad range' },
      { index: 5, toolName: 'dreamwalk.read', args: { path: 'c.ts' } },
    ];

    const waves = planExecutionWaves(items);
    expect(waves.map(w => ({ kind: w.kind, indices: w.items.map(i => i.index) }))).toEqual([
      { kind: 'concurrent', indices: [0, 1] },
      { kind: 'serial', indices: [2] },
      { kind: 'concurrent', indices: [3] },
      { kind: 'serial', indices: [4] },
      { kind: 'concurrent', indices: [5] },
    ]);
  });
});

describe('coalesceReadRanges and sliceMergedReadResult', () => {
  it('merges overlapping and adjacent dreamwalk.read ranges only within compatibility and 250-line cap', async () => {
    const { coalesceReadRanges } = await loadCoalescer();

    const items: CoalesceCallItem[] = [
      { index: 0, toolName: 'dreamwalk.read', args: { path: 'a.ts', start: 1, end: 40 } },
      { index: 1, toolName: 'dreamwalk.read', args: { path: 'a.ts', start: 35, end: 80 } },
      { index: 2, toolName: 'dreamwalk.read', args: { path: 'a.ts', start: 81, end: 120 } },
      // Different hashline flag must NOT merge
      { index: 3, toolName: 'dreamwalk.read', args: { path: 'a.ts', start: 1, end: 40, hashline: true } },
      // Different max_bytes must NOT merge
      { index: 4, toolName: 'dreamwalk.read', args: { path: 'a.ts', start: 1, end: 40, max_bytes: 1024 } },
      // Span > 250 must NOT merge
      { index: 5, toolName: 'dreamwalk.read', args: { path: 'big.ts', start: 1, end: 150 } },
      { index: 6, toolName: 'dreamwalk.read', args: { path: 'big.ts', start: 151, end: 260 } },
      // Non-contiguous gap > 1 must NOT merge
      { index: 7, toolName: 'dreamwalk.read', args: { path: 'gap.ts', start: 1, end: 20 } },
      { index: 8, toolName: 'dreamwalk.read', args: { path: 'gap.ts', start: 22, end: 40 } },
      // Empty/missing path ignored
      { index: 9, toolName: 'dreamwalk.read', args: { path: '', start: 1, end: 10 } },
      { index: 10, toolName: 'dreamwalk.search', args: { query: 'foo' } },
    ];

    const groups = coalesceReadRanges(items, 250);
    const mergedA = groups.find(g => g.items.some(i => i.index === 0));
    expect(mergedA).toMatchObject({ start: 1, end: 120 });
    expect(mergedA?.items.map(i => i.index)).toEqual([0, 1, 2]);

    const hashGroup = groups.find(g => g.items.some(i => i.index === 3));
    expect(hashGroup?.items.map(i => i.index)).toEqual([3]);

    const maxBytesGroup = groups.find(g => g.items.some(i => i.index === 4));
    expect(maxBytesGroup?.items.map(i => i.index)).toEqual([4]);

    const bigFirst = groups.find(g => g.items.some(i => i.index === 5));
    const bigSecond = groups.find(g => g.items.some(i => i.index === 6));
    expect(bigFirst?.items.map(i => i.index)).toEqual([5]);
    expect(bigSecond?.items.map(i => i.index)).toEqual([6]);

    const gapFirst = groups.find(g => g.items.some(i => i.index === 7));
    const gapSecond = groups.find(g => g.items.some(i => i.index === 8));
    expect(gapFirst?.items.map(i => i.index)).toEqual([7]);
    expect(gapSecond?.items.map(i => i.index)).toEqual([8]);

    expect(groups.some(g => g.items.some(i => i.index === 9 || i.index === 10))).toBe(false);
  });

  it('slices merged read results byte-for-byte matching renderReadOutput including edge cases', async () => {
    const { sliceMergedReadResult } = await loadCoalescer();

    const normalMerged = makeReadResult('src/app.ts', 1, 80, 100);
    const slicedNormal = sliceMergedReadResult(normalMerged, 35, 60)!;
    const expectedNormal = makeReadResult('src/app.ts', 35, 60, 100);
    expect(slicedNormal.structuredContent).toEqual(expectedNormal.structuredContent);
    expect(slicedNormal.content).toEqual(expectedNormal.content);
    expect(slicedNormal.content[0].text).toBe(
      renderReadOutput({ path: 'src/app.ts' }, slicedNormal.structuredContent)[0].text,
    );

    // Preserves #TAG snapshot when hashline=true
    const hashMerged = makeReadResult('src/app.ts', 1, 80, 100, { snapshot: 'A7F29C81D402' });
    const slicedHash = sliceMergedReadResult(hashMerged, 1, 40)!;
    const expectedHash = makeReadResult('src/app.ts', 1, 40, 100, { snapshot: 'A7F29C81D402' });
    expect(slicedHash.content[0].text).toContain('src/app.ts#A7F29C81D402');
    expect(slicedHash.content).toEqual(expectedHash.content);
    expect(slicedHash.structuredContent).toEqual(expectedHash.structuredContent);

    // Empty file (totalLines === 0)
    const emptyMerged = makeReadResult('empty.ts', 1, 80, 0);
    const slicedEmpty = sliceMergedReadResult(emptyMerged, 1, 40)!;
    const expectedEmpty = makeReadResult('empty.ts', 1, 40, 0);
    expect(slicedEmpty.content).toEqual(expectedEmpty.content);
    expect(slicedEmpty.structuredContent).toEqual(expectedEmpty.structuredContent);

    // origStart > totalLines (exceedsLength)
    const shortMerged = makeReadResult('short.ts', 1, 50, 20);
    const slicedOutOfRange = sliceMergedReadResult(shortMerged, 35, 60)!;
    const expectedOutOfRange = makeReadResult('short.ts', 35, 60, 20);
    expect(slicedOutOfRange.content).toEqual(expectedOutOfRange.content);
    expect(slicedOutOfRange.structuredContent).toEqual(expectedOutOfRange.structuredContent);

    // origEnd clamped to totalLines
    const slicedClamped = sliceMergedReadResult(shortMerged, 15, 60)!;
    const expectedClamped = makeReadResult('short.ts', 15, 60, 20);
    expect(slicedClamped.content).toEqual(expectedClamped.content);
    expect(slicedClamped.structuredContent).toEqual(expectedClamped.structuredContent);

    // Returns null for error, truncated, or missing lines
    expect(
      sliceMergedReadResult({ isError: true, content: [], structuredContent: normalMerged.structuredContent }, 1, 10),
    ).toBeNull();
    expect(
      sliceMergedReadResult(
        makeReadResult('src/app.ts', 1, 80, 100, { truncated: true, truncationReason: 'bytes', maxBytes: 1024 }),
        1,
        10,
      ),
    ).toBeNull();
    expect(
      sliceMergedReadResult({ isError: false, content: [], structuredContent: { path: 'src/app.ts' } }, 1, 10),
    ).toBeNull();
    expect(sliceMergedReadResult(null, 1, 10)).toBeNull();
  });
});

describe('executeCoalescedWaves', () => {
  it('overlaps concurrent wave calls and preserves original index order regardless of completion order', async () => {
    const { executeCoalescedWaves } = await loadCoalescer();

    const d1 = deferred<any>();
    const d2 = deferred<any>();
    const started: number[] = [];

    const run = executeCoalescedWaves(
      [
        { index: 0, toolName: 'dreamwalk.search', args: { query: 'first' } },
        { index: 1, toolName: 'dreamwalk.search', args: { query: 'second' } },
      ],
      {
        maxConcurrency: 4,
        executor: async item => {
          started.push(item.index);
          if (item.index === 0) return d1.promise;
          return d2.promise;
        },
      },
    );

    // Call 2 must start before Call 1 resolves
    await Promise.resolve();
    await Promise.resolve();
    expect(started).toEqual([0, 1]);

    // Finish out of order
    d2.resolve({ isError: false, content: [{ type: 'text', text: 'two' }] });
    d1.resolve({ isError: false, content: [{ type: 'text', text: 'one' }] });

    const outcomes = await run;
    expect(outcomes.map(o => o.index)).toEqual([0, 1]);
    expect(outcomes[0].result.content[0].text).toBe('one');
    expect(outcomes[1].result.content[0].text).toBe('two');
  });

  it('enforces write barrier across [read A, read B, edit A, read C, read D]', async () => {
    const { executeCoalescedWaves } = await loadCoalescer();

    const events: string[] = [];
    const readA = deferred<any>();
    const readB = deferred<any>();
    const editA = deferred<any>();
    const readC = deferred<any>();
    const readD = deferred<any>();

    const run = executeCoalescedWaves(
      [
        { index: 0, toolName: 'dreamwalk.read', args: { path: 'A' } },
        { index: 1, toolName: 'dreamwalk.read', args: { path: 'B' } },
        { index: 2, toolName: 'dreamwalk.edit', args: { path: 'A', mode: 'write', content: 'x' } },
        { index: 3, toolName: 'dreamwalk.read', args: { path: 'C' } },
        { index: 4, toolName: 'dreamwalk.read', args: { path: 'D' } },
      ],
      {
        maxConcurrency: 4,
        executor: async item => {
          events.push(`start:${item.index}`);
          const map = [readA, readB, editA, readC, readD];
          const res = await map[item.index]!.promise;
          events.push(`end:${item.index}`);
          return res;
        },
      },
    );

    await vi.waitFor(() => expect(events).toEqual(['start:0', 'start:1']));
    readA.resolve(makeReadResult('A', 1, 10, 10));
    await new Promise(r => setTimeout(r, 0));
    // edit A must not start until read B finishes too
    expect(events).not.toContain('start:2');

    readB.resolve(makeReadResult('B', 1, 10, 10));
    await vi.waitFor(() => expect(events).toContain('start:2'));
    expect(events).not.toContain('start:3');
    expect(events).not.toContain('start:4');

    editA.resolve({ isError: false, content: [{ type: 'text', text: 'edited' }] });
    await vi.waitFor(() => expect(events).toEqual(expect.arrayContaining(['start:3', 'start:4'])));
    readC.resolve(makeReadResult('C', 1, 10, 10));
    readD.resolve(makeReadResult('D', 1, 10, 10));

    const outcomes = await run;
    expect(outcomes.map(o => o.index)).toEqual([0, 1, 2, 3, 4]);
  });

  it('dedupes exact duplicates within a wave but never across a write barrier', async () => {
    const { executeCoalescedWaves } = await loadCoalescer();

    let readCalls = 0;
    const outcomes = await executeCoalescedWaves(
      [
        { index: 0, toolName: 'dreamwalk.read', args: { path: 'A', start: 1, end: 10 } },
        { index: 1, toolName: 'dreamwalk.read', args: { end: 10, start: 1, path: 'A' } },
        { index: 2, toolName: 'dreamwalk.edit', args: { path: 'A', mode: 'write', content: 'updated' } },
        { index: 3, toolName: 'dreamwalk.read', args: { path: 'A', start: 1, end: 10 } },
      ],
      {
        maxConcurrency: 4,
        executor: async item => {
          if (item.toolName === 'dreamwalk.read') {
            readCalls++;
            return makeReadResult('A', 1, 10, 20);
          }
          return { isError: false, content: [{ type: 'text', text: 'ok' }] };
        },
      },
    );

    expect(readCalls).toBe(2);
    expect(outcomes[0].coalesced).toBeUndefined();
    expect(outcomes[1].coalesced).toBe('deduped');
    expect(outcomes[3].coalesced).toBeUndefined();
  });

  it('coalesces overlapping same-file reads into one physical read and slices results with #TAG', async () => {
    const { executeCoalescedWaves } = await loadCoalescer();

    const executed: CoalesceCallItem[] = [];
    const outcomes = await executeCoalescedWaves(
      [
        { index: 0, toolName: 'dreamwalk.read', args: { path: 'a.ts', start: 1, end: 40, hashline: true } },
        { index: 1, toolName: 'dreamwalk.read', args: { path: 'a.ts', start: 35, end: 80, hashline: true } },
      ],
      {
        maxConcurrency: 4,
        executor: async item => {
          executed.push(item);
          return makeReadResult('a.ts', Number(item.args.start), Number(item.args.end), 120, {
            snapshot: 'DEADBEEF1234',
          });
        },
      },
    );

    expect(executed).toHaveLength(1);
    expect(executed[0].args).toMatchObject({ path: 'a.ts', start: 1, end: 80, hashline: true });
    expect(outcomes[0].coalesced).toBe('merged_read');
    expect(outcomes[1].coalesced).toBe('merged_read');
    expect(outcomes[0].result.content[0].text).toBe(
      makeReadResult('a.ts', 1, 40, 120, { snapshot: 'DEADBEEF1234' }).content[0].text,
    );
    expect(outcomes[1].result.content[0].text).toBe(
      makeReadResult('a.ts', 35, 80, 120, { snapshot: 'DEADBEEF1234' }).content[0].text,
    );
  });

  it('falls back transparently to individual reads when a merged read is truncated or errors', async () => {
    const { executeCoalescedWaves } = await loadCoalescer();

    for (const mode of ['truncated', 'error'] as const) {
      const seen: Array<[number, number]> = [];
      const outcomes = await executeCoalescedWaves(
        [
          { index: 0, toolName: 'dreamwalk.read', args: { path: 'a.ts', start: 1, end: 40 } },
          { index: 1, toolName: 'dreamwalk.read', args: { path: 'a.ts', start: 35, end: 80 } },
        ],
        {
          executor: async item => {
            const s = Number(item.args.start);
            const e = Number(item.args.end);
            seen.push([s, e]);
            if (s === 1 && e === 80) {
              if (mode === 'error') return { isError: true, content: [{ type: 'text', text: 'too big' }] };
              return makeReadResult('a.ts', 1, 50, 120, { truncated: true, truncationReason: 'bytes', maxBytes: 512 });
            }
            return makeReadResult('a.ts', s, e, 120);
          },
        },
      );

      expect(seen, mode).toEqual([
        [1, 80],
        [1, 40],
        [35, 80],
      ]);
      expect(outcomes[0].result.content[0].text, mode).toBe(makeReadResult('a.ts', 1, 40, 120).content[0].text);
      expect(outcomes[1].result.content[0].text, mode).toBe(makeReadResult('a.ts', 35, 80, 120).content[0].text);
    }
  });

  it('uses a distinct subCallId for merged read attempts so fallback reads never collide', async () => {
    const { executeCoalescedWaves } = await loadCoalescer();
    const seenCallIds: Array<string | undefined> = [];

    const outcomes = await executeCoalescedWaves(
      [
        { index: 0, toolName: 'dreamwalk.read', args: { path: 'a.ts', start: 1, end: 40 } },
        { index: 1, toolName: 'dreamwalk.read', args: { path: 'a.ts', start: 35, end: 80 } },
      ],
      {
        parentCallId: 'p9',
        executor: async (item, subCallId) => {
          seenCallIds.push(subCallId);
          const s = Number(item.args.start);
          const e = Number(item.args.end);
          if (s === 1 && e === 80) {
            return makeReadResult('a.ts', 1, 50, 120, { truncated: true, truncationReason: 'bytes', maxBytes: 512 });
          }
          return makeReadResult('a.ts', s, e, 120);
        },
      },
    );

    expect(outcomes.map(o => o.isError)).toEqual([false, false]);
    expect(seenCallIds).toHaveLength(3);
    expect(new Set(seenCallIds).size).toBe(3);
    expect(seenCallIds.slice(1)).toEqual(['p9:sub:0', 'p9:sub:1']);
  });

  it('bounds concurrency via maxConcurrency semaphore', async () => {
    const { executeCoalescedWaves } = await loadCoalescer();

    let inFlight = 0;
    let peak = 0;
    const items = Array.from({ length: 6 }, (_, i) => ({
      index: i,
      toolName: 'dreamwalk.read',
      args: { path: `f${i}.ts` },
    }));

    const outcomes = await executeCoalescedWaves(items, {
      maxConcurrency: 2,
      executor: async item => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise(r => setTimeout(r, 10));
        inFlight--;
        return makeReadResult(String(item.args.path), 1, 10, 10);
      },
    });

    expect(peak).toBe(2);
    expect(outcomes.map(o => o.index)).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('serializes same tabId browser reads while overlapping different tabIds', async () => {
    const { executeCoalescedWaves } = await loadCoalescer();

    const t1a = deferred<any>();
    const t2a = deferred<any>();
    const started: number[] = [];

    const run = executeCoalescedWaves(
      [
        { index: 0, toolName: 'browser_read_tab', args: { tabId: 1 } },
        { index: 1, toolName: 'browser_read_tab', args: { tabId: 1, mode: 'full_text' } },
        { index: 2, toolName: 'browser_read_tab', args: { tabId: 2 } },
      ],
      {
        maxConcurrency: 4,
        executor: async item => {
          started.push(item.index);
          if (item.index === 0) return t1a.promise;
          if (item.index === 2) return t2a.promise;
          return { isError: false, content: [{ type: 'text', text: 'tab1 full' }] };
        },
      },
    );

    await vi.waitFor(() => expect(started).toEqual([0, 2]));
    expect(started).not.toContain(1);

    t1a.resolve({ isError: false, content: [{ type: 'text', text: 'tab1 article' }] });
    await vi.waitFor(() => expect(started).toContain(1));
    t2a.resolve({ isError: false, content: [{ type: 'text', text: 'tab2' }] });

    const outcomes = await run;
    expect(outcomes.map(o => o.index)).toEqual([0, 1, 2]);
  });

  it('guards native transport with remoteMaxConcurrency=1 while deduping reads and overlapping local tools', async () => {
    const { executeCoalescedWaves } = await loadCoalescer();

    let remoteInFlight = 0;
    let peakRemote = 0;
    const remoteFirst = deferred<any>();
    const localCall = deferred<any>();
    const events: string[] = [];

    const run = executeCoalescedWaves(
      [
        { index: 0, toolName: 'dreamwalk.read', args: { path: 'a.ts' } },
        { index: 1, toolName: 'dreamwalk.read', args: { path: 'a.ts' } },
        { index: 2, toolName: 'dreamwalk.search', args: { query: 'foo' } },
        { index: 3, toolName: 'browser_list_tabs', args: {} },
      ],
      {
        maxConcurrency: 4,
        remoteMaxConcurrency: 1,
        executor: async item => {
          events.push(`start:${item.index}`);
          if (item.index === 3) {
            const res = await localCall.promise;
            events.push('end:3');
            return res;
          }
          remoteInFlight++;
          peakRemote = Math.max(peakRemote, remoteInFlight);
          const res =
            item.index === 0
              ? await remoteFirst.promise
              : { isError: false, content: [{ type: 'text', text: 'search ok' }] };
          remoteInFlight--;
          events.push(`end:${item.index}`);
          return res;
        },
      },
    );

    await vi.waitFor(() => expect(events).toEqual(expect.arrayContaining(['start:0', 'start:3'])));
    expect(events).not.toContain('start:1');
    expect(events).not.toContain('start:2');

    localCall.resolve({ isError: false, content: [{ type: 'text', text: 'tabs' }] });
    remoteFirst.resolve(makeReadResult('a.ts', 1, 10, 10));

    const outcomes = await run;
    expect(peakRemote).toBe(1);
    expect(outcomes[1].coalesced).toBe('deduped');
    expect(outcomes.map(o => o.index)).toEqual([0, 1, 2, 3]);
  });

  it('isolates failing reads without aborting sibling reads', async () => {
    const { executeCoalescedWaves } = await loadCoalescer();

    const outcomes = await executeCoalescedWaves(
      [
        { index: 0, toolName: 'dreamwalk.read', args: { path: 'ok1.ts' } },
        { index: 1, toolName: 'dreamwalk.read', args: { path: 'boom.ts' } },
        { index: 2, toolName: 'dreamwalk.read', args: { path: 'ok2.ts' } },
      ],
      {
        maxConcurrency: 4,
        executor: async item => {
          if (item.index === 1) throw new Error('ENOENT');
          return makeReadResult(String(item.args.path), 1, 10, 10);
        },
      },
    );

    expect(outcomes.map(o => o.index)).toEqual([0, 1, 2]);
    expect(outcomes[0].isError).toBeFalsy();
    expect(outcomes[1].isError).toBe(true);
    expect(outcomes[2].isError).toBeFalsy();
  });
});

describe('metaTools batch_call and get_tool_schema integration', () => {
  const builtinAvailableTools = BUILTIN_TOOLS.filter(t => t.name !== 'job').map(t => ({
    name: `dreamwalk.${t.name}`,
    description: t.description,
    input_schema: t.inputSchema,
    annotations: t.annotations,
  }));

  beforeEach(() => {
    vi.clearAllMocks();
    mockAppState = {
      availableTools: builtinAvailableTools,
      serverConfig: { connectionType: 'streamable-http' },
    };
  });

  it('runs concurrent reads/searches, dedupes coerced duplicates, merges overlapping reads, enforces edit barrier, and matches batch_call outputSchema', async () => {
    const batchSchema = getMetaToolSchema('batch_call');
    expect(batchSchema).toBeDefined();

    const executed: Array<{ name: string; args: Record<string, unknown> }> = [];
    const callTool = async (name: string, args: Record<string, unknown>) => {
      executed.push({ name, args });
      if (name === 'dreamwalk.read') {
        const s = Number(args.start ?? 1);
        const e = Number(args.end ?? s + 249);
        return makeReadResult(String(args.path), s, e, 100);
      }
      if (name === 'dreamwalk.search') {
        return { isError: false, content: [{ type: 'text', text: 'match' }] };
      }
      return { isError: false, content: [{ type: 'text', text: 'edited' }] };
    };

    const out = await runMetaTool(
      'batch_call',
      {
        calls: [
          { name: 'dreamwalk.read', arguments: { path: 'a.ts', start: '1', end: '40' } },
          { name: 'dreamwalk.read', arguments: { path: 'a.ts', start: 1, end: 40 } },
          { name: 'dreamwalk.read', arguments: { path: 'a.ts', start: 35, end: 80 } },
          { name: 'dreamwalk.search', arguments: { query: 'foo' } },
          { name: 'dreamwalk.edit', arguments: { path: 'a.ts', mode: 'write', content: 'next' } },
          { name: 'dreamwalk.read', arguments: { path: 'a.ts', start: 1, end: 40 } },
        ],
      },
      callTool,
    );

    expect(out.isError).toBe(false);
    expect(validateToolOutput(batchSchema as any, out.structuredContent)).toEqual([]);

    // Wave 1: 1 merged read (1..80) + 1 search; Wave 2: 1 edit; Wave 3: 1 read (1..40)
    const beforeEdit = executed.slice(0, -2);
    expect(beforeEdit.filter(c => c.name === 'dreamwalk.read')).toHaveLength(1);
    expect(beforeEdit.find(c => c.name === 'dreamwalk.read')?.args).toMatchObject({ path: 'a.ts', start: 1, end: 80 });
    expect(executed[executed.length - 2].name).toBe('dreamwalk.edit');
    expect(executed[executed.length - 1]).toMatchObject({
      name: 'dreamwalk.read',
      args: { path: 'a.ts', start: 1, end: 40 },
    });

    const text = out.content[0].text;
    const markers = [1, 2, 3, 4, 5, 6].map(n => text.indexOf(`## ${n}. `));
    expect(markers.every(idx => idx >= 0)).toBe(true);
    expect(markers).toEqual([...markers].sort((a, b) => a - b));
  });

  it('caps native transport batch_call to max 1 remote in flight while still deduping duplicates', async () => {
    mockAppState = {
      availableTools: builtinAvailableTools,
      serverConfig: { connectionType: 'native' },
    };

    let inFlight = 0;
    let peak = 0;
    let physicalReads = 0;

    const out = await runMetaTool(
      'batch_call',
      {
        calls: [
          { name: 'dreamwalk.read', arguments: { path: 'x.ts', start: 1, end: 10 } },
          { name: 'dreamwalk.read', arguments: { path: 'x.ts', start: 1, end: 10 } },
          { name: 'dreamwalk.search', arguments: { query: 'needle' } },
        ],
      },
      async (name, args) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        if (name === 'dreamwalk.read') physicalReads++;
        await new Promise(r => setTimeout(r, 10));
        inFlight--;
        return name === 'dreamwalk.read'
          ? makeReadResult(String(args.path), 1, 10, 10)
          : { isError: false, content: [{ type: 'text', text: 'found' }] };
      },
    );

    expect(out.isError).toBe(false);
    expect(peak).toBe(1);
    expect(physicalReads).toBe(1);
  });

  it('forwards distinct child callIds (parentCallId:sub:idx) when parentCallId is supplied', async () => {
    const callIds: Array<string | undefined> = [];
    const callTool = async (_name: string, _args: Record<string, unknown>, callId?: string) => {
      callIds.push(callId);
      return { isError: false, content: [{ type: 'text', text: 'ok' }] };
    };

    const out = await (runMetaTool as any)(
      'batch_call',
      {
        calls: [
          { name: 'dreamwalk.read', arguments: { path: 'a.ts' } },
          { name: 'dreamwalk.read', arguments: { path: 'b.ts' } },
          { name: 'dreamwalk.search', arguments: { query: 'c' } },
        ],
      },
      callTool,
      { parentCallId: 'p1' },
    );

    expect(out.isError).toBe(false);
    expect(callIds).toHaveLength(3);
    expect(new Set(callIds).size).toBe(3);
    expect(callIds.sort()).toEqual(['p1:sub:0', 'p1:sub:1', 'p1:sub:2']);
  });

  it('returns batch_call schema from get_tool_schema({ name: "batch_call" })', () => {
    const out = runMetaTool('get_tool_schema', { name: 'batch_call' });
    expect(out.isError).toBe(false);
    const parsed = JSON.parse(out.content[0].text);
    expect(parsed[0].name).toBe('batch_call');
    expect(parsed[0].input_schema ?? parsed[0].inputSchema).toBeDefined();
  });
});

describe('AutomationBatch.scheduleExecution RW-barrier', () => {
  it('overlaps concurrent reads up to maxConcurrency, waits for active reads on exclusive tasks, and serializes same laneKey', async () => {
    const batch = new AutomationBatch() as AutomationBatch & {
      scheduleExecution: (
        opts: { concurrent: boolean; laneKey?: string | null; maxConcurrency?: number },
        fn: () => Promise<void>,
      ) => Promise<void>;
    };

    expect(typeof batch.scheduleExecution).toBe('function');

    const events: string[] = [];
    const r1 = deferred();
    const r2 = deferred();
    const r3 = deferred();
    const w = deferred();
    const r4 = deferred();

    const p1 = batch.scheduleExecution({ concurrent: true, laneKey: 'browser-tab:1', maxConcurrency: 2 }, async () => {
      events.push('r1:start');
      await r1.promise;
      events.push('r1:end');
    });
    const p2 = batch.scheduleExecution({ concurrent: true, laneKey: 'browser-tab:1', maxConcurrency: 2 }, async () => {
      events.push('r2:start');
      await r2.promise;
      events.push('r2:end');
    });
    const p3 = batch.scheduleExecution({ concurrent: true, laneKey: 'browser-tab:2', maxConcurrency: 2 }, async () => {
      events.push('r3:start');
      await r3.promise;
      events.push('r3:end');
    });
    const pw = batch.scheduleExecution({ concurrent: false, maxConcurrency: 2 }, async () => {
      events.push('w:start');
      await w.promise;
      events.push('w:end');
    });
    const p4 = batch.scheduleExecution({ concurrent: true, maxConcurrency: 2 }, async () => {
      events.push('r4:start');
      await r4.promise;
      events.push('r4:end');
    });

    // r1 and r3 overlap (different lanes, maxConcurrency=2); r2 waits for r1 (same lane); w waits for all reads
    await vi.waitFor(() => expect(events).toEqual(expect.arrayContaining(['r1:start', 'r3:start'])));
    expect(events).not.toContain('r2:start');
    expect(events).not.toContain('w:start');
    expect(events).not.toContain('r4:start');

    let executionsSettled = false;
    batch.executions.then(() => {
      executionsSettled = true;
    });

    r1.resolve();
    await vi.waitFor(() => expect(events).toContain('r2:start'));
    expect(events).not.toContain('w:start');

    r2.resolve();
    r3.resolve();
    await vi.waitFor(() => expect(events).toContain('w:start'));
    expect(events).not.toContain('r4:start');
    expect(executionsSettled).toBe(false);

    w.resolve();
    await vi.waitFor(() => expect(events).toContain('r4:start'));
    expect(executionsSettled).toBe(false);

    r4.resolve();
    await Promise.all([p1, p2, p3, pw, p4, batch.executions]);
    expect(executionsSettled).toBe(true);
  });
});

describe('generateInstructionsCompact batch_call hint and strict budgets', () => {
  const fourTools = BUILTIN_TOOLS.filter(t => t.name !== 'job').map(t => ({
    name: `dreamwalk.${t.name}`,
    schema: JSON.stringify(t.inputSchema),
    description: t.description,
  }));
  const threeTools = fourTools.filter(t => t.name !== 'dreamwalk.search');

  it('mentions batch_call while staying within strict character budgets and exact fenced example counts', () => {
    const p3Unix = generateInstructionsCompact(threeTools, undefined, false, 'unix', 'chatgpt.com', false);
    expect(p3Unix).toContain('batch_call');
    expect(p3Unix.length).toBeLessThanOrEqual(3600);
    expect([...p3Unix.matchAll(/^~~~text\n[\s\S]*?\n~~~$/gm)]).toHaveLength(3);

    const p4Unix = generateInstructionsCompact(fourTools, undefined, false, 'unix', 'chatgpt.com', false);
    expect(p4Unix).toContain('batch_call');
    expect(p4Unix.length).toBeLessThanOrEqual(3800);
    expect([...p4Unix.matchAll(/^~~~text\n[\s\S]*?\n~~~$/gm)]).toHaveLength(4);

    const p4WinClaude = generateInstructionsCompact(fourTools, undefined, false, 'windows', 'claude.ai', false);
    expect(p4WinClaude).toContain('batch_call');
    expect(p4WinClaude.length).toBeLessThanOrEqual(3800);
    expect([...p4WinClaude.matchAll(/^~~~text\n[\s\S]*?\n~~~$/gm)]).toHaveLength(4);

    const p4RtkWinClaude = generateInstructionsCompact(fourTools, undefined, false, 'windows', 'claude.ai', true);
    expect(p4RtkWinClaude).toContain('batch_call');
    expect(p4RtkWinClaude.length).toBeLessThanOrEqual(3800);
    expect([...p4RtkWinClaude.matchAll(/^~~~text\n[\s\S]*?\n~~~$/gm)]).toHaveLength(4);
  });
});

describe('call-coalescer property-based invariants (fast-check)', () => {
  it('preserves index order, write barriers, concurrency cap, and within-wave dedup', async () => {
    const { executeCoalescedWaves, isCallConcurrencySafe, canonicalCallKey } = await loadCoalescer();

    const callArb = fc.oneof(
      fc.record({
        toolName: fc.constant('dreamwalk.read'),
        args: fc.record({
          path: fc.constantFrom('a.ts', 'b.ts', 'c.ts'),
          start: fc.constantFrom(1, 20),
          end: fc.constantFrom(30, 50),
        }),
      }),
      fc.record({
        toolName: fc.constant('dreamwalk.search'),
        args: fc.record({ query: fc.constantFrom('foo', 'bar') }),
      }),
      fc.record({
        toolName: fc.constant('dreamwalk.edit'),
        args: fc.record({
          path: fc.constantFrom('a.ts', 'b.ts'),
          mode: fc.constant('write'),
          content: fc.constant('x'),
        }),
      }),
      fc.record({
        toolName: fc.constant('sample.unknown'),
        args: fc.record({ v: fc.integer({ min: 0, max: 2 }) }),
      }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.array(callArb, { minLength: 1, maxLength: 10 }),
        fc.integer({ min: 1, max: 4 }),
        async (specs, maxConcurrency) => {
          const items: CoalesceCallItem[] = specs.map((spec, index) => ({ index, ...spec }));

          let inFlight = 0;
          let peak = 0;
          let activeSerial = 0;
          const seenInCurrentWave = new Set<string>();
          let waveHasNonMergedDup = false;

          const outcomes = await executeCoalescedWaves(items, {
            maxConcurrency,
            executor: async item => {
              const safe = isCallConcurrencySafe(item.toolName, item.args);
              if (!safe) {
                expect(inFlight).toBe(0);
                activeSerial++;
                seenInCurrentWave.clear();
              } else {
                expect(activeSerial).toBe(0);
              }
              inFlight++;
              peak = Math.max(peak, inFlight);

              if (safe && item.toolName !== 'dreamwalk.read') {
                const key = canonicalCallKey(item.toolName, item.args);
                if (seenInCurrentWave.has(key)) waveHasNonMergedDup = true;
                seenInCurrentWave.add(key);
              }

              await Promise.resolve();
              inFlight--;
              if (!safe) activeSerial--;

              if (item.toolName === 'dreamwalk.read') {
                return makeReadResult(
                  String(item.args.path),
                  Number(item.args.start ?? 1),
                  Number(item.args.end ?? 250),
                  100,
                );
              }
              return { isError: false, content: [{ type: 'text', text: item.toolName }] };
            },
          });

          expect(outcomes.map(o => o.index)).toEqual(items.map(i => i.index));
          expect(peak).toBeLessThanOrEqual(maxConcurrency);
          expect(waveHasNonMergedDup).toBe(false);
        },
      ),
      { numRuns: 50 },
    );
  });
});

describe('call-coalescer CSP safety', () => {
  it('bundles cleanly and executes with --disallow-code-generation-from-strings', () => {
    // Bundle in a Node subprocess to avoid jsdom's TextEncoder/Uint8Array realm mismatch with esbuild.
    const bundled = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { build } from 'esbuild';
const res = await build({
  entryPoints: [${JSON.stringify(COALESCER_PATH)}],
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
});
process.stdout.write(res.outputFiles[0].text);`,
      ],
      { encoding: 'utf8' },
    );
    const dataUrl = `data:text/javascript;base64,${Buffer.from(bundled, 'utf8').toString('base64')}`;
    const script = `
      import assert from 'node:assert/strict';
      assert.throws(() => Function('return 1'), EvalError);
      const mod = await import(${JSON.stringify(dataUrl)});
      const out = await mod.executeCoalescedWaves(
        [
          { index: 0, toolName: 'dreamwalk.search', args: { query: 'a' } },
          { index: 1, toolName: 'dreamwalk.search', args: { query: 'a' } },
        ],
        {
          maxConcurrency: 2,
          executor: async () => ({ isError: false, content: [{ type: 'text', text: 'ok' }] }),
        },
      );
      assert.equal(out.length, 2);
      assert.equal(out[1].coalesced, 'deduped');
    `;
    expect(() =>
      execFileSync(process.execPath, ['--disallow-code-generation-from-strings', '--input-type=module', '-e', script]),
    ).not.toThrow();
  });
});
