import { bench, describe } from 'vitest';
import {
  ExecutionLedger,
  canonicalJson,
  computeExecutionKeys,
} from '../../chrome-extension/src/background/executionLedger';
import { evaluateCallGate } from '../../chrome-extension/src/background/callGate';
import { canAutoRunProcess } from '../../chrome-extension/src/background/processCommand';
import { fetchHintMarkdown } from '../../pages/content/src/services/result-artifacts';
import { parseLiteralDirect } from '../../pages/content/src/render_prescript/src/parser/literalCommand';
import { buildStaleSnapshotPreview, applyHashline } from '../../scripts/proxy/hashline.mjs';
import { createMetricsCollector } from '../../scripts/proxy/metrics.mjs';

if (typeof (globalThis as { window?: unknown }).window === 'undefined') {
  (globalThis as { window?: unknown }).window = { location: { href: 'https://chatgpt.com/' } };
}
const { extractJSONFunctionInfo, extractJSONParameters, isJSONFunctionStreaming, literalError } =
  await import('../../pages/content/src/render_prescript/src/parser/jsonFunctionParser');

function makeEnvelope(targetBytes: number): string {
  const line = 'echo "hello world from dreamwalk benchmark line"\n';
  const repeats = Math.max(1, Math.ceil(targetBytes / line.length));
  const body = line.repeat(repeats).trimEnd();
  return `~~~text\n@@DW_CALL BENCH1 {"id":1,"tool":"sh","timeout_ms":10000}\n${body}\n@@DW_END BENCH1 1\n~~~`;
}

function makeFile(lineCount: number): string {
  return Array.from({ length: lineCount }, (_, i) => `export const line_${i + 1} = ${i + 1};`).join('\n') + '\n';
}

const env1k = makeEnvelope(1024);
const env20k = makeEnvelope(20 * 1024);
const env100k = makeEnvelope(100 * 1024);

// Simulate streaming chunk-by-chunk re-parsing (20 chunks across growing buffer).
function simulateChunkedParse(full: string, chunks = 20): number {
  let lastLen = 0;
  for (let i = 1; i <= chunks; i++) {
    const end = Math.floor((full.length * i) / chunks);
    const parsed = parseLiteralDirect(full.slice(0, end));
    lastLen = parsed.items.length;
  }
  return lastLen;
}

const sampleObj = {
  z: [1, 2, { b: 'two', a: 'one' }],
  m: { nested: true, path: 'src/app.ts', count: 42 },
  a: 'start',
};

const ledger = new ExecutionLedger({
  get: async () => ({}),
  set: async () => {},
});
const hex = (n: number) => n.toString(16).padStart(64, '0');
for (let i = 0; i < 500; i++) {
  const rec = ledger.claim({
    scopeHash: hex(1),
    fingerprint: hex(100 + i),
    callKey: hex(1000 + i),
    semanticKey: hex(2000 + i),
    mutating: i % 2 === 0,
    mode: 'automatic',
  });
  void rec;
}
const targetCallKey = hex(1450);

const file500 = makeFile(500);
const file5000 = makeFile(5000);

const stalePatch = Array.from({ length: 500 }, (_, i) => `CUT ${i * 10 + 5}.=${i * 10 + 5}`).join('\n');
const targetRecordId = ledger.findLatestByCallKey(targetCallKey)!.recordId;

