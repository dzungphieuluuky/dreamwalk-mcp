import { renderJobOutput, renderShOutput } from '../../packages/core-protocol/src/schemas/builtin-tools';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { JobRegistry } from '../../packages/core-protocol/src/job-registry';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BUILTIN_TOOLS } from '../../scripts/proxy/builtin-tools.mjs';
import { DreamwalkServerManager } from '../../scripts/proxy/server-manager.mjs';
import { evaluateCallGate } from '../../chrome-extension/src/background/callGate';
import { callEffect, canAutoRunProcess } from '../../chrome-extension/src/background/processCommand';
import { parseLiteralDirect } from '../../pages/content/src/render_prescript/src/parser/literalCommand';
import { toolCapability } from '../../packages/core-protocol/src/tool-identity';

let workDir: string;
const managers: DreamwalkServerManager[] = [];

function makeManager() {
  const mgr = new DreamwalkServerManager({ builtinTools: true });
  managers.push(mgr);
  return mgr;
}

const TRUSTED_A = {
  transport: { clientId: 'client-session-A' },
  meta: { 'dreamwalk/conversationScope': 'conv-scope-A' },
};

const TRUSTED_B = {
  transport: { clientId: 'client-session-B' },
  meta: { 'dreamwalk/conversationScope': 'conv-scope-A' },
};

const TRUSTED_A_CONV2 = {
  transport: { clientId: 'client-session-A' },
  meta: { 'dreamwalk/conversationScope': 'conv-scope-B' },
};

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'dreamwalk-jobs-'));
});

afterEach(async () => {
  while (managers.length > 0) {
    const mgr = managers.pop()!;
    await mgr.close();
  }
  rmSync(workDir, { recursive: true, force: true });
});

describe('Plan 1 Stage 1: schema, literal header, and guardrail/policy parity', () => {
  it('exposes dreamwalk.job and dreamwalk.sh background option in BUILTIN_TOOLS', () => {
    const byName = Object.fromEntries(BUILTIN_TOOLS.map(t => [t.name, t]));
    expect(byName.sh?.inputSchema?.properties?.background).toMatchObject({ type: 'boolean' });
    expect(byName.job).toBeDefined();
    expect(byName.job.inputSchema.required).toEqual(['action', 'job_id']);
    expect(byName.job.inputSchema.additionalProperties).toBe(false);
    expect(byName.job.inputSchema.properties.action.enum).toEqual(['read', 'cancel']);
    expect(byName.job.inputSchema.properties.wait_ms).toMatchObject({ type: 'integer', minimum: 0, maximum: 5000 });
    expect(byName.job.inputSchema.properties.pid).toBeUndefined();
    expect(byName.job.inputSchema.properties.command).toBeUndefined();
  });

  it('parses background flag on dreamwalk.sh literal headers and rejects invalid values', () => {
    const fence = '~'.repeat(3) + 'text';
    const close = '~'.repeat(3);
    const good = parseLiteralDirect(
      `@@DW_CALL ABC123 {"id":1,"tool":"dreamwalk.sh","timeout_ms":30000,"background":true}\necho hi\n@@DW_END ABC123 1`,
    );
    expect(good.error).toBeFalsy();
    expect(good.args?.background).toBe(true);

    const bad = parseLiteralDirect(
      `@@DW_CALL ABC123 {"id":1,"tool":"dreamwalk.sh","timeout_ms":30000,"background":"yes"}\necho hi\n@@DW_END ABC123 1`,
    );
    expect(bad.error).toContain('"background"');
  });

  it('applies identical callGate and command guardrail checks to background dreamwalk.sh', () => {
    const base = {
      toolName: 'dreamwalk.sh',
      storedEnablement: ['dreamwalk.sh'],
      automated: true,
      commandGuardrail: true,
      readOnly: false,
      destructive: true,
      bridgeMode: 'streamable-http' as const,
    };
    expect(canAutoRunProcess({ command: 'rm -rf /tmp/x', background: true } as any, true)).toBe(false);
    expect(evaluateCallGate({ ...base, args: { command: 'rm -rf /tmp/x', background: true } as any }).ok).toBe(false);
    expect(canAutoRunProcess({ command: 'git status', background: true } as any, true)).toBe(true);
    expect(evaluateCallGate({ ...base, args: { command: 'git status', background: true } as any }).ok).toBe(true);
  });

  it('classifies dreamwalk.job read as readonly and cancel as mutating', () => {
    expect(toolCapability('dreamwalk.job')).toBe('job');
    expect(callEffect('dreamwalk.job', { action: 'read', job_id: 'job_abc' } as any, { providerId: 'dreamwalk' })).toBe(
      'readonly',
    );
    expect(
      callEffect('dreamwalk.job', { action: 'cancel', job_id: 'job_abc' } as any, { providerId: 'dreamwalk' }),
    ).toBe('mutating');

    const policyGate = {
      toolName: 'dreamwalk.job',
      providerId: 'dreamwalk',
      storedEnablement: ['dreamwalk.job'],
      automated: true,
      commandGuardrail: true,
      readOnly: false,
      destructive: false,
      bridgeMode: 'loopback' as const,
      bridgePolicies: { loopback: { trusted: true, allowedTools: [] } },
    };
    expect(evaluateCallGate({ ...policyGate, args: { action: 'read', job_id: 'job_abc' } as any }).ok).toBe(true);
    expect(evaluateCallGate({ ...policyGate, args: { action: 'cancel', job_id: 'job_abc' } as any }).ok).toBe(false);
  });
});

