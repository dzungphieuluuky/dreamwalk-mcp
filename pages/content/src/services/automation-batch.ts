import { ASSISTANT_TURN_SELECTOR } from '../render_prescript/src/parser/literalCommand';
import { USER_TURN_SELECTOR } from './automation-delivery';
import {
  AutomationStateMachine,
  EPHEMERAL_SCOPE_PATHS,
  canPromoteConversation,
  normalizeConversationKey,
  waitForCondition,
  type CancelReason,
  type TurnSession,
} from '../../../../packages/core-automation/src/automation-machine';
import { record, type Context } from './diagnostics';
import type { ResultUsage } from '../types/plugins';
import type { GoogleRequest } from '../google-request';
import type { AdapterPlugin } from '../plugins/adapter-controller';
import { getAllCardHosts } from '../../../../packages/ui-cards/src/card-host';

export const automationMachine = new AutomationStateMachine();

export { EPHEMERAL_SCOPE_PATHS };

interface ArmedSession {
  key: string;
  origin: string;
  pathname: string;
  anchor?: Element | null;
  promoted?: boolean;
}

// Strictly in-memory per content-script tab — never persisted to storage.
let armedSession: ArmedSession | null = null;

function parseUrlParts(href: string): ArmedSession {
  try {
    const parsed = new URL(href);
    return { key: normalizeConversationKey(href), origin: parsed.origin, pathname: parsed.pathname };
  } catch {
    return {
      key: normalizeConversationKey(href),
      origin: typeof location !== 'undefined' ? location.origin : '',
      pathname: typeof location !== 'undefined' ? location.pathname : '/',
    };
  }
}

export function armAutomationSession(
  href = typeof location !== 'undefined' ? location.href : '',
  anchor?: Element | null,
): void {
  armedSession = { ...parseUrlParts(href), anchor: anchor ? lightAnchor(anchor) : null, promoted: false };
}

export function disarmAutomationSession(): void {
  armedSession = null;
}

export function syncAutomationArmingForUrl(href = typeof location !== 'undefined' ? location.href : ''): boolean {
  if (!armedSession) return false;
  const next = parseUrlParts(href);
  const dead = () => Boolean(armedSession!.anchor && !armedSession!.anchor.isConnected);
  if (next.key === armedSession.key) {
    if (armedSession.promoted && dead()) {
      armedSession = null;
      return false;
    }
    return true;
  }
  if (canPromoteConversation(armedSession.key, next.key)) {
    if (dead()) {
      armedSession = null;
      return false;
    }
    armedSession = { ...next, anchor: armedSession.anchor, promoted: true };
    return true;
  }
  armedSession = null;
  return false;
}

export function confirmPromotedSession(): void {
  if (armedSession?.promoted && (!armedSession.anchor || armedSession.anchor.isConnected)) {
    armedSession.promoted = false;
    armedSession.anchor = null;
  }
}

export function isAutomationArmed(href = typeof location !== 'undefined' ? location.href : ''): boolean {
  return syncAutomationArmingForUrl(href);
}

export function opaqueCallKey(rawId: string): string {
  const input = String(rawId || 'unknown');
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `call-${(hash >>> 0).toString(16)}`;
}

export const DEFAULT_STOP_SELECTORS: readonly string[] = [
  // Google AI Mode obfuscated stop button (retained as fallback until adapter provides one)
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
];

const extraStopSelectorSets = new Set<readonly string[]>();

export function registerStopSelectors(selectors: readonly string[]): () => void {
  const clean = selectors.filter(s => typeof s === 'string' && s.trim().length > 0);
  if (!clean.length) return () => {};
  extraStopSelectorSets.add(clean);
  return () => {
    extraStopSelectorSets.delete(clean);
  };
}

export function getStopSelector(): string {
  const combined = new Set<string>(DEFAULT_STOP_SELECTORS);
  for (const group of extraStopSelectorSets) {
    for (const sel of group) combined.add(sel);
  }
  return Array.from(combined).join(',');
}

