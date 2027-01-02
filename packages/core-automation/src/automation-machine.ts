import { CircuitBreaker, normalizeEditTarget } from './circuit-breaker';
import {
  EPHEMERAL_SCOPE_PATHS,
  canPromoteConversation,
  isConcreteConversation,
  isEphemeralConversation,
  normalizeConversationKey,
} from './conversation-scope';

export {
  EPHEMERAL_SCOPE_PATHS,
  canPromoteConversation,
  isConcreteConversation,
  isEphemeralConversation,
  normalizeConversationKey,
  normalizeEditTarget,
};

export type CallStage = 'detected' | 'parsed' | 'validated' | 'approved' | 'executed' | 'processed';
export type DeliveryStage = 'idle' | 'attaching' | 'verified' | 'submitting' | 'submitted' | 'completed';
export type LifecycleStage = CallStage | DeliveryStage;
export type TerminalOutcome = 'completed' | 'blocked' | 'review_needed' | 'failed' | 'cancelled' | 'skipped';
export type CancelReason = 'navigation' | 'user_edit' | 'turn_invalidated' | 'superseded' | 'user_abort';

export interface StageTransition {
  stage: LifecycleStage;
  outcome?: TerminalOutcome;
  reason?: string;
  at: number;
  elapsedMs?: number;
}

export interface CallLifecycle {
  readonly callKey: string;
  stage: CallStage;
  outcome?: TerminalOutcome;
  reason?: string;
  history: StageTransition[];
}

export interface TurnSession {
  readonly turnId: string;
  conversationKey: string;
  readonly generation: number;
  readonly origin: 'explicit' | 'implicit';
  readonly controller: AbortController;
  readonly signal: AbortSignal;
  deliveryStage: DeliveryStage;
  outcome?: TerminalOutcome;
  reason?: string;
  calls: Map<string, CallLifecycle>;
  history: StageTransition[];
}

export interface TurnSnapshot {
  turnId: string;
  conversationKey: string;
  generation: number;
  deliveryStage: DeliveryStage;
  outcome?: TerminalOutcome;
  reason?: string;
  calls: Array<{ callKey: string; stage: CallStage; outcome?: TerminalOutcome; reason?: string }>;
  history: StageTransition[];
  attachmentQueueLength: number;
  circuitBreakerBlocked: boolean;
}

export interface StageBudgets {
  parseMs: number;
  approveMs: number;
  executeMs: number;
  processMs: number;
  attachMs: number;
  verifyMs: number;
  submitWaitMs: number;
  submitMs: number;
}

export interface AutomationMachineOptions {
  budgets?: Partial<StageBudgets>;
  now?: () => number;
  isHidden?: () => boolean;
  onTransition?: (event: {
    turnId: string;
    callKey?: string;
    stage: LifecycleStage;
    outcome?: TerminalOutcome;
    reason?: string;
  }) => void;
}

export type StageResult<T> =
  | { status: 'ok'; value: T; effectSettled?: boolean }
  | { status: 'timed_out' | 'aborted' | 'failed'; reason: string; effectSettled?: boolean };

export const DEFAULT_STAGE_BUDGETS: Readonly<StageBudgets> = {
  parseMs: 10_000,
  approveMs: 30_000,
  executeMs: 120_000,
  processMs: 15_000,
  attachMs: 15_000,
  verifyMs: 15_000,
  submitWaitMs: 60_000,
  submitMs: 15_000,
};

export const ALLOWED_CALL_TRANSITIONS: Record<CallStage, readonly CallStage[]> = {
  detected: ['parsed'],
  parsed: ['validated'],
  validated: ['approved'],
  approved: ['executed'],
  executed: ['processed'],
  processed: [],
};

export const ALLOWED_DELIVERY_TRANSITIONS: Record<DeliveryStage, readonly DeliveryStage[]> = {
  idle: ['attaching', 'verified'],
  attaching: ['verified'],
  verified: ['submitting', 'attaching'],
  submitting: ['submitted'],
  submitted: ['completed'],
  completed: [],
};

export interface WaitForConditionOptions {
  check: () => boolean;
  timeoutMs: number;
  signal?: AbortSignal;
  observeTarget?: Node | null;
  pollMs?: number;
  pauseWhileHidden?: boolean;
  isHidden?: () => boolean;
  onVisibilityChange?: (cb: () => void) => () => void;
  now?: () => number;
}

const defaultIsHidden = () => (typeof document !== 'undefined' ? document.hidden === true : false);

