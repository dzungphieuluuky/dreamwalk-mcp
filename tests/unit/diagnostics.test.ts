import { expect, test, vi } from 'vitest';
import { TraceStore } from '../../apps/extension/src/background/trace-store';
import { diagnostic, report, turns } from '../../packages/core-automation/src/diagnostics';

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
