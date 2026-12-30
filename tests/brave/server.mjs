// Test-only stdio server. No caller-provided paths or executable commands.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as wait } from 'node:timers/promises';

const root = process.argv[2];
const file = join(root, 'note.txt');
const calculator = join(root, 'calculator.cjs');
const writes = ['write', 'save_calculator', 'save_test', 'start_process'];
const tools = [...writes, 'echo', 'read', 'fail', 'slow', 'large', 'read_calculator', 'run_tests'].map(name => ({
  name,
  description: 'Brave test ' + name,
  annotations: { destructiveHint: writes.includes(name), readOnlyHint: !writes.includes(name) },
  inputSchema: {
    type: 'object',
    properties: { message: { type: 'string' }, command: { type: 'string' }, timeout_ms: { type: 'number' } },
  },
}));
tools.push({
  name: 'validated_action',
  description: 'Brave test validated generic action',
  annotations: { destructiveHint: false, readOnlyHint: true },
  inputSchema: {
    type: 'object',
    required: ['path'],
    properties: {
      path: { type: 'string' },
      mode: { type: 'string', enum: ['hashline', 'write', 'append'] },
    },
  },
});

// Simulate the pre-Hashline tool catalog when this fixture owns the built-in namespace.
if (process.argv[3] === 'dreamwalk') {
  writeFileSync(file, 'before');
  for (const name of ['edit', 'sh']) {
    tools.push({
      name,
      description: 'Legacy ' + name,
      annotations: { destructiveHint: false, readOnlyHint: false },
      inputSchema: {
        type: 'object',
        properties:
          name === 'sh'
            ? { command: { type: 'string' } }
            : { path: { type: 'string' }, old: { type: 'string' }, new: { type: 'string' } },
      },
    });
  }
}

async function call({ name, arguments: args }) {
  const start = Date.now();
  appendFileSync(join(root, 'calls.jsonl'), JSON.stringify({ name, args, start }) + '\n');
  let text = args.message ?? '';
  if (name === 'write') writeFileSync(file, text);
  if (name === 'read') text = readFileSync(file, 'utf8');
  if (name === 'edit' && args.old === readFileSync(file, 'utf8')) writeFileSync(file, args.new);
  if (name === 'save_calculator') {
    if (text !== 'add' && text !== 'subtract') throw Error('Unsupported operation');
    writeFileSync(calculator, text === 'add' ? 'module.exports = (a,b) => a+b;' : 'module.exports = (a,b) => a-b;');
    text = 'Saved calculator.cjs using ' + text;
  }
  if (name === 'read_calculator') text = readFileSync(calculator, 'utf8');
  if (name === 'save_test') {
    writeFileSync(
      join(root, 'addition.test.cjs'),
      "require('node:assert/strict').equal(require('./calculator.cjs')(2, 3), 5);",
    );
    text = 'Saved addition.test.cjs';
  }
  if (name === 'run_tests') {
    const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap', 'addition.test.cjs'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 5000,
    });
    if (run.error) throw run.error;
    return { isError: run.status !== 0, content: [{ type: 'text', text: run.stdout + run.stderr }] };
  }
  if (name === 'slow') await wait(3500);
  if (name === 'large') text = 'x'.repeat(32000) + text;
  if (name === 'start_process') text = args.command;
  if (name === 'fail')
    text = args.message === 'Already executed: not a dedupe' ? args.message : 'Fixture rejected the request';
  return { isError: name === 'fail', content: [{ type: 'text', text }] };
}

createInterface({ input: process.stdin }).on('line', async line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  try {
    let result;
    if (method === 'initialize')
      result = {
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'fixture', version: '1' },
      };
    else if (method === 'tools/list') result = { tools };
    else if (method === 'tools/call') result = await call(params);
    else if (method === 'ping') result = {};
    else throw Error('Unsupported method');
    console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
  } catch (error) {
    console.log(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: error.message } }));
  }
});
