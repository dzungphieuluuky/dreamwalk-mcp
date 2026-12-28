export type DomHubEvent = {
  records: MutationRecord[];
  addedNodes: Set<Node>;
  changedTargets: Set<Node>;
};

export type DomHubOptions = {
  /** Optional throttle in ms (default: 0 = once per 16ms flush). */
  throttleMs?: number;
  /** Only fire when at least one mutation matches childList / characterData / attributes. */
  types?: Array<'childList' | 'characterData' | 'attributes'>;
  /** Optional attribute filter for attribute-only subscribers. */
  attributeFilter?: string[];
  /** Invoke matching mutations synchronously in the MutationObserver callback instead of the 16ms flush. */
  immediate?: boolean;
};

interface Subscriber {
  listener: (event: DomHubEvent) => void;
  throttleMs: number;
  types: Set<'childList' | 'characterData' | 'attributes'> | null;
  attributeFilter: Set<string> | null;
  immediate: boolean;
  lastFired: number;
  pendingTimer: ReturnType<typeof setTimeout> | null;
  pendingEvent: DomHubEvent | null;
}

const HUB_ATTRIBUTE_FILTER = [
  'data-complete',
  'class',
  'style',
  'data-theme',
  'data-color-mode',
  'data-mode',
  'aria-disabled',
  'disabled',
  'data-bs-theme',
  'theme',
];

const subscribers = new Set<Subscriber>();
let observer: MutationObserver | null = null;
let buffer: MutationRecord[] = [];
let flushHandle: ReturnType<typeof setTimeout> | null = null;

function scheduleFlush(): void {
  if (flushHandle !== null) return;
  flushHandle = setTimeout(() => {
    flushHandle = null;
    flushBuffer();
  }, 16);
}

function cancelScheduledFlush(): void {
  if (flushHandle === null) return;
  clearTimeout(flushHandle);
  flushHandle = null;
}

function buildEvent(records: MutationRecord[]): DomHubEvent {
  const addedNodes = new Set<Node>();
  const changedTargets = new Set<Node>();
  for (const record of records) {
    changedTargets.add(record.target);
    if (record.addedNodes && record.addedNodes.length > 0) {
      for (let i = 0; i < record.addedNodes.length; i++) {
        addedNodes.add(record.addedNodes[i]);
      }
    }
  }
  return { records, addedNodes, changedTargets };
}

function mergeEvents(a: DomHubEvent, b: DomHubEvent): DomHubEvent {
  const addedNodes = new Set<Node>(a.addedNodes);
  const changedTargets = new Set<Node>(a.changedTargets);
  for (const n of b.addedNodes) addedNodes.add(n);
  for (const n of b.changedTargets) changedTargets.add(n);
  return {
    records: a.records.concat(b.records),
    addedNodes,
    changedTargets,
  };
}

function matchesSubscriber(sub: Subscriber, event: DomHubEvent): boolean {
  if (!sub.types && !sub.attributeFilter) return true;
  for (const record of event.records) {
    if (sub.types && !sub.types.has(record.type as 'childList' | 'characterData' | 'attributes')) {
      continue;
    }
    if (record.type === 'attributes' && sub.attributeFilter) {
      if (!record.attributeName || !sub.attributeFilter.has(record.attributeName)) {
        continue;
      }
    }
    return true;
  }
  return false;
}

function invokeSubscriber(sub: Subscriber, event: DomHubEvent): void {
  sub.lastFired = Date.now();
  try {
    sub.listener(event);
  } catch {
    // Isolate faulty listeners so other subscribers still receive events.
  }
}

function dispatchToSubscriber(sub: Subscriber, event: DomHubEvent): void {
  if (!matchesSubscriber(sub, event)) return;
  if (sub.throttleMs <= 0) {
    invokeSubscriber(sub, event);
    return;
  }
  const now = Date.now();
  const elapsed = now - sub.lastFired;
  if (sub.lastFired === 0 || elapsed >= sub.throttleMs) {
    if (sub.pendingTimer !== null) {
      clearTimeout(sub.pendingTimer);
      sub.pendingTimer = null;
      sub.pendingEvent = null;
    }
    invokeSubscriber(sub, event);
    return;
  }
  sub.pendingEvent = sub.pendingEvent ? mergeEvents(sub.pendingEvent, event) : event;
  if (sub.pendingTimer === null) {
    const remaining = Math.max(0, sub.throttleMs - elapsed);
    sub.pendingTimer = setTimeout(() => {
      sub.pendingTimer = null;
      const pending = sub.pendingEvent;
      sub.pendingEvent = null;
      if (pending && subscribers.has(sub)) {
        invokeSubscriber(sub, pending);
      }
    }, remaining);
  }
}

function flushBuffer(): void {
  if (buffer.length === 0) return;
  const records = buffer;
  buffer = [];
  if (subscribers.size === 0) return;
  const event = buildEvent(records);
  for (const sub of Array.from(subscribers)) {
    if (sub.immediate || !subscribers.has(sub)) continue;
    dispatchToSubscriber(sub, event);
  }
}

function ensureObserver(): void {
  if (observer || typeof MutationObserver === 'undefined' || typeof document === 'undefined') return;
  const root = document.documentElement ?? document.body;
  if (!root) return;
  observer = new MutationObserver(records => {
    if (records.length === 0) return;
    let hasImmediate = false;
    let hasBuffered = false;
    for (const sub of subscribers) {
      if (sub.immediate) hasImmediate = true;
      else hasBuffered = true;
      if (hasImmediate && hasBuffered) break;
    }
    if (hasImmediate) {
      const event = buildEvent(records);
      for (const sub of Array.from(subscribers)) {
        if (!sub.immediate || !subscribers.has(sub)) continue;
        if (matchesSubscriber(sub, event)) invokeSubscriber(sub, event);
      }
    }
    if (hasBuffered) {
      for (let i = 0; i < records.length; i++) buffer.push(records[i]);
      scheduleFlush();
    }
  });
  observer.observe(root, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: HUB_ATTRIBUTE_FILTER,
  });
}

function teardownObserver(): void {
  cancelScheduledFlush();
  buffer = [];
  if (observer) {
    observer.disconnect();
    observer = null;
  }
}

/**
 * Subscribe to the shared document-level MutationObserver hub.
 * Returns an unsubscribe function; the underlying observer disconnects when the
 * last subscriber unsubscribes.
 */
export function subscribeDomHub(listener: (event: DomHubEvent) => void, options?: DomHubOptions): () => void {
  const sub: Subscriber = {
    listener,
    throttleMs: Math.max(0, options?.throttleMs ?? 0),
    types: options?.types ? new Set(options.types) : null,
    attributeFilter: options?.attributeFilter ? new Set(options.attributeFilter) : null,
    immediate: Boolean(options?.immediate),
    lastFired: 0,
    pendingTimer: null,
    pendingEvent: null,
  };
  subscribers.add(sub);
  ensureObserver();

  return () => {
    if (sub.pendingTimer !== null) {
      clearTimeout(sub.pendingTimer);
      sub.pendingTimer = null;
      sub.pendingEvent = null;
    }
    subscribers.delete(sub);
    if (subscribers.size === 0) {
      teardownObserver();
    }
  };
}

export function resetDomHubForTests(): void {
  for (const sub of subscribers) {
    if (sub.pendingTimer !== null) {
      clearTimeout(sub.pendingTimer);
      sub.pendingTimer = null;
      sub.pendingEvent = null;
    }
  }
  subscribers.clear();
  teardownObserver();
}
