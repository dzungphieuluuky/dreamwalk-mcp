import { record, type Context } from './diagnostics';
import type { AdapterPlugin } from '../plugins/plugin-types';

const stopSelector = [
  'button[data-xid="ljhwxf"]',
  '[data-testid="stop-button"]',
  '[data-test-id="stop-button"]',
  '#stop-message-button',
  'button.stop-button',
  'button:has(mat-icon[fonticon="stop"])',
  'button:has(mat-icon[data-mat-icon-name="stop"])',
  'button[aria-label="Stop" i]',
  '[aria-label^="Stop generating" i]',
  '[aria-label^="Stop response" i]',
  '[aria-label^="Stop streaming" i]',
  '[data-is-streaming="true"]',
].join(',');

export function hostBusy() {
  return Array.from(document.querySelectorAll(stopSelector)).some(el => {
    if (!el.getClientRects().length) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0';
  });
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
export async function clickWhenReady(
  find: () => HTMLButtonElement | null,
  input: HTMLElement,
  timeout: number,
  current: () => boolean = () => !hostBusy(),
) {
  const path = location.pathname;
  const deadline = Date.now() + timeout;
  const draft = () => (input instanceof HTMLTextAreaElement ? input.value : input.textContent);
  const initial = draft();
  while (input.isConnected && location.pathname === path && draft() === initial && current()) {
    const button = find();
    if (button && enabled(button) && !hostBusy()) {
      button.click();
      return true;
    }
    if (Date.now() >= deadline) break;
    await new Promise(resolve => window.setTimeout(resolve, 200));
  }
  return false;
}


export class AutomationBatch {
  trace?: Context;
  readonly path = location.pathname;
  readonly url = location.href;
  validTurn?: () => boolean;
  receipt = '';
  readonly pendingBlocks = new Set<string>();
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
    return active === this && this.path === location.pathname && (this.validTurn?.() ?? true);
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
  if (active?.trace && (active.pending || active.timer)) {
    record(active.trace, active.url === location.href ? 'cancelled' : 'navigation');
  }
  clearTimeout(active?.timer);
  active = undefined;
}

export function activeAutomationBatch(): AutomationBatch | undefined {
  return active?.current ? active : undefined;
}

export function automationBatch() {
  if (!active?.current) {
    cancelAutomation();
    active = new AutomationBatch();
  }
  return active;
}

