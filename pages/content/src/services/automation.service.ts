import {
  normalizeConversationKey,
  waitForCondition,
  type AutomationStateMachine,
  type CancelReason,
  type TurnSnapshot,
} from '../../../../packages/core-automation/src/automation-machine';
import { deliveries, previews, record, type Context } from './diagnostics';
import { resultFilename } from './result-filename';
import { createLogger } from '@extension/shared/lib/logger';
import { useUIStore } from '../stores/ui.store';
import { useAdapterStore } from '../stores/adapter.store';
import type { AdapterHealthReport } from '../../../../packages/host-adapters/src/health';
import { ResultDedup, toResultMarkdown } from './result-markdown';
import { fetchHintMarkdown, resultArtifacts } from './result-artifacts';
import { ResultDeltaTracker } from './result-delta';
import { tokenLedger } from './token-ledger';
import { withResultTrailer } from './result-trailer';
import {
  activeAutomationBatch,
  automationMachine,
  cancelAutomation,
  disarmAutomationSession,
  hostBusy,
  isAutomationArmed,
  opaqueCallKey,
  retireAutomationBatch,
  syncAutomationArmingForUrl,
} from './automation-batch';
import {
  clearCardCountdown,
  formatLifecycleStatus,
  openTraceViewer,
  renderLifecyclePill,
  showActionStrip,
  showCardCountdown,
} from '../render_prescript/src/renderer/cardTransparency';

const logger = createLogger('AutomationService');

type AttachmentOutcome = 'attached' | 'failed' | 'unknown';

export interface ToolExecutionCompleteDetail {
  result?: string;
  isFileAttachment?: boolean;
  file?: File;
  fileName?: string;
  confirmationText?: string;
  skipAutoInsertCheck?: boolean;
  diagnosis?: string;
  callId?: string;
  functionName?: string;
}

export interface AutomationState {
  autoInsert: boolean;
  autoSubmit: boolean;
  autoExecute: boolean;
  autoInsertDelay: number;
  autoSubmitDelay: number;
  autoExecuteDelay: number;
  autoDiscovery: boolean;
}

const USER_TURN_SELECTOR = [
  '[data-message-author-role="user"]',
  '[data-turn-role="User"]',
  '[data-testid="user-message"]',
  'user-query',
].join(',');

function countUserTurns(): number {
  try {
    return document.querySelectorAll(USER_TURN_SELECTOR).length;
  } catch {
    return 0;
  }
}

function getComposerInput(plugin?: {
  getChipAnchors?: () => { input?: HTMLElement | null } | null;
}): HTMLElement | null {
  try {
    const anchored = plugin?.getChipAnchors?.()?.input;
    if (anchored) return anchored;
  } catch {
    // fallback below
  }
  return document.querySelector<HTMLElement>(
    '#prompt-textarea, textarea[placeholder], form textarea, [contenteditable="true"], [role="textbox"]',
  );
}

function isComposerClear(plugin?: { getChipAnchors?: () => { input?: HTMLElement | null } | null }): boolean {
  const input = getComposerInput(plugin);
  if (!input) return true;
  const text =
    input instanceof HTMLTextAreaElement || input instanceof HTMLInputElement ? input.value : input.textContent;
  if (text?.trim()) return false;
  const form = input.closest('form');
  if (form) {
    const fileInput = form.querySelector<HTMLInputElement>('input[type="file"]');
    if (fileInput && (fileInput.value || (fileInput.files && fileInput.files.length > 0))) return false;
    if (form.querySelector('.chip')) return false;
  }
  return true;
}

export class AutomationService {
  private static instance: AutomationService | null = null;
  public readonly machine: AutomationStateMachine = automationMachine;
  private isInitialized = false;
  private eventListener: ((event: Event) => void) | null = null;
  private userEditListener: ((event: Event) => void) | null = null;
  private navListener: (() => void) | null = null;
  private navApiListener: (() => void) | null = null;
  private navPollTimer: number | null = null;
  private pendingSubmitTimer: number | null = null;
  private pendingSubmitAbort: AbortController | null = null;
  private activeSubmitCountdownCard: HTMLElement | null = null;
  private submission?: Context;
  private submitDeferStart = 0;
  private submitInFlight = false;
  private pendingCompletions = 0;
  private completionQueue: Promise<void> = Promise.resolve();
  private trailerDiagnosesSent = new Set<string>();
  private fallbackLogged = new Set<string>();
  private resultDedup = new ResultDedup();
  private resultDelta = new ResultDeltaTracker();
  private unsubscribePreferences: (() => void) | null = null;
  private unsubscribeSnapshot: (() => void) | null = null;

