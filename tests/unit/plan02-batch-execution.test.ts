import { describe, expect, it } from 'vitest';
import {
  executeCoalescedWaves,
  isCallConcurrencySafe,
  planExecutionWaves,
} from '../../packages/core-protocol/src/call-coalescer';
import { parseLiteralDirect } from '../../pages/content/src/render_prescript/src/parser/literalCommand';
import {
  generateInstructionsCompact,
  generateInstructionsJson,
} from '../../pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact';
import { BUILTIN_TOOLS } from '../../scripts/proxy/builtin-tools.mjs';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Plan 2: batch_call concurrency, barriers, job isolation, cancellation, and instructions', () => {
  it('runs 10 independent reads with peak concurrency <= 4, overlap >= 2, and preserves order even when finishing out of order', async () => {
    const items = Array.from({ length: 10 }, (_, i) => ({
      index: i,
      toolName: 'dreamwalk.read',
      args: { path: `file-${i}.ts`, start: 1, end: 20 },
    }));
    const gates = items.map(() => deferred<any>());
    let inFlight = 0;
    let peak = 0;
    const started: number[] = [];

    const task = executeCoalescedWaves(items, {
      maxConcurrency: 4,
      executor: async item => {
        started.push(item.index);
        inFlight++;
        if (inFlight > peak) peak = inFlight;
        try {
          return await gates[item.index]!.promise;
        } finally {
          inFlight--;
        }
      },
    });

    // Wait for first wave to start
    await Promise.resolve();
    await Promise.resolve();
    expect(peak).toBeGreaterThanOrEqual(2);
    expect(peak).toBeLessThanOrEqual(4);

    // Resolve in reverse order within waves
    for (let i = 9; i >= 0; i--) {
      gates[i]!.resolve({ content: [{ type: 'text', text: `content-${i}` }], isError: false });
      await new Promise(r => setTimeout(r, 0));
    }

    const outcomes = await task;
    expect(peak).toBe(4);
    expect(outcomes).toHaveLength(10);
    expect(outcomes.map(o => o.index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(outcomes.map(o => o.result.content[0].text)).toEqual(items.map((_, i) => `content-${i}`));
  });

  it('prevents merging across read -> edit -> read on the same path and preserves mixed partial failures', async () => {
    const items = [
      { index: 0, toolName: 'dreamwalk.read', args: { path: 'a.ts', start: 1, end: 20 } },
      { index: 1, toolName: 'dreamwalk.edit', args: { path: 'a.ts', mode: 'write', content: 'v2' } },
      { index: 2, toolName: 'dreamwalk.read', args: { path: 'a.ts', start: 1, end: 20 } },
      { index: 3, toolName: 'dreamwalk.read', args: { path: 'missing.ts', start: 1, end: 20 } },
    ];
    const waves = planExecutionWaves(items);
    expect(waves.map(w => w.kind)).toEqual(['concurrent', 'serial', 'concurrent']);

    let version = 'v1';
    const outcomes = await executeCoalescedWaves(items, {
      executor: async item => {
        if (item.toolName === 'dreamwalk.edit') {
          version = 'v2';
          return { content: [{ type: 'text', text: 'edited' }], isError: false };
        }
        if (item.args.path === 'missing.ts') {
          return { content: [{ type: 'text', text: 'ENOENT' }], isError: true };
        }
        return { content: [{ type: 'text', text: version }], isError: false };
      },
    });
    expect(outcomes[0]!.result.content[0].text).toBe('v1');
    expect(outcomes[2]!.result.content[0].text).toBe('v2');
    expect(outcomes[3]!.isError).toBe(true);
    expect(outcomes[3]!.result.content[0].text).toBe('ENOENT');
  });

  it('keeps dreamwalk.job and background dreamwalk.sh serial (never coalesced or deduped)', () => {
    expect(isCallConcurrencySafe('dreamwalk.job', { action: 'read', job_id: 'job_1' })).toBe(false);
    expect(isCallConcurrencySafe('dreamwalk.job', { action: 'cancel', job_id: 'job_1' })).toBe(false);
    expect(isCallConcurrencySafe('dreamwalk.sh', { command: 'echo 1', background: true })).toBe(false);
    const waves = planExecutionWaves([
      { index: 0, toolName: 'dreamwalk.sh', args: { command: 'echo 1', background: true } },
      { index: 1, toolName: 'dreamwalk.sh', args: { command: 'echo 1', background: true } },
      { index: 2, toolName: 'dreamwalk.job', args: { action: 'read', job_id: 'job_1' } },
    ]);
    expect(waves.every(w => w.kind === 'serial')).toBe(true);
  });

  it('stops dispatching queued waves when AbortSignal aborts during the first wave', async () => {
    const ac = new AbortController();
    const dispatched: number[] = [];
    const items = [
      { index: 0, toolName: 'dreamwalk.edit', args: { path: 'a.ts', mode: 'write', content: 'x' } },
      { index: 1, toolName: 'dreamwalk.read', args: { path: 'b.ts', start: 1, end: 10 } },
      { index: 2, toolName: 'dreamwalk.read', args: { path: 'c.ts', start: 1, end: 10 } },
    ];
    const outcomes = await executeCoalescedWaves(items, {
      signal: ac.signal,
      executor: async item => {
        dispatched.push(item.index);
        if (item.index === 0) ac.abort();
        return { content: [{ type: 'text', text: 'ok' }], isError: false };
      },
    });
    expect(dispatched).toEqual([0]);
    expect(outcomes[0]!.isError).toBe(false);
    expect(outcomes[1]!.isError).toBe(true);
    expect(outcomes[2]!.isError).toBe(true);
  });

  it('emits batch_call guidance in both compact and shell-only instruction variants and parses a real batch_call block', () => {
    const coreTools = BUILTIN_TOOLS.filter(t => t.name !== 'job').map(t => ({
      name: `dreamwalk.${t.name}`,
      schema: JSON.stringify(t.inputSchema),
      description: t.description,
    }));
    const withJob = [
      ...coreTools.map(t => ({ ...t, promptEager: true })),
      { name: 'dreamwalk.job', description: 'jobs', schema: '{}', promptEager: false },
    ];
    const jobPrompt = generateInstructionsCompact(withJob);
    expect(jobPrompt).toContain('background');
    expect(jobPrompt).toContain('dreamwalk.job');
    expect(jobPrompt).toContain('cursor');
    expect(generateInstructionsCompact(coreTools)).toContain('independent reads/searches');
    const shOnly = coreTools.filter(t => t.name === 'dreamwalk.sh');
    for (const prompt of [generateInstructionsCompact(coreTools), generateInstructionsJson(coreTools)]) {
      expect(prompt).toContain('batch_call');
    }
    expect(generateInstructionsCompact(shOnly)).toContain('batch_call');
    const parsed = parseLiteralDirect(
      `@@DW_CALL ABC234 {"id":1,"tool":"batch_call","calls":[{"name":"dreamwalk.read","arguments":{"path":"a.ts","start":1,"end":20}},{"name":"dreamwalk.read","arguments":{"path":"b.ts","start":1,"end":20}}]}\n@@DW_END ABC234 1`,
    );
    expect(parsed.error).toBeFalsy();
    expect(parsed.tool).toBe('batch_call');
  });
});

it.each([false, true])('returns ordered cancellation for queued reads including merged fallback (%s)', async merged => {
  const controller = new AbortController();
  const dispatched: number[] = [];
  const items = [0, 1, 2].map(index => ({
    index,
    toolName: 'dreamwalk.read',
    args: { path: merged ? 'same.ts' : index + '.ts', start: index + 1, end: index + 3 },
  }));
  const results = await executeCoalescedWaves(items, {
    maxConcurrency: 1,
    signal: controller.signal,
    executor: async item => {
      dispatched.push(item.index);
      controller.abort();
      return { content: [], isError: merged };
    },
  });
  expect(dispatched).toEqual([0]);
  expect(results.map(r => r.index)).toEqual([0, 1, 2]);
  for (const result of results.slice(merged ? 0 : 1)) expect(result.error).toMatchObject({ name: 'AbortError' });
});
