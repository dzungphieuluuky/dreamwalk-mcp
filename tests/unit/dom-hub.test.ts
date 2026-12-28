// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetDomHubForTests, subscribeDomHub, type DomHubEvent } from '../../pages/content/src/core/dom-hub';

type MockRecordInput = Omit<Partial<MutationRecord>, 'addedNodes'> & {
  type: MutationRecordType;
  target: Node;
  addedNodes?: Node[];
  attributeName?: string | null;
};

function makeRecord(input: MockRecordInput): MutationRecord {
  const nodes = input.addedNodes ?? [];
  return {
    type: input.type,
    target: input.target,
    addedNodes: nodes as unknown as NodeList,
    removedNodes: [] as unknown as NodeList,
    previousSibling: null,
    nextSibling: null,
    attributeName: input.attributeName ?? null,
    attributeNamespace: null,
    oldValue: null,
  } as MutationRecord;
}

describe('DomMutationHub', () => {
  let createdObservers: Array<{
    callback: MutationCallback;
    observe: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
  }>;
  let originalMutationObserver: typeof MutationObserver;
  let originalRaf: typeof requestAnimationFrame;
  let originalCancelRaf: typeof cancelAnimationFrame;

  beforeEach(() => {
    vi.useFakeTimers();
    createdObservers = [];
    originalMutationObserver = globalThis.MutationObserver;
    originalRaf = globalThis.requestAnimationFrame;
    originalCancelRaf = globalThis.cancelAnimationFrame;

    class MockMutationObserver {
      callback: MutationCallback;
      observe = vi.fn();
      disconnect = vi.fn();
      takeRecords = vi.fn(() => []);
      constructor(callback: MutationCallback) {
        this.callback = callback;
        createdObservers.push(this);
      }
    }

    globalThis.MutationObserver = MockMutationObserver as unknown as typeof MutationObserver;
    // Simulate a frozen requestAnimationFrame that never fires its callback
    globalThis.requestAnimationFrame = vi.fn(() => 1);
    globalThis.cancelAnimationFrame = vi.fn();
  });

  afterEach(() => {
    resetDomHubForTests();
    globalThis.MutationObserver = originalMutationObserver;
    globalThis.requestAnimationFrame = originalRaf;
    globalThis.cancelAnimationFrame = originalCancelRaf;
    vi.useRealTimers();
  });

  const flushPending = () => {
    vi.advanceTimersByTime(16);
  };

  it('shares a single MutationObserver across subscribers and disconnects when the last unsubscribes', () => {
    const unsub1 = subscribeDomHub(() => {});
    const unsub2 = subscribeDomHub(() => {});
    const unsub3 = subscribeDomHub(() => {});

    expect(createdObservers).toHaveLength(1);
    expect(createdObservers[0]!.observe).toHaveBeenCalledTimes(1);
    expect(createdObservers[0]!.disconnect).not.toHaveBeenCalled();

    unsub1();
    unsub2();
    expect(createdObservers[0]!.disconnect).not.toHaveBeenCalled();

    unsub3();
    expect(createdObservers[0]!.disconnect).toHaveBeenCalledTimes(1);
  });

  it('coalesces 20 synchronous mutations into one timer flush with batched nodes and targets', () => {
    const received: DomHubEvent[] = [];
    subscribeDomHub(event => received.push(event));

    const added: HTMLDivElement[] = [];
    const targets: HTMLDivElement[] = [];
    const records: MutationRecord[] = [];
    for (let i = 0; i < 20; i++) {
      const target = document.createElement('div');
      const child = document.createElement('div');
      targets.push(target);
      added.push(child);
      records.push(makeRecord({ type: 'childList', target, addedNodes: [child] }));
    }

    const obs = createdObservers[0]!;
    for (const rec of records) {
      obs.callback([rec], obs as unknown as MutationObserver);
    }

    expect(received).toHaveLength(0);
    flushPending();

    expect(received).toHaveLength(1);
    expect(received[0]!.records).toHaveLength(20);
    expect(received[0]!.addedNodes.size).toBe(20);
    expect(received[0]!.changedTargets.size).toBe(20);
    for (const child of added) expect(received[0]!.addedNodes.has(child)).toBe(true);
    for (const target of targets) expect(received[0]!.changedTargets.has(target)).toBe(true);
  });

  it('filters by mutation type and attributeFilter and throttles callbacks', () => {
    const attrCalls: DomHubEvent[] = [];
    const throttledCalls: DomHubEvent[] = [];
    subscribeDomHub(event => attrCalls.push(event), {
      types: ['attributes'],
      attributeFilter: ['data-theme'],
    });
    subscribeDomHub(event => throttledCalls.push(event), {
      throttleMs: 100,
    });

    const obs = createdObservers[0]!;
    const div = document.createElement('div');

    // childList mutation should be ignored by attribute subscriber, received by throttled subscriber
    obs.callback([makeRecord({ type: 'childList', target: div })], obs as unknown as MutationObserver);
    flushPending();
    expect(attrCalls).toHaveLength(0);
    expect(throttledCalls).toHaveLength(1);

    // Unlisted attribute should be ignored by attribute subscriber
    vi.advanceTimersByTime(20);
    obs.callback(
      [makeRecord({ type: 'attributes', target: div, attributeName: 'class' })],
      obs as unknown as MutationObserver,
    );
    flushPending();
    expect(attrCalls).toHaveLength(0);
    // Still inside 100ms throttle window
    expect(throttledCalls).toHaveLength(1);

    // Matching attribute fires attribute subscriber immediately after flush
    vi.advanceTimersByTime(20);
    obs.callback(
      [makeRecord({ type: 'attributes', target: div, attributeName: 'data-theme' })],
      obs as unknown as MutationObserver,
    );
    flushPending();
    expect(attrCalls).toHaveLength(1);
    expect(throttledCalls).toHaveLength(1);

    // Advancing past throttleMs delivers the trailing coalesced event once
    vi.advanceTimersByTime(80);
    expect(throttledCalls).toHaveLength(2);
    expect(throttledCalls[1]!.records).toHaveLength(2);
  });

  it('isolates errors so a throwing subscriber does not break others', () => {
    const goodListener = vi.fn();
    subscribeDomHub(() => {
      throw new Error('boom');
    });
    subscribeDomHub(goodListener);

    const obs = createdObservers[0]!;
    const div = document.createElement('div');
    obs.callback([makeRecord({ type: 'childList', target: div })], obs as unknown as MutationObserver);
    flushPending();

    expect(goodListener).toHaveBeenCalledTimes(1);
  });

  it('invokes immediate subscribers synchronously while default subscribers wait for the 16ms flush without double-firing', () => {
    const immediateCalls: DomHubEvent[] = [];
    const bufferedCalls: DomHubEvent[] = [];
    subscribeDomHub(event => immediateCalls.push(event), {
      types: ['childList'],
      immediate: true,
    });
    subscribeDomHub(event => bufferedCalls.push(event));

    const obs = createdObservers[0]!;
    const target = document.createElement('div');
    const child = document.createElement('span');

    obs.callback(
      [makeRecord({ type: 'childList', target, addedNodes: [child] })],
      obs as unknown as MutationObserver,
    );

    expect(immediateCalls).toHaveLength(1);
    expect(immediateCalls[0]!.addedNodes.has(child)).toBe(true);
    expect(bufferedCalls).toHaveLength(0);

    // Non-matching type does not fire immediate subscriber
    obs.callback(
      [makeRecord({ type: 'attributes', target, attributeName: 'class' })],
      obs as unknown as MutationObserver,
    );
    expect(immediateCalls).toHaveLength(1);
    expect(bufferedCalls).toHaveLength(0);

    flushPending();

    expect(immediateCalls).toHaveLength(1);
    expect(bufferedCalls).toHaveLength(1);
    expect(bufferedCalls[0]!.records).toHaveLength(2);
  });

  it('flushes within 30ms when tab becomes hidden mid-flush with frozen requestAnimationFrame', () => {
    let hidden = false;
    const originalHidden = Object.getOwnPropertyDescriptor(document, 'hidden');
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => hidden,
    });

    try {
      const received: DomHubEvent[] = [];
      subscribeDomHub(event => received.push(event));

      const obs = createdObservers[0]!;
      const firstTarget = document.createElement('div');
      const secondTarget = document.createElement('div');

      // Tab starts visible -> first mutation schedules flush
      obs.callback([makeRecord({ type: 'childList', target: firstTarget })], obs as unknown as MutationObserver);

      // Tab switches to hidden before paint while rAF is frozen -> second mutation arrives
      hidden = true;
      obs.callback([makeRecord({ type: 'childList', target: secondTarget })], obs as unknown as MutationObserver);

      vi.advanceTimersByTime(30);

      expect(received).toHaveLength(1);
      expect(received[0]!.records).toHaveLength(2);
      expect(received[0]!.changedTargets.has(firstTarget)).toBe(true);
      expect(received[0]!.changedTargets.has(secondTarget)).toBe(true);
      expect(globalThis.requestAnimationFrame).not.toHaveBeenCalled();
    } finally {
      if (originalHidden) {
        Object.defineProperty(document, 'hidden', originalHidden);
      } else {
        delete (document as unknown as { hidden?: boolean }).hidden;
      }
    }
  });
});