  private get attachInFlight() {
    return this.machine.isAttachmentActive;
  }

  get deliveryPending() {
    return (
      this.submitInFlight ||
      this.attachInFlight ||
      this.pendingCompletions > 0 ||
      this.pendingSubmitTimer !== null ||
      this.pendingSubmitAbort !== null
    );
  }

  private constructor() {}

  public static getInstance(): AutomationService {
    return (AutomationService.instance ??= new AutomationService());
  }

  public getStateSnapshot(): TurnSnapshot | null {
    return this.machine.getSnapshot();
  }

  public subscribeState(listener: (snapshot: TurnSnapshot | null) => void): () => void {
    return this.machine.subscribe(listener);
  }

  public cancelTurn(reason: CancelReason): boolean {
    const card = this.activeSubmitCountdownCard ?? this.findLatestCompletedCard();
    this.clearPendingSubmit();
    const cancelled = this.machine.cancelTurn(reason);
    cancelAutomation(reason);
    if (card) {
      renderLifecyclePill(
        card,
        formatLifecycleStatus(undefined, { deliveryStage: 'idle', outcome: 'cancelled', reason }),
      );
    }
    return cancelled;
  }

  private findLatestCompletedCard(): HTMLElement | null {
    const completed = document.querySelectorAll<HTMLElement>('.function-block.exec-success');
    if (completed.length > 0) return completed[completed.length - 1] ?? null;
    const all = document.querySelectorAll<HTMLElement>('.function-block');
    return all.length > 0 ? (all[all.length - 1] ?? null) : null;
  }

  private clearSubmitCountdown(): void {
    if (this.activeSubmitCountdownCard) {
      clearCardCountdown(this.activeSubmitCountdownCard);
      this.activeSubmitCountdownCard = null;
    }
  }

  private publishSnapshot(snapshot: TurnSnapshot | null): void {
    (window as any).__mcpAutomationSnapshot = snapshot;
    if (snapshot && !snapshot.outcome) {
      this.startNavPoll();
    } else {
      this.stopNavPoll();
    }
  }

  private startNavPoll(): void {
    if (this.navPollTimer !== null) return;
    // MV3 isolated-world monkey-patching cannot intercept main-world history.pushState calls.
    this.navPollTimer = window.setInterval(() => {
      if (!this.machine.activeTurn || this.machine.activeTurn.outcome) {
        this.stopNavPoll();
        return;
      }
      this.checkConversation();
    }, 150);
  }

  private stopNavPoll(): void {
    if (this.navPollTimer !== null) {
      clearInterval(this.navPollTimer);
      this.navPollTimer = null;
    }
  }

  public probeAdapterHealth(): AdapterHealthReport | null {
    return useAdapterStore.getState().recheckAdapterHealth?.() ?? null;
  }

  private emitHealthFallbacks(health: AdapterHealthReport, trace?: Context): void {
    const turnKey = trace?.turnId ?? this.machine.activeTurn?.conversationKey ?? 'default';
    for (const cap of ['composer', 'attachment', 'submit'] as const) {
      if (health.capabilities[cap].status === 'degraded_fallback') {
        const key = `${turnKey}:${cap}`;
        if (!this.fallbackLogged.has(key)) {
          this.fallbackLogged.add(key);
          record(trace, 'selectorFallback');
        }
      }
    }
  }

  private checkConversation(): boolean {
    syncAutomationArmingForUrl();
    const activeTurn = this.machine.activeTurn;
    if (!activeTurn || activeTurn.outcome) return false;
    const nextKey = normalizeConversationKey(location.href);
    if (nextKey === activeTurn.conversationKey) return false;
    const navTrace = this.submission ?? activeAutomationBatch()?.trace;
    if (navTrace) record(navTrace, 'navigation');
    this.fallbackLogged.clear();
    this.clearPendingSubmit();
    this.machine.onConversationChange(nextKey);
    cancelAutomation('navigation');
    this.probeAdapterHealth();
    return true;
  }

  private clearPendingSubmit(): void {
    if (this.pendingSubmitTimer !== null) {
      clearTimeout(this.pendingSubmitTimer);
      this.pendingSubmitTimer = null;
    }
    if (this.pendingSubmitAbort) {
      this.pendingSubmitAbort.abort();
      this.pendingSubmitAbort = null;
    }
    this.clearSubmitCountdown();
  }

