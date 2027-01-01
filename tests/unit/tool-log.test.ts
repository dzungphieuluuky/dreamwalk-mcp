import * as fc from 'fast-check';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createCallLogger,
  parseObservation,
  redactString,
  redactValue,
  summarizeToolCall,
} from '../../scripts/proxy/tool-log.mjs';
import { DreamwalkServerManager } from '../../scripts/proxy/server-manager.mjs';
import { createTerminal } from '../../scripts/terminal.mjs';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('tool-log', () => {
  it('summarizes shell, file, search, and generic tool calls cleanly', () => {
    expect(summarizeToolCall('dreamwalk.sh', { command: 'rm -rf /tmp/foo' })).toBe('rm');
    expect(summarizeToolCall('dreamwalk.sh', { command: 'FOO=1 ls -la' })).toBe('ls');
    expect(summarizeToolCall('bash', { command: 'python3 -m pytest tests/' })).toBe('python3');
    expect(summarizeToolCall('dreamwalk.sh', { command: 'rtk git status --short' })).toBe('rtk git');
    expect(summarizeToolCall('dreamwalk.read', { path: '/a/b/diagnostics.ts' })).toBe('diagnostics.ts');
    expect(summarizeToolCall('dreamwalk.search', { query: 'hello\n\x1b[31mworld\x1b[0m' })).toBe('"hello world"');
    expect(summarizeToolCall('sample.echo', { message: 'ping' })).toBe('ping');
    expect(summarizeToolCall('sample.echo', {})).toBe('');
  });

  it('redacts obvious tokens, keys, and passwords', () => {
    expect(redactString('Authorization: Bearer abcdef123456')).toBe('Authorization: Bearer [REDACTED]');
    expect(redactString('node app.js --token supersecret')).toBe('node app.js --token [REDACTED]');
    expect(redactString('API_KEY=xyz987 ls')).toBe('API_KEY=[REDACTED] ls');
    expect(redactValue({ command: 'ls', token: 'topsecret' })).toEqual({ command: 'ls', token: '[REDACTED]' });
  });

  it('keeps sensitive arguments out of previews and nested records', async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom('token', 'password', 'apiKey', 'Authorization'),
        fc.integer({ min: 0, max: 12 }),
        (key, depth) => {
          const secret = 'private-fixture-value';
          expect(summarizeToolCall('lab.login', { [key]: secret })).not.toContain(secret);
          let args: unknown = { [key]: [secret] };
          for (let i = 0; i < depth; i++) args = { wrapper: args };
          expect(JSON.stringify(redactValue(args))).not.toContain(secret);
        },
      ),
    );
  });

  it('does not copy sensitive arguments into the terminal or JSONL previews', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dw-preview-'));
    tempDirs.push(dir);
    const log = createCallLogger(dir);
    const terminal = createTerminal({ callLog: log } as any);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const call = { method: 'tools/call', name: 'lab.login', meta: {}, args: { password: 'private-fixture-value' } };
      terminal.rpcStart(call);
      terminal.rpcEnd({ ...call, id: 1, response: { result: { content: [] } }, durationMs: 2 });
      expect(JSON.stringify(stderr.mock.calls)).not.toContain('private-fixture-value');
      const record = readFileSync(log.filePath, 'utf8');
      expect(record).not.toContain('private-fixture-value');
      expect(JSON.parse(record).action.arguments.password).toBe('[REDACTED]');
    } finally {
      stderr.mockRestore();
    }
  });

  it('redacts broader secret formats, quoted secrets, URL userinfo, file basename, cwd, and preview', () => {
    expect(redactString('Authorization: Basic dXNlcjpwYXNz')).toBe('Authorization: Basic [REDACTED]');
    expect(redactString('ghp_1234567890abcdefghijklmnop')).toBe('[REDACTED]');
    expect(redactString('xoxb-1234567890-abcdef')).toBe('[REDACTED]');
    expect(redactString('AIzaSyD1234567890abcdefghijk')).toBe('[REDACTED]');
    expect(redactString('https://alice:hunter2@example.com/repo')).toBe('https://alice:[REDACTED]@example.com/repo');
    expect(redactString('node app.js --token "my secret value"')).toBe('node app.js --token [REDACTED]');
    expect(redactString("PASSWORD='s e c r e t' ./run")).toBe('PASSWORD=[REDACTED] ./run');
    expect(summarizeToolCall('dreamwalk.read', { path: '/tmp/ghp_1234567890abcdefghijklmnop.txt' })).not.toContain(
      'ghp_1234567890',
    );

    const dir = mkdtempSync(join(tmpdir(), 'dw-call-log-redact-'));
    tempDirs.push(dir);
    const callLog = createCallLogger(dir, { os: 'linux', cwd: '/repo' });
    callLog.write({
      name: 'dreamwalk.sh',
      args: { command: 'echo ok', cwd: '/tmp/dir\n--token secret123' },
      meta: {},
      response: { result: { content: [{ text: 'ok' }] } },
      durationMs: 1,
      preview: 'curl\thttps://bob:pass123@example.com',
    });
    const logged = JSON.parse(readFileSync(callLog.filePath, 'utf8').trim());
    expect(logged.env.cwd).toBe('/tmp/dir --token [REDACTED]');
    expect(logged.preview).toBe('curl https://bob:[REDACTED]@example.com');
  });

  it('handles a full output page without scanning the whole suffix for each possible URL start', () => {
    const text = 'A'.repeat(65536) + ' https://user:secret@example.org';
    const start = performance.now();
    expect(redactString(text)).toContain('user:[REDACTED]@');
    expect(performance.now() - start).toBeLessThan(500);
  });

  it('parses exit codes, truncates observations, and marks errors', () => {
    const ok = parseObservation({ result: { content: [{ text: '[exit 0 · 12ms]\nhello world' }] } }, 20);
    expect(ok.ok).toBe(true);
    expect(ok.is_error).toBe(false);
    expect(ok.exit_code).toBe(0);
    expect(ok.error_code).toBeNull();
    expect(ok.truncated).toBe(true);
    expect(ok.output.length).toBe(20);
    expect(ok.output_chars).toBe('[exit 0 · 12ms]\nhello world'.length);

    const fail = parseObservation({ error: { code: -32602, message: 'Bad params --token secret123' } });
    expect(fail.ok).toBe(false);
    expect(fail.error_code).toBe('-32602');
    expect(fail.output).toBe('Bad params --token [REDACTED]');
  });

  it('omits background commands, output and job ids from logs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dw-job-log-'));
    tempDirs.push(dir);
    const log = createCallLogger(dir);
    for (const name of ['dreamwalk.sh', 'dreamwalk.job']) {
      log.write({
        name,
        args: name.endsWith('sh')
          ? { background: true, command: 'privatecmd' }
          : { action: 'read', job_id: 'job_private' },
        meta: {},
        preview: 'privatecmd',
        response: { result: { content: [{ text: 'job_private sensitive result' }] } },
      });
    }
    expect(readFileSync(log.filePath, 'utf8')).not.toMatch(/privatecmd|job_private|sensitive result/);
  });

  it('writes 0600 RL/SFT JSONL session files into a directory and increments step_id', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dw-call-log-'));
    tempDirs.push(dir);
    const callLog = createCallLogger(dir, { maxOutputChars: 64, os: 'linux', cwd: '/repo' });
    callLog.write({
      name: 'dreamwalk.sh',
      args: { command: 'python3 -m pytest', token: 'SHOULD_HIDE' },
      meta: { 'dreamwalk/site': 'gemini.google.com', 'dreamwalk/adapter': 'Gemini', 'dreamwalk/turn': 't_abc' },
      response: { result: { content: [{ text: '[exit 0 · 50ms]\n12 passed' }] } },
      durationMs: 52.4,
      preview: undefined,
    });
    callLog.write({
      name: 'dreamwalk.sh',
      args: { command: 'ls -la' },
      meta: { 'dreamwalk/site': 'chatgpt.com', 'dreamwalk/adapter': 'ChatGPT' },
      response: { result: { isError: true, content: [{ text: '[exit 2 · 5ms]\nmissing' }] } },
      durationMs: 5.1,
      preview: undefined,
    });

    const mode = statSync(callLog.filePath).mode & 0o777;
    expect(mode).toBe(0o600);

    const lines = readFileSync(callLog.filePath, 'utf8')
      .trim()
      .split('\n')
      .map(l => JSON.parse(l));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      schema: 1,
      episode_id: callLog.episodeId,
      step_id: 1,
      turn_id: 't_abc',
      env: { site: 'gemini.google.com', adapter: 'Gemini', os: 'linux', cwd: '/repo' },
      tool: 'dreamwalk.sh',
      preview: 'python3',
      action: { name: 'dreamwalk.sh', arguments: { command: 'python3 -m pytest', token: '[REDACTED]' } },
      observation: { ok: true, is_error: false, exit_code: 0, error_code: null, truncated: false },
      duration_ms: 52,
      reward: null,
      eval: null,
    });
    expect(lines[1].step_id).toBe(2);
    expect(lines[1].observation.ok).toBe(false);
    expect(lines[1].observation.exit_code).toBe(2);
    expect(lines[1].observation.error_code).toBe('TOOL_ERROR');
  });

  it('passes _meta to logger hooks without forwarding it to upstream servers', async () => {
    const rpcStart = vi.fn();
    const rpcEnd = vi.fn();
    const manager = new DreamwalkServerManager({ logger: { rpcStart, rpcEnd } } as any);
    const send = vi.spyOn(manager, '_send').mockResolvedValue({ content: [{ type: 'text', text: 'ok' }] });
    manager.servers.set('srv', {
      name: 'srv',
      connected: true,
      builtin: false,
      tools: [{ name: 'echo', inputSchema: { type: 'object' } }],
    });

    await manager.handleRequest({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'echo',
        arguments: { message: 'hi' },
        _meta: { 'dreamwalk/site': 'gemini.google.com', 'dreamwalk/adapter': 'Gemini' },
      },
    });

    expect(rpcStart).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'tools/call',
        name: 'echo',
        meta: { 'dreamwalk/site': 'gemini.google.com', 'dreamwalk/adapter': 'Gemini' },
      }),
    );
    expect(rpcEnd).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'tools/call',
        name: 'echo',
        meta: { 'dreamwalk/site': 'gemini.google.com', 'dreamwalk/adapter': 'Gemini' },
      }),
    );
    expect(send).toHaveBeenCalledWith(expect.anything(), 'tools/call', {
      name: 'echo',
      arguments: { message: 'hi' },
    });
  });

  it('prints site and preview in terminal only when callLog is enabled', () => {
    const writes: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(chunk => {
      writes.push(String(chunk));
      return true;
    });
    try {
      const off = createTerminal();
      off.rpcStart({
        method: 'tools/call',
        name: 'dreamwalk.sh',
        args: { command: 'rm -rf tmp' },
        meta: { 'dreamwalk/site': 'gemini.google.com' },
      });
      expect(writes.join('')).not.toContain('gemini.google.com');
      expect(writes.join('')).not.toContain('rm');

      writes.length = 0;
      const writeLog = vi.fn();
      const on = createTerminal({ callLog: { write: writeLog } } as any);
      on.rpcStart({
        method: 'tools/call',
        name: 'dreamwalk.sh',
        args: { command: 'rm -rf tmp' },
        meta: { 'dreamwalk/site': 'gemini.google.com' },
      });
      on.rpcEnd({
        method: 'tools/call',
        id: 1,
        name: 'dreamwalk.sh',
        args: { command: 'rm -rf tmp' },
        meta: { 'dreamwalk/site': 'gemini.google.com' },
        response: { result: { content: [{ text: '[exit 0 · 1ms]' }] } },
        durationMs: 12,
      });
      const output = writes.join('');
      expect(output).toContain('[gemini.google.com]');
      expect(output).toContain('rm');
      expect(writeLog).toHaveBeenCalledOnce();
    } finally {
      spy.mockRestore();
    }
  });
});
