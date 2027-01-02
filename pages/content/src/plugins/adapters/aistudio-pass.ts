import { activeAutomationBatch, hostBusy } from '../../services/automation-batch';
import { AutomationService } from '../../services/automation.service';
import { useAppState } from '../../stores/appState';
import type { StudioWork } from '../../components/mcpPopover/StudioContext';
import {
  inventory,
  owner,
  review,
  sameHistory,
  settle,
  shouldClean,
  usage,
  type Preview,
  type Limits,
} from './aistudio-cleanup';

// Only bundled in the isolated Brave fixture build until live save and ownership signals are verified.
export function startPass(initial: Preview, limits: Limits, automatic: boolean, report: (work: StudioWork) => void) {
  if (import.meta.env.MODE !== 'studio-fixture' || !document.querySelector('meta[name="disposable-studio-fixture"]'))
    return;
  const cancel = new AbortController();
  const { signal } = cancel;
  const { root, url } = initial.snapshot;
  const input = document.querySelector<HTMLTextAreaElement>('.prompt-box-container textarea');
  let done = 0,
    parts = 0,
    planned = 0,
    delta = 0;
  const show = (message: string) =>
    report({
      cancel,
      status: `${message} · ${done} ${done === 1 ? 'exchange' : 'exchanges'} · ${parts} of ${planned} parts confirmed · ${delta} tokens saved`,
    });
  let reason = 'Cleanup stopped. Review remaining parts.';
  let moved = false;
  const stop = (event?: Event) => {
    if (event && ['wheel', 'touchstart'].includes(event.type)) moved = true;
    cancel.abort();
  };
  const navigation = (window as Window & { navigation?: EventTarget }).navigation;
  navigation?.addEventListener('navigate', stop, { signal });
  for (const event of ['pagehide', 'popstate', 'visibilitychange', 'input', 'paste', 'drop', 'wheel', 'touchstart']) {
    window.addEventListener(event, stop, { capture: true, signal });
  }
  const unsubscribe = useAppState.subscribe(state => {
    if (!state.mcpEnabled || JSON.stringify(state.preferences.studioLimits) !== JSON.stringify(limits)) stop();
  });
  signal.addEventListener(
    'abort',
    () => {
      unsubscribe();
      show(reason);
    },
    { once: true },
  );
  function finish(message: string) {
    reason = message;
    stop();
  }
  function requireSafe(ok: unknown): asserts ok {
    if (!ok) throw Error('Cleanup paused. Review the conversation.');
  }
  function guard() {
    signal.throwIfAborted();
    const batch = activeAutomationBatch();
    requireSafe(
      useAppState.getState().activeAdapterName === 'AIStudioAdapter' &&
        location.href === url &&
        root.isConnected &&
        !document.hidden &&
        useAppState.getState().mcpEnabled &&
        input?.isConnected &&
        !input.value &&
        !batch?.busy &&
        !batch?.pendingBlocks.size &&
        !batch?.timer &&
        !AutomationService.getInstance().deliveryPending &&
        !hostBusy() &&
        ![...document.querySelectorAll('dialog[open], [role=dialog]')].some(el => !el.closest('#mcp-popover-portal')) &&
        !document.querySelector(
          '.prompt-box-container :is(ms-file-chunk, [aria-busy=true], .attachment-preview), .function-block, [role=alert]',
        ),
    );
  }
  async function waitFor(ready: () => boolean, timeout = 2500) {
    const deadline = performance.now() + timeout;
    do {
      await settle(60);
      guard();
      if (ready()) return;
    } while (performance.now() < deadline);
    requireSafe(false);
  }
  function one(scope: Element | Document, selector: string) {
    const matches = scope.querySelectorAll<HTMLElement>(selector);
    requireSafe(
      matches.length === 1 &&
        matches[0].getClientRects().length &&
        !matches[0].matches(':disabled,[aria-disabled=true]'),
    );
    return matches[0];
  }
  async function remove(plan: Preview) {
    const { snapshot, candidates, count } = plan;
    const group = candidates[0];
    planned += group.turnIds.length;
    for (const id of group.turnIds) {
      guard();
      requireSafe(sameHistory(snapshot) && !document.querySelector('[role=menu]'));
      requireSafe(usage() !== undefined);
      owner(root, id).scrollIntoView({ block: 'center', behavior: 'instant' });
      const selector = 'button[aria-label="Open options"][aria-haspopup=menu]';
      await waitFor(() => !!owner(root, id).querySelector(selector));
      const trigger = one(owner(root, id), selector);
      requireSafe(
        trigger.closest('ms-chat-turn') === owner(root, id) &&
          sameHistory(snapshot) &&
          !document.querySelector('[role=menu]'),
      );
      trigger.click();
      await waitFor(() => !!document.querySelector('[role=menu]'));
      const menu = one(document, '[role=menu]');
      const items = [...menu.querySelectorAll<HTMLButtonElement>('button[role=menuitem]')].filter(
        item =>
          item.querySelector('.material-symbols-outlined')?.textContent?.trim() === 'delete' &&
          item.innerText.trim().replace(/^delete\s*/, '') === 'Delete',
      );
      requireSafe(
        items.length === 1 &&
          !items[0].matches(':disabled,[aria-disabled=true]') &&
          items[0].getClientRects().length &&
          menu.id &&
          trigger.getAttribute('aria-controls') === menu.id &&
          trigger.getAttribute('aria-expanded') === 'true' &&
          one(owner(root, id), selector) === trigger &&
          sameHistory(snapshot),
      );
      guard();
      requireSafe(usage() !== undefined);
      items[0].click();
      const selected = snapshot.groups.find(row => row.id === group.id)!;
      selected.complete = false;
      selected.turnIds = selected.turnIds.filter(turn => turn !== id);
      if (!selected.turnIds.length) snapshot.groups.splice(snapshot.groups.indexOf(selected), 1);
      await waitFor(() => !document.getElementById(id) && !document.querySelector('[role=menu]'));
      requireSafe(sameHistory(snapshot));
      await settle();
      guard();
      requireSafe(sameHistory(snapshot));
      parts++;
      show('Cleaning up');
    }
    await waitFor(() => (usage() ?? Infinity) < count);
    let after: number | undefined;
    const deadline = performance.now() + 2500;
    do {
      after = usage();
      await settle(450);
      guard();
    } while (after !== usage() && performance.now() < deadline);
    guard();
    requireSafe(after !== undefined && after < count && after === usage() && sameHistory(snapshot));
    done++;
    delta += count - after;
    return after;
  }
  async function run() {
    guard();
    const before = inventory();
    requireSafe(sameHistory(automatic ? last : initial.snapshot));
    const top = root.scrollTop;
    const anchor = before.groups.find(
      g => owner(root, g.turnIds.at(-1)!).getBoundingClientRect().bottom > root.getBoundingClientRect().top,
    );
    const offset = anchor && owner(root, anchor.turnIds[0]).getBoundingClientRect().top;
    const previous = root.style.overflowAnchor;
    root.style.overflowAnchor = 'none';
    const interrupt = (event: Event) => {
      if (event.isTrusted && !(event.target as Element)?.closest?.('.dw-studio')) stop();
    };
    window.addEventListener('pointerdown', interrupt, true);
    window.addEventListener('keydown', interrupt, true);
    try {
      const plan = await review(limits.recent, signal);
      guard();
      requireSafe(
        sameHistory(before) &&
          (automatic
            ? shouldClean(plan.count, limits, false)
            : sameHistory(initial.snapshot) && plan.count === initial.count),
      );
      let current = plan;
      while (true) {
        const after = await remove(current);
        if (!automatic || !shouldClean(after, limits, true)) return finish('Cleanup complete');
        if (done === 3) return finish('Pass limit reached. Review before continuing.');
        const next = await review(limits.recent, signal);
        requireSafe(sameHistory(current.snapshot) && next.count === after);
        current = next;
      }
    } finally {
      window.removeEventListener('pointerdown', interrupt, true);
      window.removeEventListener('keydown', interrupt, true);
      root.style.overflowAnchor = previous;
      if (root.isConnected && location.href === url && !moved) {
        const turn = anchor && document.getElementById(anchor.turnIds[0]);
        root.scrollTop =
          turn && offset !== undefined ? root.scrollTop + turn.getBoundingClientRect().top - offset : top;
      }
    }
  }
  const pause = () => finish('Cleanup paused. Review the conversation.');
  function acquire() {
    if (!navigator.locks || signal.aborted || location.href !== url) return pause();
    show('Checking conversation');
    const pageWindow = (window as unknown as { wrappedJSObject?: Window & typeof globalThis }).wrappedJSObject;
    const exportFn = (
      globalThis as unknown as {
        exportFunction?: <T extends (...args: never[]) => unknown>(fn: T, target: object) => T;
      }
    ).exportFunction;
    const clone = (globalThis as unknown as { cloneInto?: <T>(value: T, target: object) => T }).cloneInto;
    // Firefox content scripts run in a separate Xray compartment; Gecko's LockManager
    // throws `Permission denied to access property "then"` unless the lock request,
    // options, callback, and returned Promise all live in the page compartment.
    const lockPromise =
      pageWindow?.navigator?.locks &&
      pageWindow.Promise &&
      typeof exportFn === 'function' &&
      typeof clone === 'function'
        ? pageWindow.navigator.locks.request(
            'dreamwalk-studio:' + location.pathname,
            clone({ ifAvailable: true }, pageWindow),
            exportFn(
              (lock: Lock | null) =>
                new pageWindow.Promise<void>(
                  exportFn((resolve: () => void, reject: (err: unknown) => void) => {
                    try {
                      requireSafe(lock);
                    } catch (err) {
                      reject(err instanceof Error ? err.message : String(err));
                      return;
                    }
                    run().then(resolve, err => reject(err instanceof Error ? err.message : String(err)));
                  }, pageWindow),
                ),
              pageWindow,
            ),
          )
        : navigator.locks.request('dreamwalk-studio:' + location.pathname, { ifAvailable: true }, async lock => {
            requireSafe(lock);
            await run();
          });
    void Promise.resolve(lockPromise).catch(pause);
  }
  try {
    if (!sameHistory(initial.snapshot) || usage() !== initial.count) return pause();
  } catch {
    return pause();
  }
  let last = initial.snapshot;
  if (!automatic) return acquire();
  show('Waiting for a completed response');
  let timer = 0;
  const observer = new MutationObserver(schedule);
  function schedule() {
    clearTimeout(timer);
    timer = window.setTimeout(() => {
      try {
        if (hostBusy()) return;
        guard();
        const current = inventory();
        if (sameHistory(last)) return;
        requireSafe(
          current.groups.length > last.groups.length &&
            JSON.stringify(current.groups.slice(0, last.groups.length)) === JSON.stringify(last.groups),
        );
        if (!current.groups.at(-1)?.complete) return;
        const count = usage();
        requireSafe(count !== undefined);
        last = current;
        if (!shouldClean(count, limits, false)) return;
        observer.disconnect();
        acquire();
      } catch {
        pause();
      }
    }, 300);
  }
  observer.observe(root, { childList: true });
  for (const el of document.querySelectorAll('.token-count-container, ms-run-button'))
    observer.observe(el, { childList: true, subtree: true, characterData: true, attributes: true });
  signal.addEventListener(
    'abort',
    () => {
      clearTimeout(timer);
      observer.disconnect();
    },
    { once: true },
  );
}