describe('Dreamwalk Phase 0 baseline hot-path benchmarks', () => {
  bench('parseLiteralDirect 1KB (one-shot)', () => {
    parseLiteralDirect(env1k);
  });

  bench('parseLiteralDirect 1KB (20 streamed chunks)', () => {
    simulateChunkedParse(env1k, 20);
  });

  bench('parseLiteralDirect 20KB (20 streamed chunks)', () => {
    simulateChunkedParse(env20k, 20);
  });

  bench('parseLiteralDirect 100KB (20 streamed chunks)', () => {
    simulateChunkedParse(env100k, 20);
  });

  bench('canonicalJson (nested object)', () => {
    canonicalJson(sampleObj);
  });

  bench('computeExecutionKeys', async () => {
    await computeExecutionKeys({
      scopeUrl: 'https://chatgpt.com/c/bench',
      callId: '42',
      toolName: 'demo.edit',
      args: sampleObj,
      providerKey: 'demo',
    });
  });

  bench('ExecutionLedger findLatestByCallKey (500 records)', () => {
    ledger.findLatestByCallKey(targetCallKey);
  });

  bench('evaluateCallGate + canAutoRunProcess (safe pipeline)', () => {
    evaluateCallGate({
      toolName: 'dreamwalk.sh',
      args: { command: 'git status --short && rg foo src' },
      automated: true,
      commandGuardrail: true,
      bridgeMode: 'streamable-http',
      storedEnablement: ['dreamwalk.sh'],
    });
  });

  bench('canAutoRunProcess (rejected pipeline)', () => {
    canAutoRunProcess({ command: 'cd /tmp/evil && git status && $(id)' }, true);
  });

  bench('applyHashline (500-line file, 2 edits)', () => {
    applyHashline(file500, 'PUT 10.=10:\n+export const line_10 = 999;\nPUT 490.=490:\n+export const line_490 = 999;', [
      [1, 500],
    ]);
  });

  bench('applyHashline (5000-line file, 2 edits)', () => {
    applyHashline(
      file5000,
      'PUT 10.=10:\n+export const line_10 = 999;\nPUT 4990.=4990:\n+export const line_4990 = 999;',
      [[1, 5000]],
    );
  });
});

const targetSemanticKey = hex(2450);
const pruneSeed = Array.from({ length: 520 }, (_, i) => ({
  scopeHash: hex(1),
  fingerprint: hex(3000 + i),
  callKey: hex(4000 + i),
  semanticKey: hex(5000 + i),
  mutating: i % 2 === 0,
  mode: 'automatic' as const,
}));
const metricsCollector = createMetricsCollector({ tickMs: 0 });
for (let i = 0; i < 1000; i++) {
  metricsCollector.onRpcEnd({
    method: 'tools/call',
    name: 'dreamwalk.read',
    args: { path: 'src/app.ts' },
    response: { jsonrpc: '2.0', id: i, result: { content: [{ type: 'text', text: 'ok' }] } },
    durationMs: 1.5,
  });
}

describe('Phase 4 additional hot-path benchmarks', () => {
  bench('jsonFunctionParser multi-getter cycle (1KB, 4 calls)', () => {
    extractJSONFunctionInfo(env1k);
    extractJSONParameters(env1k);
    isJSONFunctionStreaming(env1k);
    literalError(env1k);
  });

  bench('ExecutionLedger findRecentBySemanticKey (500 records)', () => {
    ledger.findRecentBySemanticKey(targetSemanticKey);
  });

  bench('fetchHintMarkdown (5000 lines)', () => {
    fetchHintMarkdown('1', 'large.txt', file5000);
  });

  bench('buildStaleSnapshotPreview (500 disjoint ranges)', () => {
    buildStaleSnapshotPreview(file5000, stalePatch);
  });

  bench('ExecutionLedger warm status persist (500 records)', async () => {
    await ledger.markDispatched(targetRecordId);
  });

  bench('ExecutionLedger claim + prune (520 records)', async () => {
    const tmp = new ExecutionLedger({ get: async () => ({}), set: async () => {} });
    await tmp.ready;
    for (let i = 0; i < pruneSeed.length; i++) tmp.claim(pruneSeed[i]!);
    await tmp.markDispatched(tmp.findLatestByCallKey(hex(4000))!.recordId);
  });

  bench('metrics.onRpcEnd (warm 1000-sample ring)', () => {
    metricsCollector.onRpcEnd({
      method: 'tools/call',
      name: 'dreamwalk.read',
      args: { path: 'src/app.ts' },
      response: { jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'ok' }] } },
      durationMs: 1.5,
    });
  });
});
