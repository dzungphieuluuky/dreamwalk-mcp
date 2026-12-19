#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, endianness } from 'node:os';
import { createInterface } from 'node:readline';
import { authenticatedProxy } from './proxy';
import { isRecord } from '../../../packages/core-protocol/src/schema-sanitizer';

const path = process.env.MCP_NATIVE_CONFIG || join(homedir(), '.config', 'mcp-superassistant', 'native.json');
const config: unknown = JSON.parse(readFileSync(path, 'utf8'));
if (!isRecord(config) || typeof config.command !== 'string' || !Array.isArray(config.args) || !config.args.every(arg => typeof arg === 'string')) {
  throw new Error('Native configuration requires a command and an array of string arguments');
}
const child = spawn(config.command, config.args, { shell: false, stdio: ['pipe', 'pipe', 'inherit'] });
const REQUEST_TIMEOUT_MS = 300_000;
const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
let sequence = 0;
function exchange(message: unknown) {
  if (!isRecord(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') throw new Error('Invalid JSON-RPC message');
  if (message.id === undefined) { child.stdin.write(JSON.stringify(message) + '\n'); return Promise.resolve(undefined); }
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (pending.delete(id)) reject(new Error(`Native child request timed out after ${REQUEST_TIMEOUT_MS}ms`));
    }, REQUEST_TIMEOUT_MS);
    pending.set(id, {
      resolve: reply => resolve(isRecord(reply) ? { ...reply, id: message.id } : reply),
      reject,
      timer,
    });
    child.stdin.write(JSON.stringify({ ...message, id }) + '\n');
  });
}
createInterface({ input: child.stdout }).on('line', line => {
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
});
process.on('exit', () => child.kill());
child.once('exit', code => process.exit(code ?? 1));
process.on('SIGTERM', () => process.exit(0));

if (process.argv.includes('--http')) {
  if (typeof config.token !== 'string') throw new Error('Missing paired token');
  const port = config.port === undefined ? 3006 : Number(config.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid native-host port: ${String(config.port)}`);
  }
  authenticatedProxy(config.token, exchange).listen(port, '127.0.0.1');
} else {
  const MAX_NATIVE_MESSAGE_BYTES = 4 * 1024 * 1024;
  const writeNativeReply = (reply: unknown, messageId?: unknown) => {
    let body = Buffer.from(JSON.stringify(reply));
    if (body.length > 1024 * 1024) {
      // Never throw here: the host must survive and the caller gets an error reply.
      body = Buffer.from(
        JSON.stringify({
          jsonrpc: '2.0',
          id: messageId,
          error: { code: -32603, message: 'Reply exceeds Chrome native message size limit' },
        }),
      );
    }
    const header = Buffer.alloc(4);
    if (endianness() === 'LE') header.writeUInt32LE(body.length); else header.writeUInt32BE(body.length);
    process.stdout.write(Buffer.concat([header, body]));
  };

  const OVERSIZE_PEEK_BYTES = 4096;
  let buffer = Buffer.alloc(0);
  let discardRemaining = 0;
  let oversizePeek = Buffer.alloc(0);
  let oversizeTail = Buffer.alloc(0);
  let oversizeReplySent = true;
  const extractNumericId = (text: string): number | null => {
    const idMatch = /"id"\s*:\s*(\d+)/.exec(text);
    return idMatch ? Number(idMatch[1]) : null;
  };
  const sendOversizeReply = () => {
    if (oversizeReplySent) return;
    oversizeReplySent = true;
    const id =
      extractNumericId(oversizePeek.toString('utf8')) ??
      extractNumericId(oversizeTail.toString('utf8'));
    oversizePeek = Buffer.alloc(0);
    oversizeTail = Buffer.alloc(0);
    writeNativeReply({
      jsonrpc: '2.0',
      id,
      error: { code: -32600, message: `Native message exceeds ${MAX_NATIVE_MESSAGE_BYTES} byte limit` },
    });
  };
  process.stdin.on('end', () => process.exit(0));
  process.stdin.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length > 0) {
      if (discardRemaining > 0) {
        const drop = Math.min(discardRemaining, buffer.length);
        const slice = buffer.subarray(0, drop);
        if (!oversizeReplySent && oversizePeek.length < OVERSIZE_PEEK_BYTES) {
          const take = Math.min(drop, OVERSIZE_PEEK_BYTES - oversizePeek.length);
          oversizePeek = Buffer.concat([oversizePeek, slice.subarray(0, take)]);
          if (extractNumericId(oversizePeek.toString('utf8')) !== null) {
            sendOversizeReply();
          }
        }
        if (!oversizeReplySent) {
          // Keep rolling tail bytes in case "id" appears at the end of the JSON object.
          const combined = Buffer.concat([oversizeTail, slice]);
          oversizeTail = combined.length > OVERSIZE_PEEK_BYTES
            ? combined.subarray(combined.length - OVERSIZE_PEEK_BYTES)
            : combined;
        }
        buffer = buffer.subarray(drop);
        discardRemaining -= drop;
        if (discardRemaining === 0 && !oversizeReplySent) sendOversizeReply();
        continue;
      }
      if (buffer.length < 4) return;
      const size = endianness() === 'LE' ? buffer.readUInt32LE() : buffer.readUInt32BE();
      if (size > MAX_NATIVE_MESSAGE_BYTES) {
        console.error('[native-host] Oversize native message header, rejecting and draining payload');
        buffer = buffer.subarray(4);
        discardRemaining = size;
        oversizePeek = Buffer.alloc(0);
        oversizeTail = Buffer.alloc(0);
        oversizeReplySent = false;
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
          id: extractNumericId(raw),
          error: { code: -32700, message: 'Malformed native JSON message' },
        });
        continue;
      }
      void exchange(message)
        .catch(error => ({
          jsonrpc: '2.0',
          id: isRecord(message) ? message.id : undefined,
          error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
        }))
        .then(reply => {
          if (reply === undefined) return;
          writeNativeReply(reply, isRecord(message) ? message.id : undefined);
        });
    }
  });
}
