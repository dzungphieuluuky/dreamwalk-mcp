// @vitest-environment jsdom
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LEGACY } from '../../packages/core-protocol/src/client';
import { SseTransport } from '../../packages/core-protocol/src/sse-transport';
import {
  computeInstructionsInputSignature,
  ensureInstructionsSync,
  getCurrentInstructions,
  resetInstructionsSyncForTests,
} from '../../pages/content/src/components/sidebar/Instructions/instructionsService';
import {
  abruptlyEndedStreams,
  clearAllStreamTimers,
  completedStreams,
  monitorNode,
  recordCompletedStream,
  streamingLastUpdated,
  streamingObservers,
  streamingTimers,
} from '../../pages/content/src/render_prescript/src/observer/streamObserver';
import { displayResult } from '../../pages/content/src/render_prescript/src/renderer/components';
import { useConnectionStore } from '../../pages/content/src/stores/connection.store';
import { useToolStore } from '../../pages/content/src/stores/tool.store';
import { initialUserPreferences, useUIStore } from '../../pages/content/src/stores/ui.store';
import { executeBuiltinTool } from '../../scripts/proxy/builtin-tools.mjs';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

describe('1. Tier 4 fuzzy speedup & exact parity (builtin-tools.mjs)', () => {
  let workDir: string;

  beforeEach(() => {
    workDir = makeTempDir('dw-pass2-fuzzy-');
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it('matches a 4-line near-match at line ~400 of a 500-line file with p50 < 35 ms', async () => {
    const file = join(workDir, 'large-500.ts');
    const lines = Array.from({ length: 500 }, (_, i) => {
      const idx = String(i + 1).padStart(4, '0');
      return `export const metricEntry_${idx} = computeBucket(${i + 1}, "bucket_${idx}");`;
    });

    // Replace lines 398-401 (0-indexed 397..400) with a realistic 4-line target block.
    const targetBlock = [
      'export function calculateWeightedTotal(records: number[]) {',
      '  const adjustedScaleFactor = resolveScaleFactor(records);',
      '  const baselineOffsetValue = computeBaseline(records);',
      '  return adjustedScaleFactor * 100 + baselineOffsetValue;',
    ];
    lines.splice(397, 4, ...targetBlock);
    const original = lines.join('\n') + '\n';

    // Single small typo drift (~0.95+ similarity across the 4-line block).
    const fuzzyOld = [
      'export function calculateWeightedTotal(records: number[]) {',
      '  const adjustedScaleFactor = resolveScaleFactor(records);',
      '  const baselineOffsetValu = computeBaseline(records);',
      '  return adjustedScaleFactor * 100 + baselineOffsetValue;',
    ].join('\n');

    const replacement = [
      'export function calculateWeightedTotal(records: number[]) {',
      '  const adjustedScaleFactor = resolveScaleFactor(records);',
      '  const baselineOffsetValue = computeBaseline(records);',
      '  return adjustedScaleFactor * 105 + baselineOffsetValue;',
    ].join('\n');

    // Warm up once.
    writeFileSync(file, original);
    const warmup = await executeBuiltinTool('edit', { path: file, old: fuzzyOld, new: replacement });
    expect(warmup.isError).toBeFalsy();
    expect(warmup.content[0].text).toContain('matched via fuzzy');

    const durations: number[] = [];
    for (let i = 0; i < 5; i++) {
      writeFileSync(file, original);
      const start = performance.now();
      const res = await executeBuiltinTool('edit', { path: file, old: fuzzyOld, new: replacement });
      const elapsed = performance.now() - start;
      durations.push(elapsed);

      expect(res.isError).toBeFalsy();
      expect(res.content[0].text).toContain('matched via fuzzy');
      expect(readFileSync(file, 'utf8')).toContain('adjustedScaleFactor * 105');
    }

    const p50 = median(durations);
    expect(p50).toBeLessThan(35);
  });

  it('still rejects ambiguous ties (EDIT_AMBIGUOUS_TARGET) and 2-line short blocks (EDIT_TARGET_NOT_FOUND)', async () => {
    const tieFile = join(workDir, 'fuzzy-tie.ts');
    writeFileSync(
      tieFile,
      [
        'function processOrderAlpha(orderId: string) {',
        '  const normalized = orderId.trim();',
        '  return saveOrderRecord(normalized, "v1");',
        '}',
        '',
        'function processOrderBeta(orderId: string) {',
        '  const normalized = orderId.trim();',
        '  return saveOrderRecord(normalized, "v2");',
        '}',
      ].join('\n') + '\n',
    );
    const tieRes = await executeBuiltinTool('edit', {
      path: tieFile,
      old: [
        'function processOrderGamma(orderId: string) {',
        '  const normalized = orderId.trim();',
        '  return saveOrderRecord(normalized, "v3");',
        '}',
      ].join('\n'),
      new: 'function removed() {}',
    });
    expect(tieRes.isError).toBe(true);
    expect(tieRes.structuredContent).toEqual({ code: 'EDIT_AMBIGUOUS_TARGET' });

    const shortFile = join(workDir, 'fuzzy-short.ts');
    writeFileSync(
      shortFile,
      [
        'export const configurationRetryLimit = 3;',
        'export const configurationTimeoutMs = 5000;',
        'export const unrelatedFooterLine = true;',
      ].join('\n') + '\n',
    );
    const shortRes = await executeBuiltinTool('edit', {
      path: shortFile,
      old: 'export const configurationRetryLimit = 3;\nexport const configurationTimeoutMs = 5001;',
      new: 'export const configurationRetryLimit = 10;',
    });
    expect(shortRes.isError).toBe(true);
    expect(shortRes.structuredContent).toEqual({ code: 'EDIT_TARGET_NOT_FOUND' });
  });
});

describe('2. Pure-Node search optimization parity (builtin-tools.mjs)', () => {
  let workDir: string;

  beforeEach(() => {
    workDir = makeTempDir('dw-pass2-search-');
  });

  afterEach(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  it('skips binary files > 8 KiB with a NUL byte inside the first 8 KiB on both rg and node', async () => {
    const binPath = join(workDir, 'blob.dat');
    const prefix = Buffer.alloc(1024, 0x61); // 'a'
    const nul = Buffer.from([0x00]);
    const body = Buffer.from('BINARY_NEEDLE_PASS2\n'.repeat(500), 'utf8'); // > 8 KiB total
    const payload = Buffer.concat([prefix, nul, body]);
    expect(payload.length).toBeGreaterThan(8192);
    writeFileSync(binPath, payload);

    const rgRes = await executeBuiltinTool(
      'search',
      { path: workDir, query: 'BINARY_NEEDLE_PASS2' },
      { searchBackend: 'rg' },
    );
    const nodeRes = await executeBuiltinTool(
      'search',
      { path: workDir, query: 'BINARY_NEEDLE_PASS2' },
      { searchBackend: 'node' },
    );

    expect(rgRes.isError).toBeFalsy();
    expect(nodeRes.isError).toBeFalsy();
    expect(rgRes.content[0].text).toContain('0 matches');
    expect(nodeRes.content[0].text).toContain('0 matches');
  });

  it('returns 0 matches cleanly for non-matching files on both rg and node', async () => {
    writeFileSync(join(workDir, 'a.ts'), 'export const alpha = 1;\n');
    writeFileSync(join(workDir, 'b.ts'), 'export const beta = 2;\n');

    const rgRes = await executeBuiltinTool(
      'search',
      { path: workDir, query: 'DOES_NOT_EXIST_987654' },
      { searchBackend: 'rg' },
    );
    const nodeRes = await executeBuiltinTool(
      'search',
      { path: workDir, query: 'DOES_NOT_EXIST_987654' },
      { searchBackend: 'node' },
    );

    expect(rgRes.isError).toBeFalsy();
    expect(nodeRes.isError).toBeFalsy();
    expect(rgRes.content[0].text).toContain('0 matches');
    expect(nodeRes.content[0].text).toContain('0 matches');
  });

  it('matches ^ and $ anchored regexes identically on LF and CRLF files across rg and node', async () => {
    writeFileSync(join(workDir, 'lf.ts'), 'const before = 0;\nexport const needle = 1;\nconst after = 2;\n');
    writeFileSync(join(workDir, 'crlf.ts'), 'const before = 0;\r\nexport const needle = 1;\r\nconst after = 2;\r\n');

    const rgRes = await executeBuiltinTool(
      'search',
      { path: workDir, query: '^export const needle = 1;$' },
      { searchBackend: 'rg' },
    );
    const nodeRes = await executeBuiltinTool(
      'search',
      { path: workDir, query: '^export const needle = 1;$' },
      { searchBackend: 'node' },
    );

    expect(rgRes.isError).toBeFalsy();
    expect(nodeRes.isError).toBeFalsy();
    expect(rgRes.content[0].text).toContain('crlf.ts:2:');
    expect(rgRes.content[0].text).toContain('lf.ts:2:');
    expect(nodeRes.content[0].text).toContain('crlf.ts:2:');
    expect(nodeRes.content[0].text).toContain('lf.ts:2:');
    expect(nodeRes.content[0].text).toBe(rgRes.content[0].text);
  });

  it('matches multi-line chunked rg output (250 matches, max_results: 200) cleanly with node', async () => {
    const lines = Array.from(
      { length: 250 },
      (_, i) => `export const matchItem_${String(i + 1).padStart(3, '0')} = "CHUNKED_MATCH_TOKEN_${i + 1}";`,
    );
    writeFileSync(join(workDir, 'many.ts'), lines.join('\n') + '\n');

    const rgRes = await executeBuiltinTool(
      'search',
      { path: workDir, query: 'CHUNKED_MATCH_TOKEN_', max_results: 200 },
      { searchBackend: 'rg' },
    );
    const nodeRes = await executeBuiltinTool(
      'search',
      { path: workDir, query: 'CHUNKED_MATCH_TOKEN_', max_results: 200 },
      { searchBackend: 'node' },
    );

    expect(rgRes.isError).toBeFalsy();
    expect(nodeRes.isError).toBeFalsy();
    expect(rgRes.content[0].text).toContain('250 matches');
    expect(nodeRes.content[0].text).toBe(rgRes.content[0].text);
  });
});

describe('3. instructionsService.ts schema-only invalidation', () => {
  beforeEach(() => {
    resetInstructionsSyncForTests();
    useToolStore.setState({
      availableTools: [],
      enabledTools: new Set(),
      isLoadingEnablement: false,
      enablementError: null,
    });
    useUIStore.setState({
      preferences: { ...initialUserPreferences, promptMode: 'full' },
    });
    useConnectionStore.setState({
      serverInfo: null,
    });
  });

  it('invalidates signature and regenerates instructions when only input_schema changes', () => {
    const baseTool = {
      name: 'dreamwalk.sh',
      description: 'Run shell command',
      input_schema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to execute' },
        },
      },
    };

    useToolStore.setState({
      availableTools: [baseTool],
      enabledTools: new Set([baseTool.name]),
    });

    ensureInstructionsSync();
    const sigBefore = computeInstructionsInputSignature();
    const textBefore = getCurrentInstructions();
    expect(textBefore).not.toContain('UNIQUE_SCHEMA_PARAM_V2');

    // Update ONLY input_schema; keep name, description, and supportsHashline identical.
    useToolStore.setState({
      availableTools: [
        {
          ...baseTool,
          input_schema: {
            type: 'object',
            properties: {
              command: { type: 'string', description: 'Shell command to execute' },
              cwd: { type: 'string', description: 'UNIQUE_SCHEMA_PARAM_V2' },
            },
          },
        },
      ],
      enabledTools: new Set([baseTool.name]),
    });

    const sigAfter = computeInstructionsInputSignature();
    const textAfter = getCurrentInstructions();

    expect(sigAfter).not.toBe(sigBefore);
    expect(textAfter).toContain('UNIQUE_SCHEMA_PARAM_V2');
  });
});

describe('4. components.ts drift extraction without cloneNode', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  function buildAssistantTurn(opts: { prose: string; blockInnerText: string; callId: string }) {
    const turn = document.createElement('model-response');
    const proseEl = document.createElement('p');
    proseEl.textContent = opts.prose;
    turn.appendChild(proseEl);

    const functionBlock = document.createElement('div');
    functionBlock.className = 'function-block';
    const decoy = document.createElement('pre');
    decoy.textContent = opts.blockInnerText;
    functionBlock.appendChild(decoy);

    const resultsPanel = document.createElement('div');
    resultsPanel.className = 'function-results-panel';
    resultsPanel.setAttribute('data-call-id', opts.callId);
    resultsPanel.setAttribute('data-function-name', 'read');
    const loadingIndicator = document.createElement('div');
    loadingIndicator.className = 'loading-indicator';
    resultsPanel.appendChild(loadingIndicator);

    functionBlock.appendChild(resultsPanel);
    turn.appendChild(functionBlock);
    document.body.appendChild(turn);
    return { resultsPanel, loadingIndicator };
  }

  it('extracts drift diagnosis from assistant prose, ignores .function-block, and never calls cloneNode', () => {
    const events: Array<{ diagnosis?: string }> = [];
    const onComplete = (event: Event) => {
      events.push((event as CustomEvent<{ diagnosis?: string }>).detail);
    };
    document.addEventListener('mcp:tool-execution-complete', onComplete);
    const cloneNodeSpy = vi.spyOn(Element.prototype, 'cloneNode');

    try {
      const turn1 = buildAssistantTurn({
        prose: '<mcp_call id="1" tool="read"></mcp_call>',
        blockInnerText: '<mcp_call id="decoy" tool="write"></mcp_call>',
        callId: 'c-1',
      });
      displayResult(
        turn1.resultsPanel,
        turn1.loadingIndicator,
        true,
        { content: [{ type: 'text', text: 'ok' }] },
        5,
        true,
      );

      expect(events).toHaveLength(1);
      expect(events[0].diagnosis).toBeTruthy();
      expect(events[0].diagnosis).toContain('jsonl');
      expect(events[0].diagnosis).toContain('not read here');

      // Second turn: <mcp_call> ONLY inside .function-block -> diagnosis must be undefined.
      const turn2 = buildAssistantTurn({
        prose: 'Normal assistant message without call markup.',
        blockInnerText: '<mcp_call id="only-inside" tool="read"></mcp_call>',
        callId: 'c-2',
      });
      displayResult(
        turn2.resultsPanel,
        turn2.loadingIndicator,
        true,
        { content: [{ type: 'text', text: 'ok' }] },
        5,
        true,
      );

      expect(events).toHaveLength(2);
      expect(events[1].diagnosis).toBeUndefined();

      expect(cloneNodeSpy).toHaveBeenCalledTimes(0);
    } finally {
      document.removeEventListener('mcp:tool-execution-complete', onComplete);
    }
  });
});

