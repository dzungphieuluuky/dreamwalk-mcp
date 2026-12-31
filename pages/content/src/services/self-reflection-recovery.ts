import {
  ASSISTANT_TURN_SELECTOR,
  hasEnvelopeCall,
  parseLiteralDirect,
} from '../render_prescript/src/parser/literalCommand';
import { subscribeDomHub, type DomHubEvent, type DomHubOptions } from '../core/dom-hub';
import { useAppState } from '../stores/appState';
import {
  MAX_CONSECUTIVE_RECOVERY_LOOPS,
  detectPlainTextToolCallFailure,
  extractSelfReflections,
} from '../../../../packages/core-parser/src/self-reflection';
import { hostBusy, isAutomationArmed, isInLatestTurn } from './automation-batch';
import { announceUnrunnableBlock } from './parse-error-announcer';
import { addSelfReflections, hydrateSelfReflections } from './self-reflection-store';

let consecutiveRecoveryLoops = 0;
let awaitingReflection = false;
let baselineTurnElement: Element | null = null;
let baselineTurnCount = 0;
let announcedPlainTextTurns = new WeakSet<Element>();
let extractedTurnText = new WeakMap<Element, string>();
const resetHooks = new Set<() => void>();
let deliveryPendingCheck: () => boolean = () => false;

export function registerDeliveryPendingCheck(check: () => boolean): () => void {
  deliveryPendingCheck = check;
  return () => {
    if (deliveryPendingCheck === check) deliveryPendingCheck = () => false;
  };
}

const BLOCK_TAGS = new Set([
  'P',
  'DIV',
  'LI',
  'BR',
  'BLOCKQUOTE',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'TR',
  'SECTION',
  'ARTICLE',
  'PRE',
]);

export function registerRecoveryResetHook(hook: () => void): () => void {
  resetHooks.add(hook);
  return () => {
    resetHooks.delete(hook);
  };
}

export function getRecoveryStreak(): number {
  return consecutiveRecoveryLoops;
}

export function isRecoveryCapped(): boolean {
  return consecutiveRecoveryLoops >= MAX_CONSECUTIVE_RECOVERY_LOOPS;
}

export function consumeRecoveryAttempt(): number | null {
  if (isRecoveryCapped()) return null;
  consecutiveRecoveryLoops += 1;
  return consecutiveRecoveryLoops;
}

export function resetRecoveryStreak(): void {
  consecutiveRecoveryLoops = 0;
}

export function resetRecoveryState(): void {
  consecutiveRecoveryLoops = 0;
  awaitingReflection = false;
  baselineTurnElement = null;
  baselineTurnCount = 0;
  announcedPlainTextTurns = new WeakSet<Element>();
  extractedTurnText = new WeakMap<Element, string>();
  for (const hook of resetHooks) {
    try {
      hook();
    } catch {
      // Ignore hook errors.
    }
  }
}

function getAssistantTurns(): NodeListOf<Element> | [] {
  if (typeof document === 'undefined') return [];
  try {
    return document.querySelectorAll(ASSISTANT_TURN_SELECTOR);
  } catch {
    return [];
  }
}

function findLatestAssistantTurn(): Element | null {
  const turns = getAssistantTurns();
  return turns.length > 0 ? turns[turns.length - 1]! : null;
}

function countAssistantTurns(): number {
  return getAssistantTurns().length;
}

function hasCardInTurn(turnElement: Element): boolean {
  return Boolean(turnElement.querySelector('.function-block, [data-dw-card-host]'));
}

export function markAwaitingReflection(): void {
  awaitingReflection = true;
  baselineTurnElement = findLatestAssistantTurn();
  baselineTurnCount = countAssistantTurns();
}

export function isAwaitingReflection(): boolean {
  return awaitingReflection;
}

function hasIncompleteCodeBlock(turnElement: Element): boolean {
  return Boolean(turnElement.querySelector('.aiModeUiCodeBlock__Container[data-complete="false"]'));
}

function shouldSkipElement(el: Element, skipPre: boolean): boolean {
  const tag = el.tagName;
  if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'ASIDE') return true;
  if (skipPre && tag === 'PRE') return true;
  if (el.id === 'mcp-popover-portal') return true;
  if (el.getAttribute('role') === 'complementary') return true;
  if (
    el.classList.contains('function-block') ||
    el.classList.contains('function-results-panel') ||
    el.classList.contains('AdmSkc') ||
    el.classList.contains('sUKAcb')
  ) {
    return true;
  }
  if (el.hasAttribute('data-dw-card-host') || el.hasAttribute('data-dreamwalk-ui')) return true;
  if (el instanceof HTMLElement && el.style?.display === 'none') return true;
  return false;
}

function isValidCompleteEnvelope(text: string): boolean {
  if (!hasEnvelopeCall(text)) return false;
  const parsed = parseLiteralDirect(text);
  return Boolean(parsed.complete && !parsed.error && parsed.tool);
}

