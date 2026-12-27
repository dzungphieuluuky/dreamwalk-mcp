// Legacy renderers locate their data and controls through document selectors.
// Keep their source connected and project the visible, interactive view into a shadow root.
const css = new Map<string, string>();
const models = new Map<HTMLElement, { host: HTMLElement; style: HTMLStyleElement; draw: () => void }>();
const pendingDraws = new Set<HTMLElement>();
let pendingScan = false;
let flushRaf: number | ReturnType<typeof setTimeout> | undefined;
let watching: MutationObserver | undefined;
let delegatedClickBridge: ((el: Element, event: MouseEvent) => boolean) | null = null;
const SELECTOR = '.function-block';

export function setDelegatedClickBridge(fn: ((el: Element, event: MouseEvent) => boolean) | null) {
  delegatedClickBridge = fn;
}
export function cardStyle(key: string, text: string) {
  if (css.get(key) === text) return;
  css.set(key, text);
  const sheet = [...css.values()].join('\n');
  for (const view of models.values()) view.style.textContent = sheet;
}
function mount(model: HTMLElement) {
  if (models.has(model) || !model.parentElement) return;
  const host = document.createElement('div');
  const shadow = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = [...css.values()].join('\n');
  shadow.append(style);
  const view = document.createElement('div');
  shadow.append(view);
  model.before(host);
  model.style.setProperty('display', 'none', 'important');
  let original = new WeakMap<Node, HTMLElement>();
  function draw() {
    if (!model.isConnected) return;
    const active = shadow.activeElement instanceof HTMLElement ? original.get(shadow.activeElement) : undefined;
    const copy = model.cloneNode(true) as HTMLElement;
    copy.style.removeProperty('display');
    original = new WeakMap();
    let nextFocus: HTMLElement | undefined;
    const nodes = [model, ...model.querySelectorAll<HTMLElement>('*')];
    [copy, ...copy.querySelectorAll<HTMLElement>('*')].forEach((el, i) => {
      if (nodes[i]) {
        original.set(el, nodes[i]!);
        if (nodes[i] === active) nextFocus = el;
      }
    });
    view.replaceChildren(copy);
    nextFocus?.focus({ preventScroll: true });
  }
  view.addEventListener('click', e => {
    const target =
      e.target instanceof Element ? e.target.closest('button, summary, a, [role=button]') || e.target : null;
    const el = target ? original.get(target) : undefined;
    if (!(el instanceof HTMLElement) || !e.isTrusted) return;
    e.stopPropagation();
    // Run needs the original trusted event to request manual approval. click() synthesizes an untrusted one.
    if (el instanceof HTMLButtonElement && el.matches('.execute-button, .function-reexecute-button')) {
      if (!el.disabled && !delegatedClickBridge?.(el, e)) el.onclick?.(e);
    } else el.click();
  });
  models.set(model, { host, style, draw });
  draw();
}
function flushMutations() {
  flushRaf = undefined;
  if (pendingScan) {
    pendingScan = false;
    for (const [model, view] of models) {
      if (!model.isConnected) {
        pendingDraws.delete(model);
        view.host.remove();
        models.delete(model);
      } else if (view.host.nextSibling !== model) {
        model.before(view.host);
      }
    }
  }
  if (pendingDraws.size > 0) {
    const dirty = Array.from(pendingDraws);
    pendingDraws.clear();
    for (const model of dirty) models.get(model)?.draw();
  }
}
function scheduleFlush() {
  if (flushRaf !== undefined) return;
  if (typeof requestAnimationFrame === 'function') {
    flushRaf = requestAnimationFrame(flushMutations);
  } else {
    flushRaf = setTimeout(flushMutations, 16);
  }
}
export function stopLegacyViews() {
  watching?.disconnect();
  watching = undefined;
  if (flushRaf !== undefined) {
    if (typeof cancelAnimationFrame === 'function' && typeof flushRaf === 'number') {
      cancelAnimationFrame(flushRaf);
    } else {
      clearTimeout(flushRaf);
    }
    flushRaf = undefined;
  }
  pendingDraws.clear();
  pendingScan = false;
  for (const view of models.values()) view.host.remove();
  models.clear();
}
export function startLegacyViews() {
  if (watching) return;
  document.querySelectorAll<HTMLElement>(SELECTOR).forEach(mount);
  watching = new MutationObserver(records => {
    let changed = false;
    for (const rec of records) {
      if (rec.type === 'childList') {
        for (const node of rec.addedNodes) {
          if (!(node instanceof HTMLElement)) continue;
          if (node.matches(SELECTOR)) mount(node);
          node.querySelectorAll<HTMLElement>(SELECTOR).forEach(mount);
        }
        if (rec.removedNodes.length > 0 || rec.addedNodes.length > 0) {
          pendingScan = true;
          changed = true;
        }
      }
      const targetEl = rec.target instanceof HTMLElement ? rec.target : rec.target.parentElement;
      const card = targetEl?.closest<HTMLElement>(SELECTOR);
      if (card && models.has(card)) {
        pendingDraws.add(card);
        changed = true;
      }
    }
    if (changed) scheduleFlush();
  });
  watching.observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    characterData: true,
  });
}