describe('Plan 1 Stage 1: lifecycle, streaming, UTF-8 splitting, and cancel', () => {
  it('starts immediately, streams ordered stdout/stderr with split UTF-8, supports non-destructive cursors, and classifies exit', async () => {
    const scriptPath = join(workDir, 'worker.mjs');
    writeFileSync(
      scriptPath,
      `
      const emoji = Buffer.from('🚀你好\\n', 'utf8');
      process.stdout.write(emoji.subarray(0, 2));
      setTimeout(() => {
        process.stdout.write(emoji.subarray(2));
        process.stderr.write('err-line\\n');
      }, 40);
      setTimeout(() => process.exit(2), 90);
      `,
    );

    const mgr = makeManager();
    const startRes = await (mgr as any).handleRequest(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'dreamwalk.sh',
          arguments: { command: `node ${JSON.stringify(scriptPath)}`, background: true },
          _meta: TRUSTED_A.meta,
        },
      },
      TRUSTED_A.transport,
    );

    expect(startRes?.error).toBeUndefined();
    expect(startRes?.result?.isError).toBeFalsy();
    const startData = startRes?.result?.structuredContent as Record<string, any>;
    expect(typeof startData?.job_id).toBe('string');
    expect(startData.job_id.length).toBeGreaterThanOrEqual(16);
    expect(startData.state).toBe('running');
    expect(startData.cursor).toBe(0);
    const startText = String(startRes?.result?.content?.[0]?.text ?? '');
    expect(startText.toLowerCase()).not.toContain('succeeded');

    let cursor = 0;
    const allRecords: Array<{ seq: number; stream: string; text: string }> = [];
    let terminal: Record<string, any> | null = null;
    for (let i = 0; i < 10; i++) {
      const readRes = await (mgr as any).handleRequest(
        {
          jsonrpc: '2.0',
          id: 10 + i,
          method: 'tools/call',
          params: {
            name: 'dreamwalk.job',
            arguments: { action: 'read', job_id: startData.job_id, cursor, wait_ms: 500 },
            _meta: TRUSTED_A.meta,
          },
        },
        TRUSTED_A.transport,
      );
      expect(readRes?.result?.isError).toBeFalsy();
      const sc = readRes?.result?.structuredContent as Record<string, any>;
      if (sc.records.length > 0 && cursor === 0) {
        const repeatRes = await (mgr as any).handleRequest(
          {
            jsonrpc: '2.0',
            id: 99,
            method: 'tools/call',
            params: {
              name: 'dreamwalk.job',
              arguments: { action: 'read', job_id: startData.job_id, cursor: 0, wait_ms: 0 },
              _meta: TRUSTED_A.meta,
            },
          },
          TRUSTED_A.transport,
        );
        const repeatSc = repeatRes?.result?.structuredContent as Record<string, any>;
        expect(repeatSc.records.slice(0, sc.records.length)).toEqual(sc.records);
      }
      for (const r of sc.records) allRecords.push(r);
      cursor = sc.nextCursor;
      if (sc.state !== 'running' && !sc.hasMore) {
        terminal = sc;
        break;
      }
    }

    expect(terminal).not.toBeNull();
    expect(terminal!.state).toBe('exited');
    expect(terminal!.exitCode).toBe(2);
    expect(typeof terminal!.errorClass).toBe('string');

    const stdoutText = allRecords
      .filter(r => r.stream === 'stdout')
      .map(r => r.text)
      .join('');
    const stderrText = allRecords
      .filter(r => r.stream === 'stderr')
      .map(r => r.text)
      .join('');
    expect(stdoutText).toBe('🚀你好\n');
    expect(stderrText).toBe('err-line\n');
  });

  it('cancels a sleeping job and rejects pid/command arguments on cancel', async () => {
    const mgr = makeManager();
    const startRes = await (mgr as any).handleRequest(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'dreamwalk.sh',
          arguments: { command: 'node -e "setTimeout(() => {}, 30000)"', background: true },
          _meta: TRUSTED_A.meta,
        },
      },
      TRUSTED_A.transport,
    );
    const jobId = (startRes?.result?.structuredContent as any)?.job_id;
    expect(typeof jobId).toBe('string');

    const badCancel = await (mgr as any).handleRequest(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'dreamwalk.job',
          arguments: { action: 'cancel', job_id: jobId, pid: 1234 },
          _meta: TRUSTED_A.meta,
        },
      },
      TRUSTED_A.transport,
    );
    expect(badCancel?.error?.code).toBe(-32602);

    const cancelRes = await (mgr as any).handleRequest(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'dreamwalk.job',
          arguments: { action: 'cancel', job_id: jobId },
          _meta: TRUSTED_A.meta,
        },
      },
      TRUSTED_A.transport,
    );
    expect(cancelRes?.result?.isError).toBeFalsy();
    expect((cancelRes?.result?.structuredContent as any)?.state).toBe('canceled');
  });
});