describe('5. streamObserver.ts watchdog parity', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    abruptlyEndedStreams.clear();
    completedStreams.clear();
    streamingLastUpdated.clear();
    clearAllStreamTimers();
    streamingObservers.forEach(observer => observer.disconnect());
    streamingObservers.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    clearAllStreamTimers();
    streamingObservers.forEach(observer => observer.disconnect());
    streamingObservers.clear();
    document.body.innerHTML = '';
  });

  function setupBlock(blockId: string, text: string) {
    const pre = document.createElement('pre');
    pre.textContent = text;
    document.body.appendChild(pre);

    const card = document.createElement('div');
    card.className = 'function-block function-loading';
    card.setAttribute('data-block-id', blockId);
    document.body.appendChild(card);
    return { pre, card };
  }

  it('dispatches stream-abruptly-ended after 8 unchanged 1s ticks on unclosed parameter and incomplete @@DW_CALL', () => {
    vi.useFakeTimers();
    const dispatched: string[] = [];
    const onAbrupt = (event: Event) => {
      dispatched.push((event as CustomEvent<{ blockId: string }>).detail.blockId);
    };
    document.addEventListener('stream-abruptly-ended', onAbrupt);

    try {
      const xml = setupBlock('blk-xml-open', '<invoke name="read"><parameter name="x">val');
      const v2 = setupBlock('blk-dw-open', '@@DW_CALL ABCD12 1\n{"name":"read","args":{"path":"x"');
      monitorNode(xml.pre, 'blk-xml-open');
      monitorNode(v2.pre, 'blk-dw-open');

      vi.advanceTimersByTime(7_000);
      expect(dispatched).toEqual([]);

      vi.advanceTimersByTime(1_000);
      expect(dispatched).toContain('blk-xml-open');
      expect(dispatched).toContain('blk-dw-open');
      expect(abruptlyEndedStreams.has('blk-xml-open')).toBe(true);
      expect(abruptlyEndedStreams.has('blk-dw-open')).toBe(true);
    } finally {
      document.removeEventListener('stream-abruptly-ended', onAbrupt);
    }
  });

  it('does NOT fire on closed <parameter name="x">val</parameter> and clears cleanly on recordCompletedStream', () => {
    vi.useFakeTimers();
    const dispatched: string[] = [];
    const onAbrupt = (event: Event) => {
      dispatched.push((event as CustomEvent<{ blockId: string }>).detail.blockId);
    };
    document.addEventListener('stream-abruptly-ended', onAbrupt);

    try {
      const closed = setupBlock('blk-closed', '<parameter name="x">val</parameter>');
      const completed = setupBlock('blk-done', '<parameter name="x">incomplete');

      monitorNode(closed.pre, 'blk-closed');
      monitorNode(completed.pre, 'blk-done');

      vi.advanceTimersByTime(4_000);
      recordCompletedStream('blk-done');
      expect(streamingTimers.has('blk-done')).toBe(false);
      expect(completedStreams.has('blk-done')).toBe(true);

      vi.advanceTimersByTime(10_000);
      expect(dispatched).toEqual([]);
      expect(abruptlyEndedStreams.has('blk-closed')).toBe(false);
      expect(abruptlyEndedStreams.has('blk-done')).toBe(false);
    } finally {
      document.removeEventListener('stream-abruptly-ended', onAbrupt);
    }
  });
});

