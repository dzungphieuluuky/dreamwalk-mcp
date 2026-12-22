import { setDelegatedClickBridge } from '../../../../../../packages/ui-cards/src/legacy-card-view';

type DelegatedClickHandler = (ev: MouseEvent) => void | Promise<void>;
type DelegatedScrollHandler = (ev: Event) => void;

const clickHandlers = new WeakMap<Element, DelegatedClickHandler>();
const scrollHandlers = new WeakMap<Element, DelegatedScrollHandler>();

let clickAttached = false;
let scrollAttached = false;

function dispatchDelegatedClickFrom(startEl: Element, event: MouseEvent): boolean {
  let el: Element | null = startEl;
  let handled = false;
  let stopped = false;
  const nativeStopPropagation = event.stopPropagation;
  const nativeStopImmediatePropagation = event.stopImmediatePropagation;

  // Preserve the exact native MouseEvent object so event.isTrusted remains intact.
  Object.defineProperty(event, 'stopPropagation', {
    configurable: true,
    writable: true,
    value: () => {
      stopped = true;
      nativeStopPropagation.call(event);
    },
  });
  Object.defineProperty(event, 'stopImmediatePropagation', {
    configurable: true,
    writable: true,
    value: () => {
      stopped = true;
      nativeStopImmediatePropagation.call(event);
    },
  });

  try {
    while (el && !stopped) {
      const handler = clickHandlers.get(el);
      if (handler) {
        handled = true;
        void handler(event);
      }
      el = el.parentElement;
    }
  } finally {
    delete (event as { stopPropagation?: unknown }).stopPropagation;
    delete (event as { stopImmediatePropagation?: unknown }).stopImmediatePropagation;
  }
  return handled;
}

function dispatchDelegatedClick(event: MouseEvent): void {
  const el: Element | null =
    event.target instanceof Element ? event.target : event.target instanceof Node ? event.target.parentElement : null;
  if (!el) return;
  dispatchDelegatedClickFrom(el, event);
}

function dispatchDelegatedScroll(event: Event): void {
  if (event.target instanceof Element) {
    scrollHandlers.get(event.target)?.(event);
  }
}

export function onDelegatedClick(el: Element, handler: DelegatedClickHandler): void {
  if (!clickAttached && typeof document !== 'undefined') {
    document.addEventListener('click', dispatchDelegatedClick);
    setDelegatedClickBridge(dispatchDelegatedClickFrom);
    clickAttached = true;
  }
  clickHandlers.set(el, handler);
}

export function onDelegatedScroll(el: Element, handler: DelegatedScrollHandler): void {
  if (!scrollAttached && typeof document !== 'undefined') {
    document.addEventListener('scroll', dispatchDelegatedScroll, { capture: true, passive: true });
    scrollAttached = true;
  }
  scrollHandlers.set(el, handler);
}

export function getDelegatedListenerStatus(): { clickAttached: boolean; scrollAttached: boolean } {
  return { clickAttached, scrollAttached };
}