describe('Plan 1 Stage 1: scope binding, fail-closed, idempotency, and limits', () => {
  it('fails closed when trusted client or conversation context is absent, and blocks cross-scope access', async () => {
    const mgr = makeManager();
    const noClient = await (mgr as any).handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'dreamwalk.sh',
        arguments: { command: 'echo hi', background: true },
        _meta: { 'dreamwalk/loopScope': 'spoofed-only' },
      },
    });
    expect(noClient?.result?.isError).toBe(true);

    const startRes = await (mgr as any).handleRequest(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'dreamwalk.sh',
          arguments: { command: 'node -e "setTimeout(() => {}, 10000)"', background: true },
          _meta: TRUSTED_A.meta,
        },
      },
      TRUSTED_A.transport,
    );
    const jobId = (startRes?.result?.structuredContent as any)?.job_id;
    expect(typeof jobId).toBe('string');

    const crossClient = await (mgr as any).handleRequest(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'dreamwalk.job', arguments: { action: 'read', job_id: jobId }, _meta: TRUSTED_B.meta },
      },
      TRUSTED_B.transport,
    );
    expect(crossClient?.result?.isError).toBe(true);

    const crossConv = await (mgr as any).handleRequest(
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'dreamwalk.job', arguments: { action: 'cancel', job_id: jobId }, _meta: TRUSTED_A_CONV2.meta },
      },
      TRUSTED_A_CONV2.transport,
    );
    expect(crossConv?.result?.isError).toBe(true);
  });

  it('deduplicates retried background start by executionKey and rejects changed args with same key', async () => {
    const mgr = makeManager();
    const meta = { ...TRUSTED_A.meta, 'dreamwalk/executionKey': 'exec-key-123' };

    const first = await (mgr as any).handleRequest(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'dreamwalk.sh',
          arguments: { command: 'node -e "setTimeout(() => {}, 5000)"', background: true },
          _meta: meta,
        },
      },
      TRUSTED_A.transport,
    );
    const second = await (mgr as any).handleRequest(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'dreamwalk.sh',
          arguments: { command: 'node -e "setTimeout(() => {}, 5000)"', background: true },
          _meta: meta,
        },
      },
      TRUSTED_A.transport,
    );
    const id1 = (first?.result?.structuredContent as any)?.job_id;
    const id2 = (second?.result?.structuredContent as any)?.job_id;
    expect(id1).toBeDefined();
    expect(id2).toBe(id1);

    const conflict = await (mgr as any).handleRequest(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'dreamwalk.sh', arguments: { command: 'echo different', background: true }, _meta: meta },
      },
      TRUSTED_A.transport,
    );
    expect(conflict?.result?.isError).toBe(true);
  });

  it('rejects 5th concurrent job without evicting live jobs, and drains >1 MiB output safely', async () => {
    const mgr = makeManager();
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const res = await (mgr as any).handleRequest(
        {
          jsonrpc: '2.0',
          id: i + 1,
          method: 'tools/call',
          params: {
            name: 'dreamwalk.sh',
            arguments: { command: 'node -e "setTimeout(() => {}, 10000)"', background: true },
            _meta: TRUSTED_A.meta,
          },
        },
        TRUSTED_A.transport,
      );
      expect(res?.result?.isError).toBeFalsy();
      ids.push((res?.result?.structuredContent as any).job_id);
    }

    const fifth = await (mgr as any).handleRequest(
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'dreamwalk.sh',
          arguments: { command: 'echo five', background: true },
          _meta: TRUSTED_A.meta,
        },
      },
      TRUSTED_A.transport,
    );
    expect(fifth?.result?.isError).toBe(true);

    const checkFirst = await (mgr as any).handleRequest(
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'dreamwalk.job',
          arguments: { action: 'read', job_id: ids[0], wait_ms: 0 },
          _meta: TRUSTED_A.meta,
        },
      },
      TRUSTED_A.transport,
    );
    expect((checkFirst?.result?.structuredContent as any)?.state).toBe('running');

    for (let i = 0; i < ids.length; i++) {
      await (mgr as any).handleRequest(
        {
          jsonrpc: '2.0',
          id: 20 + i,
          method: 'tools/call',
          params: { name: 'dreamwalk.job', arguments: { action: 'cancel', job_id: ids[i] }, _meta: TRUSTED_A.meta },
        },
        TRUSTED_A.transport,
      );
    }

    const floodRes = await (mgr as any).handleRequest(
      {
        jsonrpc: '2.0',
        id: 30,
        method: 'tools/call',
        params: {
          name: 'dreamwalk.sh',
          arguments: {
            command:
              'node -e "const chunk = \'A\'.repeat(128 * 1024); for (let i = 0; i < 12; i++) process.stdout.write(chunk);"',
            background: true,
          },
          _meta: TRUSTED_A.meta,
        },
      },
      TRUSTED_A.transport,
    );
    const floodId = (floodRes?.result?.structuredContent as any)?.job_id;
    let cursor = 0;
    let sawTruncated = false;
    let exited = false;
    for (let i = 0; i < 30; i++) {
      const r = await (mgr as any).handleRequest(
        {
          jsonrpc: '2.0',
          id: 40 + i,
          method: 'tools/call',
          params: {
            name: 'dreamwalk.job',
            arguments: { action: 'read', job_id: floodId, cursor, wait_ms: 500 },
            _meta: TRUSTED_A.meta,
          },
        },
        TRUSTED_A.transport,
      );
      const sc = r?.result?.structuredContent as any;

      const pageBytes = sc.records.reduce((sum: number, rec: any) => sum + Buffer.byteLength(rec.text, 'utf8'), 0);
      expect(pageBytes).toBeLessThanOrEqual(64 * 1024);
      if (sc.truncated) sawTruncated = true;
      cursor = sc.nextCursor;
      if (sc.state === 'exited' && !sc.hasMore) {
        exited = true;
        break;
      }
    }
    expect(exited).toBe(true);
    expect(sawTruncated).toBe(true);
  });
});

