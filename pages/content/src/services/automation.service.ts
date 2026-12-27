import {
  canPromoteConversation,
  normalizeConversationKey,
  waitForCondition,
  type AutomationStateMachine,
  type CancelReason,
  type TurnSnapshot,
} from '../../../../packages/core-automation/src/automation-machine';
import { toolCapability } from '../../../../packages/core-protocol/src/tool-identity';
import { deliveries, previews, record, type Context } from './diagnostics';
import { resultFilename } from './result-filename';
import { resolveAdapterCapability } from '../plugins/adapters/base.adapter';
import { createLogger } from '@extension/shared/lib/logger';
import { useUIStore } from '../stores/ui.store';
import { useAdapterStore } from '../stores/adapter.store';
import type { AdapterHealthReport } from '../../../../packages/host-adapters/src/health';
import { attachmentOutcomes } from '../../../../packages/host-adapters/src/result-attachments';
import { ResultDedup, toResultMarkdown } from './result-markdown';
import { cappedArtifactText, fetchHintMarkdown, resultArtifacts } from './result-artifacts';
import { ResultDeltaTracker } from './result-delta';
import { tokenLedger } from './token-ledger';
import { attachmentReceipt, markNudged, turnNudge, withResultTrailer, type Nudge } from './result-trailer';
import {
  activeAutomationBatch,
  automationMachine,
  cancelAutomation,
  currentTurnFilter,
  disarmAutomationSession,
  hostBusy,
  isAutomationArmed,
  opaqueCallKey,
  retireAutomationBatch,
  retireUnconfirmedSubmission,
  syncAutomationArmingForUrl,
} from './automation-batch';
import { PARSE_ERROR_FUNCTION_NAME, resetParseErrorState, resetParseErrorStreak } from './parse-error-announcer';
import {
  clearActionStrip,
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
  isError?: boolean;
  isFileAttachment?: boolean;
  file?: File;
  fileName?: string;
  confirmationText?: string;
  skipAutoInsertCheck?: boolean;
  forceManualInsert?: boolean;
  diagnosis?: string;
  nudge?: Nudge;
  callId?: string;
  functionName?: string;
  filePath?: string;
}

function isEditToolName(name?: string): boolean {
  return Boolean(name) && (toolCapability(name!) === 'edit' || /(?:^|\.)edit_file$/.test(name!));
}

