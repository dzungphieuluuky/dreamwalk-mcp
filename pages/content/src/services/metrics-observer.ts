import { ASSISTANT_TURN_SELECTOR, stripInjectedNoise } from '../render_prescript/src/parser/literalCommand';
import { estimateTextTokens, tokenLedger } from './token-ledger';
import type { ResultUsage } from '../types/plugins';
import { countUserTurns } from './automation-delivery';
import { hostBusy } from './automation-batch';
import { subscribeDomHub, type DomHubEvent, type DomHubOptions } from '../core/dom-hub';
import {
  canPromoteConversation,
  normalizeConversationKey,
} from '../../../../packages/core-automation/src/conversation-scope';
import { usage as readAiStudioTokens } from '../plugins/adapters/aistudio-cleanup';

export type ClientMetricPayload =
  | {
      kind: 'llm_turn';
      site: string;
      adapter?: string;
      ttftMs: number;
      generationMs: number;
      estOutputTokens: number;
      tokensPerSec: number;
      contextTokens?: number;
    }
  | {
      kind: 'delivery';
      site: string;
      adapter?: string;
      rawChars: number;
      deliveredChars: number;
      estInputTokens?: number;
      estRawTokens?: number;
      sessionEstTokens?: number;
      deliveryMode?: string;
    };

export interface MetricsObserverOptions {
  now?: () => number;
  emit?: (payload: Record<string, unknown>) => void;
  subscribeDom?: (listener: (event: DomHubEvent) => void, options?: DomHubOptions) => () => void;
  isHostBusy?: () => boolean;
  readContextTokens?: () => number | undefined;
  site?: string;
  adapter?: string;
  getAdapter?: () => string | undefined;
  settleDebounceMs?: number;
  ttftTimeoutMs?: number;
  dedupeWindowMs?: number;
}

const NOISE_SELECTOR = '.function-block, #mcp-popover-portal, [data-dreamwalk-ui]';
const COMPOSER_SELECTOR = 'textarea, [contenteditable="true"], [role="textbox"]';
const SEND_BUTTON_SELECTOR =
  '[data-testid="send-button"], [data-test-id="send-button"], button[type="submit"], button[aria-label*="Send" i]';
const FILE_CHIP_SELECTOR = '[data-testid*="file" i], [data-testid*="attachment" i], .file-chip, ms-file-chunk';

const currentSite = () => (typeof location !== 'undefined' ? location.hostname : '');

function sendToBackground(event: Record<string, unknown>): void {
  try {
    const rt = (globalThis as { chrome?: typeof chrome }).chrome?.runtime;
    if (typeof rt?.sendMessage === 'function') {
      void Promise.resolve(rt.sendMessage({ type: 'mcp:metrics', event })).catch(() => {});
    }
  } catch {
    // Best-effort telemetry must never interrupt host page flows.
  }
}

function defaultReadContextTokens(): number | undefined {
  try {
    return typeof location !== 'undefined' && location.hostname === 'aistudio.google.com'
      ? readAiStudioTokens()
      : undefined;
  } catch {
    return undefined;
  }
}

const isNoise = (el: Element): boolean => Boolean(el.closest(NOISE_SELECTOR));
const isNonModelTurn = (el: Element): boolean => {
  if (el.tagName.toLowerCase() !== 'ms-chat-turn') return false;
  const roleEl = el.querySelector('[data-turn-role]');
  return Boolean(roleEl && roleEl.getAttribute('data-turn-role') !== 'Model');
};
const cleanText = (el: Element): string => {
  if (isNoise(el)) return '';
  if (el.childElementCount > 0 && el.querySelector(NOISE_SELECTOR)) {
    const clone = el.cloneNode(true) as Element;
    for (const node of clone.querySelectorAll(NOISE_SELECTOR)) node.remove();
    return stripInjectedNoise(clone).trim();
  }
  return stripInjectedNoise(el).trim();
};
const cleanTextLen = (el: Element): number => cleanText(el).length;

function composerText(el: Element): string {
  return el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement
    ? el.value
    : ((el instanceof HTMLElement ? el.innerText : undefined) ?? el.textContent ?? '');
}

function hasSendableContent(form: HTMLFormElement | null): boolean {
  if (!form) return true;
  const composer = form.querySelector(COMPOSER_SELECTOR);
  if (composer && composerText(composer).trim()) return true;
  const fileInputs = form.querySelectorAll<HTMLInputElement>('input[type="file"]');
  for (const input of fileInputs) if (input.files && input.files.length > 0) return true;
  return Boolean(form.querySelector(FILE_CHIP_SELECTOR));
}