describe('Commander regression cases', () => {
  function client() {
    const mgr = makeManager();
    let id = 0;
    const call = async (name: string, args: Record<string, unknown>, key: string) => {
      const response = await mgr.handleRequest(
        {
          jsonrpc: '2.0',
          id: ++id,
          method: 'tools/call',
          params: { name, arguments: args, _meta: { ...TRUSTED_A.meta, 'dreamwalk/executionKey': key } },
        },
        TRUSTED_A.transport,
      );
      if (!response?.result) throw new Error(JSON.stringify(response?.error));
      return response.result.structuredContent;
    };
    return {
      start: (key: string, args = {}) =>
        call('dreamwalk.sh', { command: 'node -e "setTimeout(()=>{},1800)"', background: true, ...args }, key),
      read: (job_id: string, cursor = 0) =>
        call('dreamwalk.job', { action: 'read', job_id, cursor, wait_ms: 800 }, 'read' + id),
    };
  }

  it.each(['read', 'cancel'])('accepts a job %s header without a command body', action => {
    const args = { action, job_id: 'job_example' };
    const call = parseLiteralDirect(
      '@@DW_CALL ABC123 ' +
        JSON.stringify({ tool: 'dreamwalk.job', id: 1, ...args }) +
        `
@@DW_END ABC123 1`,
    );
    expect(call.error).toBeFalsy();
    expect(call.args).toEqual(args);
  });

  it('reserves execution keys and capacity before concurrent starts', async () => {
    const { start } = client();
    const [a, b, c, d, e, f] = await Promise.all(['a', 'a', 'b', 'c', 'd', 'e'].map(key => start(key)));
    expect(a.job_id).toBeTruthy();
    expect(b.job_id).toBe(a.job_id);
    expect(new Set([a, c, d, e].map(j => j.job_id)).size).toBe(4);
    expect(f.errorClass).toBe('job_limit_reached');
    expect((await start('a', { timeout_ms: 200 })).errorClass).toBe('job_idempotency_conflict');
  });

  it.each([
    ['timeout', 150, 0],
    ['stall_timeout', 1400, 150],
  ] as const)('enforces %s in background', async (errorClass, timeout_ms, stall_timeout_ms) => {
    const { start, read } = client();
    const job = await start('a', { timeout_ms, stall_timeout_ms });
    expect(await read(job.job_id)).toMatchObject({ state: 'failed', errorClass });
  });

  it('rejects a cursor beyond output and respects the start output schema', async () => {
    const { start, read } = client();
    const job = await start('a');
    expect.soft((await read(job.job_id, 999)).errorClass).toBe('job_invalid_cursor');
    const schema = BUILTIN_TOOLS.find(t => t.name === 'sh')!.outputSchema;
    const required = schema?.required;
    if (!Array.isArray(required)) throw new Error('Missing shell schema');
    for (const key of required) expect(job).toHaveProperty(key);
  });
});

