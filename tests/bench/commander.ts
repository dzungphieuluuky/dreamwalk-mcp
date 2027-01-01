// Run after the release WASM build. No accelerator is loaded by the shipped proxy.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DreamwalkServerManager } from '../../scripts/proxy/server-manager.mjs';

const module = new WebAssembly.Module(
  readFileSync('native/commander/target/wasm32-unknown-unknown/release/dreamwalk_commander_wasm.wasm'),
);
assert.deepEqual(WebAssembly.Module.imports(module), []);
const wasm = new WebAssembly.Instance(module).exports as {
  memory: WebAssembly.Memory;
  dw_alloc(n: number): number;
  dw_scan_line_window(ptr: number, n: number, first: number, last: number): number;
  dw_dealloc(ptr: number, n: number): void;
};
const capacity = 10 * 1024 * 1024;
const ptr = wasm.dw_alloc(capacity);
const memory = new Uint8Array(wasm.memory.buffer, ptr, capacity);

function scan(bytes: Buffer, first: number, last: number) {
  memory.set(bytes);
  const result = wasm.dw_scan_line_window(ptr, bytes.length, first, last);
  const [count, from, to, found] = new Uint32Array(wasm.memory.buffer, result, 4);
  assert(from <= to && to <= bytes.length);
  return [count, found ? bytes.toString('utf8', from, to) : ''];
}

// Match the existing runRead line loop, excluding common formatting and file I/O.
function reference(text: string, first: number, last: number) {
  let count = 0,
    from = 0,
    to = 0;
  for (let pos = 0; pos < text.length;) {
    if (++count === first) from = pos;
    const nl = text.charCodeAt(pos) === 10 ? pos : text.indexOf('\n', pos);
    pos = nl < 0 ? text.length : nl + 1;
    if (count <= last) to = pos;
  }
  return [count, count >= first ? text.slice(from, to) : ''];
}

function stats(samples: number[]) {
  samples.sort((a, b) => a - b);
  return [0.5, 0.95].map(p => +samples[Math.ceil(samples.length * p) - 1].toFixed(4));
}

const manager = new DreamwalkServerManager({ builtinTools: true });
try {
  for (const text of ['', '\n', '\n\n', 'a\r\nb\r', '\uFEFF😀\n早\ne\u0301\n', 'x'.repeat(65537)]) {
    for (let start = 1; start <= 5; start++)
      for (let end = start; end <= 6; end++) {
        assert.deepEqual(scan(Buffer.from(text), start, end), reference(text, start, end));
      }
  }
  for (const line of ['x\n', 'export const name = "Dreamwalk";\n', 'x'.repeat(4095) + '\n']) {
    for (const size of [4096, 262144, capacity]) {
      const text = line.repeat(Math.floor(size / line.length));
      const bytes = Buffer.from(text);
      const first = Math.max(1, Math.floor(size / line.length / 2)),
        last = first + 19;
      const timings: number[][] = [[], []];
      const runs = [() => reference(text, first, last), () => scan(bytes, first, last)];
      for (let i = 0; i < 43; i++) {
        for (const index of i % 2 ? [1, 0] : [0, 1]) {
          const start = performance.now();
          const value = runs[index]();
          const elapsed = performance.now() - start;
          assert.deepEqual(value, reference(text, first, last));
          if (i >= 3) timings[index].push(elapsed);
        }
      }
      console.log({
        bytes: bytes.length,
        lineBytes: line.length,
        jsMs: stats(timings[0]),
        wasmWithCopyMs: stats(timings[1]),
      });
    }
  }
  // Optional paths are local benchmark fixtures. Only print counts and timings.
  for (const path of process.argv.slice(2)) {
    const times: number[] = [];
    for (let id = 0; id < 43; id++) {
      const t = performance.now();
      const reply = await manager.handleRequest({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'dreamwalk.read', arguments: { path, start: 100, end: 119 } },
      });
      if (id >= 3) times.push(performance.now() - t);
      assert(reply?.result && !reply.result.isError);
    }
    console.log({ fullReadMs: stats(times) });
  }
} finally {
  wasm.dw_dealloc(ptr, capacity);
  await manager.close();
}