function collectAssistantCandidates(event: DomHubEvent): Element[] {
  const seen = new Set<Element>();
  const add = (node: Node) => {
    const el = node instanceof Element ? node : node.parentElement;
    if (!el || isNoise(el)) return;
    const owner = el.closest(ASSISTANT_TURN_SELECTOR);
    if (owner && !isNoise(owner) && !isNonModelTurn(owner)) seen.add(owner);
    if (node instanceof Element) {
      for (const match of node.querySelectorAll(ASSISTANT_TURN_SELECTOR)) {
        if (!isNoise(match) && !isNonModelTurn(match)) seen.add(match);
      }
    }
  };
  for (const n of event.addedNodes) add(n);
  for (const t of event.changedTargets) add(t);
  return Array.from(seen);
}

export class MetricsObserver {
  private readonly now: () => number;
  private readonly emit: (payload: Record<string, unknown>) => void;
  private readonly subscribeDom: (listener: (event: DomHubEvent) => void, options?: DomHubOptions) => () => void;
  private readonly isHostBusy: () => boolean;
  private readonly readContextTokens: () => number | undefined;
  private readonly siteOverride?: string;
  private readonly adapterOverride?: string;
  private adapterResolver?: () => string | undefined;
  private readonly settleDebounceMs: number;
  private readonly ttftTimeoutMs: number;
  private readonly dedupeWindowMs: number;

  private phase: 'idle' | 'waiting_t1' | 'settling' = 'idle';
  private t0 = 0;
  private t1 = 0;
  private lastTokenAt = 0;
  private lastTextLen = 0;
  private convKey = '';
  private prevNodes = new Set<Element>();
  private prevLastNode: Element | null = null;
  private prevLastLen = 0;
  private baseTextLen = 0;
  private activeNode: Element | null = null;
  private unsubImmediate: (() => void) | null = null;
  private unsubSettle: (() => void) | null = null;
  private ttftTimer: ReturnType<typeof setTimeout> | null = null;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private listenersAttached = false;
  private pendingInput?: {
    input: Element;
    userTurns: number;
    chars: number;
    tokens: number;
    usage: ResultUsage[];
  };

  private readonly onSubmit = (e: Event) => {
    if (!e.isTrusted || !(e.target instanceof HTMLFormElement)) return;
    const input = e.target.querySelector(COMPOSER_SELECTOR);
    if (input && !isNoise(input)) this.markPromptSubmitted('manual', input);
  };
  private readonly onKeydown = (e: Event) => {
    const ke = e as KeyboardEvent;
    if (!ke.isTrusted || ke.key !== 'Enter' || ke.shiftKey || ke.isComposing) return;
    const target = ke.target instanceof Element ? ke.target : null;
    const composer = target?.closest(COMPOSER_SELECTOR);
    if (composer && !isNoise(composer) && composerText(composer).trim()) this.markPromptSubmitted('manual', composer);
  };
  private readonly onClick = (e: Event) => {
    if (!e.isTrusted) return;
    const target = e.target instanceof Element ? e.target : null;
    const btn = target?.closest(SEND_BUTTON_SELECTOR);
    if (!btn || isNoise(btn) || btn.matches(':disabled, [disabled], [aria-disabled="true"]')) return;
    const form = btn.closest('form');
    if (hasSendableContent(form))
      this.markPromptSubmitted('manual', (form ?? document).querySelector(COMPOSER_SELECTOR));
  };

  constructor(options: MetricsObserverOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.emit = options.emit ?? sendToBackground;
    this.subscribeDom = options.subscribeDom ?? subscribeDomHub;
    this.isHostBusy = options.isHostBusy ?? hostBusy;
    this.readContextTokens = options.readContextTokens ?? defaultReadContextTokens;
    this.siteOverride = options.site;
    this.adapterOverride = options.adapter;
    this.adapterResolver = options.getAdapter;
    this.settleDebounceMs = options.settleDebounceMs ?? 400;
    this.ttftTimeoutMs = options.ttftTimeoutMs ?? 60_000;
    this.dedupeWindowMs = options.dedupeWindowMs ?? 300;
  }

  setAdapterResolver(resolver?: () => string | undefined): void {
    this.adapterResolver = resolver;
  }

  getSite(): string {
    return this.siteOverride ?? currentSite();
  }

  getAdapter(): string | undefined {
    return this.adapterOverride ?? this.adapterResolver?.();
  }