  public async initialize(): Promise<void> {
    if (this.isInitialized) return;
    this.unsubscribeSnapshot?.();
    this.unsubscribeSnapshot = this.machine.subscribe(snap => this.publishSnapshot(snap));
    this.publishSnapshot(this.machine.getSnapshot());
    this.setupListeners();
    await this.exposeAutomationStateToWindow();
    this.probeAdapterHealth();

    let lastPreferences = useUIStore.getState().preferences;
    this.unsubscribePreferences?.();
    this.unsubscribePreferences = useUIStore.subscribe(state => {
      if (state.preferences !== lastPreferences) {
        lastPreferences = state.preferences;
        void this.exposeAutomationStateToWindow();
      }
    });
    this.isInitialized = true;
  }

  public cleanup(): void {
    this.unsubscribePreferences?.();
    this.unsubscribePreferences = null;
    this.unsubscribeSnapshot?.();
    this.unsubscribeSnapshot = null;
    this.stopNavPoll();
    this.clearPendingSubmit();
    this.submitInFlight = false;
    this.pendingCompletions = 0;
    this.submission = undefined;
    this.trailerDiagnosesSent.clear();
    this.fallbackLogged.clear();
    this.resultDedup = new ResultDedup();
    this.resultDelta = new ResultDeltaTracker();
    resultArtifacts.clear();
    retireAutomationBatch();
    disarmAutomationSession();
    this.machine.reset();
    (window as any).__mcpAutomationSnapshot = null;
    if (!this.isInitialized) return;
    if (this.eventListener) {
      document.removeEventListener('mcp:tool-execution-complete', this.eventListener);
      this.eventListener = null;
    }
    if (this.userEditListener) {
      document.removeEventListener('beforeinput', this.userEditListener, true);
      this.userEditListener = null;
    }
    if (this.navListener) {
      window.removeEventListener('popstate', this.navListener);
      window.removeEventListener('hashchange', this.navListener);
      this.navListener = null;
    }
    if (this.navApiListener) {
      const nav = (window as any).navigation;
      nav?.removeEventListener?.('navigate', this.navApiListener);
      nav?.removeEventListener?.('navigatesuccess', this.navApiListener);
      this.navApiListener = null;
    }
    this.isInitialized = false;
  }

  public isServiceInitialized(): boolean {
    return this.isInitialized;
  }

  public async getCurrentAutomationState(): Promise<AutomationState | null> {
    return this.getAutomationState();
  }

  public async triggerTestAutomation(detail: ToolExecutionCompleteDetail): Promise<void> {
    await this.handleToolExecutionComplete(new CustomEvent('mcp:tool-execution-complete', { detail }));
  }

  public async updateAutomationStateOnWindow(): Promise<void> {
    await this.exposeAutomationStateToWindow();
  }

  private setupListeners(): void {
    if (this.eventListener) document.removeEventListener('mcp:tool-execution-complete', this.eventListener);
    this.eventListener = (event: Event) => {
      const customEvent = event as CustomEvent<ToolExecutionCompleteDetail>;
      const batch = activeAutomationBatch();
      if (location.hostname === 'www.google.com' && !batch?.validTurn) return;
      this.pendingCompletions++;
      this.completionQueue = this.completionQueue
        .then(() => {
          if (this.checkConversation()) return undefined;
          return batch?.validTurn && !batch.current ? undefined : this.handleToolExecutionComplete(customEvent);
        })
        .catch(err => logger.error('[AutomationService] Completion queue error:', err))
        .finally(() => {
          this.pendingCompletions = Math.max(0, this.pendingCompletions - 1);
        });
    };
    document.addEventListener('mcp:tool-execution-complete', this.eventListener);

    if (this.userEditListener) document.removeEventListener('beforeinput', this.userEditListener, true);
    this.userEditListener = (event: Event) => {
      if (
        event.isTrusted &&
        event.target instanceof Element &&
        event.target.closest('textarea, [contenteditable="true"], [role="textbox"]')
      ) {
        if (this.pendingSubmitTimer !== null || this.pendingSubmitAbort !== null) {
          record(this.submission, 'draft');
          this.clearPendingSubmit();
          this.machine.cancelTurn('user_edit');
          retireAutomationBatch();
        }
      }
    };
    document.addEventListener('beforeinput', this.userEditListener, true);

    if (this.navListener) {
      window.removeEventListener('popstate', this.navListener);
      window.removeEventListener('hashchange', this.navListener);
    }
    this.navListener = () => {
      syncAutomationArmingForUrl();
      this.checkConversation();
    };
    window.addEventListener('popstate', this.navListener);
    window.addEventListener('hashchange', this.navListener);

    const nav = (window as any).navigation;
    if (nav && typeof nav.addEventListener === 'function') {
      if (this.navApiListener) {
        nav.removeEventListener?.('navigate', this.navApiListener);
        nav.removeEventListener?.('navigatesuccess', this.navApiListener);
      }
      this.navApiListener = () => {
        setTimeout(() => {
          syncAutomationArmingForUrl();
          this.checkConversation();
        }, 0);
      };
      nav.addEventListener('navigate', this.navApiListener);
      nav.addEventListener('navigatesuccess', this.navApiListener);
    }
  }

