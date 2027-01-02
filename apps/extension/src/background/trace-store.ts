import { key, restore, validate, type StoredTrace } from '../../../../packages/core-automation/src/diagnostics';

type Session = Pick<chrome.storage.StorageArea, 'get' | 'set'> & Partial<Pick<chrome.storage.StorageArea, 'remove'>>;
export class TraceStore {
  private events: StoredTrace[] = [];
  private sequence = 0;
  private listeners = new Set<() => void>();
  private pending?: StoredTrace[];
  private discardRestore = false;
  private removeSnapshot = false;
  private dirty = false;
  private scheduled = false;
  private writing = false;
  notice = '';
  readonly ready: Promise<void>;
  constructor(private session?: Session) {
    this.ready = session ? this.load(session) : Promise.resolve();
  }
  private async load(session: Session) {
    this.pending = [];
    try {
      const { automationTrace: rows } = await session.get('automationTrace');
      if (!this.discardRestore && Array.isArray(rows)) {
        this.notice = 'Worker restarted. Recent events may be missing.';
        for (const row of rows.slice(-200)) {
          const event = restore(row);
          if (event && event.sequence > this.sequence) this.add(event);
        }
      }
    } catch {
      this.failed();
    }
    const queued = this.pending;
    this.pending = undefined;
    for (const e of queued) this.add({ ...e, sequence: this.sequence + 1 });
    this.changed();
  }
  private failed() {
    this.notice =
      'Session storage unavailable. History may be incomplete and changes may not survive a worker restart.';
  }
  private static readonly REPEATABLE = new Set<StoredTrace['reason']>([
    'busy',
    'selectorFallback',
    'selectorBroken',
    'unconfirmed',
    'attachmentFailed',
    'insertError',
    'noSubmit',
    'stageTimeout',
    'timeout',
    'lost',
    'request',
    'reply',
  ]);
  private add(e: StoredTrace) {
    const existing = this.events.find(
      x =>
        x.tabId === e.tabId &&
        x.adapter === e.adapter &&
        x.turnId === e.turnId &&
        x.attemptId === e.attemptId &&
        x.batchId === e.batchId &&
        x.reason === e.reason &&
        x.meta?.subReason === e.meta?.subReason &&
        x.meta?.control === e.meta?.control,
    );
    if (existing) {
      if (TraceStore.REPEATABLE.has(e.reason)) {
        existing.count = Math.min(10000, (existing.count ?? 1) + (e.count ?? 1));
        existing.lastTime = Math.max(existing.lastTime ?? existing.time, e.lastTime ?? e.time);
        this.sequence = Math.max(this.sequence, e.sequence);
      }
      return;
    }
    this.events.push(e);
    this.sequence = e.sequence;
    const estimateRowBytes = (row: StoredTrace) => JSON.stringify(row).length + 1;
    let totalBytes = this.events.reduce((sum, row) => sum + estimateRowBytes(row), 2);
    if (this.events.length > 200 || totalBytes > 96000) {
      const OPEN_REASONS = new Set(['candidate', 'request', 'bridge', 'dispatch', 'pending', 'submit', 'attachment']);
      const CLOSE_REASONS = new Set([
        'processed',
        'inserted',
        'insertError',
        'noInsert',
        'localOk',
        'localError',
        'invalid',
        'skipped',
        'offline',
        'disabled',
        'ambiguous',
        'denied',
        'approval',
        'duplicateCompleted',
        'duplicateUnknown',
        'duplicateRepeat',
        'bridgeError',
        'reply',
        'submitConfirmed',
        'unchecked',
        'stageTimeout',
        'noSubmit',
        'draft',
        'navigation',
        'cancelled',
        'selectorBroken',
        'hostRestricted',
      ]);
      const openByGroup = new Map<string, Set<string>>();
      for (const row of this.events) {
        const id = key(row);
        let open = openByGroup.get(id);
        if (!open) {
          open = new Set();
          openByGroup.set(id, open);
        }
        const part = row.attemptId ?? row.batchId ?? 'rpc';
        if (OPEN_REASONS.has(row.reason)) open.add(part);
        if (CLOSE_REASONS.has(row.reason)) open.delete(part);
      }
      const currentKey = key(e);
      const closedKeys: string[] = [];
      for (const [id, open] of openByGroup) {
        if (id !== currentKey && open.size === 0) closedKeys.push(id);
      }
      let closedIdx = 0;
      while (this.events.length > 200 || totalBytes > 96000) {
        if (closedIdx < closedKeys.length) {
          const dropKey = closedKeys[closedIdx++];
          const kept: StoredTrace[] = [];
          for (const row of this.events) {
            if (key(row) === dropKey) totalBytes -= estimateRowBytes(row);
            else kept.push(row);
          }
          this.events = kept;
        } else {
          const removed = this.events.shift()!;
          totalBytes -= estimateRowBytes(removed);
          const next = this.events.find(x => key(x) === key(removed));
          if (next) next.truncated = true;
        }
      }
    }
  }
  append(tabId: number, value: unknown) {
    const event = validate(value);
    if (!event || !Number.isInteger(tabId) || tabId < 0 || tabId > 2147483647) return;
    const row = { ...event, tabId, time: Date.now(), sequence: this.sequence + 1 };
    if (this.pending) {
      this.pending.push(row);
      if (this.pending.length > 200) {
        this.pending.shift();
        this.pending[0].truncated = true;
      }
      return;
    }
    this.add(row);
    this.changed();
  }
  snapshot() {
    return this.events.slice();
  }
  clear() {
    this.removeSnapshot = true;
    if (this.pending) {
      this.pending = [];
      this.discardRestore = true;
      return;
    }
    this.events = [];
    this.notice = '';
    this.changed();
  }
  subscribe(fn: () => void) {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }
  private notify() {
    for (const fn of this.listeners)
      try {
        fn();
      } catch {
        this.listeners.delete(fn);
      }
  }
  private changed() {
    this.dirty = true;
    if (this.scheduled) return;
    this.scheduled = true;
    setTimeout(() => {
      this.scheduled = false;
      this.notify();
      void this.flush();
    }, 25);
  }
  private async flush() {
    if (this.writing) return;
    this.writing = true;
    while (this.dirty) {
      this.dirty = false;
      try {
        if (this.removeSnapshot && this.session?.remove) {
          this.removeSnapshot = false;
          await this.session.remove('automationTrace');
          if (!this.events.length) continue;
        }
        await this.session?.set({ automationTrace: this.snapshot() });
      } catch {
        this.failed();
        this.notify();
      }
    }
    this.writing = false;
  }
}
const session = globalThis.chrome?.storage?.session;
export const traces = new TraceStore(session);
export function installTraceInspector() {
  chrome.runtime.onConnect.addListener(port => {
    if (port.name !== 'mcp-trace-inspector' || port.sender?.url !== chrome.runtime.getURL('options/trace.html')) return;
    const send = () =>
      port.postMessage({
        snapshot: traces.snapshot(),
        notice: session ? traces.notice : 'Memory only. History ends when the worker stops.',
      });
    const off = traces.subscribe(send);
    port.onDisconnect.addListener(off);
    port.onMessage.addListener(message => {
      if (message?.action === 'clear') traces.clear();
    });
    void traces.ready.then(send).catch(off);
  });
}
