import {
  canPromoteConversation,
  normalizeConversationKey,
  waitForCondition,
  type AutomationStateMachine,
  type CancelReason,
  type TurnSnapshot,
} from '../../../../packages/core-automation/src/automation-machine';
import { deliveries, previews, record, type Context, type DiagnosticMeta } from './diagnostics';
import { resultFilename } from './result-filename';
import { resolveAdapterCapability } from '../plugins/adapter-controller';
import { createLogger } from '@extension/shared/lib/logger';
import { useAppState } from '../stores/appState';
import type { AdapterHealthReport } from '../../../../packages/host-adapters/src/health';
import { attachmentOutcomes } from '../../../../packages/host-adapters/src/result-attachments';
import { fitsAdaptiveInlineLimit, ResultDedup, toResultMarkdown, toResultMarkdownWithMeta } from './result-markdown';
import {
  cappedArtifactText,
  compressHashlineEditInline,
  compressRepeatedShellInline,
  fetchHintMarkdown,
  MAX_ARTIFACT_TOTAL_BYTES,
  MAX_ARTIFACTS,
  normalizeArtifactCallId,
  resultArtifacts,
} from './result-artifacts';
import { GET_TOOL_RESULT_RANGE, getMetaToolSchema, META_TOOLS } from '../core/metaTools';
import { getSessionToken } from '../components/sidebar/Instructions/instructionGeneratorCompact';
import { ResultDeltaTracker } from './result-delta';
import { tokenLedger } from './token-ledger';
import { metricsObserver, reportDeliveryMetrics } from './metrics-observer';
import { attachmentReceipt, markNudged, turnNudge, withResultTrailer } from './result-trailer';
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
import {
  MAX_CONSECUTIVE_RECOVERY_LOOPS,
  formatRecoveryPrompt,
  isRecoveryEligibleErrorCode,
  type RecoveryFailureKind,
} from '../../../../packages/core-parser/src/self-reflection';
import {
  buildCompactInstructions,
  syncInstructionsForConversation,
} from '../components/sidebar/Instructions/instructionsService';
import {
  headerRecoveryEvents,
  PARSE_ERROR_FUNCTION_NAME,
  resetParseErrorState,
  resetParseErrorStreak,
} from './parse-error-announcer';
import {
  consumeRecoveryAttempt,
  flushPendingSelfReflectionsFromLatestTurn,
  isRecoveryCapped,
  markAwaitingReflection,
  registerDeliveryPendingCheck,
  resetRecoveryState,
  resetRecoveryStreak,
} from './self-reflection-recovery';
import { promoteSelfReflectionsConversation } from './self-reflection-store';
import {
  clearCardCountdown,
  formatLifecycleStatus,
  renderLifecyclePill,
  showCardCountdown,
} from '../render_prescript/src/renderer/cardTransparency';
import { getAllCardHosts } from '../../../../packages/ui-cards/src/card-host';
import {
  countUserTurns,
  isComposerClear,
  isEditToolName,
  isReadToolName,
  type AttachmentOutcome,
  type AutomationState,
  type ToolExecutionCompleteDetail,
} from './automation-delivery';

export type { AutomationState, ToolExecutionCompleteDetail };

