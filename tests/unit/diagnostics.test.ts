import { expect, test, vi } from 'vitest';
import { TraceStore } from '../../apps/extension/src/background/trace-store';
import {
  diagnostic,
  report,
  reportJson,
  restore,
  turnSummary,
  turns,
} from '../../packages/core-automation/src/diagnostics';

const context = {
  turnId: crypto.randomUUID(),
  attemptId: crypto.randomUUID(),
  batchId: crypto.randomUUID(),
  adapter: 'Gemini',
  connection: 'connected',
  autoExecute: true,
  autoInsert: true,
  autoSubmit: true,
} as const;
const first = diagnostic(context, 'candidate');
test('rebuilds records, separates tabs, rejects invalid fields and duplicate notifications', () => {
  const store = new TraceStore();
  for (const tab of [1, 1, 2]) store.append(tab, { ...first, tabId: 88, sequence: 88, detail: 'SECRET' });
  for (const bad of [
    { reason: 'SECRET' },
    { adapter: 'RPC' },
    { attemptId: undefined },
    { batchId: undefined },
    { connection: 'SECRET' },
    { autoSubmit: 'SECRET' },
    { autoExecute: 1 },
    { autoInsert: null, elapsed: 86400001 },
    { turnId: 'SECRET' },
    { adapter: 'SECRET' },
    { elapsed: -1 },
    { version: 0 },
    { stage: 'Execution' },
    { outcome: 'Succeeded' },
  ])
    store.append(1, { ...first, ...bad });
  expect(store.snapshot().map(e => e.tabId)).toEqual([1, 2]);
  expect(JSON.stringify(store.snapshot())).not.toContain('SECRET');
  expect(turns(store.snapshot())).toHaveLength(2);
});
test('orders by background sequence, joins parallel calls, flags missing starts, exports only local labels', () => {
  const store = new TraceStore();
  const other = { ...context, attemptId: crypto.randomUUID() };
  store.append(1, first);
  store.append(1, diagnostic(other, 'response'));
  store.append(1, diagnostic(context, 'dispatch'));
  store.append(1, diagnostic(context, 'response'));
  const [turn] = turns(store.snapshot());
  expect(turn.calls).toHaveLength(2);
  expect(turn.gap).toBe(true);
  expect(report(turn, '1.0')).not.toContain(context.turnId);
  expect(report(turn, '1.0')).toContain('Call 2');
  expect(report(turn, '1.0')).toMatch(/Call 2 .*Execution · Unknown/);
  expect(report(turn, '1.0')).toMatch(/Call 1 .*Execution · Succeeded/);
});
test('bounds a single turn, evicts complete turns first, clears after pending writes and restores sanitized snapshots', async () => {
  const store = new TraceStore();
  for (let i = 0; i < 205; i++)
    store.append(1, diagnostic({ ...context, attemptId: crypto.randomUUID() }, 'candidate'));
  expect(store.snapshot()).toHaveLength(200);
  expect(turns(store.snapshot())[0].gap).toBe(true);
  const set = vi.fn().mockResolvedValue(undefined);
  const restored = new TraceStore({
    get: async () => ({ automationTrace: store.snapshot().map(e => ({ ...e, secret: 'SECRET' })) }),
    set,
  });
  restored.append(2, first);
  await restored.ready;
  expect(restored.snapshot().at(-1)?.tabId).toBe(2);
  expect(JSON.stringify(restored.snapshot())).not.toContain('SECRET');
  restored.clear();
  await vi.waitFor(() => expect(set).toHaveBeenLastCalledWith({ automationTrace: [] }));
});

test('clear wins over a delayed restore and a delayed write, preserving newer events', async () => {
  let load!: (snapshot: Record<string, unknown>) => void;
  let finish!: () => void;
  const get = () =>
    new Promise<Record<string, unknown>>(resolve => {
      load = resolve;
    });
  const set = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          finish = resolve;
        }),
    )
    .mockResolvedValue(undefined);
  const store = new TraceStore({ get, set });
  store.append(1, first);
  store.clear();
  store.append(2, first);
  load({ automationTrace: [{ ...first, tabId: 3, time: 1, sequence: 1 }] });
  await store.ready;
  expect(store.snapshot().map(e => e.tabId)).toEqual([2]);
  await vi.waitFor(() => expect(set).toHaveBeenCalledOnce());
  store.clear();
  finish();
  await vi.waitFor(() => expect(set).toHaveBeenLastCalledWith({ automationTrace: [] }));
});
test('a failing sink and failed session quota cannot block the live inspector', async () => {
  const store = new TraceStore({ get: async () => ({}), set: vi.fn().mockRejectedValue(Error('SECRET')) });
  await store.ready;
  const live = vi.fn();
  store.subscribe(() => {
    throw Error('SECRET');
  });
  store.subscribe(live);
  store.append(1, first);
  await vi.waitFor(() => expect(store.notice).toContain('storage unavailable'));
  expect(live).toHaveBeenCalled();
  expect(store.notice).not.toContain('SECRET');
  expect(store.snapshot()).toHaveLength(1);
});
test('evicts the oldest finished turn before a pending turn', () => {
  const store = new TraceStore();
  store.append(1, first);
  store.append(2, first);
  store.append(2, diagnostic(context, 'invalid'));
  for (let i = 0; i < 198; i++)
    store.append(3, diagnostic({ ...context, attemptId: crypto.randomUUID() }, 'candidate'));
  expect(store.snapshot().some(e => e.tabId === 2)).toBe(false);
  expect(store.snapshot()[0].tabId).toBe(1);
  expect(JSON.stringify(store.snapshot()).length).toBeLessThanOrEqual(96000);
});

