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
const pending = new Map<number, (value: unknown) => void>();
let sequence = 0;
function exchange(message: unknown) {
  if (!isRecord(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') throw new Error('Invalid JSON-RPC message');
  if (message.id === undefined) { child.stdin.write(JSON.stringify(message) + '\n'); return Promise.resolve(undefined); }
  const id = ++sequence;
  return new Promise(resolve => {
    pending.set(id, reply => resolve(isRecord(reply) ? { ...reply, id: message.id } : reply));
    child.stdin.write(JSON.stringify({ ...message, id }) + '\n');
  });
}
createInterface({ input: child.stdout }).on('line', line => {
  const reply: unknown = JSON.parse(line);
  if (!isRecord(reply) || typeof reply.id !== 'number') return;
  pending.get(reply.id)?.(reply);
  pending.delete(reply.id);
});
process.on('exit', () => child.kill());
child.once('exit', code => process.exit(code ?? 1));
process.on('SIGTERM', () => process.exit(0));

if (process.argv.includes('--http')) {
  if (typeof config.token !== 'string') throw new Error('Missing paired token');
  authenticatedProxy(config.token, exchange).listen(Number(config.port ?? 3006), '127.0.0.1');
} else {
  let buffer = Buffer.alloc(0);
  process.stdin.on('end', () => process.exit(0));
  process.stdin.on('data', chunk => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4) {
      const size = endianness() === 'LE' ? buffer.readUInt32LE() : buffer.readUInt32BE();
      if (size > 4 * 1024 * 1024) throw new Error('Native message too large');
      if (buffer.length < size + 4) return;
      const message: unknown = JSON.parse(buffer.subarray(4, size + 4).toString('utf8'));
      buffer = buffer.subarray(size + 4);
      void exchange(message).then(reply => {
        if (reply === undefined) return;
        const body = Buffer.from(JSON.stringify(reply));
        if (body.length > 1024 * 1024) throw new Error('Reply exceeds Chrome native message size limit');
        const header = Buffer.alloc(4);
        if (endianness() === 'LE') header.writeUInt32LE(body.length); else header.writeUInt32BE(body.length);
        process.stdout.write(Buffer.concat([header, body]));
      });
    }
  });
}
