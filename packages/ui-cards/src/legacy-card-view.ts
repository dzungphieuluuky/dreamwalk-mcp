// Legacy renderers locate their data and controls through document selectors.
// Keep their source connected and project the visible, interactive view into a shadow root.
const css = new Map<string, string>();
const models = new Map<HTMLElement, { host: HTMLElement; observer: MutationObserver; style: HTMLStyleElement }>();
let watching: MutationObserver | undefined;
let delegatedClickBridge: ((el: Element, event: MouseEvent) => boolean) | null = null;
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
  const observer = new MutationObserver(draw);
  observer.observe(model, { attributes: true, subtree: true, childList: true, characterData: true });
  models.set(model, { host, observer, style });
  draw();
}
export function stopLegacyViews() {
  watching?.disconnect();
  watching = undefined;
  for (const view of models.values()) {
    view.observer.disconnect();
    view.host.remove();
  }
  models.clear();
}
export function startLegacyViews() {
  if (watching) return;
  const selector = '.function-block';
  document.querySelectorAll<HTMLElement>(selector).forEach(mount);
  watching = new MutationObserver(records => {
    for (const rec of records)
      for (const node of rec.addedNodes) {
        if (!(node instanceof HTMLElement)) continue;
        if (node.matches(selector)) mount(node);
        node.querySelectorAll<HTMLElement>(selector).forEach(mount);
      }
    for (const [model, view] of models) {
      if (!model.isConnected) {
        view.observer.disconnect();
        view.host.remove();
        models.delete(model);
      } else if (view.host.nextSibling !== model) model.before(view.host);
    }
  });
  watching.observe(document.documentElement, { subtree: true, childList: true });
}
