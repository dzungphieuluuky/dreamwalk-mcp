import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { endianness } from 'node:os';
import { setImmediate } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import { expect, it, vi } from 'vitest';

const limit = 4 * 1024 * 1024;
const request = (id: string) => JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' });
const reply = (id: number, result: string) => JSON.stringify({ jsonrpc: '2.0', id, result });

function frame(text: string) {
  const body = Buffer.from(text);
  const header = Buffer.alloc(4);
  if (endianness() === 'LE') header.writeUInt32LE(body.length);
  else header.writeUInt32BE(body.length);
  return Buffer.concat([header, body]);
}

// OS pipes can merge writes. Drive the bundled host with exact data event boundaries instead.
async function host() {
  const bundle = await build({
    entryPoints: ['apps/native-host/src/index.ts'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
  });
  const stdin = new EventEmitter();
  const stdout = new EventEmitter();
  const sent: unknown[] = [];
  const received: unknown[] = [];
  const child = Object.assign(new EventEmitter(), {
    stdin: Object.assign(new EventEmitter(), { write: (line: string) => sent.push(JSON.parse(line)) }),
    stdout,
  });
  const requireNode = createRequire(import.meta.url);
  let concatBytes = 0;
  const countedBuffer = new Proxy(Buffer, {
    get(target, key) {
      if (key !== 'concat') return Reflect.get(target, key);
      return (...args: Parameters<typeof Buffer.concat>) => {
        const result = Buffer.concat(...args);
        concatBytes += result.length;
        return result;
      };
    },
  });
  runInNewContext(bundle.outputFiles[0].text, {
    Buffer: countedBuffer,
    setTimeout: vi.fn(),
    clearTimeout: vi.fn(),
    require(name: string) {
      if (name === 'node:fs') return { readFileSync: () => JSON.stringify({ command: 'stub', args: [] }) };
      if (name === 'node:child_process') return { spawn: () => child };
      return requireNode(name);
    },
    process: Object.assign(new EventEmitter(), {
      stdin,
      env: {},
      argv: [],
      platform: process.platform,
      cwd: process.cwd,
      stdout: {
        write(data: Buffer) {
          const text = data.subarray(4).toString();
          expect(data).toEqual(frame(text));
          received.push(JSON.parse(text));
        },
      },
    }),
  });
  return {
    input: (bytes: Buffer) => stdin.emit('data', bytes),
    output: (bytes: Buffer) => stdout.emit('data', bytes),
    sent,
    received,
    concatBytes: () => concatBytes,
  };
}

it('preserves split headers, UTF-8 and CRLF across batched requests and out-of-order child replies', async () => {
  const { input, output, sent, received } = await host();
  const first = frame(request('雪'));
  for (const byte of first.subarray(0, -1)) input(Buffer.of(byte));
  expect(sent).toEqual([]);
  input(Buffer.concat([first.subarray(-1), frame(request('second'))]));
  expect(sent).toEqual([
    { jsonrpc: '2.0', id: 1, method: 'ping' },
    { jsonrpc: '2.0', id: 2, method: 'ping' },
  ]);

  for (const byte of Buffer.from(reply(2, '☃') + '\r')) output(Buffer.of(byte));
  output(Buffer.from('\ninvalid\n' + reply(2, 'duplicate') + '\n' + reply(1, 'ok') + '\n'));
  await setImmediate();
  expect(received).toHaveLength(2);
  expect(received).toContainEqual({ jsonrpc: '2.0', id: 'second', result: '☃' });
  expect(received).toContainEqual({ jsonrpc: '2.0', id: '雪', result: 'ok' });
});

it('accepts exactly 4 MiB and recovers after draining oversized native frames and child lines', async () => {
  const { input, output, sent, received, concatBytes } = await host();
  const oversized = frame(' '.repeat(limit + 1));
  input(oversized.subarray(0, 6));
  expect(received).toMatchObject([{ id: null, error: { code: -32600 } }]);
  input(oversized.subarray(6, -1));
  const valid = frame(request('valid').padEnd(limit));
  input(Buffer.concat([oversized.subarray(-1), frame(''), valid.subarray(0, 9)]));
  for (let i = 9; i < valid.length; i += 65536) input(valid.subarray(i, i + 65536));
  expect(sent).toEqual([{ jsonrpc: '2.0', id: 1, method: 'ping' }]);

  expect.soft(concatBytes(), 'native frame concatenation bytes').toBeLessThanOrEqual(2 * limit);
  const beforeReply = concatBytes();
  const oversizedLine = Buffer.from(reply(1, 'oversized').padEnd(limit));
  for (let i = 0; i < oversizedLine.length; i += 65536) output(oversizedLine.subarray(i, i + 65536));
  expect.soft(concatBytes() - beforeReply, 'child line concatenation bytes').toBeLessThanOrEqual(2 * limit);
  output(Buffer.from(' \n' + reply(1, 'discard').padEnd(limit + 1)));
  output(Buffer.from(reply(1, 'still draining')));
  output(Buffer.from('\n' + reply(1, 'accepted')));
  output(Buffer.from(' '.repeat(limit - reply(1, 'accepted').length) + '\n'));
  await setImmediate();
  expect(received).toMatchObject([
    { id: null, error: { code: -32600 } },
    { id: null, error: { code: -32700 } },
    { id: 'valid', result: 'accepted' },
  ]);
});