const defaultOnVisibilityChange = (cb: () => void): (() => void) => {
  if (typeof document === 'undefined') return () => {};
  document.addEventListener('visibilitychange', cb);
  return () => document.removeEventListener('visibilitychange', cb);
};

export function waitForCondition(opts: WaitForConditionOptions): Promise<'met' | 'timed_out' | 'aborted'> {
  const {
    check,
    timeoutMs,
    signal,
    observeTarget,
    pollMs = 200,
    pauseWhileHidden = false,
    isHidden = defaultIsHidden,
    onVisibilityChange = defaultOnVisibilityChange,
    now = () => Date.now(),
  } = opts;

  if (signal?.aborted) return Promise.resolve('aborted');
  if (check()) return Promise.resolve('met');
  if (timeoutMs <= 0 && !(pauseWhileHidden && isHidden())) return Promise.resolve('timed_out');

  return new Promise<'met' | 'timed_out' | 'aborted'>(resolve => {
    let settled = false;
    let remaining = Math.max(0, timeoutMs);
    let lastTick = now();
    let wasHidden = pauseWhileHidden && isHidden();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let observer: MutationObserver | undefined;
    let offVisibility: (() => void) | undefined;

    let mutationQueued = false;

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      mutationQueued = false;
      observer?.disconnect();
      observer = undefined;
      offVisibility?.();
      offVisibility = undefined;
      signal?.removeEventListener('abort', onAbort);
    };

    const finish = (outcome: 'met' | 'timed_out' | 'aborted') => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    };

    const onAbort = () => finish('aborted');

    const evaluate = () => {
      if (settled) return;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      mutationQueued = false;
      const current = now();
      const dt = Math.max(0, current - lastTick);
      lastTick = current;
      if (!wasHidden) remaining = Math.max(0, remaining - dt);
      const hiddenNow = pauseWhileHidden && isHidden();
      wasHidden = hiddenNow;

      if (signal?.aborted) return finish('aborted');
      if (check()) return finish('met');
      if (remaining <= 0 && !hiddenNow) return finish('timed_out');

      const delay = hiddenNow ? Math.max(50, pollMs) : Math.max(10, Math.min(pollMs, remaining));
      timer = setTimeout(evaluate, delay);
    };

    const scheduleMutationEvaluate = () => {
      if (settled || mutationQueued) return;
      mutationQueued = true;
      queueMicrotask(() => {
        if (!mutationQueued || settled) return;
        mutationQueued = false;
        evaluate();
      });
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    if (typeof MutationObserver !== 'undefined') {
      const target =
        observeTarget ?? (typeof document !== 'undefined' ? (document.body ?? document.documentElement) : null);
      if (target) {
        try {
          observer = new MutationObserver(() => scheduleMutationEvaluate());
          const isDocRoot =
            typeof document !== 'undefined' && (target === document.body || target === document.documentElement);
          observer.observe(target, {
            childList: true,
            subtree: true,
            attributes: true,
            ...(isDocRoot
              ? {
                  attributeFilter: [
                    'class',
                    'disabled',
                    'aria-disabled',
                    'aria-busy',
                    'hidden',
                    'data-state',
                    'data-is-streaming',
                    'data-ledger-status',
                  ],
                }
              : { characterData: true }),
          });
        } catch {
          observer = undefined;
        }
      }
    }

    if (pauseWhileHidden) {
      offVisibility = onVisibilityChange(() => evaluate());
    }

    const initialDelay = wasHidden ? Math.max(50, pollMs) : Math.max(10, Math.min(pollMs, remaining));
    timer = setTimeout(evaluate, initialDelay);
  });
}

interface QueuedAttachment {
  turn: TurnSession;
  callKey: string;
  work: (signal: AbortSignal) => Promise<unknown>;
  timeoutMs: number;
  resolve: (result: StageResult<any>) => void;
}