  private getAutomationState(): AutomationState | null {
    try {
      const p = useUIStore.getState().preferences;
      return {
        autoInsert: p.autoInsert || false,
        autoSubmit: p.autoSubmit || false,
        autoExecute: p.autoExecute || false,
        autoInsertDelay: p.autoInsertDelay || 0,
        autoSubmitDelay: p.autoSubmitDelay || 0,
        autoExecuteDelay: p.autoExecuteDelay || 0,
        autoDiscovery: p.autoDiscovery === true,
      };
    } catch (error) {
      logger.error('[AutomationService] Error getting automation state:', error);
      return null;
    }
  }

  private getActiveAdapter() {
    const adapterState = useAdapterStore.getState();
    const reg = adapterState.getActiveAdapter();
    const plugin = reg?.plugin;
    return {
      plugin,
      insertText: plugin?.insertText ? plugin.insertText.bind(plugin) : null,
      attachFile: plugin?.attachFile ? plugin.attachFile.bind(plugin) : null,
      submitForm: plugin?.submitForm ? plugin.submitForm.bind(plugin) : null,
      isReady: !!plugin && reg.status === 'active' && !adapterState.lastAdapterError,
    };
  }

  private async exposeAutomationStateToWindow(): Promise<void> {
    const state = this.getAutomationState();
    if (state) (window as any).__mcpAutomationState = state;
  }

  private ensureCallRegistered(detail: ToolExecutionCompleteDetail): string {
    const convKey = normalizeConversationKey(location.href);
    if (!this.machine.activeTurn || this.machine.activeTurn.outcome) {
      this.machine.beginTurn(convKey);
    }
    const callKey = opaqueCallKey(detail.callId ?? detail.fileName ?? 'result');
    this.machine.registerCall(callKey, 'detected');
    this.machine.advanceCallTo(callKey, 'processed');
    return callKey;
  }

  private async handleToolExecutionComplete(event: CustomEvent<ToolExecutionCompleteDetail>): Promise<void> {
    const detail = event.detail;
    if (!detail) return;
    if (this.checkConversation()) return;
    const trace = deliveries.get(detail);
    const callKey = this.ensureCallRegistered(detail);
    try {
      const state = this.getAutomationState();
      if (!state) return;
      if (!isAutomationArmed()) {
        record(trace, 'noInsert');
        return;
      }
      await this.exposeAutomationStateToWindow();
      if (state.autoInsert && !detail.skipAutoInsertCheck) {
        const inserted = await this.handleAutoInsert(detail, callKey);
        if (this.checkConversation() || this.machine.activeTurn?.signal.aborted) return;
        if (inserted && state.autoSubmit) {
          this.submission = trace && { ...trace, attemptId: undefined };
          record(this.submission, 'pending');
          this.scheduleCoalescedSubmit(state.autoSubmitDelay);
        } else {
          record(trace, 'noSubmit');
        }
      } else record(trace, 'noInsert');
    } catch (error) {
      record(trace, 'processingError');
      logger.error('[AutomationService] Error handling tool execution complete:', error);
    }
  }

