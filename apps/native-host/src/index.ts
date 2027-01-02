#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, endianness } from 'node:os';
import { authenticatedProxy } from './proxy';
import { buildNativeErrorReply, extractRequestId, formatNativeReply } from './framing';
import { isRecord } from '../../../packages/core-protocol/src/schema-sanitizer';
import { resolveSpawnSpec, terminateChildProcess } from '../../../scripts/proxy/spawn-spec.mjs';

const path = process.env.MCP_NATIVE_CONFIG || join(homedir(), '.dreamwalk', 'native.json');
const config: unknown = JSON.parse(readFileSync(path, 'utf8'));
if (
  !isRecord(config) ||
  typeof config.command !== 'string' ||
  !Array.isArray(config.args) ||
  !config.args.every(arg => typeof arg === 'string')
) {
  throw new Error('Native configuration requires a command and an array of string arguments');
}
const spec = resolveSpawnSpec(config.command, config.args);
const child = spawn(spec.command, spec.args, {
  windowsHide: true,
  detached: process.platform !== 'win32',
  ...spec.options,
  stdio: ['pipe', 'pipe', 'inherit'],
});
child.on('error', err => {
  console.error('[native-host] Failed to spawn child:', err.message);
  process.exit(1);
});
child.stdin.on('error', () => {});
const REQUEST_TIMEOUT_MS = 300_000;
const MAX_PENDING_REQUESTS = 256;
const MAX_CHILD_LINE_BYTES = 4 * 1024 * 1024;
const pending = new Map<
  number,
  { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }
>();
let sequence = 0;
async function exchange(message: unknown) {
  if (!isRecord(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string')
    throw Object.assign(new Error('Invalid JSON-RPC message'), { code: -32600 });
  if ((child.exitCode !== null && child.exitCode !== undefined) || child.killed || child.stdin.writable === false) {
    throw Object.assign(new Error('Native child process is not writable'), { code: -32000 });
  }
  if (message.id === undefined) {
    child.stdin.write(JSON.stringify(message) + '\n');
    return undefined;
  }
  if (pending.size >= MAX_PENDING_REQUESTS) {
    throw Object.assign(new Error('Too many pending native requests'), { code: -32002 });
  }
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (pending.delete(id))
        reject(
          Object.assign(new Error(`Native child request timed out after ${REQUEST_TIMEOUT_MS}ms`), { code: -32001 }),
        );
    }, REQUEST_TIMEOUT_MS);
    timer?.unref?.();
    pending.set(id, {
      resolve: reply => resolve(isRecord(reply) ? { ...reply, id: message.id } : reply),
      reject,
      timer,
    });
    child.stdin.write(JSON.stringify({ ...message, id }) + '\n');
  });
}
const emptyLine = Buffer.alloc(0);
let childBuf = emptyLine;
let childBytes = 0;
let droppingChildLine = false;
function handleChildLine(line: string) {
  let reply: unknown;
  try {
    reply = JSON.parse(line);
  } catch {
    console.error('[native-host] Dropping malformed child output line');
    return;
  }
  if (!isRecord(reply) || typeof reply.id !== 'number') return;
  const entry = pending.get(reply.id);
  if (!entry) return;
  clearTimeout(entry.timer);
  entry.resolve(reply);
  pending.delete(reply.id);
}
child.stdout.on('data', (chunk: Buffer) => {
  let data = chunk;
  while (data.length > 0) {
    const nl = data.indexOf(0x0a);
    const length = nl === -1 ? data.length : nl;
    if (!droppingChildLine && childBytes + length > MAX_CHILD_LINE_BYTES) {
      console.error('[native-host] Dropping oversized child output line');
      droppingChildLine = true;
      childBuf = emptyLine;
      childBytes = 0;
    }
    if (!droppingChildLine) {
      let line = data;
      if (nl === -1 || childBytes) {
        // Double capacity so even byte-at-a-time lines take linear work.
        const needed = childBytes + length;
        if (needed > childBuf.length) {
          const capacity = Math.max(needed, childBuf.length * 2);
          const next = Buffer.allocUnsafe(Math.min(capacity, MAX_CHILD_LINE_BYTES));
          childBuf.copy(next, 0, 0, childBytes);
          childBuf = next;
        }
        data.copy(childBuf, childBytes, 0, length);
        childBytes += length;
        line = childBuf;
      }
      if (nl === -1) return;
      const end = childBytes || length;
      childBuf = emptyLine;
      handleChildLine(line.toString('utf8', 0, line[end - 1] === 0x0d ? end - 1 : end));
      childBytes = 0;
    }
    if (nl === -1) return;
    droppingChildLine = false;
    data = data.subarray(nl + 1);
  }
});
process.on('exit', () => terminateChildProcess(child));
child.once('exit', code => process.exit(code ?? 1));
process.on('SIGTERM', () => process.exit(0));

if (process.argv.includes('--http')) {
  if (typeof config.token !== 'string') throw new Error('Missing paired token');
  const port = config.port === undefined ? 3006 : Number(config.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid native-host port: ${String(config.port)}`);
  }
  const server = authenticatedProxy(config.token, exchange);
  server.on('error', err => {
    console.error('[native-host] HTTP proxy error:', err.message);
    process.exit(1);
  });
  server.listen(port, '127.0.0.1');
} else {
  const MAX_NATIVE_MESSAGE_BYTES = 4 * 1024 * 1024;
  const writeNativeReply = (reply: unknown, messageId?: unknown) => {
    // Never throw here: the host must survive and the caller gets an error reply.
    const body = formatNativeReply(reply, messageId, 1024 * 1024);
    const header = Buffer.alloc(4);
    if (endianness() === 'LE') header.writeUInt32LE(body.length);
    else header.writeUInt32BE(body.length);
    process.stdout.write(Buffer.concat([header, body]));
  };

  const header = Buffer.alloc(4);
  let target: Buffer = header;
  let filled = 0;
  let discardRemaining = 0;
  process.stdin.on('end', () => process.exit(0));
  process.stdin.on('data', (chunk: string | Buffer) => {
    const data = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    let offset = 0;
    while (offset < data.length) {
      if (discardRemaining > 0) {
        const drop = Math.min(discardRemaining, data.length - offset);
        offset += drop;
        discardRemaining -= drop;
        continue;
      }
      const copied = data.copy(target, filled, offset);
      filled += copied;
      offset += copied;
      if (filled < target.length) return;
      filled = 0;
      let raw: string;
      if (target === header) {
        const size = endianness() === 'LE' ? header.readUInt32LE() : header.readUInt32BE();
        if (size > MAX_NATIVE_MESSAGE_BYTES) {
          console.error('[native-host] Oversize native message header, rejecting and draining payload');
          discardRemaining = size;
          // Never guess an id from unparsed payload bytes; reply immediately with id: null.
          writeNativeReply({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: `Native message exceeds ${MAX_NATIVE_MESSAGE_BYTES} byte limit` },
          });
          continue;
        }
        if (size > data.length - offset) {
          target = Buffer.allocUnsafe(size);
          continue;
        }
        raw = data.toString('utf8', offset, offset + size);
        offset += size;
      } else {
        raw = target.toString('utf8');
        target = header;
      }
      let message: unknown;
      try {
        message = JSON.parse(raw);
      } catch {
        console.error('[native-host] Dropping malformed native message');
        writeNativeReply({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Malformed native JSON message' },
        });
        continue;
      }
      void exchange(message)
        .catch(error => buildNativeErrorReply(message, error))
        .then(reply => {
          if (reply === undefined) return;
          writeNativeReply(reply, extractRequestId(message));
        });
    }
  });
}