function isReadToolName(name?: string): boolean {
  return Boolean(name) && (toolCapability(name!) === 'read' || /(?:^|\.)read_file$/.test(name!));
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
  if (!input?.isConnected) return false;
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
  private navApiTimer: ReturnType<typeof setTimeout> | null = null;
  private navPollListener: (() => void) | null = null;
  private navPollTimer: number | null = null;
  private pendingSubmitTimer: number | null = null;
  private pendingSubmitAbort: AbortController | null = null;
  private activeSubmitCountdownCard: HTMLElement | null = null;
  private submission?: Context;
  private submitDeferStart = 0;
  private submitInFlight = false;
  private pendingCompletions = 0;
  private completionQueue: Promise<void> = Promise.resolve();
  private promptedTurn?: string;
  private trailerDiagnosesSent = new Set<string>();
  private fallbackLogged = new Set<string>();
  private conversationKey = normalizeConversationKey(globalThis.location?.href ?? '');
  private pendingResults: Array<{ callId: string; fileName: string; markdown: string; capped: boolean }> = [];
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
      this.pendingResults = [];
      this.stopNavPoll();
    }
  }

  private startNavPoll(): void {
    const nav = (window as any).navigation;
    if (typeof nav?.addEventListener === 'function') {
      if (this.navPollListener) return;
      this.navPollListener = () => {
        if (!this.machine.activeTurn || this.machine.activeTurn.outcome) {
          this.stopNavPoll();
          return;
        }
        this.checkConversation();
      };
      nav.addEventListener('currententrychange', this.navPollListener);
      return;
    }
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
    if (this.navPollListener) {
      const nav = (window as any).navigation;
      nav?.removeEventListener?.('currententrychange', this.navPollListener);
      this.navPollListener = null;
    }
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
    const nextKey = normalizeConversationKey(location.href);
    if (nextKey !== this.conversationKey) {
      if (this.conversationKey && canPromoteConversation(this.conversationKey, nextKey)) {
        this.conversationKey = nextKey;
        activeAutomationBatch()?.promoteIfPossible(location.href);
      } else {
        this.conversationKey = nextKey;
        this.clearResults();
      }
    }
    const activeTurn = this.machine.activeTurn;
    if (!activeTurn || activeTurn.outcome) return false;
    if (nextKey === activeTurn.conversationKey) return false;
    if (canPromoteConversation(activeTurn.conversationKey, nextKey)) {
      this.machine.onConversationChange(nextKey);
      activeAutomationBatch()?.promoteIfPossible(location.href);
      return false;
    }
    const navTrace = this.submission ?? activeAutomationBatch()?.trace;
    if (navTrace) record(navTrace, 'navigation');
    this.fallbackLogged.clear();
    this.clearPendingSubmit();
    this.machine.onConversationChange(nextKey);
    cancelAutomation('navigation');
    this.probeAdapterHealth();
    return true;
  }

  private clearResults(): void {
    this.pendingResults = [];
    this.resultDedup = new ResultDedup();
    this.resultDelta = new ResultDeltaTracker();
    this.machine.breaker.clearEditLoop();
    resultArtifacts.clear();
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
    if (this.navApiTimer !== null) {
      clearTimeout(this.navApiTimer);
      this.navApiTimer = null;
    }
    this.submitInFlight = false;
    this.pendingCompletions = 0;
    this.submission = undefined;
    this.trailerDiagnosesSent.clear();
    this.fallbackLogged.clear();
    this.clearResults();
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
        if (this.pendingSubmitTimer !== null || this.pendingSubmitAbort !== null || this.submitInFlight) {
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
      if (!syncAutomationArmingForUrl()) resetParseErrorState();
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
        if (this.navApiTimer !== null) {
          clearTimeout(this.navApiTimer);
        }
        this.navApiTimer = setTimeout(() => {
          this.navApiTimer = null;
          if (!syncAutomationArmingForUrl()) resetParseErrorState();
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
    retireUnconfirmedSubmission();
    const convKey = normalizeConversationKey(location.href);
    if (!this.machine.activeTurn || this.machine.activeTurn.outcome) {
      this.machine.beginTurn(convKey);
    }
    const callKey = opaqueCallKey(detail.callId ?? detail.fileName ?? crypto.randomUUID());
    this.machine.registerCall(callKey, 'processed');
    this.machine.advanceCallTo(callKey, 'processed');
    return callKey;
  }

  private async handleToolExecutionComplete(event: CustomEvent<ToolExecutionCompleteDetail>): Promise<void> {
    const detail = event.detail;
    if (!detail) return;
    if (this.checkConversation()) return;
    const trace = deliveries.get(detail);
    const callKey = this.ensureCallRegistered(detail);
    const turn = this.machine.activeTurn!;
    try {
      const state = this.getAutomationState();
      if (!state) return;
      if (!isAutomationArmed() && !detail.forceManualInsert) {
        record(trace, 'noInsert');
        return;
      }
      if (!detail.isError && detail.functionName !== PARSE_ERROR_FUNCTION_NAME) {
        resetParseErrorStreak();
      }
      let editLoopTripped = false;
      if (detail.filePath) {
        if (isReadToolName(detail.functionName) && !detail.isError) {
          this.machine.breaker.recordFileRead(detail.filePath);
        } else if (isEditToolName(detail.functionName)) {
          editLoopTripped = this.machine.breaker.recordEditOutcome(detail.filePath, Boolean(detail.isError));
        }
      }
      const effectiveDetail: ToolExecutionCompleteDetail = editLoopTripped ? { ...detail, nudge: 'editLoop' } : detail;
      await this.exposeAutomationStateToWindow();
      if ((state.autoInsert || effectiveDetail.forceManualInsert) && !effectiveDetail.skipAutoInsertCheck) {
        const inserted = await this.handleAutoInsert(effectiveDetail, callKey, state.autoSubmit && !editLoopTripped);
        if (turn !== this.machine.activeTurn || turn.outcome || turn.signal.aborted || this.checkConversation()) return;
        if (editLoopTripped) {
          this.pauseForEditLoop(effectiveDetail, trace);
        } else if (inserted && state.autoSubmit) {
          this.submission = trace && { ...trace, attemptId: undefined };
          record(this.submission, 'pending');
          this.scheduleCoalescedSubmit(state.autoSubmitDelay);
        } else {
          record(trace, 'noSubmit');
        }
      } else if (editLoopTripped) {
        this.pauseForEditLoop(effectiveDetail, trace);
      } else {
        record(trace, 'noInsert');
      }
    } catch (error) {
      record(trace, 'processingError');
      logger.error('[AutomationService] Error handling tool execution complete:', error);
    }
  }

  private pauseForEditLoop(detail: ToolExecutionCompleteDetail, trace?: Context): void {
    if (this.pendingSubmitTimer !== null || this.pendingSubmitAbort !== null) {
      this.clearPendingSubmit();
      record(this.submission, 'noSubmit');
    } else {
      record(trace, 'noSubmit');
    }
    this.machine.settleTurn('review_needed', 'edit_retry_limit');
    retireAutomationBatch();
    disarmAutomationSession();
    const message = 'Paused after 3 consecutive failed edits on this file. Re-read before retrying.';
    const panel = Array.from(document.querySelectorAll('.function-results-panel')).find(
      el => el.getAttribute('data-call-id') === detail.callId,
    );
    const card = panel?.closest<HTMLElement>('.function-block') ?? this.findLatestCompletedCard();
    if (card) {
      renderLifecyclePill(
        card,
        formatLifecycleStatus(undefined, {
          deliveryStage: this.machine.activeTurn?.deliveryStage ?? 'verified',
          outcome: 'review_needed',
          reason: 'edit_retry_limit',
        }),
      );
      showActionStrip(card, { tone: 'warning', message, actions: [] });
    } else {
      useUIStore.getState().addNotification({ type: 'warning', title: 'Automation paused', message });
    }
  }

  private async handleAutoInsert(
    detail: ToolExecutionCompleteDetail,
    callKey: string,
    autoSubmit: boolean,
  ): Promise<boolean> {
    const turn = this.machine.activeTurn!;
    // An attachment timeout settles the turn before this service can show the review prompt.
    const stale = () =>
      turn !== this.machine.activeTurn ||
      turn.signal.aborted ||
      this.checkConversation() ||
      turn.conversationKey !== this.conversationKey ||
      (turn.outcome && turn.reason !== 'attachment_timeout');
    const batch = activeAutomationBatch();
    const trace = deliveries.get(detail);
    const delay = useUIStore.getState().preferences?.autoInsertDelay || 0;
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay * 1000));
    if (stale() || detail.skipAutoInsertCheck || (batch?.validTurn && (!batch.current || batch.interrupted))) {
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

      const attachmentCapability = resolveAdapterCapability(
        plugin as unknown as { capabilities?: typeof plugin.capabilities } & Record<string, unknown>,
        'file-attachment',
        'attachFile',
      );
      const attachmentSupported = attachmentCapability === 'supported';
      const attachmentBroken = !!health && health.capabilities.attachment.status === 'broken';
      const effectiveAttachFile =
        attachmentSupported && attachFile && (!health || health.effectiveAutomation.allowAutoAttach)
          ? attachFile
          : null;
      if (attachmentSupported && attachFile && attachmentBroken) {
        record(trace, 'selectorBroken');
      }

      const guidance = () =>
        turnNudge(turn, detail.nudge, this.pendingCompletions > 1 || this.machine.hasPendingCalls());
      const insertInline = async (text: string) => {
        const nudge = guidance();
        if (!insertText) return false;
        const inserted = await insertText(withResultTrailer(text, this.trailerDiagnosis(detail), nudge), {
          source: 'tool-result',
        });
        if (inserted && nudge) markNudged(turn);
        record(trace, inserted ? 'inserted' : 'insertError');
        if (!inserted) this.probeAdapterHealth();
        return inserted;
      };
      const insertReceipt = async (name: string) => {
        if (!insertText) return false;
        await new Promise(resolve => setTimeout(resolve, 100));
        if (stale() || (batch?.validTurn && !batch.current)) return false;
        const first = this.promptedTurn !== turn.turnId;
        const nudge = guidance();
        const receipt = attachmentReceipt(name, detail.isError, this.trailerDiagnosis(detail), first, nudge);
        const inserted = await insertText(receipt, { source: 'tool-result' }).catch(err =>
          logger.error('[AutomationService] Error inserting confirmation text:', err),
        );
        if (inserted) {
          this.promptedTurn = turn.turnId;
          if (nudge) markNudged(turn);
        }
        record(trace, inserted ? 'inserted' : 'insertError');
        if (!inserted) this.probeAdapterHealth();
        return inserted;
      };

      if (detail.isFileAttachment && detail.file && attachmentSupported && attachFile) {
        if (!effectiveAttachFile) {
          this.machine.settleTurn('review_needed', 'selector_broken');
          retireAutomationBatch();
          return false;
        }
        const outcome = await this.attachFileWithTimeout(effectiveAttachFile, detail.file, callKey, trace, turn.turnId);
        if (stale()) return false;
        if (outcome === 'failed' || outcome === 'unknown') this.probeAdapterHealth();
        if (outcome === 'unknown') return this.reviewAttachment(detail, trace, { fileName: detail.file.name });
        if (outcome === 'failed') {
          const fallbackText = await this.extractFileFallbackText(detail);
          if (fallbackText && insertText) {
            const inserted = await insertInline(fallbackText);
            if (inserted && !stale()) {
              this.machine.advanceDelivery('verified');
              return true;
            }
          }
          return this.reviewAttachment(detail, trace, { fallbackText, fileName: detail.file.name });
        }
        const ok = outcome === 'attached';
        if (ok && detail.confirmationText && insertText && !(await insertReceipt(detail.file.name))) return false;
        if (ok && !stale()) this.machine.advanceDelivery('verified');
        return ok;
      }

      let failedFileName: string | undefined;
      if (detail.result && effectiveAttachFile && detail.functionName !== PARSE_ERROR_FUNCTION_NAME) {
        const callId = detail.callId ?? 'result';
        const fileName =
          detail.fileName && /^[a-zA-Z0-9_-]{1,60}\.txt$/.test(detail.fileName)
            ? detail.fileName
            : resultFilename(detail.functionName ?? 'mcp', callId);
        tokenLedger.trackConversation(globalThis.location?.href ?? '');
        const markdown = toResultMarkdown(detail.result, {
          capScale: tokenLedger.capScale(),
          isError: detail.isError === true,
        });
        const full = toResultMarkdown(detail.result, { applyCaps: false, isError: detail.isError === true });
        const capped = full !== markdown;
        const stub = capped || detail.isError ? null : this.resultDedup.peekStubFor(callId, fileName, markdown);
        const delta = stub || detail.isError ? null : this.resultDelta.deltaFor(callId, fileName, markdown);
        let body = stub ?? delta?.markdown ?? markdown;
        if (delta || capped) {
          body += fetchHintMarkdown(callId, fileName, cappedArtifactText(full), capped, full.length);
        }
        const file = new File([body], fileName, { type: 'text/plain' });
        const outcome = await this.attachFileWithTimeout(effectiveAttachFile, file, callKey, trace, turn.turnId);
        if (outcome === 'failed' || outcome === 'unknown') this.probeAdapterHealth();
        if (stale() || (batch?.validTurn && (!batch.current || batch.interrupted))) {
          record(
            trace,
            (batch && !batch.current) || this.machine.activeTurn?.reason === 'navigation' ? 'navigation' : 'cancelled',
          );
          return false;
        }
        if (outcome === 'unknown') {
          if (batch?.validTurn) batch.failed = true;
          return this.reviewAttachment(detail, trace, { fallbackText: detail.result, fileName: file.name });
        }
        if (outcome === 'failed') {
          failedFileName = file.name;
        }
        if (outcome === 'attached') {
          // Local range retrieval works for manual sends too. References require a confirmed host receipt.
          if (delta || capped) resultArtifacts.register(callId, fileName, full);
          tokenLedger.addChars(body.length);
          if (insertText && !(await insertReceipt(file.name)) && batch?.validTurn) {
            batch.failed = true;
            return false;
          }
          if (stale()) return false;
          if (autoSubmit && !stub && !detail.isError) this.pendingResults.push({ callId, fileName, markdown, capped });
          this.machine.advanceDelivery('verified');
          return true;
        }
      }

      if (detail.result && insertText) {
        if (stale()) return false;
        const inserted = await insertInline(detail.result);
        if (inserted && !stale()) {
          this.machine.advanceDelivery('verified');
          return true;
        }
        if (failedFileName) {
          return this.reviewAttachment(detail, trace, { fallbackText: detail.result, fileName: failedFileName });
        }
        return false;
      }
      if (failedFileName) {
        return this.reviewAttachment(detail, trace, { fallbackText: detail.result, fileName: failedFileName });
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
      const inTurn = currentTurnFilter();
      const streaming = Array.from(document.querySelectorAll('.function-block.function-loading')).some(inTurn);
      let expected = 0;
      let done = 0;
      document.querySelectorAll('.function-results-panel[data-call-id]').forEach(p => {
        if (!inTurn(p)) return;
        const hasBody = !!p.querySelector('.function-result-success, .function-result-error');
        const block = p.closest<HTMLElement>('.function-block');
        if (!hasBody && block && !block.classList.contains('exec-running') && Boolean(block.dataset.ledgerStatus)) {
          return;
        }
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
              this.pendingResults = [];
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
              this.pendingResults = [];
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
            this.pendingResults = [];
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

  private async extractFileFallbackText(detail: ToolExecutionCompleteDetail): Promise<string | undefined> {
    if (detail.result && detail.result.trim() && detail.result !== detail.confirmationText) {
      return detail.result;
    }
    const file = detail.file;
    if (!file) return undefined;
    const isText = file.type.startsWith('text/') || /\.(txt|md|json|log|csv)$/i.test(file.name);
    if (!isText) return undefined;
    try {
      if (typeof file.text === 'function') {
        const txt = await file.text();
        return txt.trim() ? txt : undefined;
      }
    } catch {
      // fall through to FileReader
    }
    return await new Promise<string | undefined>(resolve => {
      const reader = new FileReader();
      reader.onload = () => {
        const txt = typeof reader.result === 'string' ? reader.result : '';
        resolve(txt.trim() ? txt : undefined);
      };
      reader.onerror = () => resolve(undefined);
      reader.readAsText(file);
    });
  }

  private isComposerEmpty(): boolean {
    if (document.querySelector('#mcp-input-chips-host .mcp-input-chip, [data-mcp-input-chip]')) return false;
    const input = document.querySelector<HTMLElement>(
      '.esoFne textarea, textarea#prompt-textarea, [data-test-id="prompt-input"][contenteditable="true"], .ql-editor[contenteditable="true"], div[contenteditable="true"][role="textbox"], form [contenteditable="true"], form textarea',
    );
    if (!input) return true;
    const text = input instanceof HTMLTextAreaElement ? input.value : (input.innerText ?? input.textContent ?? '');
    return !text.trim();
  }

  private reviewAttachment(
    detail: ToolExecutionCompleteDetail,
    trace?: Context,
    recovery?: { fallbackText?: string; fileName?: string },
  ): false {
    // A previous coalesced send could otherwise include a late attachment.
    if (this.pendingSubmitTimer !== null || this.pendingSubmitAbort !== null) {
      this.clearPendingSubmit();
      record(this.submission, 'noSubmit');
    } else {
      record(trace, 'noSubmit');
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
      const recoveryText =
        recovery?.fallbackText ??
        (detail.result && detail.result !== detail.confirmationText ? detail.result : undefined);
      const hasRecovery = Boolean(recoveryText?.trim());
      const turn = this.machine.activeTurn;
      const startConversationKey = normalizeConversationKey(location.href);
      const isStaleConversation = () =>
        normalizeConversationKey(location.href) !== startConversationKey || this.checkConversation();
      let actionBusy = false;
      let receipt: string | undefined;
      let receiptInserted = false;
      const actions: Array<{ label: string; kind: 'primary' | 'secondary'; onClick: () => void }> = [];

      if (hasRecovery) {
        actions.push(
          {
            label: 'Paste as text',
            kind: 'primary',
            onClick: () => {
              if (actionBusy || isStaleConversation()) return;
              actionBusy = true;
              void (async () => {
                try {
                  const { insertText } = this.getActiveAdapter();
                  if (!insertText) {
                    actionBusy = false;
                    return;
                  }
                  const nudge = turnNudge(turn, detail.nudge);
                  const ok = await insertText(withResultTrailer(recoveryText!, this.trailerDiagnosis(detail), nudge), {
                    label: recovery?.fileName ? `Result: ${recovery.fileName}` : 'Result',
                    raw: true,
                  });
                  if (ok) {
                    clearActionStrip(card);
                    if (nudge) markNudged(turn);
                    if (label) label.textContent = 'Result pasted';
                    renderLifecyclePill(card, { tone: 'info', label: 'Pasted · Ready to send' });
                    record(trace, 'inserted');
                  } else {
                    actionBusy = false;
                    useUIStore.getState().addNotification({
                      type: 'warning',
                      title: 'Paste failed',
                      message: 'Could not paste result text into the composer.',
                    });
                  }
                } catch {
                  actionBusy = false;
                }
              })();
            },
          },
          {
            label: 'Send anyway',
            kind: 'secondary',
            onClick: () => {
              if (actionBusy || isStaleConversation()) return;
              actionBusy = true;
              void (async () => {
                try {
                  const { insertText, submitForm } = this.getActiveAdapter();
                  if (!submitForm) {
                    actionBusy = false;
                    return;
                  }
                  if (recovery?.fileName && insertText && !receiptInserted && this.isComposerEmpty()) {
                    const nudge = turnNudge(turn, detail.nudge);
                    receipt ??= attachmentReceipt(
                      recovery.fileName,
                      detail.isError,
                      this.trailerDiagnosis(detail),
                      true,
                      nudge,
                    );
                    receiptInserted = await insertText(receipt).catch(() => false);
                    if (receiptInserted && nudge) markNudged(turn);
                  }
                  const ok = await submitForm({ automatic: false });
                  if (ok) {
                    clearActionStrip(card);
                    if (label) label.textContent = 'Result';
                    renderLifecyclePill(card, { tone: 'success', label: 'Sent manually' });
                    record(trace, 'submit');
                  } else {
                    actionBusy = false;
                    useUIStore.getState().addNotification({
                      type: 'warning',
                      title: 'Send failed',
                      message: 'Could not send message. Review the page and try again.',
                    });
                  }
                } catch {
                  actionBusy = false;
                  useUIStore.getState().addNotification({
                    type: 'warning',
                    title: 'Send failed',
                    message: 'Could not send message. Review the page and try again.',
                  });
                }
              })();
            },
          },
        );
      }

      actions.push(
        {
          label: 'Re-check page controls',
          kind: hasRecovery ? 'secondary' : 'primary',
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
      );

      showActionStrip(card, {
        tone: 'warning',
        message,
        actions,
      });
    }
    return false;
  }

  private async attachFileWithTimeout(
    attachFile: (file: File) => Promise<boolean>,
    file: File,
    callKey: string,
    trace?: Context,
    expectedTurnId?: string,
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
        if (ok) return 'attached';
        return attachmentOutcomes.get(file)?.status ?? (gemini ? 'unknown' : 'failed');
      },
      timeoutMs,
      expectedTurnId,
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
    const reason =
      outcome === 'attached' && previews.has(file)
        ? 'preview'
        : outcome === 'failed'
          ? 'attachmentFailed'
          : 'unconfirmed';
    record(trace, reason, start);
    return outcome;
  }

  private async handleAutoSubmit(trace?: Context): Promise<void> {
    this.clearSubmitCountdown();
    const turn = this.machine.activeTurn;
    if (!turn || turn.outcome || turn.signal.aborted || this.checkConversation()) return;
    const stale = () =>
      turn !== this.machine.activeTurn || turn.outcome || turn.signal.aborted || this.checkConversation();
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
      const userTurnsBefore = countUserTurns();
      const busyBefore = hostBusy();
      if (!this.machine.advanceDelivery('submitting')) return;
      record(trace, 'submit');
      const submitted = await this.runWithTimeout(() => submitForm({ automatic: true }), 15_000, false, 'submitForm');
      if (stale()) return;
      if (!submitted) {
        record(trace, 'unchecked', start);
        this.probeAdapterHealth();
        this.machine.settleTurn('review_needed', 'submit_failed');
        retireAutomationBatch();
        return;
      }
      this.machine.advanceDelivery('submitted');
      this.machine.breaker.submitted();
      // The host may clear the composer and acknowledge a send in either order.
      let acknowledged = false;
      const receipt = await waitForCondition({
        check: () => {
          acknowledged ||= (!busyBefore && hostBusy()) || countUserTurns() > userTurnsBefore;
          return acknowledged && isComposerClear(plugin);
        },
        timeoutMs: 1500,
        pollMs: 100,
        signal: turn.signal,
        observeTarget: document.body,
      });
      if (stale()) {
        if (turn.reason === 'receipt_unconfirmed') record(trace, 'unchecked', start);
        return;
      }
      if (receipt !== 'met' || !isComposerClear(plugin)) {
        record(trace, 'unchecked', start);
        this.probeAdapterHealth();
        this.machine.settleTurn(
          'review_needed',
          isComposerClear(plugin) ? 'receipt_unconfirmed' : 'composer_not_cleared',
        );
        retireAutomationBatch();
        return;
      }
      record(trace, 'submitConfirmed', start);
      for (const { callId, fileName, markdown, capped } of this.pendingResults) {
        if (!capped) this.resultDedup.record(callId, fileName, markdown);
        this.resultDelta.record(callId, fileName, markdown);
      }
      this.machine.advanceDelivery('completed');
      this.machine.settleTurn('completed');
      retireAutomationBatch();
    } catch (error) {
      if (stale()) return;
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
