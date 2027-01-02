/**
 * Typed module-scoped state shared between mutationObserver, streamObserver,
 * and stalledStreamHandler — replaces untyped `window._*` globals.
 */
export const observerQueue = new Map<string, HTMLElement>();

let processingFlag = false;
let queueProcessor: (() => void) | null = null;

export function isObserverProcessing(): boolean {
  return processingFlag;
}

export function setObserverProcessing(value: boolean): void {
  processingFlag = value;
}

export function registerQueueProcessor(fn: () => void): void {
  queueProcessor = fn;
}

export function flushObserverQueue(): void {
  queueProcessor?.();
}
