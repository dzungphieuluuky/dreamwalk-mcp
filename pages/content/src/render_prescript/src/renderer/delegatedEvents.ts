type DelegatedClickHandler = (ev: MouseEvent) => void | Promise<void>;
type DelegatedScrollHandler = (ev: Event) => void;

const clickHandlers = new WeakMap<Element, DelegatedClickHandler>();
const scrollHandlers = new WeakMap<Element, DelegatedScrollHandler>();

let clickAttached = false;
let scrollAttached = false;

function collectClickElements(event: MouseEvent): Element[] {
  const elements: Element[] = [];
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
  if (path.length > 0) {
    for (const node of path) {
      if (node instanceof Element) elements.push(node);
    }
    return elements;
  }
  let el: Element | null =
    event.target instanceof Element ? event.target : event.target instanceof Node ? event.target.parentElement : null;
  while (el) {
    elements.push(el);
    el = el.parentElement;
  }
  return elements;
}

function dispatchDelegatedClick(event: MouseEvent): void {
  const elements = collectClickElements(event);
  if (elements.length === 0) return;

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
    for (const el of elements) {
      if (stopped) break;
      const handler = clickHandlers.get(el);
      if (handler) {
        void handler(event);
      }
    }
  } finally {
    delete (event as { stopPropagation?: unknown }).stopPropagation;
    delete (event as { stopImmediatePropagation?: unknown }).stopImmediatePropagation;
  }
}

function dispatchDelegatedScroll(event: Event): void {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
  const target = path[0] instanceof Element ? path[0] : event.target instanceof Element ? event.target : null;
  if (target) {
    scrollHandlers.get(target)?.(event);
  }
}

export function onDelegatedClick(el: Element, handler: DelegatedClickHandler): void {
  if (!clickAttached && typeof document !== 'undefined') {
    document.addEventListener('click', dispatchDelegatedClick);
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