const makeTurnId = () => {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch {
    // fallback below
  }
  return `turn-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
};

export class AutomationStateMachine {
  readonly breaker = new CircuitBreaker();
  readonly budgets: StageBudgets;
  private readonly now: () => number;
  private readonly isHidden: () => boolean;
  private readonly onTransition?: AutomationMachineOptions['onTransition'];

  private currentTurn?: TurnSession;
  private nextGeneration = 0;
  private listeners = new Set<(snapshot: TurnSnapshot | null) => void>();

  private attachmentQueue: QueuedAttachment[] = [];
  private attachmentActive = false;
  private slotHeldByTimeout = false;
  private blockedAttachmentTurns = new WeakSet<TurnSession>();

  constructor(options: AutomationMachineOptions = {}) {
    this.budgets = { ...DEFAULT_STAGE_BUDGETS, ...options.budgets };
    this.now = options.now ?? (() => Date.now());
    this.isHidden = options.isHidden ?? defaultIsHidden;
    this.onTransition = options.onTransition;
  }

  get activeTurn(): TurnSession | undefined {
    return this.currentTurn;
  }

  get isAttachmentActive(): boolean {
    return this.attachmentActive || this.slotHeldByTimeout;
  }

  get isAttachmentSlotHeld(): boolean {
    return this.slotHeldByTimeout;
  }

  beginTurn(
    conversationKey: string,
    opts?: { turnId?: string; userPrompt?: boolean; origin?: 'explicit' | 'implicit' },
  ): TurnSession {
    if (this.currentTurn && !this.currentTurn.outcome) {
      this.cancelTurn('superseded');
    }
    if (opts?.userPrompt) {
      this.breaker.reset();
    }
    const controller = new AbortController();
    const turn: TurnSession = {
      turnId: opts?.turnId ?? makeTurnId(),
      conversationKey,
      generation: ++this.nextGeneration,
      origin: opts?.origin ?? 'explicit',
      controller,
      signal: controller.signal,
      deliveryStage: 'idle',
      calls: new Map(),
      history: [{ stage: 'idle', at: this.now() }],
    };
    this.currentTurn = turn;
    this.emitTransition(turn.turnId, undefined, 'idle');
    this.notify();
    return turn;
  }

  registerCall(callKey: string, initialStage: CallStage = 'detected'): CallLifecycle {
    if (!this.currentTurn || this.currentTurn.outcome) {
      const key =
        typeof location !== 'undefined' && typeof location.href === 'string'
          ? normalizeConversationKey(location.href)
          : 'about:blank';
      this.beginTurn(key, { origin: 'implicit' });
    }
    const turn = this.currentTurn!;
    const existing = turn.calls.get(callKey);
    if (existing) return existing;
    const call: CallLifecycle = {
      callKey,
      stage: initialStage,
      history: [{ stage: initialStage, at: this.now() }],
    };
    turn.calls.set(callKey, call);
    this.emitTransition(turn.turnId, callKey, initialStage);
    this.notify();
    return call;
  }

  advanceCall(callKey: string, stage: CallStage, reason?: string): boolean {
    const turn = this.currentTurn;
    if (!turn || turn.outcome || turn.signal.aborted) return false;
    const call = turn.calls.get(callKey);
    if (!call || call.outcome) return false;
    if (!ALLOWED_CALL_TRANSITIONS[call.stage].includes(stage)) return false;
    return this.recordCallStage(turn, call, stage, reason);
  }

  private recordCallStage(turn: TurnSession, call: CallLifecycle, stage: CallStage, reason?: string): boolean {
    const at = this.now();
    const prev = call.history[call.history.length - 1];
    call.stage = stage;
    call.history.push({
      stage,
      ...(reason !== undefined ? { reason } : {}),
      at,
      ...(prev ? { elapsedMs: Math.max(0, at - prev.at) } : {}),
    });
    this.emitTransition(turn.turnId, call.callKey, stage, undefined, reason);
    this.notify();
    return true;
  }

  reopenSkippedCall(callKey: string): void {
    const turn = this.currentTurn;
    if (!turn || turn.outcome || turn.signal.aborted) return;
    const call = turn.calls.get(callKey);
    if (call?.outcome === 'skipped') {
      delete call.outcome;
      delete call.reason;
      this.notify();
    }
  }

  advanceCallTo(callKey: string, target: CallStage, reason?: string): boolean {
    const order: readonly CallStage[] = ['detected', 'parsed', 'validated', 'approved', 'executed', 'processed'];
    const turn = this.currentTurn;
    if (!turn || turn.outcome || turn.signal.aborted) return false;
    const call = turn.calls.get(callKey);
    if (!call || call.outcome) return false;
    const curIdx = order.indexOf(call.stage);
    const targetIdx = order.indexOf(target);
    if (targetIdx <= curIdx) return targetIdx === curIdx;
    // Observing a processed result cannot establish approval or execution retroactively.
    return this.recordCallStage(turn, call, target, reason);
  }

  settleCall(callKey: string, outcome: TerminalOutcome, reason?: string): boolean {
    const turn = this.currentTurn;
    if (!turn) return false;
    const call = turn.calls.get(callKey);
    if (!call || call.outcome) return false;
    const at = this.now();
    const prev = call.history[call.history.length - 1];
    call.outcome = outcome;
    if (reason !== undefined) call.reason = reason;
    call.history.push({
      stage: call.stage,
      outcome,
      ...(reason !== undefined ? { reason } : {}),
      at,
      ...(prev ? { elapsedMs: Math.max(0, at - prev.at) } : {}),
    });
    this.emitTransition(turn.turnId, callKey, call.stage, outcome, reason);
    this.notify();
    return true;
  }

  advanceDelivery(stage: DeliveryStage, reason?: string): boolean {
    const turn = this.currentTurn;
    if (!turn || turn.outcome || turn.signal.aborted) return false;
    if (!ALLOWED_DELIVERY_TRANSITIONS[turn.deliveryStage].includes(stage)) return false;
    const at = this.now();
    const prev = turn.history[turn.history.length - 1];
    turn.deliveryStage = stage;
    turn.history.push({
      stage,
      ...(reason !== undefined ? { reason } : {}),
      at,
      ...(prev ? { elapsedMs: Math.max(0, at - prev.at) } : {}),
    });
    this.emitTransition(turn.turnId, undefined, stage, undefined, reason);
    this.notify();
    return true;
  }

  settleTurn(outcome: TerminalOutcome, reason?: string): boolean {
    const turn = this.currentTurn;
    if (!turn || turn.outcome) return false;
    const at = this.now();
    const prev = turn.history[turn.history.length - 1];
    turn.outcome = outcome;
    if (reason !== undefined) turn.reason = reason;
    turn.history.push({
      stage: turn.deliveryStage,
      outcome,
      ...(reason !== undefined ? { reason } : {}),
      at,
      ...(prev ? { elapsedMs: Math.max(0, at - prev.at) } : {}),
    });
    this.emitTransition(turn.turnId, undefined, turn.deliveryStage, outcome, reason);
    this.notify();
    return true;
  }

  cancelTurn(reason: CancelReason): boolean {
    const turn = this.currentTurn;
    if (!turn || turn.outcome) return false;
    const at = this.now();
    const prev = turn.history[turn.history.length - 1];
    turn.outcome = 'cancelled';
    turn.reason = reason;
    turn.history.push({
      stage: turn.deliveryStage,
      outcome: 'cancelled',
      reason,
      at,
      ...(prev ? { elapsedMs: Math.max(0, at - prev.at) } : {}),
    });
    for (const call of turn.calls.values()) {
      if (!call.outcome) {
        const callPrev = call.history[call.history.length - 1];
        call.outcome = 'cancelled';
        call.reason = reason;
        call.history.push({
          stage: call.stage,
          outcome: 'cancelled',
          reason,
          at,
          ...(callPrev ? { elapsedMs: Math.max(0, at - callPrev.at) } : {}),
        });
        this.emitTransition(turn.turnId, call.callKey, call.stage, 'cancelled', reason);
      }
    }
    this.abortQueuedAttachmentsForTurn(turn, reason);
    turn.controller.abort(reason);
    this.emitTransition(turn.turnId, undefined, turn.deliveryStage, 'cancelled', reason);
    this.notify();
    return true;
  }

  onConversationChange(nextConversationKey: string): boolean {
    const turn = this.currentTurn;
    if (!turn || turn.outcome) return false;
    if (nextConversationKey === turn.conversationKey) return false;
    if (canPromoteConversation(turn.conversationKey, nextConversationKey)) {
      turn.conversationKey = nextConversationKey;
      this.notify();
      return false;
    }
    return this.cancelTurn('navigation');
  }

  enqueueAttachment<T>(
    callKey: string,
    work: (signal: AbortSignal) => Promise<T>,
    timeoutMs: number = this.budgets.attachMs,
    expectedTurnId?: string,
  ): Promise<StageResult<T>> {
    if (this.slotHeldByTimeout) {
      return Promise.resolve({ status: 'failed', reason: 'attachment_slot_held' });
    }
    if (expectedTurnId !== undefined) {
      if (!this.currentTurn || this.currentTurn.outcome || this.currentTurn.turnId !== expectedTurnId) {
        return Promise.resolve({ status: 'aborted', reason: 'turn_mismatch' });
      }
    } else if (!this.currentTurn || this.currentTurn.outcome) {
      const key =
        typeof location !== 'undefined' && typeof location.href === 'string'
          ? normalizeConversationKey(location.href)
          : 'about:blank';
      this.beginTurn(key, { origin: 'implicit' });
    }
    const turn = this.currentTurn!;
    if (turn.signal.aborted || turn.outcome) {
      return Promise.resolve({ status: 'aborted', reason: turn.reason ?? 'aborted' });
    }
    if (this.blockedAttachmentTurns.has(turn)) {
      return Promise.resolve({ status: 'aborted', reason: 'attachment_timeout' });
    }
    return new Promise<StageResult<T>>(resolve => {
      this.attachmentQueue.push({ turn, callKey, work, timeoutMs, resolve });
      this.notify();
      this.drainAttachmentQueue();
    });
  }

  private abortQueuedAttachmentsForTurn(turn: TurnSession, reason: string): void {
    const remaining: QueuedAttachment[] = [];
    for (const item of this.attachmentQueue) {
      if (item.turn === turn) {
        item.resolve({ status: 'aborted', reason });
      } else {
        remaining.push(item);
      }
    }
    this.attachmentQueue = remaining;
  }

  private drainAttachmentQueue(): void {
    if (this.attachmentActive || this.slotHeldByTimeout) return;
    while (this.attachmentQueue.length > 0) {
      const item = this.attachmentQueue.shift()!;
      if (item.turn.signal.aborted || item.turn.outcome) {
        item.resolve({ status: 'aborted', reason: item.turn.reason ?? 'aborted' });
        this.notify();
        continue;
      }
      if (this.blockedAttachmentTurns.has(item.turn)) {
        item.resolve({ status: 'aborted', reason: 'attachment_timeout' });
        this.notify();
        continue;
      }
      this.attachmentActive = true;
      this.notify();
      void this.executeAttachment(item);
      return;
    }
  }

  private async executeAttachment(item: QueuedAttachment): Promise<void> {
    const { turn, work, timeoutMs, resolve } = item;
    const child = new AbortController();
    let settled = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (result: StageResult<any>) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      turn.signal.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const onAbort = () => {
      child.abort(turn.signal.reason ?? 'aborted');
      finish({ status: 'aborted', reason: String(turn.reason ?? 'aborted') });
    };
    turn.signal.addEventListener('abort', onAbort, { once: true });

    timer = setTimeout(() => {
      timedOut = true;
      this.slotHeldByTimeout = true;
      this.blockedAttachmentTurns.add(turn);
      child.abort('attachment_timeout');
      this.abortQueuedAttachmentsForTurn(turn, 'attachment_timeout');
      finish({ status: 'timed_out', reason: 'attachment_timeout', effectSettled: false });
    }, timeoutMs);

    try {
      const value = await Promise.resolve().then(() => work(child.signal));
      if (!settled) {
        if (turn.signal.aborted || turn.outcome) {
          finish({ status: 'aborted', reason: String(turn.reason ?? 'aborted') });
        } else {
          finish({ status: 'ok', value, effectSettled: true });
        }
      }
    } catch (err) {
      if (!settled) {
        if (turn.signal.aborted || turn.outcome) {
          finish({ status: 'aborted', reason: String(turn.reason ?? 'aborted') });
        } else {
          finish({ status: 'failed', reason: err instanceof Error ? err.message : String(err) });
        }
      }
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      turn.signal.removeEventListener('abort', onAbort);
      if (timedOut) {
        this.slotHeldByTimeout = false;
      }
      this.attachmentActive = false;
      this.notify();
      this.drainAttachmentQueue();
    }
  }

  runStage<T>(
    stage: LifecycleStage,
    timeoutMs: number,
    work: (signal: AbortSignal) => Promise<T>,
    opts?: { callKey?: string; pauseWhileHidden?: boolean },
  ): Promise<StageResult<T>> {
    const turn = this.currentTurn;
    if (!turn || turn.outcome || turn.signal.aborted) {
      return Promise.resolve({ status: 'aborted', reason: turn?.reason ?? 'no_active_turn' });
    }
    const pauseWhileHidden = opts?.pauseWhileHidden === true;
    const child = new AbortController();

    return new Promise<StageResult<T>>(resolve => {
      let settled = false;
      let remaining = Math.max(0, timeoutMs);
      let lastTick = this.now();
      let wasHidden = pauseWhileHidden && this.isHidden();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let offVisibility: (() => void) | undefined;

      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        offVisibility?.();
        offVisibility = undefined;
        turn.signal.removeEventListener('abort', onAbort);
      };

      const finish = (result: StageResult<T>) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      const onAbort = () => {
        child.abort(turn.signal.reason ?? 'aborted');
        finish({ status: 'aborted', reason: String(turn.reason ?? 'aborted') });
      };

      const tick = () => {
        if (settled) return;
        const current = this.now();
        const dt = Math.max(0, current - lastTick);
        lastTick = current;
        if (!wasHidden) remaining = Math.max(0, remaining - dt);
        const hiddenNow = pauseWhileHidden && this.isHidden();
        wasHidden = hiddenNow;
        if (remaining <= 0 && !hiddenNow) {
          child.abort('stage_timeout');
          this.emitTransition(turn.turnId, opts?.callKey, stage, 'failed', 'stage_timeout');
          finish({ status: 'timed_out', reason: 'stage_timeout' });
          return;
        }
        const delay = hiddenNow ? 200 : Math.max(10, Math.min(200, remaining));
        timer = setTimeout(tick, delay);
      };

      turn.signal.addEventListener('abort', onAbort, { once: true });
      if (pauseWhileHidden) {
        offVisibility = defaultOnVisibilityChange(tick);
      }
      timer = setTimeout(tick, wasHidden ? 200 : Math.max(10, Math.min(200, remaining)));

      Promise.resolve()
        .then(() => work(child.signal))
        .then(
          value => {
            if (turn.signal.aborted) {
              finish({ status: 'aborted', reason: String(turn.reason ?? 'aborted') });
            } else {
              finish({ status: 'ok', value });
            }
          },
          err => {
            if (turn.signal.aborted) {
              finish({ status: 'aborted', reason: String(turn.reason ?? 'aborted') });
            } else {
              finish({ status: 'failed', reason: err instanceof Error ? err.message : String(err) });
            }
          },
        );
    });
  }

  allCallsSettled(): boolean {
    const turn = this.currentTurn;
    if (!turn || turn.calls.size === 0) return false;
    for (const call of turn.calls.values()) {
      if (call.stage !== 'processed' && !call.outcome) return false;
    }
    return true;
  }

  hasPendingCalls(): boolean {
    const turn = this.currentTurn;
    if (!turn) return false;
    for (const call of turn.calls.values()) {
      if (call.stage !== 'processed' && !call.outcome) return true;
    }
    return false;
  }

  getSnapshot(): TurnSnapshot | null {
    const turn = this.currentTurn;
    if (!turn) return null;
    const snapshot: TurnSnapshot = {
      turnId: turn.turnId,
      conversationKey: turn.conversationKey,
      generation: turn.generation,
      deliveryStage: turn.deliveryStage,
      ...(turn.outcome !== undefined ? { outcome: turn.outcome } : {}),
      ...(turn.reason !== undefined ? { reason: turn.reason } : {}),
      calls: Array.from(turn.calls.values()).map(call => ({
        callKey: call.callKey,
        stage: call.stage,
        ...(call.outcome !== undefined ? { outcome: call.outcome } : {}),
        ...(call.reason !== undefined ? { reason: call.reason } : {}),
      })),
      history: turn.history.map(h => ({ ...h })),
      attachmentQueueLength: this.attachmentQueue.length,
      circuitBreakerBlocked: this.breaker.blocked || this.breaker.editLoopBlocked,
    };
    return snapshot;
  }

  subscribe(listener: (snapshot: TurnSnapshot | null) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  reset(): void {
    // Intentionally preserve attachmentActive / slotHeldByTimeout across reset()
    // while an unsettled timed-out DOM attachment promise is still in flight
    // (prevents overlapping DOM uploads; see tests/unit/immediate-fixes.test.ts).
    if (this.currentTurn && !this.currentTurn.outcome) {
      this.abortQueuedAttachmentsForTurn(this.currentTurn, 'reset');
      this.currentTurn.controller.abort('reset');
    }
    this.currentTurn = undefined;
    this.breaker.reset();
    this.notify();
  }

  private emitTransition(
    turnId: string,
    callKey: string | undefined,
    stage: LifecycleStage,
    outcome?: TerminalOutcome,
    reason?: string,
  ): void {
    this.onTransition?.({
      turnId,
      ...(callKey !== undefined ? { callKey } : {}),
      stage,
      ...(outcome !== undefined ? { outcome } : {}),
      ...(reason !== undefined ? { reason } : {}),
    });
  }

  private notify(): void {
    const snap = this.getSnapshot();
    for (const listener of [...this.listeners]) {
      try {
        listener(snap);
      } catch {
        this.listeners.delete(listener);
      }
    }
  }
}