const logger = createLogger('AutomationService');
const navApi = () => (window as any).navigation;
const ATTACH_SUB_REASONS = new Set(['missing_picker', 'dispatch_failed', 'busy_timeout', 'no_chip_timeout']);
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const extractErrorSummary = (result?: string): string => {
  if (!result) return 'Tool call failed.';
  const cleaned = result
    .replace(/<\/?function_result(?:\s[^>]*)?>/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || 'Tool call failed.';
};
const safeCompactInstructions = (): string => {
  try {
    return buildCompactInstructions();
  } catch {
    return '';
  }
};
type CardEntry = { card: HTMLElement; anchor: Element };
type FailOpts = {
  control?: DiagnosticMeta['control'];
  subReason?: DiagnosticMeta['subReason'];
  start?: number;
  recheck?: boolean;
};

export class AutomationService {
  private static instance: AutomationService | null = null;
  public readonly machine: AutomationStateMachine = automationMachine;
  private isInitialized = false;
  private eventListener: ((e: Event) => void) | null = null;
  private userEditListener: ((e: Event) => void) | null = null;
  private navListener: (() => void) | null = null;
  private navApiListener: (() => void) | null = null;
  private navPollListener: (() => void) | null = null;
  private navApiTimer: ReturnType<typeof setTimeout> | null = null;
  private navPollTimer: number | null = null;
  private pendingSubmitTimer: number | null = null;
  private pendingSubmitAbort: AbortController | null = null;
  private submitWake: (() => void) | null = null;
  private activeSubmitCountdownCard: HTMLElement | null = null;
  private submission?: Context;
  private submitDeferStart = 0;
  private submitInFlight = false;
  private pendingCompletions = 0;
  private queuedCompletions: Array<{
    event: CustomEvent<ToolExecutionCompleteDetail>;
    batch: ReturnType<typeof activeAutomationBatch>;
    conversationKey: string;
    enqueuedAt: number;
  }> = [];
  private drainingQueue = false;
  private promptedTurn?: string;
  private recoveryPromptedTurn?: string;
  private recoveryCappedTurn?: string;
  private trailerDiagnosesSent = new Set<string>();
  private fallbackLogged = new Set<string>();
  private conversationKey = normalizeConversationKey(globalThis.location?.href ?? '');
  private pendingResults: Array<{ callId: string; fileName: string; markdown: string; capped: boolean }> = [];
  private resultDedup = new ResultDedup();
  private resultDelta = new ResultDeltaTracker();
  private unsubscribePreferences: (() => void) | null = null;
  private unsubscribeSnapshot: (() => void) | null = null;
  private unregisterDeliveryPending: (() => void) | null = null;

  private get attachInFlight() {
    return this.machine.isAttachmentActive && !this.machine.isAttachmentSlotHeld;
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
  public isServiceInitialized(): boolean {
    return this.isInitialized;
  }
  public probeAdapterHealth(): AdapterHealthReport | null {
    return useAppState.getState().recheckAdapterHealth?.() ?? null;
  }
  public async getCurrentAutomationState(): Promise<AutomationState | null> {
    return this.getAutomationState();
  }
  public async updateAutomationStateOnWindow(): Promise<void> {
    await this.exposeAutomationStateToWindow();
  }
  public async triggerTestAutomation(detail: ToolExecutionCompleteDetail): Promise<void> {
    await this.handleToolExecutionComplete(new CustomEvent('mcp:tool-execution-complete', { detail }));
  }
  public cancelTurn(reason: CancelReason): boolean {
    const card = this.activeSubmitCountdownCard ?? this.findLatestCompletedCard();
    this.clearPendingSubmit();
    const cancelled = this.machine.cancelTurn(reason);
    cancelAutomation(reason);
    if (card)
      renderLifecyclePill(
        card,
        formatLifecycleStatus(undefined, { deliveryStage: 'idle', outcome: 'cancelled', reason }),
      );
    return cancelled;
  }

  private collectCards(): CardEntry[] {
    const entries: CardEntry[] = [];
    const seen = new Set<HTMLElement>();
    for (const h of getAllCardHosts())
      if (h.host.isConnected) {
        entries.push({ card: h.card, anchor: h.host });
        seen.add(h.card);
      }
    document.querySelectorAll<HTMLElement>('.function-block').forEach(el => {
      if (!seen.has(el)) entries.push({ card: el, anchor: el });
    });
    return entries;
  }

  private findLatestCompletedCard(): HTMLElement | null {
    const cards = this.collectCards().map(e => e.card);
    for (let i = cards.length - 1; i >= 0; i--)
      if (cards[i]!.classList.contains('exec-success') || cards[i]!.classList.contains('exec-error')) return cards[i]!;
    return cards[cards.length - 1] ?? null;
  }

  private clearSubmitCountdown(): void {
    if (this.activeSubmitCountdownCard) {
      clearCardCountdown(this.activeSubmitCountdownCard);
      this.activeSubmitCountdownCard = null;
    }
  }

  private publishSnapshot(snapshot: TurnSnapshot | null): void {
    (window as any).__mcpAutomationSnapshot = snapshot;
    if (snapshot && !snapshot.outcome) this.startNavPoll();
    else {
      this.pendingResults = [];
      this.stopNavPoll();
    }
  }

  private startNavPoll(): void {
    const tick = () =>
      !this.machine.activeTurn || this.machine.activeTurn.outcome ? this.stopNavPoll() : this.checkConversation();
    const nav = navApi();
    if (typeof nav?.addEventListener === 'function') {
      if (!this.navPollListener) {
        this.navPollListener = tick;
        nav.addEventListener('currententrychange', tick);
      }
      return;
    }
    // MV3 isolated-world patches cannot observe main-world history.pushState calls.
    if (this.navPollTimer === null) this.navPollTimer = window.setInterval(tick, 150);
  }

  private stopNavPoll(): void {
    if (this.navPollListener) {
      navApi()?.removeEventListener?.('currententrychange', this.navPollListener);
      this.navPollListener = null;
    }
    if (this.navPollTimer !== null) {
      clearInterval(this.navPollTimer);
      this.navPollTimer = null;
    }
  }

  private failTurn(
    trace: Context | undefined,
    reason: Parameters<typeof record>[1],
    failReason: string,
    opts?: FailOpts,
  ): false {
    const meta: DiagnosticMeta | undefined =
      opts?.subReason || opts?.control
        ? {
            ...(opts.subReason ? { subReason: opts.subReason } : {}),
            ...(opts.control ? { control: opts.control } : {}),
          }
        : undefined;
    record(trace, reason, opts?.start, meta);
    if (opts?.recheck) this.probeAdapterHealth();
    this.machine.settleTurn('failed', failReason);
    retireAutomationBatch();
    return false;
  }

  private checkHealthGate(
    trace: Context | undefined,
    allowKey: 'allowAutoInsert' | 'allowAutoSubmit',
    control: 'input' | 'send',
  ) {
    const health = this.probeAdapterHealth();
    if (!health) return { health: null, ok: true };
    const turnKey = trace?.turnId ?? this.machine.activeTurn?.conversationKey ?? 'default';
    for (const cap of ['composer', 'attachment', 'submit'] as const) {
      const key = `${turnKey}:${cap}`;
      if (health.capabilities[cap].status === 'degraded_fallback' && !this.fallbackLogged.has(key)) {
        this.fallbackLogged.add(key);
        record(trace, 'selectorFallback');
      }
    }
    if (health.restriction !== 'none') return { health, ok: this.failTurn(trace, 'hostRestricted', 'host_restricted') };
    if (!health.effectiveAutomation[allowKey])
      return { health, ok: this.failTurn(trace, 'selectorBroken', 'selector_broken', { control }) };
    return { health, ok: true };
  }

  private checkConversation(): boolean {
    syncAutomationArmingForUrl();
    const nextKey = normalizeConversationKey(location.href);
    if (nextKey !== this.conversationKey) {
      const prevKey = this.conversationKey;
      const promoted = Boolean(prevKey && canPromoteConversation(prevKey, nextKey));
      this.conversationKey = nextKey;
      if (promoted) {
        activeAutomationBatch()?.promoteIfPossible(location.href);
        promoteSelfReflectionsConversation(prevKey, nextKey);
      } else {
        this.clearResults();
        metricsObserver.cancelPending();
        this.recoveryPromptedTurn = undefined;
        this.recoveryCappedTurn = undefined;
        resetRecoveryState();
        syncInstructionsForConversation();
      }
    }
    const activeTurn = this.machine.activeTurn;
    if (!activeTurn || activeTurn.outcome || nextKey === activeTurn.conversationKey) return false;
    if (canPromoteConversation(activeTurn.conversationKey, nextKey)) {
      this.machine.onConversationChange(nextKey);
      activeAutomationBatch()?.promoteIfPossible(location.href);
      return false;
    }
    const navTrace = this.submission ?? activeAutomationBatch()?.trace;
    if (navTrace) record(navTrace, 'navigation');
    this.fallbackLogged.clear();
    this.clearPendingSubmit();
    metricsObserver.cancelPending();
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
    this.pendingSubmitAbort?.abort();
    this.pendingSubmitAbort = null;
    this.submitWake = null;
    this.clearSubmitCountdown();
  }

  public async initialize(): Promise<void> {
    if (this.isInitialized) return;
    this.unsubscribeSnapshot?.();
    this.unsubscribeSnapshot = this.machine.subscribe(snap => this.publishSnapshot(snap));
    this.unregisterDeliveryPending?.();
    this.unregisterDeliveryPending = registerDeliveryPendingCheck(() => this.deliveryPending);
    this.publishSnapshot(this.machine.getSnapshot());
    this.setupListeners();
    metricsObserver.setAdapterResolver(() => this.getActiveAdapter().plugin?.name);
    await this.exposeAutomationStateToWindow();
    this.probeAdapterHealth();
    let lastPrefs = useAppState.getState().preferences;
    this.unsubscribePreferences?.();
    this.unsubscribePreferences = useAppState.subscribe(s => {
      if (s.preferences !== lastPrefs) {
        lastPrefs = s.preferences;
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
    this.unregisterDeliveryPending?.();
    this.unregisterDeliveryPending = null;
    this.stopNavPoll();
    this.clearPendingSubmit();
    if (this.navApiTimer !== null) {
      clearTimeout(this.navApiTimer);
      this.navApiTimer = null;
    }
    this.submitInFlight = false;
    this.pendingCompletions = 0;
    this.queuedCompletions = [];
    this.drainingQueue = false;
    this.submission = undefined;
    this.recoveryPromptedTurn = undefined;
    this.recoveryCappedTurn = undefined;
    resetRecoveryState();
    this.trailerDiagnosesSent.clear();
    this.fallbackLogged.clear();
    this.clearResults();
    retireAutomationBatch();
    disarmAutomationSession();
    this.machine.reset();
    (window as any).__mcpAutomationSnapshot = null;
    if (!this.isInitialized) return;
    if (this.eventListener) document.removeEventListener('mcp:tool-execution-complete', this.eventListener);
    if (this.userEditListener) document.removeEventListener('beforeinput', this.userEditListener, true);
    if (this.navListener) {
      window.removeEventListener('popstate', this.navListener);
      window.removeEventListener('hashchange', this.navListener);
    }
    if (this.navApiListener) {
      const nav = navApi();
      nav?.removeEventListener?.('navigate', this.navApiListener);
      nav?.removeEventListener?.('navigatesuccess', this.navApiListener);
    }
    this.eventListener = this.userEditListener = this.navListener = this.navApiListener = null;
    this.isInitialized = false;
  }

  private setupListeners(): void {
    const syncNav = () => {
      if (!syncAutomationArmingForUrl()) resetParseErrorState();
      this.checkConversation();
    };
    if (this.eventListener) document.removeEventListener('mcp:tool-execution-complete', this.eventListener);
    this.eventListener = (event: Event) => {
      const customEvent = event as CustomEvent<ToolExecutionCompleteDetail>;
      const batch = activeAutomationBatch();
      if (location.hostname === 'www.google.com' && !batch?.validTurn) return;
      this.pendingCompletions++;
      this.queuedCompletions.push({
        event: customEvent,
        batch,
        conversationKey: normalizeConversationKey(location.href),
        enqueuedAt: Date.now(),
      });
      void this.drainCompletionQueue();
    };
    document.addEventListener('mcp:tool-execution-complete', this.eventListener);

    if (this.userEditListener) document.removeEventListener('beforeinput', this.userEditListener, true);
    this.userEditListener = (e: Event) => {
      if (
        e.isTrusted &&
        e.target instanceof Element &&
        e.target.closest('textarea, [contenteditable="true"], [role="textbox"]') &&
        (this.pendingSubmitTimer !== null || this.pendingSubmitAbort !== null || this.submitInFlight)
      ) {
        record(this.submission, 'draft');
        this.clearPendingSubmit();
        this.recoveryPromptedTurn = undefined;
        this.recoveryCappedTurn = undefined;
        resetRecoveryStreak();
        this.machine.cancelTurn('user_edit');
        retireAutomationBatch();
      }
    };
    document.addEventListener('beforeinput', this.userEditListener, true);

    if (this.navListener) {
      window.removeEventListener('popstate', this.navListener);
      window.removeEventListener('hashchange', this.navListener);
    }
    this.navListener = syncNav;
    window.addEventListener('popstate', syncNav);
    window.addEventListener('hashchange', syncNav);

    const nav = navApi();
    if (typeof nav?.addEventListener === 'function') {
      if (this.navApiListener) {
        nav.removeEventListener?.('navigate', this.navApiListener);
        nav.removeEventListener?.('navigatesuccess', this.navApiListener);
      }
      this.navApiListener = () => {
        if (this.navApiTimer !== null) clearTimeout(this.navApiTimer);
        this.navApiTimer = setTimeout(() => {
          this.navApiTimer = null;
          syncNav();
        }, 0);
      };
      nav.addEventListener('navigate', this.navApiListener);
      nav.addEventListener('navigatesuccess', this.navApiListener);
    }
  }

  private getAutomationState(): AutomationState | null {
    try {
      const p = useAppState.getState().preferences;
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
      logger.error('Error getting automation state:', error);
      return null;
    }
  }

  private getActiveAdapter() {
    const state = useAppState.getState(),
      reg = state.getActiveAdapter(),
      plugin = reg?.plugin;
    return {
      plugin,
      insertText: plugin?.insertText?.bind(plugin) ?? null,
      attachFile: plugin?.attachFile?.bind(plugin) ?? null,
      submitForm: plugin?.submitForm?.bind(plugin) ?? null,
      isReady: !!plugin && reg.status === 'active' && !state.lastAdapterError,
    };
  }

  private async exposeAutomationStateToWindow(): Promise<void> {
    const state = this.getAutomationState();
    if (state) (window as any).__mcpAutomationState = state;
  }
  private async drainCompletionQueue(): Promise<void> {
    if (this.drainingQueue) return;
    this.drainingQueue = true;
    await Promise.resolve();
    try {
      while (this.queuedCompletions.length > 0) {
        const head = this.queuedCompletions.shift()!;
        let consumed = 1;
        try {
          if (this.checkConversation() || (head.batch?.validTurn && !head.batch.current)) continue;
          if (head.conversationKey !== this.conversationKey) continue;
          const batchConsumed = await this.tryHandleInlineBatch(head);
          if (batchConsumed !== null) {
            consumed += batchConsumed;
          } else {
            await this.handleToolExecutionComplete(head.event);
          }
        } catch (err) {
          logger.error('Completion queue error:', err);
        } finally {
          this.pendingCompletions = Math.max(0, this.pendingCompletions - consumed);
          if (this.pendingCompletions === 0) this.submitWake?.();
        }
      }
    } finally {
      this.drainingQueue = false;
    }
  }

  private isInlineBatchEligible(detail: ToolExecutionCompleteDetail | undefined): boolean {
    if (!detail?.result) return false;
    if (detail.isError || detail.isFileAttachment || detail.forceManualInsert || detail.skipAutoInsertCheck)
      return false;
    if (detail.functionName === PARSE_ERROR_FUNCTION_NAME) return false;
    const state = this.getAutomationState();
    if (!state?.autoInsert || !isAutomationArmed()) return false;
    const { plugin, insertText, attachFile, isReady } = this.getActiveAdapter();
    if (!isReady || !plugin || !insertText) return false;
    const adapter = plugin as unknown as { capabilities?: typeof plugin.capabilities } & Record<string, unknown>;
    if (resolveAdapterCapability(adapter, 'text-insertion') !== 'supported') return false;
    const delivery = useAppState.getState().preferences.resultDelivery;
    const hasAttach = resolveAdapterCapability(adapter, 'file-attachment') === 'supported' && Boolean(attachFile);
    return delivery === 'inline' || (delivery === 'adaptive' && fitsAdaptiveInlineLimit(detail.result)) || !hasAttach;
  }

  private async tryHandleInlineBatch(head: {
    event: CustomEvent<ToolExecutionCompleteDetail>;
    batch: ReturnType<typeof activeAutomationBatch>;
    conversationKey: string;
    enqueuedAt: number;
  }): Promise<number | null> {
    const headDetail = head.event.detail;
    if (!this.isInlineBatchEligible(headDetail)) return null;
    if (this.queuedCompletions.length === 0) return null;
    const state = this.getAutomationState();
    if (!state) return null;
    const initialBatch = head.batch;
    const initialDelivery = useAppState.getState().preferences.resultDelivery;
    const initialAdapter = this.getActiveAdapter().plugin;
    const hasAdjacent =
      this.queuedCompletions[0]!.conversationKey === head.conversationKey &&
      this.queuedCompletions[0]!.batch === initialBatch &&
      this.isInlineBatchEligible(this.queuedCompletions[0]!.event.detail);
    if (!hasAdjacent) return null;

    flushPendingSelfReflectionsFromLatestTurn();
    retireUnconfirmedSubmission();
    if (!this.machine.activeTurn || this.machine.activeTurn.outcome)
      this.machine.beginTurn(normalizeConversationKey(location.href));
    const turn = this.machine.activeTurn!;
    const stale = () =>
      turn !== this.machine.activeTurn ||
      turn.signal.aborted ||
      this.checkConversation() ||
      turn.conversationKey !== this.conversationKey ||
      Boolean(turn.outcome && turn.reason !== 'attachment_timeout');

    const delay = useAppState.getState().preferences?.autoInsertDelay || 0;
    const delayMs = delay * 1000;
    if (delayMs > 0) await sleep(delayMs);

    if (stale() || (initialBatch?.validTurn && (!initialBatch.current || initialBatch.interrupted))) {
      let discarded = 0;
      while (
        this.queuedCompletions.length > 0 &&
        this.queuedCompletions[0]!.conversationKey === head.conversationKey &&
        this.queuedCompletions[0]!.batch === initialBatch
      ) {
        const dropped = this.queuedCompletions.shift()!;
        record(
          deliveries.get(dropped.event.detail),
          (initialBatch && !initialBatch.current) || this.machine.activeTurn?.reason === 'navigation'
            ? 'navigation'
            : 'cancelled',
        );
        discarded++;
      }
      record(
        deliveries.get(headDetail),
        (initialBatch && !initialBatch.current) || this.machine.activeTurn?.reason === 'navigation'
          ? 'navigation'
          : 'cancelled',
      );
      return discarded;
    }

    const now = Date.now();
    const postState = this.getAutomationState();
    const postDelivery = useAppState.getState().preferences.resultDelivery;
    const postAdapter = this.getActiveAdapter();
    if (
      !postState?.autoInsert ||
      !postAdapter.isReady ||
      !postAdapter.plugin ||
      !postAdapter.insertText ||
      (postAdapter.plugin?.name ?? postAdapter.plugin) !== (initialAdapter?.name ?? initialAdapter) ||
      postDelivery !== initialDelivery
    ) {
      await this.handleToolExecutionComplete(head.event);
      return 0;
    }

    const members: Array<typeof head> = [head];
    while (this.queuedCompletions.length > 0) {
      const next = this.queuedCompletions[0]!;
      if (
        next.conversationKey !== head.conversationKey ||
        next.batch !== initialBatch ||
        now - next.enqueuedAt < delayMs ||
        !this.isInlineBatchEligible(next.event.detail)
      )
        break;
      members.push(this.queuedCompletions.shift()!);
    }
    if (members.length === 1) {
      await this.handleToolExecutionComplete(head.event);
      return 0;
    }

    const traces = members.map(m => deliveries.get(m.event.detail));
    const { health, ok: healthy } = this.checkHealthGate(traces[0], 'allowAutoInsert', 'input');
    if (!healthy) {
      void health;
      return members.length - 1;
    }

    resetParseErrorStreak();
    this.recoveryPromptedTurn = undefined;
    this.recoveryCappedTurn = undefined;
    let editLoopTripped = false;
    const preparedMembers: Array<{
      detail: ToolExecutionCompleteDetail;
      trace: Context | undefined;
      callId: string;
      full: string;
      controlPayload: string;
      payload: string;
      fileName: string;
      capped: boolean;
      semanticArtifact?: string;
      nudgeKind?: ToolExecutionCompleteDetail['nudge'];
    }> = [];

    const lookupAvailable = META_TOOLS.has(GET_TOOL_RESULT_RANGE) && Boolean(getMetaToolSchema(GET_TOOL_RESULT_RANGE));
    const sessionToken = getSessionToken();
    tokenLedger.trackConversation(globalThis.location?.href ?? '');
    for (const m of members) {
      const d = m.event.detail;
      const callId = d.callId ?? 'result';
      const callKey = opaqueCallKey(d.callId ?? d.fileName ?? crypto.randomUUID());
      this.machine.registerCall(callKey, 'processed');
      this.machine.advanceCallTo(callKey, 'processed');
      let memberEditLoop = false;
      if (d.filePath) {
        if (isReadToolName(d.functionName)) this.machine.breaker.recordFileRead(d.filePath);
        else if (isEditToolName(d.functionName)) {
          memberEditLoop = this.machine.breaker.recordEditOutcome(d.filePath, false);
          editLoopTripped ||= memberEditLoop;
        }
      }
      const fileName =
        d.fileName && /^[a-zA-Z0-9_-]{1,60}\.txt$/.test(d.fileName)
          ? d.fileName
          : resultFilename(d.functionName ?? 'mcp', callId);
      const full = toResultMarkdown(d.result!, { applyCaps: false, isError: false });
      const { markdown, continuation } = toResultMarkdownWithMeta(d.result!, {
        capScale: tokenLedger.capScale(),
        isError: false,
        callId,
      });
      const capped = full !== markdown;
      const controlPayload = capped
        ? markdown +
          fetchHintMarkdown(callId, fileName, cappedArtifactText(full), true, full.length, continuation, sessionToken)
        : d.result!;
      preparedMembers.push({
        detail: d,
        trace: deliveries.get(d),
        callId,
        full,
        controlPayload,
        payload: controlPayload,
        fileName,
        capped,
        nudgeKind: memberEditLoop ? 'editLoop' : d.nudge,
      });
    }

    // Phase 7: semantic compression for verified built-in hashline edits in automatic inline batches.
    const claimedArtifactIds = new Set<string>();
    let batchArtifactCount = 0;
    let batchArtifactBytes = 0;
    for (const pm of preparedMembers) {
      if (pm.capped) {
        claimedArtifactIds.add(normalizeArtifactCallId(pm.callId));
        batchArtifactCount++;
        batchArtifactBytes += cappedArtifactText(pm.full).length * 2;
      }
    }
    const registeredSemanticKeys: string[] = [];
    for (const pm of preparedMembers) {
      const editBoundary = pm.detail.editSummaryBoundary;
      const shellBoundary = !editBoundary ? pm.detail.shellSummaryBoundary : undefined;
      const explicitCallId = pm.detail.callId?.trim();
      if ((!editBoundary && !shellBoundary) || !explicitCallId || pm.detail.forceManualInsert || pm.detail.isError)
        continue;
      const normId = normalizeArtifactCallId(explicitCallId);
      if (claimedArtifactIds.has(normId) || resultArtifacts.has(explicitCallId)) continue;
      const res = editBoundary
        ? compressHashlineEditInline(pm.detail.result!, {
            callId: explicitCallId,
            fileName: pm.fileName,
            boundary: editBoundary,
            sessionToken,
            lookupAvailable,
            controlPayload: pm.controlPayload,
          })
        : compressRepeatedShellInline(pm.detail.result!, {
            callId: explicitCallId,
            fileName: pm.fileName,
            boundary: shellBoundary!,
            sessionToken,
            lookupAvailable,
            controlPayload: pm.controlPayload,
          });
      if (!res.compressed) continue;
      const artifactBytes = res.originalBody.length * 2;
      if (batchArtifactCount + 1 > MAX_ARTIFACTS || batchArtifactBytes + artifactBytes > MAX_ARTIFACT_TOTAL_BYTES) {
        continue;
      }
      resultArtifacts.register(explicitCallId, pm.fileName, res.originalBody);
      registeredSemanticKeys.push(explicitCallId);
      claimedArtifactIds.add(normId);
      batchArtifactCount++;
      batchArtifactBytes += artifactBytes;
      pm.semanticArtifact = res.originalBody;
      pm.payload = res.payload;
    }
    // Verify every promised artifact is retained intact before exposing hints.
    for (const pm of preparedMembers) {
      if (pm.semanticArtifact && !resultArtifacts.hasExact(pm.callId, pm.semanticArtifact)) {
        pm.semanticArtifact = undefined;
        pm.payload = pm.controlPayload;
      }
    }

    await this.exposeAutomationStateToWindow();
    if (stale()) {
      for (const key of registeredSemanticKeys) resultArtifacts.delete(key);
      return members.length - 1;
    }

    const blocks = preparedMembers.map(pm => pm.payload);
    const diagnoses = preparedMembers
      .map(pm => this.trailerDiagnosis(pm.detail))
      .filter((d): d is string => Boolean(d));
    const hasMore = this.pendingCompletions - members.length > 0 || this.machine.hasPendingCalls();
    let nudge: string | undefined;
    for (const pm of preparedMembers) {
      const nextNudge = turnNudge(turn, pm.nudgeKind, hasMore);
      if (nextNudge) nudge = nextNudge;
    }
    const joined = blocks.join('\n\n');
    const combinedPayload = withResultTrailer(joined, diagnoses.join('\n') || undefined, nudge);
    const inserted = await postAdapter
      .insertText(combinedPayload, { source: 'tool-result', blocks })
      .catch(err => (logger.error('Error inserting batched text:', err), false));

    if (inserted && !stale()) {
      if (nudge) markNudged(turn);
      for (const pm of preparedMembers) {
        if (!pm.semanticArtifact && pm.capped) resultArtifacts.register(pm.callId, pm.fileName, pm.full);
        tokenLedger.addChars(pm.payload.length);
        reportDeliveryMetrics({
          rawChars: pm.full.length,
          deliveredChars: pm.payload.length,
          sessionEstTokens: tokenLedger.effectiveTokens,
          deliveryMode: 'inline',
        });
        record(pm.trace, 'inserted', undefined, { deliveryMode: 'inline', payloadChars: pm.payload.length });
      }
      this.machine.advanceDelivery('verified');
      if (this.recoveryCappedTurn === turn.turnId) {
        record(traces[traces.length - 1], 'noSubmit', undefined, { subReason: 'recovery_capped' });
      } else if (postState.autoSubmit) {
        const lastTrace = traces[traces.length - 1];
        this.submission = lastTrace && { ...lastTrace, attemptId: undefined };
        record(this.submission, 'pending', undefined, editLoopTripped ? { subReason: 'edit_loop_nudge' } : undefined);
        this.scheduleCoalescedSubmit(postState.autoSubmitDelay);
      } else {
        record(traces[traces.length - 1], 'noSubmit');
      }
    } else {
      for (const key of registeredSemanticKeys) resultArtifacts.delete(key);
      if (!inserted) {
        this.probeAdapterHealth();
        for (const pm of preparedMembers) {
          record(pm.trace, 'insertError', undefined, {
            deliveryMode: 'inline',
            control: 'input',
            payloadChars: pm.payload.length,
          });
        }
        if (!stale()) {
          useAppState.getState().addNotification({
            type: 'warning',
            title: 'Inline delivery blocked',
            message: 'Check the draft before inserting or attaching this result manually.',
          });
          this.machine.settleTurn('failed', 'inline_blocked');
        }
      }
    }
    return members.length - 1;
  }

  private async handleToolExecutionComplete(event: CustomEvent<ToolExecutionCompleteDetail>): Promise<void> {
    const detail = event.detail;
    if (!detail || this.checkConversation()) return;
    flushPendingSelfReflectionsFromLatestTurn();
    const trace = deliveries.get(detail);
    retireUnconfirmedSubmission();
    if (!this.machine.activeTurn || this.machine.activeTurn.outcome)
      this.machine.beginTurn(normalizeConversationKey(location.href));
    const callKey = opaqueCallKey(detail.callId ?? detail.fileName ?? crypto.randomUUID());
    this.machine.registerCall(callKey, 'processed');
    this.machine.advanceCallTo(callKey, 'processed');
    const turn = this.machine.activeTurn!;
    try {
      const state = this.getAutomationState();
      if (!state) return;
      const headerRecovery = headerRecoveryEvents.delete(event) && state.autoExecute;
      if (!isAutomationArmed() && !detail.forceManualInsert && !headerRecovery) {
        record(trace, 'noInsert', undefined, { subReason: 'not_armed' });
        return;
      }
      if (!detail.isError && detail.functionName !== PARSE_ERROR_FUNCTION_NAME) {
        resetParseErrorStreak();
        this.recoveryPromptedTurn = undefined;
        this.recoveryCappedTurn = undefined;
      }
      let editLoopTripped = false;
      if (detail.filePath) {
        if (isReadToolName(detail.functionName) && !detail.isError)
          this.machine.breaker.recordFileRead(detail.filePath);
        else if (isEditToolName(detail.functionName))
          editLoopTripped = this.machine.breaker.recordEditOutcome(detail.filePath, Boolean(detail.isError));
      }
      const effectiveDetail = editLoopTripped ? { ...detail, nudge: 'editLoop' as const } : detail;
      await this.exposeAutomationStateToWindow();
      if (!(state.autoInsert || effectiveDetail.forceManualInsert) || effectiveDetail.skipAutoInsertCheck) {
        record(trace, 'noInsert');
        return;
      }
      const inserted = await this.handleAutoInsert(effectiveDetail, callKey, state.autoSubmit);
      if (turn !== this.machine.activeTurn || turn.outcome || turn.signal.aborted || this.checkConversation()) return;
      if (this.recoveryCappedTurn === turn.turnId) {
        record(trace, 'noSubmit', undefined, { subReason: 'recovery_capped' });
      } else if (inserted && state.autoSubmit) {
        this.submission = trace && { ...trace, attemptId: undefined };
        record(this.submission, 'pending', undefined, editLoopTripped ? { subReason: 'edit_loop_nudge' } : undefined);
        this.scheduleCoalescedSubmit(state.autoSubmitDelay);
      } else record(trace, 'noSubmit', undefined, { subReason: inserted ? undefined : 'insert_unavailable' });
    } catch (error) {
      record(trace, 'processingError');
      logger.error('Error handling tool execution complete:', error);
    }
  }

  private async handleAutoInsert(
    detail: ToolExecutionCompleteDetail,
    callKey: string,
    autoSubmit: boolean,
  ): Promise<boolean> {
    const turn = this.machine.activeTurn!;
    // An attachment timeout settles the turn before the review prompt can be shown.
    const stale = () =>
      turn !== this.machine.activeTurn ||
      turn.signal.aborted ||
      this.checkConversation() ||
      turn.conversationKey !== this.conversationKey ||
      Boolean(turn.outcome && turn.reason !== 'attachment_timeout');
    const batch = activeAutomationBatch(),
      trace = deliveries.get(detail);
    const delay = useAppState.getState().preferences?.autoInsertDelay || 0;
    if (delay > 0) await sleep(delay * 1000);
    const navOrCancel = () =>
      record(
        trace,
        (batch && !batch.current) || this.machine.activeTurn?.reason === 'navigation' ? 'navigation' : 'cancelled',
      );
    if (stale() || detail.skipAutoInsertCheck || (batch?.validTurn && (!batch.current || batch.interrupted))) {
      navOrCancel();
      return false;
    }

    try {
      const { plugin, insertText, attachFile, isReady } = this.getActiveAdapter();
      if (!isReady || !plugin) {
        record(trace, 'insertError', undefined, { subReason: 'adapter_unready' });
        this.machine.settleTurn('failed', 'adapter_not_ready');
        return false;
      }
      const { health, ok: healthy } = this.checkHealthGate(trace, 'allowAutoInsert', 'input');
      if (!healthy) return false;

      const adapter = plugin as unknown as { capabilities?: typeof plugin.capabilities } & Record<string, unknown>;
      const attachmentSupported = resolveAdapterCapability(adapter, 'file-attachment') === 'supported';
      const effectiveAttachFile =
        attachmentSupported && attachFile && (!health || health.effectiveAutomation.allowAutoAttach)
          ? attachFile
          : null;
      if (attachmentSupported && attachFile && health?.capabilities.attachment.status === 'broken')
        record(trace, 'selectorBroken', undefined, { control: 'fileInput' });

      const isParseError = detail.functionName === PARSE_ERROR_FUNCTION_NAME;
      const callId = detail.callId ?? 'result';
      const isDuplicateError =
        detail.errorCode === 'duplicate_completed' ||
        detail.errorCode === 'duplicate_unknown' ||
        detail.recoveryKind === 'duplicate_completed' ||
        detail.recoveryKind === 'duplicate_unknown';
      const isRecoveryEligible =
        detail.isError === true &&
        !isParseError &&
        detail.recoveryEligible !== false &&
        isRecoveryEligibleErrorCode(detail.errorCode) &&
        !(isDuplicateError && detail.isAutomated === false);
      const inferRecoveryKind = (): RecoveryFailureKind => {
        if (detail.recoveryKind) return detail.recoveryKind;
        if (detail.errorCode === 'duplicate_completed') return 'duplicate_completed';
        if (detail.errorCode === 'duplicate_unknown') return 'duplicate_unknown';
        if (detail.errorCode === 'tool_result_error') return 'tool_error';
        return 'exec_error';
      };
      const getTurnRecoverySuffix = (): { suffix: string; capped: boolean } => {
        if (!isRecoveryEligible) return { suffix: '', capped: false };
        if (this.recoveryCappedTurn === turn.turnId) return { suffix: '', capped: true };
        if (this.recoveryPromptedTurn === turn.turnId) return { suffix: '', capped: false };
        if (isRecoveryCapped()) {
          this.recoveryCappedTurn = turn.turnId;
          useAppState.getState().addNotification?.({
            type: 'warning',
            title: 'Auto-recovery limit reached',
            message: `Stopped auto-retry after ${MAX_CONSECUTIVE_RECOVERY_LOOPS} consecutive failed turns.`,
          });
          return { suffix: '', capped: true };
        }
        const attempt = consumeRecoveryAttempt();
        if (attempt === null) return { suffix: '', capped: true };
        this.recoveryPromptedTurn = turn.turnId;
        markAwaitingReflection();
        return {
          suffix: `\n\n${formatRecoveryPrompt({
            failures: [
              {
                id: callId,
                kind: inferRecoveryKind(),
                toolName: detail.functionName,
                callId,
                message: extractErrorSummary(detail.result),
              },
            ],
            attempt,
            maxAttempts: MAX_CONSECUTIVE_RECOVERY_LOOPS,
            compactInstructions: safeCompactInstructions(),
          })}`,
          capped: false,
        };
      };

      const guidance = () =>
        turnNudge(turn, detail.nudge, this.pendingCompletions > 1 || this.machine.hasPendingCalls());
      const doInsert = async (
        text: string,
        mode: DiagnosticMeta['deliveryMode'],
        extra?: DiagnosticMeta,
        onOk?: () => void,
        recoverySuffix = '',
      ) => {
        if (!insertText) return false;
        const nudge = guidance(),
          isInline = mode === 'inline' || mode === 'inline_fallback';
        const payload = isInline
          ? recoverySuffix
            ? `${[text, this.trailerDiagnosis(detail), nudge].filter(Boolean).join('\n')}${recoverySuffix}`
            : withResultTrailer(text, this.trailerDiagnosis(detail), nudge)
          : `${text}${recoverySuffix}`;
        const inserted = await insertText(payload, { source: 'tool-result' }).catch(
          err => (logger.error('Error inserting text:', err), false),
        );
        if (inserted) {
          if (nudge) markNudged(turn);
          onOk?.();
        } else this.probeAdapterHealth();
        record(trace, inserted ? 'inserted' : 'insertError', undefined, {
          deliveryMode: mode,
          ...(inserted
            ? {}
            : { control: 'input', ...(mode === 'inline_fallback' ? { subReason: 'inline_blocked' } : {}) }),
          ...extra,
          ...(isInline ? { payloadChars: text.length } : {}),
        });
        return inserted;
      };
      const insertInline = (text: string, mode: 'inline' | 'inline_fallback' = 'inline') => {
        const recovery = getTurnRecoverySuffix();
        return doInsert(text, mode, undefined, undefined, recovery.suffix);
      };
      const insertReceipt = async (name: string, mode: 'file' | 'stub' | 'delta' = 'file') => {
        if (!insertText) return false;
        await sleep(100);
        if (stale() || (batch?.validTurn && !batch.current)) return false;
        const recovery = getTurnRecoverySuffix();
        const receipt = attachmentReceipt(
          name,
          detail.isError,
          this.trailerDiagnosis(detail),
          this.promptedTurn !== turn.turnId,
          guidance(),
        );
        return doInsert(
          receipt,
          mode,
          undefined,
          () => {
            this.promptedTurn = turn.turnId;
          },
          recovery.suffix,
        );
      };

      if (detail.isFileAttachment && detail.file && attachmentSupported && attachFile) {
        const tryFallback = async (failReason: string) => {
          const text = await this.extractFileFallbackText(detail);
          if (text && insertText) {
            const callId = detail.callId ?? detail.file!.name;
            const fileName =
              detail.fileName && /^[a-zA-Z0-9_-]{1,60}\.txt$/.test(detail.fileName)
                ? detail.fileName
                : detail.file!.name;
            const isError = detail.isError === true;
            tokenLedger.trackConversation(globalThis.location?.href ?? '');
            const full = toResultMarkdown(text, { applyCaps: false, isError });
            const { markdown, continuation } = toResultMarkdownWithMeta(text, {
              capScale: tokenLedger.capScale(),
              isError,
              callId,
            });
            const capped = full !== markdown;
            const payload = capped
              ? markdown +
                fetchHintMarkdown(
                  callId,
                  fileName,
                  cappedArtifactText(full),
                  true,
                  full.length,
                  continuation,
                  getSessionToken(),
                )
              : text;
            if ((await insertInline(payload, 'inline_fallback')) && !stale()) {
              if (capped) resultArtifacts.register(callId, fileName, full);
              this.machine.advanceDelivery('verified');
              return true;
            }
          } else record(trace, 'insertError');
          this.machine.settleTurn('failed', failReason);
          retireAutomationBatch();
          return false;
        };
        if (!effectiveAttachFile) return await tryFallback('selector_broken');
        const outcome = await this.attachFileWithTimeout(effectiveAttachFile, detail.file, callKey, trace, turn.turnId);
        if (stale()) return false;
        if (outcome === 'failed' || outcome === 'unknown') {
          this.probeAdapterHealth();
          return await tryFallback('attachment_unconfirmed');
        }
        if (outcome === 'attached' && detail.confirmationText && insertText && !(await insertReceipt(detail.file.name)))
          return false;
        if (outcome === 'attached' && !stale()) this.machine.advanceDelivery('verified');
        return outcome === 'attached';
      }

      const isError = detail.isError === true;
      const fileName =
        detail.fileName && /^[a-zA-Z0-9_-]{1,60}\.txt$/.test(detail.fileName)
          ? detail.fileName
          : resultFilename(detail.functionName ?? 'mcp', callId);
      let prepared:
        | {
            full: string;
            markdown: string;
            continuation?: { startLine: number; endLine: number; omittedEndLine: number };
            capped: boolean;
          }
        | undefined;
      const getPrepared = () => {
        if (!detail.result || isParseError) return undefined;
        if (!prepared) {
          tokenLedger.trackConversation(globalThis.location?.href ?? '');
          const full = toResultMarkdown(detail.result, { applyCaps: false, isError });
          const { markdown, continuation } = toResultMarkdownWithMeta(detail.result, {
            capScale: tokenLedger.capScale(),
            isError,
            callId,
          });
          prepared = { full, markdown, continuation, capped: full !== markdown };
        }
        return prepared;
      };

      const delivery = useAppState.getState().preferences.resultDelivery;
      const preferInline =
        (delivery === 'inline' ||
          (delivery === 'adaptive' && detail.result && fitsAdaptiveInlineLimit(detail.result))) &&
        resolveAdapterCapability(adapter, 'text-insertion') === 'supported';
      let attemptedFileAttachment = false;
      if (detail.result && effectiveAttachFile && !isParseError && !preferInline) {
        attemptedFileAttachment = true;
        const prep = getPrepared()!;
        const stub =
          prep.capped || detail.isError ? null : this.resultDedup.peekStubFor(callId, fileName, prep.markdown);
        const delta = stub || detail.isError ? null : this.resultDelta.deltaFor(callId, fileName, prep.markdown);
        const body =
          (stub ?? delta?.markdown ?? prep.markdown) +
          (delta || prep.capped
            ? fetchHintMarkdown(
                callId,
                fileName,
                cappedArtifactText(prep.full),
                prep.capped,
                prep.full.length,
                prep.continuation,
                getSessionToken(),
              )
            : '');
        const file = new File([body], fileName, { type: 'text/plain' });
        const outcome = await this.attachFileWithTimeout(effectiveAttachFile, file, callKey, trace, turn.turnId);
        if (outcome === 'failed' || outcome === 'unknown') this.probeAdapterHealth();
        if (stale() || (batch?.validTurn && (!batch.current || batch.interrupted))) {
          navOrCancel();
          return false;
        }
        if (outcome === 'attached') {
          if (delta || prep.capped) resultArtifacts.register(callId, fileName, prep.full);
          tokenLedger.addChars(body.length);
          reportDeliveryMetrics({
            rawChars: prep.full.length,
            deliveredChars: body.length,
            sessionEstTokens: tokenLedger.effectiveTokens,
            deliveryMode: stub ? 'stub' : delta ? 'delta' : 'file',
          });
          if (
            insertText &&
            !(await insertReceipt(file.name, stub ? 'stub' : delta ? 'delta' : 'file')) &&
            batch?.validTurn
          ) {
            batch.failed = true;
            return false;
          }
          if (stale()) return false;
          if (autoSubmit && !stub && !detail.isError) {
            this.pendingResults.push({ callId, fileName, markdown: prep.markdown, capped: prep.capped });
          }
          this.machine.advanceDelivery('verified');
          return true;
        }
      }

      if (detail.result && insertText) {
        if (stale()) return false;
        const mode = attemptedFileAttachment ? 'inline_fallback' : 'inline';
        if (isParseError) {
          if ((await insertInline(detail.result, mode)) && !stale()) {
            this.machine.advanceDelivery('verified');
            return true;
          }
        } else {
          const prep = getPrepared()!;
          const sessionToken = getSessionToken();
          const controlPayload = prep.capped
            ? prep.markdown +
              fetchHintMarkdown(
                callId,
                fileName,
                cappedArtifactText(prep.full),
                true,
                prep.full.length,
                prep.continuation,
                sessionToken,
              )
            : detail.result;
          let payload = controlPayload;
          let registeredSemanticKey: string | undefined;
          const explicitCallId = detail.callId?.trim();
          if (
            mode === 'inline' &&
            !detail.forceManualInsert &&
            !isError &&
            (detail.editSummaryBoundary || detail.shellSummaryBoundary) &&
            explicitCallId &&
            !resultArtifacts.has(explicitCallId)
          ) {
            const lookupAvailable =
              META_TOOLS.has(GET_TOOL_RESULT_RANGE) && Boolean(getMetaToolSchema(GET_TOOL_RESULT_RANGE));
            const res = detail.editSummaryBoundary
              ? compressHashlineEditInline(detail.result, {
                  callId: explicitCallId,
                  fileName,
                  boundary: detail.editSummaryBoundary,
                  sessionToken,
                  lookupAvailable,
                  controlPayload,
                })
              : compressRepeatedShellInline(detail.result, {
                  callId: explicitCallId,
                  fileName,
                  boundary: detail.shellSummaryBoundary!,
                  sessionToken,
                  lookupAvailable,
                  controlPayload,
                });
            if (res.compressed) {
              resultArtifacts.register(explicitCallId, fileName, res.originalBody);
              if (resultArtifacts.hasExact(explicitCallId, res.originalBody)) {
                payload = res.payload;
                registeredSemanticKey = explicitCallId;
              } else {
                resultArtifacts.delete(explicitCallId);
              }
            }
          }
          if ((await insertInline(payload, mode)) && !stale()) {
            if (!registeredSemanticKey && prep.capped) resultArtifacts.register(callId, fileName, prep.full);
            tokenLedger.addChars(payload.length);
            reportDeliveryMetrics({
              rawChars: prep.full.length,
              deliveredChars: payload.length,
              sessionEstTokens: tokenLedger.effectiveTokens,
              deliveryMode: mode,
            });
            this.machine.advanceDelivery('verified');
            return true;
          }
          if (registeredSemanticKey) resultArtifacts.delete(registeredSemanticKey);
        }
        if (!stale()) {
          useAppState.getState().addNotification({
            type: 'warning',
            title: attemptedFileAttachment ? 'Inline fallback blocked' : 'Inline delivery blocked',
            message: attemptedFileAttachment
              ? 'Upload stayed unconfirmed; result was not re-sent to avoid duplicates.'
              : 'Check the draft before inserting or attaching this result manually.',
          });
          this.machine.settleTurn('failed', attemptedFileAttachment ? 'attachment_unconfirmed' : 'inline_blocked');
        }
        return false;
      }
      record(trace, 'insertError', undefined, { subReason: 'insert_unavailable' });
      this.probeAdapterHealth();
      return false;
    } catch (error) {
      record(trace, 'insertError');
      logger.error('Error during auto insert:', error);
      return false;
    }
  }

  private scheduleCoalescedSubmit(autoSubmitDelay: number): void {
    const hadPending = this.pendingSubmitTimer !== null || this.pendingSubmitAbort !== null;
    this.clearPendingSubmit();
    const startedAt = Date.now();
    if (!hadPending) this.submitDeferStart = startedAt;
    const batch = activeAutomationBatch(),
      turn = this.machine.activeTurn,
      trace = this.submission;
    const deadline = this.submitDeferStart + 60_000,
      localAbort = new AbortController();
    const configuredDelayMs = Math.max(0, autoSubmitDelay * 1000);
    const graceMs = 800;
    const delayUntil = startedAt + configuredDelayMs;
    let readySince: number | null = null;
    let lastCountdownEndsAt: number | null = null;
    this.pendingSubmitAbort = localAbort;
    const onTurnAbort = () => localAbort.abort();
    turn?.signal.addEventListener('abort', onTurnAbort, { once: true });
    let reportedBusy = false;

    const isWaitingOrBusy = () => {
      const cardEntries = this.collectCards(),
        inTurn = currentTurnFilter();
      const running = cardEntries.some(({ card }) => card.classList.contains('exec-running'));
      const streaming = cardEntries.some(
        ({ card, anchor }) => card.classList.contains('function-loading') && inTurn(anchor),
      );
      const pending =
        (activeAutomationBatch()?.pending ?? 0) > 0 ||
        this.machine.hasPendingCalls() ||
        ((window as any).__mcpExecPending || 0) > 0 ||
        this.attachInFlight ||
        this.pendingCompletions > 0;
      let expected = 0,
        done = 0;
      const seenPanels = new Set<Element>();
      const inspectPanel = (p: Element, anchor: Element, block: HTMLElement | null) => {
        if (!inTurn(anchor)) return;
        const hasBody = !!p.querySelector('.function-result-success, .function-result-error');
        if (!hasBody && block && !block.classList.contains('exec-running') && Boolean(block.dataset.ledgerStatus))
          return;
        if (hasBody) done++;
        if (
          hasBody ||
          (block &&
            ['exec-running', 'exec-success', 'exec-error', 'function-loading'].some(c => block.classList.contains(c)))
        )
          expected++;
      };
      for (const { card, anchor } of cardEntries)
        card.querySelectorAll('.function-results-panel[data-call-id]').forEach(p => {
          seenPanels.add(p);
          inspectPanel(p, anchor, card);
        });
      document.querySelectorAll('.function-results-panel[data-call-id]').forEach(p => {
        if (!seenPanels.has(p)) inspectPanel(p, p, p.closest<HTMLElement>('.function-block'));
      });
      const waiting = running || pending || streaming || done < expected,
        busy = !waiting && hostBusy();
      if (!reportedBusy && busy) {
        record(trace, 'busy');
        reportedBusy = true;
      }
      return waiting || busy || this.submitInFlight;
    };

    const updateCountdown = (endsAt: number) => {
      const countdownCard = this.activeSubmitCountdownCard ?? this.findLatestCompletedCard();
      if (!countdownCard) return;
      if (lastCountdownEndsAt === endsAt && this.activeSubmitCountdownCard === countdownCard) return;
      lastCountdownEndsAt = endsAt;
      this.activeSubmitCountdownCard = countdownCard;
      showCardCountdown(countdownCard, {
        phase: 'submit',
        endsAt,
        totalMs: Math.max(1, endsAt - startedAt),
        onCancel: () => this.cancelTurn('user_abort'),
      });
    };

    const runWait = async () => {
      try {
        while (!localAbort.signal.aborted) {
          if (this.checkConversation() || (batch?.validTurn && !batch.current) || turn?.signal.aborted) {
            if (turn?.reason === 'navigation' || (batch?.validTurn && !batch.current)) record(trace, 'navigation');
            return;
          }
          const now = Date.now();
          const remaining = deadline - now;
          if (isWaitingOrBusy()) {
            readySince = null;
            if (remaining <= 0) {
              this.pendingResults = [];
              record(trace, 'noSubmit');
              return;
            }
            const waitAbort = new AbortController();
            const onLocalAbort = () => waitAbort.abort();
            localAbort.signal.addEventListener('abort', onLocalAbort, { once: true });
            const wake = () => waitAbort.abort();
            this.submitWake = wake;
            let res: 'met' | 'timed_out' | 'aborted';
            try {
              res = await waitForCondition({
                check: () => this.checkConversation() || !isWaitingOrBusy(),
                timeoutMs: remaining,
                pollMs: 250,
                pauseWhileHidden: true,
                signal: waitAbort.signal,
                observeTarget: document.body,
              });
            } finally {
              localAbort.signal.removeEventListener('abort', onLocalAbort);
              if (this.submitWake === wake) this.submitWake = null;
            }
            if (localAbort.signal.aborted) return;
            if (res === 'timed_out') {
              this.pendingResults = [];
              record(trace, 'noSubmit');
              return;
            }
            continue;
          }
          if (readySince === null) readySince = now;
          const eligibleAt = Math.max(delayUntil, readySince + graceMs);
          const waitMs = Math.max(0, eligibleAt - now);
          if (waitMs > 0) {
            updateCountdown(eligibleAt);
            const res = await waitForCondition({
              check: () =>
                this.checkConversation() ||
                Boolean(batch?.validTurn && !batch.current) ||
                Boolean(turn?.signal.aborted) ||
                isWaitingOrBusy(),
              timeoutMs: waitMs,
              pollMs: 250,
              pauseWhileHidden: true,
              signal: localAbort.signal,
              observeTarget: document.body,
            });
            if (res === 'aborted') return;
            if (res === 'met') {
              readySince = null;
              continue;
            }
          }
          if (this.checkConversation() || (batch?.validTurn && !batch.current) || turn?.signal.aborted) {
            if (turn?.reason === 'navigation' || (batch?.validTurn && !batch.current)) record(trace, 'navigation');
            return;
          }
          if (isWaitingOrBusy()) {
            readySince = null;
            continue;
          }
          if (this.pendingSubmitAbort !== localAbort) return;
          this.pendingSubmitAbort = null;
          if (this.getAutomationState()?.autoSubmit) void this.handleAutoSubmit(trace);
          else {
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

    updateCountdown(Math.max(delayUntil, startedAt + graceMs));
    void runWait();
  }

  private trailerDiagnosis(detail: ToolExecutionCompleteDetail): string | undefined {
    const d = detail.diagnosis?.trim();
    if (!d || this.trailerDiagnosesSent.has(d)) return undefined;
    this.trailerDiagnosesSent.add(d);
    return d;
  }

  private async runWithTimeout<T>(op: () => Promise<T>, timeoutMs: number, fallback: T, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        op(),
        new Promise<T>(r => {
          timer = setTimeout(() => {
            logger.warn(`${label} timed out after ${timeoutMs}ms`);
            r(fallback);
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async extractFileFallbackText(detail: ToolExecutionCompleteDetail): Promise<string | undefined> {
    if (detail.result?.trim() && detail.result !== detail.confirmationText) return detail.result;
    const file = detail.file;
    if (!file || !(file.type.startsWith('text/') || /\.(txt|md|json|log|csv)$/i.test(file.name))) return undefined;
    try {
      if (typeof file.text === 'function') {
        const txt = await file.text();
        return txt.trim() ? txt : undefined;
      }
    } catch {
      /* fallback to FileReader */
    }
    return new Promise<string | undefined>(resolve => {
      const reader = new FileReader();
      reader.onerror = () => resolve(undefined);
      reader.onload = () =>
        resolve(typeof reader.result === 'string' && reader.result.trim() ? reader.result : undefined);
      reader.readAsText(file);
    });
  }

  private async attachFileWithTimeout(
    attachFile: (file: File) => Promise<boolean>,
    file: File,
    callKey: string,
    trace?: Context,
    expectedTurnId?: string,
  ): Promise<AttachmentOutcome> {
    const gemini = location.hostname === 'gemini.google.com';
    if (this.machine.isAttachmentSlotHeld) {
      record(trace, 'unconfirmed', undefined, { subReason: 'attachment_slot_held', control: 'fileInput' });
      return 'unknown';
    }
    const start = performance.now();
    this.machine.advanceDelivery('attaching');
    record(trace, 'attachment', undefined, { deliveryMode: 'file', payloadChars: file.size });
    const res = await this.machine.enqueueAttachment(
      callKey,
      async () =>
        (await attachFile(file))
          ? 'attached'
          : (attachmentOutcomes.get(file)?.status ?? (gemini ? 'unknown' : 'failed')),
      gemini ? 32_000 : 15_000,
      expectedTurnId,
    );
    let outcome: AttachmentOutcome = 'unknown';
    if (res.status === 'ok') outcome = res.value;
    else if (res.status === 'timed_out' || res.reason === 'attachment_slot_held')
      logger.warn(`attachFile(${file.name}) ${res.reason}`);
    else if (res.status !== 'aborted') {
      logger.error('Error calling attachFile:', res.reason);
      outcome = 'failed';
    }
    const reason =
      outcome === 'attached' && previews.has(file)
        ? 'preview'
        : outcome === 'failed'
          ? 'attachmentFailed'
          : 'unconfirmed';
    const d = attachmentOutcomes.get(file)?.reason;
    const subReason: DiagnosticMeta['subReason'] =
      res.status === 'timed_out'
        ? 'stage_timeout'
        : res.status !== 'ok' && res.reason === 'attachment_slot_held'
          ? 'attachment_slot_held'
          : d && ATTACH_SUB_REASONS.has(d)
            ? (d as DiagnosticMeta['subReason'])
            : undefined;
    record(trace, reason, start, {
      deliveryMode: 'file',
      ...(subReason ? { subReason } : {}),
      ...(reason !== 'preview' ? { control: 'fileInput' } : {}),
    });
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
      if (!isReady || !submitForm)
        return void this.failTurn(trace, 'noSubmit', 'submit_unavailable', { subReason: 'submit_unavailable' });
      const input = plugin?.getChipAnchors?.()?.input;
      const hasComposerText = Boolean(
        input && (input instanceof HTMLTextAreaElement ? input.value : input.textContent)?.trim(),
      );
      const deferSubmitProbe = !hasComposerText && plugin?.hasPendingChips?.() === true;
      if (
        !this.checkHealthGate(
          trace,
          deferSubmitProbe ? 'allowAutoInsert' : 'allowAutoSubmit',
          deferSubmitProbe ? 'input' : 'send',
        ).ok
      )
        return;
      if (hasComposerText) {
        record(trace, 'draft');
        this.machine.cancelTurn('user_edit');
        retireAutomationBatch();
        return;
      }
      this.trailerDiagnosesSent.clear();
      const start = performance.now(),
        userTurnsBefore = countUserTurns(),
        busyBefore = hostBusy();
      if (!this.machine.advanceDelivery('submitting')) return;
      record(trace, 'submit');
      metricsObserver.markPromptSubmitted('auto');
      if (!(await this.runWithTimeout(() => submitForm({ automatic: true }), 15_000, false, 'submitForm'))) {
        metricsObserver.cancelPending();
        if (stale()) return;
        const postHealth = this.probeAdapterHealth();
        if (postHealth && postHealth.restriction !== 'none') {
          return void this.failTurn(trace, 'hostRestricted', 'host_restricted', { start });
        }
        if (deferSubmitProbe && postHealth && !postHealth.effectiveAutomation.allowAutoSubmit) {
          return void this.failTurn(trace, 'selectorBroken', 'selector_broken', { control: 'send', start });
        }
        return void this.failTurn(trace, 'unchecked', 'submit_failed', {
          subReason: 'submit_failed',
          control: 'send',
          start,
        });
      }
      if (stale()) return;
      this.machine.advanceDelivery('submitted');
      this.machine.breaker.submitted();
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
        if (turn.reason === 'receipt_unconfirmed')
          record(trace, 'unchecked', start, { subReason: 'receipt_unconfirmed' });
        return;
      }
      if (receipt !== 'met' && !isComposerClear(plugin)) {
        metricsObserver.cancelPending();
        return void this.failTurn(trace, 'unchecked', 'composer_not_cleared', {
          subReason: 'composer_not_cleared',
          control: 'composer',
          start,
          recheck: true,
        });
      }
      if (receipt === 'met') {
        record(trace, 'submitConfirmed', start);
        for (const { callId, fileName, markdown, capped } of this.pendingResults) {
          if (!capped) this.resultDedup.record(callId, fileName, markdown);
          this.resultDelta.record(callId, fileName, markdown);
        }
      } else record(trace, 'unchecked', start, { subReason: 'receipt_unconfirmed' });
      this.machine.advanceDelivery('completed');
      this.machine.settleTurn('completed');
      retireAutomationBatch();
    } catch (error) {
      metricsObserver.cancelPending();
      if (stale()) return;
      this.failTurn(trace, 'unchecked', 'submit_error', { recheck: true });
      logger.error('Error during auto submit:', error);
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