export function hostBusy() {
  return Array.from(document.querySelectorAll(getStopSelector())).some(el => {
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
  signal?: AbortSignal,
) {
  const path = location.pathname;
  const draft = () => (input instanceof HTMLTextAreaElement ? input.value : input.textContent);
  const initial = draft();
  let clicked = false;
  let stopped = false;

  const outcome = await waitForCondition({
    timeoutMs: timeout,
    pollMs: 200,
    pauseWhileHidden: true,
    signal,
    observeTarget: input.closest('form') ?? document.body,
    check: () => {
      if (!input.isConnected || location.pathname !== path || draft() !== initial || !current()) {
        stopped = true;
        return true;
      }
      const button = find();
      if (button && enabled(button) && !hostBusy()) {
        button.click();
        clicked = true;
        return true;
      }
      return false;
    },
  });

  return outcome === 'met' && clicked && !stopped;
}

const lightAnchor = (node: Element): Element => {
  const root = node.getRootNode();
  return root instanceof ShadowRoot ? root.host : node;
};

export function currentTurnFilter() {
  const turns = document.querySelectorAll(ASSISTANT_TURN_SELECTOR);
  const latest = turns[turns.length - 1];
  if (latest) return (node: Element) => latest.contains(lightAnchor(node));

  // On flat hosts the last completed card is the only available boundary.
  const completed: Element[] = [];
  const seen = new Set<HTMLElement>();
  for (const h of getAllCardHosts()) {
    if (!h.host.isConnected) continue;
    seen.add(h.card);
    if (h.card.classList.contains('exec-success') || h.card.classList.contains('exec-error')) {
      completed.push(h.host);
    }
  }
  document.querySelectorAll<HTMLElement>('.function-block.exec-success, .function-block.exec-error').forEach(el => {
    if (!seen.has(el)) completed.push(el);
  });
  const last = completed[completed.length - 1];
  return (node: Element) => {
    const target = lightAnchor(node);
    return (
      !last || last.contains(target) || Boolean(last.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING)
    );
  };
}

export function isInLatestTurn(node: Element): boolean {
  const anchor = lightAnchor(node);
  if (!anchor.isConnected || !currentTurnFilter()(anchor)) return false;
  const u = document.querySelectorAll(USER_TURN_SELECTOR);
  const last = u[u.length - 1];
  return !last || !(anchor.compareDocumentPosition(last) & Node.DOCUMENT_POSITION_FOLLOWING);
}

export class AutomationBatch {
  trace?: Context;
  path = location.pathname;
  url = location.href;
  conversationKey = normalizeConversationKey(location.href);
  readonly controller: AbortController;
  readonly signal: AbortSignal;
  readonly generation: number;
  readonly session?: TurnSession;
  validTurn?: () => boolean;
  googleRequest?: GoogleRequest;
  receipt = '';
  receiptUsage: ResultUsage[] = [];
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
  private exclusiveTail = Promise.resolve();
  private readonly activeReads = new Set<Promise<void>>();
  private readonly laneTails = new Map<string, Promise<void>>();
  private activeReadSlots = 0;
  private readonly readWaiters: Array<() => void> = [];

  private updateExecutions(): void {
    this.executions = Promise.allSettled([this.exclusiveTail, ...this.activeReads]).then(() => {});
  }

  scheduleExecution(
    opts: { concurrent: boolean; laneKey?: string | null; maxConcurrency?: number },
    fn: () => Promise<void>,
  ): Promise<void> {
    const maxConcurrency = Math.max(1, Math.floor(opts.maxConcurrency ?? 4));
    if (!opts.concurrent) {
      const priorExclusive = this.exclusiveTail;
      const priorReads = Array.from(this.activeReads);
      const task = Promise.allSettled([priorExclusive, ...priorReads]).then(fn);
      this.exclusiveTail = task.then(
        () => {},
        () => {},
      );
      this.updateExecutions();
      return task;
    }

    const barrier = this.exclusiveTail;
    const laneKey = opts.laneKey ?? null;
    const prevLane = laneKey ? this.laneTails.get(laneKey) : undefined;

    const task = (async () => {
      await barrier;
      if (prevLane) await prevLane;
      if (this.activeReadSlots < maxConcurrency) {
        this.activeReadSlots++;
      } else {
        await new Promise<void>(resolve => this.readWaiters.push(resolve));
      }
      try {
        await fn();
      } finally {
        const next = this.readWaiters.shift();
        if (next) next();
        else this.activeReadSlots--;
      }
    })();

    const settled = task.then(
      () => {},
      () => {},
    );
    this.activeReads.add(settled);
    if (laneKey) this.laneTails.set(laneKey, settled);
    void settled.finally(() => {
      this.activeReads.delete(settled);
      if (laneKey && this.laneTails.get(laneKey) === settled) {
        this.laneTails.delete(laneKey);
      }
    });
    this.updateExecutions();
    return task;
  }

  constructor(session?: TurnSession) {
    this.session = session;
    this.controller = session?.controller ?? new AbortController();
    this.signal = this.controller.signal;
    this.generation = session?.generation ?? 0;
  }

  promoteIfPossible(href = location.href): boolean {
    if (!canPromoteConversation(this.conversationKey, href)) return false;
    this.conversationKey = normalizeConversationKey(href);
    this.url = href;
    try {
      this.path = new URL(href).pathname;
    } catch {
      this.path = location.pathname;
    }
    return true;
  }

  get current() {
    this.promoteIfPossible();
    return (
      active === this &&
      !this.signal.aborted &&
      this.conversationKey === normalizeConversationKey(location.href) &&
      (this.validTurn?.() ?? true)
    );
  }

  get busy() {
    if (this.pending || hostBusy()) return true;
    const inTurn = currentTurnFilter();
    const seen = new Set<HTMLElement>();
    for (const h of getAllCardHosts()) {
      if (!h.host.isConnected) continue;
      seen.add(h.card);
      if (h.card.classList.contains('exec-running')) return true;
      if (h.card.classList.contains('function-loading') && inTurn(h.host)) return true;
    }
    if (document.querySelector('.function-block.exec-running')) return true;
    return Array.from(document.querySelectorAll<HTMLElement>('.function-block.function-loading')).some(
      el => !seen.has(el) && inTurn(el),
    );
  }
}

let active: AutomationBatch | undefined;
let cancelling = false;

export function retireAutomationBatch() {
  clearTimeout(active?.timer);
  active = undefined;
}

export function cancelAutomation(reason?: CancelReason) {
  if (cancelling) return;
  cancelling = true;
  try {
    const navigated = active
      ? active.conversationKey !== normalizeConversationKey(location.href) &&
        !canPromoteConversation(active.conversationKey, location.href)
      : false;
    const cancelReason: CancelReason = reason ?? (navigated ? 'navigation' : 'user_abort');
    if (cancelReason === 'navigation') syncAutomationArmingForUrl();
    if (active?.trace && (active.pending || active.timer || !active.signal.aborted)) {
      record(active.trace, cancelReason === 'navigation' ? 'navigation' : 'cancelled');
    }
    clearTimeout(active?.timer);
    const prev = active;
    active = undefined;
    if (prev && !prev.controller.signal.aborted) {
      if (
        automationMachine.activeTurn &&
        automationMachine.activeTurn === prev.session &&
        !automationMachine.activeTurn.outcome
      ) {
        automationMachine.cancelTurn(cancelReason);
      } else {
        prev.controller.abort(cancelReason);
      }
    } else if (reason && automationMachine.activeTurn && !automationMachine.activeTurn.outcome) {
      automationMachine.cancelTurn(reason);
    }
  } finally {
    cancelling = false;
  }
}

export function activeAutomationBatch(): AutomationBatch | undefined {
  return active?.current ? active : undefined;
}

// A new call cannot join an already submitted turn or confirm the previous result.
export function retireUnconfirmedSubmission() {
  const turn = automationMachine.activeTurn;
  if (turn?.deliveryStage !== 'submitted' || turn.outcome) return;
  automationMachine.settleTurn('completed', 'receipt_unconfirmed');
  turn.controller.abort('superseded');
  retireAutomationBatch();
}

export function automationBatch() {
  retireUnconfirmedSubmission();
  if (!active?.current) {
    if (active) cancelAutomation();
    const existing = automationMachine.activeTurn;
    const session =
      existing &&
      !existing.outcome &&
      !existing.signal.aborted &&
      existing.conversationKey === normalizeConversationKey(location.href)
        ? existing
        : automationMachine.beginTurn(normalizeConversationKey(location.href));
    active = new AutomationBatch(session);
  }
  return active;
}