  initialize(): void {
    if (this.listenersAttached || typeof document === 'undefined') return;
    this.listenersAttached = true;
    document.addEventListener('submit', this.onSubmit, true);
    document.addEventListener('keydown', this.onKeydown, true);
    document.addEventListener('click', this.onClick, true);
  }

  cleanup(): void {
    this.cancelPending();
    if (!this.listenersAttached || typeof document === 'undefined') return;
    document.removeEventListener('submit', this.onSubmit, true);
    document.removeEventListener('keydown', this.onKeydown, true);
    document.removeEventListener('click', this.onClick, true);
    this.listenersAttached = false;
  }

  dispose(): void {
    this.cleanup();
  }

  confirmPrompt(): void {
    const pending = this.pendingInput;
    if (!pending) return;
    this.pendingInput = undefined;
    const key = normalizeConversationKey(location.href);
    if (key !== this.convKey && !canPromoteConversation(this.convKey, key)) return;
    let { chars, tokens } = pending;
    let savedChars = 0;
    let savedTokens = 0;
    for (const item of pending.usage) {
      chars += item.fileChars;
      tokens += item.fileTokens;
      savedChars += item.savedChars;
      savedTokens += item.savedTokens;
    }
    tokenLedger.trackConversation(location.href);
    tokenLedger.addChars(chars, tokens);
    this.emit({
      kind: 'delivery',
      site: this.getSite(),
      adapter: this.getAdapter(),
      deliveredChars: chars,
      rawChars: chars + savedChars,
      estInputTokens: tokens,
      estRawTokens: tokens + savedTokens,
      deliveryMode: pending.usage[0]?.mode ?? 'prompt',
      sessionEstTokens: tokenLedger.effectiveTokens,
    });
  }

  markPromptSubmitted(_source: 'auto' | 'manual', input?: Element | null, usage: ResultUsage[] = []): void {
    const now = this.now();
    const duplicate = this.phase === 'waiting_t1' && now - this.t0 < this.dedupeWindowMs;
    const text = input ? composerText(input) : '';
    const tokens = estimateTextTokens(text);
    const pending = this.pendingInput;
    // A host may enable Send well after the chips were flushed.
    if (
      !usage.length &&
      pending?.usage.length &&
      pending.input === input &&
      pending.chars === text.length &&
      pending.tokens === tokens
    ) {
      usage = pending.usage;
    }
    if (this.phase === 'settling') this.finishTurn();
    else if (!duplicate) this.cancelPending();
    if (input && (!duplicate || usage.length || !this.pendingInput)) {
      if (text.trim()) {
        this.pendingInput = { input, userTurns: countUserTurns(), chars: text.length, tokens, usage };
      }
    }
    if (duplicate) return;

    const existing = typeof document !== 'undefined' ? document.querySelectorAll(ASSISTANT_TURN_SELECTOR) : [];
    const prevNodes = new Set<Element>();
    let last: Element | null = null;
    for (const node of existing) {
      if (isNoise(node) || isNonModelTurn(node)) continue;
      prevNodes.add(node);
      last = node;
    }

    this.phase = 'waiting_t1';
    this.t0 = now;
    this.t1 = 0;
    this.lastTokenAt = 0;
    this.lastTextLen = 0;
    this.convKey = typeof location !== 'undefined' ? normalizeConversationKey(location.href) : '';
    this.prevNodes = prevNodes;
    this.prevLastNode = last;
    this.prevLastLen = last ? cleanTextLen(last) : 0;
    this.baseTextLen = 0;
    this.activeNode = null;

    this.ttftTimer = setTimeout(() => {
      if (this.phase === 'waiting_t1') this.cancelPending();
    }, this.ttftTimeoutMs);

    this.unsubImmediate = this.subscribeDom(event => this.onT1Mutation(event), {
      types: ['childList', 'characterData'],
      immediate: true,
    });
  }