it('keeps cancellation pending until child close and releases failed starts', async () => {
  const registry = new JobRegistry({ killGraceMs: 1, maxRunningJobs: 1 });
  const scope = { clientId: 'fixture', conversationScope: 'test' };
  const child = new EventEmitter() as ChildProcess;
  const req = { scope, executionKey: 'same', argsHash: 'a', spawn: () => child, terminate: () => {} };
  const failed = registry.start(req);
  child.emit('error', new Error('no spawn'));
  await expect(failed).rejects.toMatchObject({ code: 'job_spawn_failed' });
  const retry = registry.start(req);
  child.emit('spawn');
  const job = await retry;
  try {
    expect(await registry.cancel(scope, job.job_id)).toMatchObject({ state: 'running', canceled: false });
  } finally {
    child.emit('close', null, 'SIGTERM');
    await registry.close();
  }
});

it('renders the same start and read output as the proxy after a reconnect', async () => {
  const mgr = makeManager();
  const meta = { ...TRUSTED_A.meta, 'dreamwalk/jobOwner': 'a'.repeat(64) };
  const request = async (name: string, args: Record<string, unknown>, clientId: string, owner = meta) => {
    const res = await mgr.handleRequest(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: owner } },
      { clientId },
    );
    if (!res?.result) throw new Error(JSON.stringify(res?.error));
    return res.result;
  };
  const args = { command: 'printf OK', background: true };
  const start = await request('dreamwalk.sh', args, 'before');
  expect.soft(renderShOutput(args, start.structuredContent)).toEqual(start.content);
  const read = { action: 'read' as const, job_id: start.structuredContent.job_id, wait_ms: 1000 };
  const denied = await request('dreamwalk.job', read, 'after', { ...meta, 'dreamwalk/jobOwner': 'b'.repeat(64) });
  expect(denied.isError).toBe(true);
  const result = await request('dreamwalk.job', read, 'after');
  expect(result.content[0].text).toContain('OK');
  expect(renderJobOutput(read, result.structuredContent)).toEqual(result.content);
});

it('reports a deadline failure in the model-visible result', async () => {
  const mgr = makeManager();
  const request = async (name: string, args: Record<string, unknown>) =>
    (await mgr.handleRequest(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: TRUSTED_A.meta } },
      TRUSTED_A.transport,
    ))!.result;
  const started = await request('dreamwalk.sh', {
    command: 'node -e "setTimeout(()=>{},3000)"',
    background: true,
    timeout_ms: 150,
  });
  const read = { action: 'read' as const, job_id: started.structuredContent.job_id, wait_ms: 1500 };
  const result = await request('dreamwalk.job', read);
  expect(result.content[0].text).toContain('timeout');
  expect(renderJobOutput(read, result.structuredContent)).toEqual(result.content);
});