describe('6. sse-transport.ts cursor-based framing', () => {
  it('delivers packed \\n\\n / \\r\\n\\r\\n frames and frames split mid-\\r\\n\\r\\n in order', async () => {
    let sseRes: http.ServerResponse | null = null;
    let receivedPosts = 0;
    let resolveAllPosted!: () => void;
    const allPosted = new Promise<void>(r => {
      resolveAllPosted = r;
    });

    const server = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/sse') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        sseRes = res;
        res.write('event: endpoint\ndata: /message\r\n\r\n');
        return;
      }
      if (req.method === 'POST' && req.url === '/message') {
        req.resume();
        req.on('end', () => {
          res.writeHead(202, { 'Content-Type': 'text/plain' });
          res.end('Accepted');
          receivedPosts += 1;
          if (receivedPosts === 4) resolveAllPosted();
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    // Strip jsdom's AbortSignal so Node's undici fetch accepts the request inside this jsdom file.
    const origFetch = globalThis.fetch;
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
      if (init && 'signal' in init) {
        const { signal: _signal, ...rest } = init;
        return origFetch(input, rest);
      }
      return origFetch(input, init);
    });
    const transport = new SseTransport(`http://127.0.0.1:${port}/sse`, {
      connectTimeoutMs: 5_000,
      requestTimeoutMs: 5_000,
    });

    try {
      await transport.connect();
      const order: number[] = [];

      const calls = [1, 2, 3, 4].map(id =>
        transport.exchange({ jsonrpc: '2.0', id, method: 'ping', params: { seq: id } }, LEGACY).then(res => {
          order.push(id);
          return res;
        }),
      );

      await allPosted;
      expect(sseRes).not.toBeNull();

      // (a) Multiple \n\n and \r\n\r\n events packed into a single res.write(...)
      sseRes!.write(
        `event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"seq":1}}\n\n` +
          `event: message\r\ndata: {"jsonrpc":"2.0","id":2,"result":{"seq":2}}\r\n\r\n` +
          // (b) Start event 3 and split right in the middle of \r\n\r\n
          `event: message\r\ndata: {"jsonrpc":"2.0","id":3,"result":{"seq":3}}\r\n\r`,
      );

      await new Promise(r => setTimeout(r, 15));

      sseRes!.write(`\nevent: message\r\ndata: {"jsonrpc":"2.0","id":4,"result":{"seq":4}}\r\n\r\n`);

      const results = await Promise.all(calls);
      expect(order).toEqual([1, 2, 3, 4]);
      expect(results).toEqual([
        { jsonrpc: '2.0', id: 1, result: { seq: 1 } },
        { jsonrpc: '2.0', id: 2, result: { seq: 2 } },
        { jsonrpc: '2.0', id: 3, result: { seq: 3 } },
        { jsonrpc: '2.0', id: 4, result: { seq: 4 } },
      ]);
    } finally {
      await transport.close();
      (sseRes as http.ServerResponse | null)?.end();
      vi.unstubAllGlobals();
      await new Promise<void>(r => server.close(() => r()));
    }
  });
});

describe('7. mcpPopoverStyles.ts explicit transitions', () => {
  it('contains no `transition: all` declarations', () => {
    const css = readFileSync(
      resolve(process.cwd(), 'pages/content/src/components/mcpPopover/mcpPopoverStyles.ts'),
      'utf8',
    );
    expect(/transition:\s*all\b/.test(css)).toBe(false);
  });
});