  private async handleAutoInsert(detail: ToolExecutionCompleteDetail, callKey: string): Promise<boolean> {
    const batch = activeAutomationBatch();
    const trace = deliveries.get(detail);
    const delay = useUIStore.getState().preferences?.autoInsertDelay || 0;
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay * 1000));
    if (
      this.checkConversation() ||
      this.machine.activeTurn?.signal.aborted ||
      detail.skipAutoInsertCheck ||
      (batch?.validTurn && (!batch.current || batch.interrupted))
    ) {
      record(
        trace,
        (batch && !batch.current) || this.machine.activeTurn?.reason === 'navigation' ? 'navigation' : 'cancelled',
      );
      return false;
    }

    try {
      const { plugin, insertText, attachFile, isReady } = this.getActiveAdapter();
      if (!isReady || !plugin) {
        record(trace, 'insertError');
        this.machine.settleTurn('failed', 'adapter_not_ready');
        return false;
      }

      const health = this.probeAdapterHealth();
      if (health) {
        this.emitHealthFallbacks(health, trace);
        if (health.restriction !== 'none') {
          record(trace, 'hostRestricted');
          this.machine.settleTurn('review_needed', 'host_restricted');
          retireAutomationBatch();
          return false;
        }
        if (!health.effectiveAutomation.allowAutoInsert) {
          record(trace, 'selectorBroken');
          this.machine.settleTurn('review_needed', 'selector_broken');
          retireAutomationBatch();
          return false;
        }
      }

      const attachmentBroken = !!health && health.capabilities.attachment.status === 'broken';
      const effectiveAttachFile =
        attachFile && (!health || health.effectiveAutomation.allowAutoAttach) ? attachFile : null;
      if (attachFile && attachmentBroken) {
        record(trace, 'selectorBroken');
      }

      if (detail.isFileAttachment && detail.file && attachFile) {
        if (!effectiveAttachFile) {
          this.machine.settleTurn('review_needed', 'selector_broken');
          retireAutomationBatch();
          return false;
        }
        const outcome = await this.attachFileWithTimeout(effectiveAttachFile, detail.file, callKey, trace);
        if (outcome === 'failed' || outcome === 'unknown') this.probeAdapterHealth();
        if (outcome === 'unknown') return this.reviewAttachment(detail);
        const ok = outcome === 'attached';
        if (ok && detail.confirmationText && insertText) {
          await new Promise(resolve => setTimeout(resolve, 100));
          await insertText(withResultTrailer(detail.confirmationText!, this.trailerDiagnosis(detail)), {
            source: 'tool-result',
          }).catch(err => logger.error('[AutomationService] Error inserting confirmation text:', err));
        }
        if (ok) this.machine.advanceDelivery('verified');
        return ok;
      }

      if (detail.result && effectiveAttachFile) {
        const callId = detail.callId ?? 'result';
        const fileName =
          detail.fileName && /^[a-zA-Z0-9_-]{1,60}\.txt$/.test(detail.fileName)
            ? detail.fileName
            : resultFilename(detail.functionName ?? 'mcp', callId);
        tokenLedger.trackPath(globalThis.location?.pathname ?? '');
        const markdown = toResultMarkdown(detail.result, { capScale: tokenLedger.capScale() });
        const full = toResultMarkdown(detail.result, { applyCaps: false });
        const capped = full !== markdown;
        const stub = capped ? null : this.resultDedup.peekStubFor(callId, fileName, markdown);
        let body = stub ?? markdown;
        if (!stub) {
          const delta = this.resultDelta.deltaFor(callId, fileName, markdown);
          if (delta || capped) {
            const stored = resultArtifacts.register(callId, fileName, full);
            body = (delta?.markdown ?? markdown) + fetchHintMarkdown(callId, fileName, stored, capped, full.length);
          }
        }
        const file = new File([body], fileName, { type: 'text/plain' });
        const outcome = await this.attachFileWithTimeout(effectiveAttachFile, file, callKey, trace);
        if (outcome === 'failed' || outcome === 'unknown') this.probeAdapterHealth();
        if (
          this.checkConversation() ||
          this.machine.activeTurn?.signal.aborted ||
          (batch?.validTurn && (!batch.current || batch.interrupted))
        ) {
          record(
            trace,
            (batch && !batch.current) || this.machine.activeTurn?.reason === 'navigation' ? 'navigation' : 'cancelled',
          );
          return false;
        }
        if (outcome === 'unknown' || (batch?.validTurn && outcome !== 'attached')) {
          if (batch?.validTurn) batch.failed = true;
          return this.reviewAttachment(detail);
        }
        if (outcome === 'attached') {
          if (!stub) {
            if (!capped) this.resultDedup.record(callId, fileName, markdown);
            this.resultDelta.record(callId, fileName, markdown);
          }
          tokenLedger.addChars(body.length);
          if (insertText) {
            await new Promise(resolve => setTimeout(resolve, 100));
            if (
              this.checkConversation() ||
              this.machine.activeTurn?.signal.aborted ||
              (batch?.validTurn && !batch.current)
            ) {
              return false;
            }
            const inserted = await insertText(
              withResultTrailer(`File attached successfully: ${file.name}`, this.trailerDiagnosis(detail)),
              {
                source: 'tool-result',
              },
            ).catch(err => logger.error('[AutomationService] Error inserting confirmation text:', err));
            record(trace, inserted ? 'inserted' : 'insertError');
            if (!inserted) this.probeAdapterHealth();
            if (batch?.validTurn && !inserted) {
              batch.failed = true;
              return false;
            }
          }
          this.machine.advanceDelivery('verified');
          return true;
        }
      }

      if (detail.result && insertText) {
        if (this.checkConversation() || this.machine.activeTurn?.signal.aborted) return false;
        const inserted = await insertText(withResultTrailer(detail.result, this.trailerDiagnosis(detail)), {
          source: 'tool-result',
        });
        record(trace, inserted ? 'inserted' : 'insertError');
        if (!inserted) this.probeAdapterHealth();
        if (inserted) this.machine.advanceDelivery('verified');
        return inserted;
      }
      record(trace, 'insertError');
      this.probeAdapterHealth();
      return false;
    } catch (error) {
      record(trace, 'insertError');
      logger.error('[AutomationService] Error during auto insert:', error);
      return false;
    }
  }

  private scheduleCoalescedSubmit(autoSubmitDelay: number): void {
    const hadPending = this.pendingSubmitTimer !== null || this.pendingSubmitAbort !== null;
    this.clearPendingSubmit();
    if (!hadPending) {
      this.submitDeferStart = Date.now();
    }

    const batch = activeAutomationBatch();
    const turn = this.machine.activeTurn;
    const trace = this.submission;
    let reportedBusy = false;
    const deadline = this.submitDeferStart + 60_000;
    const localAbort = new AbortController();
    this.pendingSubmitAbort = localAbort;
    const onTurnAbort = () => localAbort.abort();
    turn?.signal.addEventListener('abort', onTurnAbort, { once: true });

    const isWaitingOrBusy = () => {
      const running = !!document.querySelector('.function-block.exec-running');
      const pending =
        (activeAutomationBatch()?.pending ?? 0) > 0 ||
        this.machine.hasPendingCalls() ||
        ((window as any).__mcpExecPending || 0) > 0 ||
        this.attachInFlight ||
        this.pendingCompletions > 0;
      const streaming = !!document.querySelector('.function-block.function-loading');
      let expected = 0;
      let done = 0;
      document.querySelectorAll('.function-results-panel[data-call-id]').forEach(p => {
        const hasBody = !!p.querySelector('.function-result-success, .function-result-error');
        const block = p.closest('.function-block');
        const active =
          !!block &&
          (block.classList.contains('exec-running') ||
            block.classList.contains('exec-success') ||
            block.classList.contains('exec-error') ||
            block.classList.contains('function-loading'));
        if (hasBody) done++;
        if (active || hasBody) expected++;
      });
      const waiting = running || pending || streaming || done < expected;
      const busy = !waiting && hostBusy();
      if (!reportedBusy && busy) {
        record(trace, 'busy');
        reportedBusy = true;
      }
      return waiting || busy || this.submitInFlight;
    };

    const runWait = async (graceMs: number) => {
      try {
        while (!localAbort.signal.aborted) {
          if (this.checkConversation() || (batch?.validTurn && !batch.current) || turn?.signal.aborted) {
            if (turn?.reason === 'navigation' || (batch?.validTurn && !batch.current)) {
              record(trace, 'navigation');
            }
            return;
          }
          const remaining = deadline - Date.now();
          if (isWaitingOrBusy()) {
            if (remaining <= 0) {
              record(trace, 'noSubmit');
              return;
            }
            const res = await waitForCondition({
              check: () => this.checkConversation() || !isWaitingOrBusy(),
              timeoutMs: remaining,
              pollMs: 250,
              pauseWhileHidden: true,
              signal: localAbort.signal,
              observeTarget: document.body,
            });
            if (res === 'aborted') return;
            if (res === 'timed_out') {
              record(trace, 'noSubmit');
              return;
            }
            continue;
          }
          if (graceMs > 0) {
            // Respect configured delays longer than the 60s busy deadline while still checking at the deadline boundary.
            const waitMs = remaining > 0 ? Math.min(graceMs, remaining) : graceMs;
            const interrupted = await new Promise<'timeout' | 'aborted'>(resolve => {
              const onAbort = () => {
                if (this.pendingSubmitTimer !== null) {
                  clearTimeout(this.pendingSubmitTimer);
                  this.pendingSubmitTimer = null;
                }
                resolve('aborted');
              };
              if (localAbort.signal.aborted) {
                resolve('aborted');
                return;
              }
              localAbort.signal.addEventListener('abort', onAbort, { once: true });
              this.pendingSubmitTimer = window.setTimeout(() => {
                localAbort.signal.removeEventListener('abort', onAbort);
                this.pendingSubmitTimer = null;
                resolve('timeout');
              }, waitMs);
            });
            if (interrupted === 'aborted') return;
            graceMs -= waitMs;
            continue;
          }
          if (this.pendingSubmitAbort === localAbort) this.pendingSubmitAbort = null;
          if (this.getAutomationState()?.autoSubmit) {
            void this.handleAutoSubmit(trace);
          } else {
            record(trace, 'noSubmit');
          }
          return;
        }
      } finally {
        turn?.signal.removeEventListener('abort', onTurnAbort);
        if (this.pendingSubmitAbort === localAbort) this.pendingSubmitAbort = null;
      }
    };

    const delay = 1000 + autoSubmitDelay * 1000;
    const countdownCard = this.findLatestCompletedCard();
    if (countdownCard) {
      this.activeSubmitCountdownCard = countdownCard;
      showCardCountdown(countdownCard, {
        phase: 'submit',
        endsAt: Date.now() + delay,
        totalMs: delay,
        onCancel: () => {
          this.cancelTurn('user_abort');
        },
      });
    }
    const firstCheck = Math.min(delay, Math.max(0, deadline - Date.now()));
    const delayLeft = delay - firstCheck;
    this.pendingSubmitTimer = window.setTimeout(() => {
      this.pendingSubmitTimer = null;
      if (!localAbort.signal.aborted) void runWait(delayLeft + 800);
    }, firstCheck);
  }

  private trailerDiagnosis(detail: ToolExecutionCompleteDetail): string | undefined {
    const diagnosis = detail.diagnosis?.trim();
    if (!diagnosis || this.trailerDiagnosesSent.has(diagnosis)) return undefined;
    this.trailerDiagnosesSent.add(diagnosis);
    return diagnosis;
  }

  private async runWithTimeout<T>(op: () => Promise<T>, timeoutMs: number, fallback: T, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        op(),
        new Promise<T>(resolve => {
          timer = setTimeout(() => {
            logger.warn(`[AutomationService] ${label} timed out after ${timeoutMs}ms`);
            resolve(fallback);
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private reviewAttachment(detail: ToolExecutionCompleteDetail): false {
    // A previous coalesced send could otherwise include a late attachment.
    if (this.pendingSubmitTimer !== null || this.pendingSubmitAbort !== null) {
      this.clearPendingSubmit();
      record(this.submission, 'noSubmit');
    }
    this.machine.settleTurn('review_needed', 'attachment_unconfirmed');
    retireAutomationBatch();
    const message = 'Attachment unconfirmed. Review before sending.';
    const panel = Array.from(document.querySelectorAll('.function-results-panel')).find(
      el => el.getAttribute('data-call-id') === detail.callId,
    );
    const label = panel?.querySelector('.result-label');
    if (label) label.textContent = message;
    else useUIStore.getState().addNotification({ type: 'warning', title: 'Manual review needed', message });
    const card = panel?.closest<HTMLElement>('.function-block') ?? this.findLatestCompletedCard();
    if (card) {
      renderLifecyclePill(
        card,
        formatLifecycleStatus(undefined, {
          deliveryStage: 'attaching',
          outcome: 'review_needed',
          reason: 'attachment_unconfirmed',
        }),
      );
      showActionStrip(card, {
        tone: 'warning',
        message,
        actions: [
          {
            label: 'Re-check page controls',
            kind: 'primary',
            onClick: () => {
              this.probeAdapterHealth();
            },
          },
          {
            label: 'Open Trace',
            kind: 'secondary',
            onClick: () => {
              void openTraceViewer();
            },
          },
        ],
      });
    }
    return false;
  }

  private async attachFileWithTimeout(
    attachFile: (file: File) => Promise<boolean>,
    file: File,
    callKey: string,
    trace?: Context,
  ): Promise<AttachmentOutcome> {
    // Gemini waits up to 30s for a visible, completed preview. An unconfirmed drop must never trigger a text resend.
    const gemini = location.hostname === 'gemini.google.com';
    const timeoutMs = gemini ? 32_000 : 15_000;
    if (this.machine.isAttachmentSlotHeld) {
      record(trace, 'unconfirmed');
      return 'unknown';
    }
    const start = performance.now();
    this.machine.advanceDelivery('attaching');
    record(trace, 'attachment');
    const stageResult = await this.machine.enqueueAttachment(
      callKey,
      async () => {
        const ok = await attachFile(file);
        return ok ? 'attached' : gemini ? 'unknown' : 'failed';
      },
      timeoutMs,
    );
    let outcome: AttachmentOutcome;
    if (stageResult.status === 'ok') {
      outcome = stageResult.value;
    } else if (stageResult.status === 'timed_out' || stageResult.reason === 'attachment_slot_held') {
      logger.warn(`[AutomationService] attachFile(${file.name}) ${stageResult.reason}`);
      outcome = 'unknown';
    } else if (stageResult.status === 'aborted') {
      outcome = 'unknown';
    } else {
      logger.error('[AutomationService] Error calling attachFile:', stageResult.reason);
      outcome = 'failed';
    }
    record(trace, previews.has(file) ? 'preview' : 'unconfirmed', start);
    return outcome;
  }

  private async handleAutoSubmit(trace?: Context): Promise<void> {
    this.clearSubmitCountdown();
    if (this.checkConversation() || this.machine.activeTurn?.signal.aborted) return;
    this.submitInFlight = true;
    try {
      const { plugin, submitForm, isReady } = this.getActiveAdapter();
      if (!isReady || !submitForm) {
        record(trace, 'noSubmit');
        this.machine.settleTurn('review_needed', 'submit_unavailable');
        retireAutomationBatch();
        return;
      }
      const health = this.probeAdapterHealth();
      if (health) {
        this.emitHealthFallbacks(health, trace);
        if (health.restriction !== 'none') {
          record(trace, 'hostRestricted');
          this.machine.settleTurn('review_needed', 'host_restricted');
          retireAutomationBatch();
          return;
        }
        if (!health.effectiveAutomation.allowAutoSubmit) {
          record(trace, 'selectorBroken');
          this.machine.settleTurn('review_needed', 'selector_broken');
          retireAutomationBatch();
          return;
        }
      }
      // Chip-based adapters stage results outside the composer until submit. Text already there belongs to the user.
      const input = plugin?.getChipAnchors?.()?.input;
      if (input && (input instanceof HTMLTextAreaElement ? input.value : input.textContent)?.trim()) {
        record(trace, 'draft');
        this.machine.cancelTurn('user_edit');
        retireAutomationBatch();
        return;
      }
      this.trailerDiagnosesSent.clear();
      const start = performance.now();
      const convKeyBefore = normalizeConversationKey(location.href);
      const userTurnsBefore = countUserTurns();
      this.machine.advanceDelivery('submitting');
      record(trace, 'submit');
      const submitted = await this.runWithTimeout(() => submitForm({ automatic: true }), 15_000, false, 'submitForm');
      if (convKeyBefore !== normalizeConversationKey(location.href)) {
        record(trace, 'navigation', start);
        this.machine.onConversationChange(normalizeConversationKey(location.href));
        cancelAutomation('navigation');
        return;
      }
      if (!submitted) {
        record(trace, 'unchecked', start);
        this.probeAdapterHealth();
        this.machine.settleTurn('review_needed', 'submit_failed');
        retireAutomationBatch();
        return;
      }
      // Verify observable composer clearance before marking completed.
      let cleared = isComposerClear(plugin);
      if (!cleared) {
        const clearWait = await waitForCondition({
          check: () => isComposerClear(plugin),
          timeoutMs: 800,
          pollMs: 100,
          observeTarget: document.body,
        });
        cleared = clearWait === 'met';
      }
      if (!cleared) {
        record(trace, 'unchecked', start);
        this.probeAdapterHealth();
        this.machine.settleTurn('review_needed', 'composer_not_cleared');
        retireAutomationBatch();
        return;
      }
      // Phase 1 Trace truthfulness: emit submitConfirmed only when host turn-receipt is directly observed.
      const hostConfirmed = hostBusy() || countUserTurns() > userTurnsBefore;
      record(trace, hostConfirmed ? 'submitConfirmed' : 'unchecked', start);
      this.machine.advanceDelivery('submitted');
      this.machine.advanceDelivery('completed');
      this.machine.settleTurn('completed');
      this.machine.breaker.submitted();
      retireAutomationBatch();
    } catch (error) {
      record(trace, 'unchecked');
      this.probeAdapterHealth();
      this.machine.settleTurn('review_needed', 'submit_error');
      retireAutomationBatch();
      logger.error('[AutomationService] Error during auto submit:', error);
    } finally {
      this.submitInFlight = false;
    }
  }
}

export const automationService = AutomationService.getInstance();
export async function initializeAutomationService(): Promise<void> {
  await automationService.initialize();
}
export function cleanupAutomationService(): void {
  automationService.cleanup();
}
export default automationService;