  cancelPending(): void {
    if (this.ttftTimer !== null) {
      clearTimeout(this.ttftTimer);
      this.ttftTimer = null;
    }
    if (this.settleTimer !== null) {
      clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
    this.unsubImmediate?.();
    this.unsubImmediate = null;
    this.unsubSettle?.();
    this.unsubSettle = null;
    this.phase = 'idle';
    this.pendingInput = undefined;
    this.activeNode = null;
    this.prevNodes.clear();
    this.prevLastNode = null;
    this.baseTextLen = 0;
  }

  private onT1Mutation(event: DomHubEvent): void {
    if (this.phase !== 'waiting_t1') return;
    const key = typeof location !== 'undefined' ? normalizeConversationKey(location.href) : '';
    if (this.convKey && key !== this.convKey && !canPromoteConversation(this.convKey, key)) {
      this.cancelPending();
      return;
    }
    const pending = this.pendingInput;
    if (pending && !composerText(pending.input).trim() && countUserTurns() > pending.userTurns) this.confirmPrompt();
    let matched: Element | null = null;
    let matchedLen = 0;
    for (const el of collectAssistantCandidates(event)) {
      const len = cleanTextLen(el);
      if (len <= 0) continue;
      if (!this.prevNodes.has(el) || (el === this.prevLastNode && len > this.prevLastLen)) {
        matched = el;
        matchedLen = len;
        break;
      }
    }
    if (!matched) return;
    if (pending && !composerText(pending.input).trim()) this.confirmPrompt();

    const t1 = this.now();
    this.t1 = t1;
    this.lastTokenAt = t1;
    this.baseTextLen = matched === this.prevLastNode ? this.prevLastLen : 0;
    this.lastTextLen = matchedLen;
    this.activeNode = matched;
    this.phase = 'settling';

    // Immediately drop the synchronous DomHub listener for zero steady-state overhead.
    this.unsubImmediate?.();
    this.unsubImmediate = null;
    if (this.ttftTimer !== null) {
      clearTimeout(this.ttftTimer);
      this.ttftTimer = null;
    }

    this.unsubSettle = this.subscribeDom(() => this.onSettleMutation(), {
      types: ['childList', 'characterData'],
      throttleMs: 250,
    });
    this.scheduleSettle();
  }

  private onSettleMutation(): void {
    if (this.phase !== 'settling' || !this.activeNode) return;
    const len = cleanTextLen(this.activeNode);
    if (len > this.lastTextLen) {
      this.lastTextLen = len;
      this.lastTokenAt = this.now();
    }
    this.scheduleSettle();
  }

  private scheduleSettle(): void {
    if (this.settleTimer !== null) clearTimeout(this.settleTimer);
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      if (this.phase !== 'settling') return;
      if (this.isHostBusy()) {
        this.scheduleSettle();
        return;
      }
      this.finishTurn();
    }, this.settleDebounceMs);
  }

  private finishTurn(): void {
    const fullText = this.activeNode ? cleanText(this.activeNode) : '';
    const rawChars = Math.max(this.lastTextLen, fullText.length);
    const chars = Math.max(0, rawChars - this.baseTextLen);
    const turnText = fullText.length > this.baseTextLen ? fullText.slice(this.baseTextLen) : '';
    const ttftMs = Math.max(0, Math.round(this.t1 - this.t0));
    const generationMs = Math.max(0, Math.round(this.lastTokenAt - this.t1));
    const estOutputTokens = turnText.length > 0 ? estimateTextTokens(turnText) : chars > 0 ? Math.ceil(chars / 4) : 0;
    const tokensPerSec =
      generationMs >= 50 && estOutputTokens > 0 ? Math.round((estOutputTokens / (generationMs / 1000)) * 100) / 100 : 0;
    const contextTokens = this.readContextTokens();
    if (typeof location !== 'undefined') tokenLedger.trackConversation(location.href);
    if (chars > 0) tokenLedger.addChars(chars, estOutputTokens);
    if (contextTokens !== undefined) tokenLedger.anchorContextTokens(contextTokens);
    const adapter = this.getAdapter();
    this.cancelPending();
    this.emit({
      kind: 'llm_turn',
      site: this.getSite(),
      ...(adapter ? { adapter } : {}),
      ttftMs,
      generationMs,
      estOutputTokens,
      tokensPerSec,
      ...(contextTokens !== undefined ? { contextTokens } : {}),
    });
  }
}

export const metricsObserver = new MetricsObserver();

export function initializeMetricsObserver(): void {
  metricsObserver.initialize();
}

export function cleanupMetricsObserver(): void {
  metricsObserver.cleanup();
}

export function reportDeliveryMetrics(payload: {
  rawChars: number;
  deliveredChars: number;
  sessionEstTokens?: number;
  deliveryMode?: string;
}): void {
  const adapter = metricsObserver.getAdapter();
  sendToBackground({
    kind: 'delivery',
    site: metricsObserver.getSite(),
    ...(adapter ? { adapter } : {}),
    rawChars: payload.rawChars,
    deliveredChars: payload.deliveredChars,
    ...(payload.sessionEstTokens !== undefined ? { sessionEstTokens: payload.sessionEstTokens } : {}),
    ...(payload.deliveryMode ? { deliveryMode: payload.deliveryMode } : {}),
  });
}