test('validates schema v2 meta, restores v1 snapshots, strips unknown meta keys, and rejects invalid meta', () => {
  const store = new TraceStore();
  // v1 snapshot restores cleanly and upgrades to v2
  const restoredV1 = restore({ ...first, version: 1, tabId: 1, time: 1000, sequence: 1 });
  expect(restoredV1?.version).toBe(2);

  // valid v2 meta with unknown secret key stripped
  store.append(1, {
    ...diagnostic(context, 'dispatch', 45, {
      transport: 'sse',
      toolKind: 'builtin_edit',
      visibility: 'hidden',
      payloadChars: 2048,
      revision: 3,
    }),
    meta: {
      transport: 'sse',
      toolKind: 'builtin_edit',
      visibility: 'hidden',
      payloadChars: 2048,
      revision: 3,
      secretField: 'SECRET_LEAK',
    },
  });
  // invalid meta values rejected completely
  for (const badMeta of [
    'SECRET',
    ['bad'],
    { subReason: 'SECRET_REASON' },
    { transport: 'ftp' },
    { revision: -1 },
    { payloadChars: -5 },
  ]) {
    store.append(1, { ...diagnostic(context, 'toolError'), meta: badMeta });
  }
  const snap = store.snapshot();
  expect(snap).toHaveLength(1);
  expect(snap[0].meta).toEqual({
    transport: 'sse',
    toolKind: 'builtin_edit',
    visibility: 'hidden',
    payloadChars: 2048,
    revision: 3,
  });
  expect(JSON.stringify(snap)).not.toContain('SECRET');
});

test('coalesces repeatable events with count, preserves distinct subReason/control, and exports rich text + JSON', () => {
  const store = new TraceStore();
  store.append(1, diagnostic(context, 'candidate', undefined, { visibility: 'hidden' }));
  store.append(1, diagnostic(context, 'dispatch', undefined, { transport: 'streamable-http', toolKind: 'builtin_sh' }));
  store.append(1, diagnostic(context, 'busy', undefined, { control: 'send' }));
  store.append(1, diagnostic(context, 'busy', undefined, { control: 'send' }));
  store.append(1, diagnostic(context, 'selectorFallback', undefined, { control: 'input' }));
  store.append(1, diagnostic(context, 'selectorFallback', undefined, { control: 'send' }));
  store.append(1, diagnostic(context, 'response', 120, { transport: 'streamable-http', toolKind: 'builtin_sh' }));

  const snap = store.snapshot();
  const busyRow = snap.find(e => e.reason === 'busy');
  expect(busyRow?.count).toBe(2);
  expect(snap.filter(e => e.reason === 'selectorFallback')).toHaveLength(2);

  const [turn] = turns(snap);
  const summary = turnSummary(turn);
  expect(summary.totalCalls).toBe(1);
  expect(summary.succeeded).toBe(1);
  expect(summary.hidden).toBe(true);
  expect(summary.transport).toBe('streamable-http');

  const text = report(turn, '0.10.1');
  expect(text).toContain('Schema 2');
  expect(text).toContain('×2');
  expect(text).toContain('control=input');
  expect(text).toContain('control=send');
  expect(text).toContain('Hidden tab');
  expect(text).not.toContain(context.turnId);

  const jsonText = reportJson(turn, '0.10.1');
  const parsed = JSON.parse(jsonText);
  expect(parsed.schema).toBe(2);
  expect(parsed.summary.hidden).toBe(true);
  expect(parsed.events.find((e: { reason: string }) => e.reason === 'busy')?.count).toBe(2);
  expect(jsonText).not.toContain(context.turnId);
});

test('turnSummary uses the latest lastTime across coalesced rows for durationMs', () => {
  const [turn] = turns([
    { ...first, tabId: 1, time: 1000, sequence: 1 },
    { ...diagnostic(context, 'busy'), tabId: 1, time: 1100, lastTime: 4500, count: 3, sequence: 2 },
    { ...diagnostic(context, 'response', 120), tabId: 1, time: 2000, sequence: 3 },
  ]);
  expect(turnSummary(turn).durationMs).toBe(3500);
});
