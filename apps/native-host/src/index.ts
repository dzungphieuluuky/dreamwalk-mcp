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
  ...spec.options,
  stdio: ['pipe', 'pipe', 'inherit'],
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
    pending.set(id, {
      resolve: reply => resolve(isRecord(reply) ? { ...reply, id: message.id } : reply),
      reject,
      timer,
    });
    child.stdin.write(JSON.stringify({ ...message, id }) + '\n');
  });
}
let childBuf = Buffer.alloc(0);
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
    if (droppingChildLine) {
      const nl = data.indexOf(0x0a);
      if (nl === -1) return;
      droppingChildLine = false;
      data = data.subarray(nl + 1);
      continue;
    }
    const nl = data.indexOf(0x0a);
    if (nl === -1) {
      if (childBuf.length + data.length > MAX_CHILD_LINE_BYTES) {
        console.error('[native-host] Dropping oversized child output line');
        childBuf = Buffer.alloc(0);
        droppingChildLine = true;
        return;
      }
      childBuf = childBuf.length === 0 ? Buffer.from(data) : Buffer.concat([childBuf, data]);
      return;
    }
    const part = data.subarray(0, nl);
    data = data.subarray(nl + 1);
    if (childBuf.length + part.length > MAX_CHILD_LINE_BYTES) {
      console.error('[native-host] Dropping oversized child output line');
      childBuf = Buffer.alloc(0);
      continue;
    }
    const lineBuf = childBuf.length === 0 ? part : Buffer.concat([childBuf, part]);
    childBuf = Buffer.alloc(0);
    const trimmedLen = lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d ? lineBuf.length - 1 : lineBuf.length;
    handleChildLine(lineBuf.subarray(0, trimmedLen).toString('utf8'));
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

  let buffer: Buffer = Buffer.alloc(0);
  let discardRemaining = 0;
  process.stdin.on('end', () => process.exit(0));
  process.stdin.on('data', (chunk: string | Buffer) => {
    let incoming: Buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    if (discardRemaining > 0) {
      const drop = Math.min(discardRemaining, incoming.length);
      discardRemaining -= drop;
      if (drop === incoming.length) return;
      incoming = incoming.subarray(drop);
    }
    buffer = buffer.length === 0 ? incoming : Buffer.concat([buffer, incoming]);
    while (buffer.length > 0) {
      if (discardRemaining > 0) {
        const drop = Math.min(discardRemaining, buffer.length);
        buffer = buffer.subarray(drop);
        discardRemaining -= drop;
        continue;
      }
      if (buffer.length < 4) return;
      const size = endianness() === 'LE' ? buffer.readUInt32LE() : buffer.readUInt32BE();
      if (size > MAX_NATIVE_MESSAGE_BYTES) {
        console.error('[native-host] Oversize native message header, rejecting and draining payload');
        buffer = buffer.subarray(4);
        discardRemaining = size;
        // Never guess an id from unparsed payload bytes; reply immediately with id: null.
        writeNativeReply({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: `Native message exceeds ${MAX_NATIVE_MESSAGE_BYTES} byte limit` },
        });
        continue;
      }
      if (buffer.length < size + 4) return;
      const raw = buffer.subarray(4, size + 4).toString('utf8');
      buffer = buffer.subarray(size + 4);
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