function collectText(root: Element, skipPre: boolean, skipEnvelopePre = false): string {
  const parts: string[] = [];
  const walk = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      if (node.nodeValue) parts.push(node.nodeValue);
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    if (shouldSkipElement(el, skipPre)) return;
    if (skipEnvelopePre && el.tagName === 'PRE' && isValidCompleteEnvelope(el.textContent ?? '')) return;
    const tag = el.tagName;
    if (tag === 'BR') {
      parts.push('\n');
      return;
    }
    const isBlock = BLOCK_TAGS.has(tag);
    if (isBlock) parts.push('\n');
    for (let child = el.firstChild; child; child = child.nextSibling) walk(child);
    if (isBlock) parts.push('\n');
  };
  walk(root);
  return parts
    .join('')
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

export function extractTurnProseLines(turnElement: Element): string {
  return collectText(turnElement, true);
}

export function extractTurnVisibleTextForDrift(turnElement: Element): string {
  return collectText(turnElement, false, true);
}

export function flushPendingSelfReflectionsFromLatestTurn(): string[] {
  const latestTurn = findLatestAssistantTurn();
  if (!latestTurn) return [];
  const isNewTurn = latestTurn !== baselineTurnElement || countAssistantTurns() > baselineTurnCount;
  if (awaitingReflection && !isNewTurn) return [];

  const prose = extractTurnProseLines(latestTurn);
  const prev = extractedTurnText.get(latestTurn);
  if (prev === prose) {
    if (awaitingReflection && isNewTurn) awaitingReflection = false;
    return [];
  }
  extractedTurnText.set(latestTurn, prose);
  const reflections = extractSelfReflections(prose);
  if (reflections.length > 0) addSelfReflections(reflections);
  if (awaitingReflection && isNewTurn) awaitingReflection = false;
  return reflections;
}

export interface SelfReflectionObserverOptions {
  settleDebounceMs?: number;
  isHostBusy?: () => boolean;
  isDeliveryPending?: () => boolean;
  subscribeDom?: (listener: (event?: DomHubEvent) => void, options?: DomHubOptions) => () => void;
}

export class SelfReflectionObserver {
  private readonly settleDebounceMs: number;
  private readonly isHostBusy: () => boolean;
  private readonly isDeliveryPending: () => boolean;
  private readonly subscribeDom: (listener: (event?: DomHubEvent) => void, options?: DomHubOptions) => () => void;
  private unsubDom: (() => void) | null = null;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: SelfReflectionObserverOptions = {}) {
    this.settleDebounceMs = options.settleDebounceMs ?? 500;
    this.isHostBusy = options.isHostBusy ?? hostBusy;
    this.isDeliveryPending = options.isDeliveryPending ?? (() => deliveryPendingCheck());
    this.subscribeDom = options.subscribeDom ?? subscribeDomHub;
  }

  start(): void {
    if (this.unsubDom) return;
    this.unsubDom = this.subscribeDom(() => this.scheduleSettle(), {
      types: ['childList', 'characterData', 'attributes'],
      attributeFilter: ['data-complete'],
      throttleMs: 250,
    });
  }

  stop(): void {
    if (this.settleTimer !== null) {
      clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
    this.unsubDom?.();
    this.unsubDom = null;
  }

  private scheduleSettle(): void {
    if (this.settleTimer !== null) clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      this.onSettle();
    }, this.settleDebounceMs);
  }

  private onSettle(): void {
    if (this.isHostBusy()) {
      this.scheduleSettle();
      return;
    }
    const latestTurn = findLatestAssistantTurn();
    if (!latestTurn || !isInLatestTurn(latestTurn)) return;
    if (hasIncompleteCodeBlock(latestTurn)) return;

    if (awaitingReflection) {
      const isNewTurn = latestTurn !== baselineTurnElement || countAssistantTurns() > baselineTurnCount;
      if (isNewTurn) {
        flushPendingSelfReflectionsFromLatestTurn();
        awaitingReflection = false;
      }
    }

    const prefs = useAppState.getState().preferences;
    if (
      isAutomationArmed() &&
      prefs.autoExecute &&
      prefs.autoInsert &&
      !this.isDeliveryPending() &&
      !hasCardInTurn(latestTurn) &&
      !announcedPlainTextTurns.has(latestTurn)
    ) {
      const diagnosis = detectPlainTextToolCallFailure(extractTurnVisibleTextForDrift(latestTurn), false);
      if (diagnosis) {
        announcedPlainTextTurns.add(latestTurn);
        announceUnrunnableBlock({
          cardId: `plain-text-${Date.now()}`,
          message: diagnosis,
          reason: 'plain_text_unparsed',
          hostIsBusy: false,
          autoAllowed: true,
        });
      }
    }
  }
}

export const selfReflectionObserver = new SelfReflectionObserver();

export function initializeSelfReflectionObserver(): void {
  void hydrateSelfReflections();
  selfReflectionObserver.start();
}

export function cleanupSelfReflectionObserver(): void {
  selfReflectionObserver.stop();
}
