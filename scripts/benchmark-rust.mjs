// Usage: node scripts/benchmark-rust.mjs [pre-port git revision]
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import assert from 'node:assert/strict';

const revision = process.argv[2] || '4e1d8a5';
const parser = 'pages/content/src/render_prescript/src/parser/jsonFunctionParser.ts';
const xml = 'packages/core-parser/src/xml-stream-parser.ts';
const controller = 'packages/core-automation/src/turn-controller.ts';
const history = 'pages/content/src/render_prescript/src/mcpexecute/storage.ts';
const previous = path => execFileSync('git', ['show', revision + ':' + path], { encoding: 'utf8' });
const current = path => readFileSync(path, 'utf8');
const baseline = previous(controller);
const hash = baseline.slice(baseline.indexOf('function stableHash('), baseline.indexOf('export const resultMarker'));
async function compile(read, before) {
  const source = read(parser)
    .replace(/^import .*$/gm, line => (line.includes('core-rust') ? line : ''))
    .replace("const logger = createLogger('parseJSONLine');", 'const CONFIG={debug:false};');
  const storage = read(history);
  const signature = storage.slice(
    storage.indexOf('export const generateContentSignature'),
    storage.indexOf('/**\n * Format a timestamp'),
  );
  const entry =
    source +
    '\n' +
    signature +
    '\n' +
    (before
      ? previous(xml) + '\nexport ' + hash
      : 'export {parseTurnCalls, stableHash} from "../../../../../../packages/core-rust/src";');
  const result = await build({
    stdin: { contents: entry, resolveDir: parser.slice(0, parser.lastIndexOf('/')), loader: 'ts' },
    bundle: true,
    write: false,
    format: 'esm',
    minify: true,
  });
  return import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'));
}

const old = await compile(previous, true);
const rust = await compile(current, false);
const payload = 'tool response 🦀 \\ " '.repeat(1200);
const call = '<mcp_call id="1" tool="write"><args>' + JSON.stringify({ payload }) + '</args></mcp_call>';
const json = [
  { type: 'function_call_start', name: 'write', call_id: 1 },
  { type: 'parameter', key: 'payload', value: payload },
  { type: 'function_call_end', call_id: 1 },
]
  .map(line => JSON.stringify(line))
  .join('\n');
const render = (api, text) => [
  api.extractCleanContent(text),
  api.splitJSONFunctionSegments(text),
  api.extractJSONFunctionInfo(text),
  api.extractJSONParameters(text),
];
let sink;
for (const [name, value, fn] of [
  ['XML scan', call, (api, s) => api.parseTurnCalls(s)],
  ['JSONL render parsing', json, render],
  ['Call identity (FNV-1a)', payload, (api, s) => api.stableHash(s)],
  ['Card signature', payload, (api, s) => api.generateContentSignature('write', { payload: s })],
]) {
  const inputs = Array.from({ length: 16 }, (_, i) => value.replace('tool response', 'response ' + i));
  for (const text of inputs) assert.deepEqual(fn(rust, text), fn(old, text));
  const samples = [[], []];
  for (let round = 0; round < 12; round++) {
    for (const index of [round % 2, 1 - (round % 2)]) {
      const api = [old, rust][index];
      const start = performance.now();
      for (let i = 0; i < 128; i++) sink = fn(api, inputs[i % inputs.length]);
      if (round > 2) samples[index].push(((performance.now() - start) * 1000) / 128);
    }
  }
  const [a, b] = samples.map(times => times.sort((x, y) => x - y)[4]);
  console.log(name, a.toFixed(1), '->', b.toFixed(1), 'µs/op', (a / b).toFixed(2) + 'x');
}
assert.ok(sink);