it('preserves exit/signal on cancel responses and formats stderr on clean stream transitions', () => {
  const cancelArgs = { action: 'cancel' as const, job_id: 'job_test' };
  expect(
    renderJobOutput(cancelArgs, { job_id: 'job_test', state: 'exited', canceled: false, exitCode: 2, signal: null }),
  ).toEqual([{ type: 'text', text: '[job job_test · exited · exit 2]' }]);
  expect(
    renderJobOutput(cancelArgs, {
      job_id: 'job_test',
      state: 'canceled',
      canceled: true,
      exitCode: null,
      signal: 'SIGTERM',
    }),
  ).toEqual([{ type: 'text', text: '[job job_test · canceled · SIGTERM]' }]);
  expect(
    renderJobOutput(cancelArgs, {
      job_id: 'job_test',
      state: 'failed',
      canceled: false,
      exitCode: null,
      signal: 'SIGKILL',
      errorClass: 'timeout',
    }),
  ).toEqual([{ type: 'text', text: '[job job_test · failed · SIGKILL · timeout]' }]);

  const readArgs = { action: 'read' as const, job_id: 'job_test' };
  expect(
    renderJobOutput(readArgs, {
      job_id: 'job_test',
      state: 'running',
      nextCursor: 4,
      hasMore: false,
      truncated: false,
      records: [
        { seq: 0, stream: 'stdout', text: 'hello' },
        { seq: 1, stream: 'stderr', text: '' },
        { seq: 2, stream: 'stderr', text: 'err' },
        { seq: 3, stream: 'stderr', text: ' cont\n' },
      ],
    }),
  ).toEqual([{ type: 'text', text: '[job job_test · running · cursor 4]\nhello\n[stderr] err cont\n' }]);
});

it('catches same-tick error events immediately after spawn without crashing', async () => {
  const registry = new JobRegistry();
  const scope = { clientId: 'fixture', conversationScope: 'same-tick-error' };
  const child = new EventEmitter() as ChildProcess;
  const started = registry.start({ scope, argsHash: 'a', spawn: () => child, terminate: () => {} });
  child.emit('spawn');
  child.emit('error', new Error('boom'));
  const job = await started;
  expect((await registry.read(scope, job.job_id)).state).toBe('failed');
  await registry.close();
});

it('rejects pending and deduplicated starts when close() races before spawn', async () => {
  const registry = new JobRegistry({ killGraceMs: 50 });
  const scope = { clientId: 'fixture', conversationScope: 'close-race' };
  const child = new EventEmitter() as ChildProcess;
  const terminated: boolean[] = [];
  const req = {
    scope,
    executionKey: 'k1',
    argsHash: 'a',
    spawn: () => child,
    terminate: (_c: ChildProcess, opts?: { force?: boolean }) => {
      terminated.push(Boolean(opts?.force));
    },
  };
  const first = registry.start(req);
  const dup = registry.start(req);
  const closing = registry.close();
  child.emit('spawn');
  await expect(first).rejects.toMatchObject({ code: 'job_registry_closed' });
  await expect(dup).rejects.toMatchObject({ code: 'job_registry_closed' });
  await closing;
  expect(terminated).toContain(true);
});

it('fails closed on invalid jobOwner/conversationScope and isolates owner: vs session: namespaces', async () => {
  const mgr = makeManager();
  const owner = 'a'.repeat(64);
  const call = async (name: string, args: Record<string, unknown>, clientId: string, meta: Record<string, unknown>) =>
    (await mgr.handleRequest(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: meta } },
      { clientId },
    ))!.result;

  const badOwner = await call('dreamwalk.sh', { command: 'printf hi', background: true }, 'sess-1', {
    ...TRUSTED_A.meta,
    'dreamwalk/jobOwner': 'not-a-sha256',
  });
  expect(badOwner.isError).toBe(true);
  expect(badOwner.structuredContent?.errorClass).toBe('job_scope_required');

  const badConv = await call('dreamwalk.sh', { command: 'printf hi', background: true }, 'sess-1', {
    'dreamwalk/conversationScope': 'conv\0evil',
  });
  expect(badConv.isError).toBe(true);
  expect(badConv.structuredContent?.errorClass).toBe('job_scope_required');

  const started = await call('dreamwalk.sh', { command: 'printf SECRET', background: true }, 'sess-1', {
    ...TRUSTED_A.meta,
    'dreamwalk/jobOwner': owner,
  });
  expect(started.isError).not.toBe(true);
  const spoofedSession = await call(
    'dreamwalk.job',
    { action: 'read', job_id: started.structuredContent.job_id },
    `owner:${owner}`,
    TRUSTED_A.meta,
  );
  expect(spoofedSession.isError).toBe(true);
  expect(spoofedSession.structuredContent?.errorClass).toBe('job_not_found');
});
