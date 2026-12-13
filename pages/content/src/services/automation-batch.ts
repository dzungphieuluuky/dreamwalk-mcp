import { attachmentsReady } from '../../../../packages/host-adapters/src/result-attachments';
import type { AdapterPlugin } from '../plugins/plugin-types';

const stopSelector = [
  '[data-testid="stop-button"]',
  '[data-test-id="stop-button"]',
  '#stop-message-button',
  'button.stop-button',
  'button[aria-label="Stop" i]',
  '[aria-label^="Stop generating" i]',
  '[aria-label^="Stop response" i]',
  '[aria-label^="Stop streaming" i]',
  '[data-is-streaming="true"]',
].join(',');

export function hostBusy() {
  return Array.from(document.querySelectorAll(stopSelector)).some(el => el.getClientRects().length > 0);
}

function enabled(button: Element) {
  return (
    !!button.getClientRects().length &&
    !button.matches(
      ':disabled, [disabled], [aria-disabled="true"], .disabled, .ds-button--disabled, [aria-label="Dictation"]',
    )
  );
}

// Re-query after a remount. Never keep a repeating click timer or fall back to Enter on a disabled control.
export async function clickWhenReady(find: () => HTMLButtonElement | null, input: HTMLElement, timeout: number) {
  const path = location.pathname;
  const deadline = Date.now() + timeout;
  const draft = () => (input instanceof HTMLTextAreaElement ? input.value : input.textContent);
  const initial = draft();
  while (input.isConnected && location.pathname === path && draft() === initial && !hostBusy()) {
    const button = find();
    if (button && enabled(button)) {
      button.click();
      return true;
    }
    if (Date.now() >= deadline) break;
    await new Promise(resolve => window.setTimeout(resolve, 200));
  }
  return false;
}

export function composerReady(adapter: AdapterPlugin, files: string[]) {
  const anchors = adapter.getChipAnchors?.();
  if (!anchors || hostBusy()) return false;
  const { input, submitButtonSelector } = anchors;
  if (!input.isConnected || !input.getClientRects().length) return false;
  if (!attachmentsReady(files, anchors.container)) return false;
  // Match the same selector priority used by the adapters.
  for (const selector of submitButtonSelector.split(', ')) {
    const button = document.querySelector(selector);
    if (button) return enabled(button);
  }
  return false;
}

export class AutomationBatch {
  readonly path = location.pathname;
  pending = 0;
  revision = 0;
  failed = false;
  interrupted = false;
  files: string[] = [];
  adapter?: AdapterPlugin;
  timer?: number;
  writes = Promise.resolve();
  executions = Promise.resolve();

  get current() {
    return active === this && this.path === location.pathname;
  }

  get busy() {
    if (this.pending || hostBusy()) return true;
    // A half-rendered card in an older response must not block a new response.
    const last = Array.from(
      document.querySelectorAll('.function-block.exec-success, .function-block.exec-error'),
    ).pop();
    const response = last?.closest(
      '[data-message-author-role="assistant"], [data-turn-role="Model"], model-response, [data-role="assistant"]',
    );
    return Array.from(document.querySelectorAll('.function-block.function-loading, .function-block.exec-running')).some(
      card =>
        !last || response?.contains(card) || !!(last.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING),
    );
  }
}

let active: AutomationBatch | undefined;

export function cancelAutomation() {
  clearTimeout(active?.timer);
  active = undefined;
}

export function automationBatch() {
  if (!active?.current) {
    cancelAutomation();
    active = new AutomationBatch();
  }
  return active;
}

export function watchUserActions() {
  const controller = new AbortController();
  const interrupt = (event: Event) => {
    if (!active || !event.isTrusted || !(event.target instanceof Element)) return;
    if (event.type === 'click') {
      const selector = active.adapter?.getChipAnchors?.()?.submitButtonSelector;
      if (event.target.closest(stopSelector)) {
        active.interrupted = true;
        clearTimeout(active.timer);
        return;
      }
      if (!event.target.closest(selector || 'button[type="submit"], [data-testid="send-button"], #send-message-button'))
        return;
    } else if (!event.target.closest('textarea, [contenteditable="true"], [role="textbox"]')) return;
    if (event instanceof KeyboardEvent && (event.key !== 'Enter' || event.shiftKey || event.isComposing)) return;
    if (event.type === 'beforeinput') {
      active.interrupted = true;
      clearTimeout(active.timer);
    } else cancelAutomation();
  };
  const options = { capture: true, signal: controller.signal };
  for (const name of ['beforeinput', 'keydown', 'click']) document.addEventListener(name, interrupt, options);
  window.addEventListener('popstate', cancelAutomation, options);
  window.addEventListener('pagehide', cancelAutomation, options);
  return () => {
    controller.abort();
    cancelAutomation();
  };
}
