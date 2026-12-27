// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ALLOWED_CALL_TRANSITIONS,
  ALLOWED_DELIVERY_TRANSITIONS,
  AutomationStateMachine,
  normalizeConversationKey,
  waitForCondition,
  type CallStage,
  type CancelReason,
  type DeliveryStage,
  type LifecycleStage,
  type TerminalOutcome,
} from '../../packages/core-automation/src/automation-machine';

const ALL_CALL_STAGES: readonly CallStage[] = ['detected', 'parsed', 'validated', 'approved', 'executed', 'processed'];

const ALL_DELIVERY_STAGES: readonly DeliveryStage[] = [
  'idle',
  'attaching',
  'verified',
  'submitting',
  'submitted',
  'completed',
];

async function flushMicrotasks(ticks = 6) {
  for (let i = 0; i < ticks; i++) {
    await Promise.resolve();
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-21T16:50:00.000Z'));
  document.body.innerHTML = '';
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('ALLOWED_CALL_TRANSITIONS and ALLOWED_DELIVERY_TRANSITIONS', () => {
  it('allows strictly forward call transitions and rejects backward or skipping jumps', () => {
    expect(ALLOWED_CALL_TRANSITIONS.detected).toContain('parsed');
    expect(ALLOWED_CALL_TRANSITIONS.parsed).toContain('validated');
    expect(ALLOWED_CALL_TRANSITIONS.validated).toContain('approved');
    expect(ALLOWED_CALL_TRANSITIONS.approved).toContain('executed');
    expect(ALLOWED_CALL_TRANSITIONS.executed).toContain('processed');
    expect(ALLOWED_CALL_TRANSITIONS.processed).toEqual([]);

    for (let i = 0; i < ALL_CALL_STAGES.length; i++) {
      const from = ALL_CALL_STAGES[i];
      for (let j = 0; j < ALL_CALL_STAGES.length; j++) {
        const to = ALL_CALL_STAGES[j];
        if (j === i + 1) {
          expect(ALLOWED_CALL_TRANSITIONS[from]).toContain(to);
        } else {
          expect(ALLOWED_CALL_TRANSITIONS[from]).not.toContain(to);
        }
      }
    }
  });

  it('allows valid delivery transitions including idle->verified and verified->attaching while blocking backward jumps', () => {
    // Normal forward chain
    expect(ALLOWED_DELIVERY_TRANSITIONS.idle).toContain('attaching');
    expect(ALLOWED_DELIVERY_TRANSITIONS.attaching).toContain('verified');
    expect(ALLOWED_DELIVERY_TRANSITIONS.verified).toContain('submitting');
    expect(ALLOWED_DELIVERY_TRANSITIONS.submitting).toContain('submitted');
    expect(ALLOWED_DELIVERY_TRANSITIONS.submitted).toContain('completed');

    // Text-only skip & multi-call queue re-entry
    expect(ALLOWED_DELIVERY_TRANSITIONS.idle).toContain('verified');
    expect(ALLOWED_DELIVERY_TRANSITIONS.verified).toContain('attaching');

    // Invalid jumps / backward transitions
    expect(ALLOWED_DELIVERY_TRANSITIONS.idle).not.toContain('submitting');
    expect(ALLOWED_DELIVERY_TRANSITIONS.idle).not.toContain('submitted');
    expect(ALLOWED_DELIVERY_TRANSITIONS.idle).not.toContain('completed');
    expect(ALLOWED_DELIVERY_TRANSITIONS.attaching).not.toContain('submitting');
    expect(ALLOWED_DELIVERY_TRANSITIONS.attaching).not.toContain('idle');
    expect(ALLOWED_DELIVERY_TRANSITIONS.verified).not.toContain('idle');
    expect(ALLOWED_DELIVERY_TRANSITIONS.verified).not.toContain('completed');

    // No backward or sideways exit from submitting / submitted / completed
    expect(ALLOWED_DELIVERY_TRANSITIONS.submitting).toEqual(['submitted']);
    expect(ALLOWED_DELIVERY_TRANSITIONS.submitted).toEqual(['completed']);
    expect(ALLOWED_DELIVERY_TRANSITIONS.completed).toEqual([]);

    // Confirm no backward edges anywhere after verified
    for (const [from, allowed] of Object.entries(ALLOWED_DELIVERY_TRANSITIONS) as [
      DeliveryStage,
      readonly DeliveryStage[],
    ][]) {
      const fromIdx = ALL_DELIVERY_STAGES.indexOf(from);
      if (fromIdx >= ALL_DELIVERY_STAGES.indexOf('submitting')) {
        for (const to of allowed) {
          expect(ALL_DELIVERY_STAGES.indexOf(to)).toBeGreaterThan(fromIdx);
        }
      }
    }
  });
});

describe('normalizeConversationKey', () => {
  it('keeps origin + pathname, strips hash and unrelated queries, preserves q/udm on www.google.com/search', () => {
    expect(normalizeConversationKey('https://chatgpt.com/c/abc-123?utm_source=x&token=SECRET#reply')).toBe(
      'https://chatgpt.com/c/abc-123',
    );
    expect(normalizeConversationKey('https://gemini.google.com/app/xyz#bottom')).toBe(
      'https://gemini.google.com/app/xyz',
    );
    expect(normalizeConversationKey('https://www.google.com/search?udm=50&ved=junk&q=hello+world&hl=en#top')).toBe(
      'https://www.google.com/search?q=hello+world&udm=50',
    );
    expect(normalizeConversationKey('https://www.google.com/search?q=only-query#frag')).toBe(
      'https://www.google.com/search?q=only-query',
    );
  });
});

describe('AutomationStateMachine full lifecycle and turn management', () => {
  it('records only observed stages when a delivery arrives without execution history', () => {
    const machine = new AutomationStateMachine();
    machine.beginTurn('https://chatgpt.com/c/evidence');
    const call = machine.registerCall('late');
    expect(machine.advanceCallTo('late', 'processed')).toBe(true);
    expect(machine.advanceCallTo('late', 'executed')).toBe(false);
    expect(call.history.map(h => h.stage)).toEqual(['detected', 'processed']);
    expect(machine.hasPendingCalls()).toBe(false);
  });

  it('runs the full 10-stage lifecycle with ordered transition history and callbacks', () => {
    const events: Array<{
      turnId: string;
      callKey?: string;
      stage: LifecycleStage;
      outcome?: TerminalOutcome;
      reason?: string;
    }> = [];
    let tick = 1000;
    const machine = new AutomationStateMachine({
      now: () => (tick += 10),
      onTransition: ev => events.push(ev),
    });

    const turn = machine.beginTurn('https://chatgpt.com/c/turn-1', { turnId: 'turn-opaque-1' });
    expect(turn.turnId).toBe('turn-opaque-1');
    expect(turn.generation).toBe(1);
    expect(turn.deliveryStage).toBe('idle');

    const call = machine.registerCall('call-1');
    expect(call.stage).toBe('detected');

    for (const next of ['parsed', 'validated', 'approved', 'executed', 'processed'] as const) {
      expect(machine.advanceCall('call-1', next)).toBe(true);
    }
    expect(machine.allCallsSettled()).toBe(true);
    expect(machine.hasPendingCalls()).toBe(false);

    // Reject backward jump on call
    expect(machine.advanceCall('call-1', 'parsed')).toBe(false);
    expect(machine.advanceCall('call-1', 'executed')).toBe(false);

    // Delivery stages: attaching -> verified -> submitting -> submitted -> completed
    for (const next of ['attaching', 'verified', 'submitting', 'submitted', 'completed'] as const) {
      expect(machine.advanceDelivery(next)).toBe(true);
    }

    // Reject backward jump once completed
    expect(machine.advanceDelivery('submitting')).toBe(false);
    expect(machine.advanceDelivery('attaching')).toBe(false);

    expect(call.history.map(h => h.stage)).toEqual([
      'detected',
      'parsed',
      'validated',
      'approved',
      'executed',
      'processed',
    ]);
    expect(turn.history.map(h => h.stage)).toEqual([
      'idle',
      'attaching',
      'verified',
      'submitting',
      'submitted',
      'completed',
    ]);
    expect(events.map(e => e.stage)).toContain('detected');
    expect(events.map(e => e.stage)).toContain('completed');
    expect(events.every(e => typeof e.turnId === 'string')).toBe(true);
    for (const h of turn.history) {
      expect(typeof h.at).toBe('number');
    }
  });

  it('supports idle -> verified (text-only) and verified -> attaching (multi-call) transitions', () => {
    const machine = new AutomationStateMachine();
    machine.beginTurn('https://chatgpt.com/c/multi');
    machine.registerCall('c1', 'processed');
    machine.registerCall('c2', 'processed');

    // Text-only turn can skip directly to verified
    expect(machine.advanceDelivery('verified', 'text_only')).toBe(true);
    // Multi-call can re-enter attaching before submitting begins
    expect(machine.advanceDelivery('attaching', 'next_file')).toBe(true);
    expect(machine.advanceDelivery('verified', 'all_attached')).toBe(true);
    expect(machine.advanceDelivery('submitting')).toBe(true);
    // Once submitting begins, cannot go back to attaching or verified
    expect(machine.advanceDelivery('attaching')).toBe(false);
    expect(machine.advanceDelivery('verified')).toBe(false);
  });

  it('beginTurn supersedes open turns with cancelled/superseded and resets circuit breaker only on userPrompt: true', () => {
    const machine = new AutomationStateMachine();
    // Trip circuit breaker (default limit 5)
    for (let i = 0; i < 5; i++) machine.breaker.submitted();
    expect(machine.breaker.blocked).toBe(true);

    const first = machine.beginTurn('https://chatgpt.com/c/conv-a');
    expect(machine.getSnapshot()?.circuitBreakerBlocked).toBe(true);
    const firstCall = machine.registerCall('c1');
    expect(first.signal.aborted).toBe(false);

    // Non-user turn supersedes prior open turn but keeps breaker blocked
    const second = machine.beginTurn('https://chatgpt.com/c/conv-a', { userPrompt: false });
    expect(first.signal.aborted).toBe(true);
    expect(first.outcome).toBe('cancelled');
    expect(first.reason).toBe('superseded');
    expect(firstCall.outcome).toBe('cancelled');
    expect(firstCall.reason).toBe('superseded');
    expect(second.generation).toBe(first.generation + 1);
    expect(machine.breaker.blocked).toBe(true);
    expect(machine.getSnapshot()?.circuitBreakerBlocked).toBe(true);

    // User prompt turn resets breaker
    const third = machine.beginTurn('https://chatgpt.com/c/conv-a', { userPrompt: true });
    expect(second.signal.aborted).toBe(true);
    expect(third.generation).toBe(second.generation + 1);
    expect(machine.breaker.blocked).toBe(false);
    expect(machine.getSnapshot()?.circuitBreakerBlocked).toBe(false);
  });

  it('registerCall is idempotent in the active turn and auto-starts a turn when none exists', () => {
    const machine = new AutomationStateMachine();
    expect(machine.activeTurn).toBeUndefined();
    expect(machine.allCallsSettled()).toBe(false);
    expect(machine.hasPendingCalls()).toBe(false);

    const first = machine.registerCall('call-auto', 'detected');
    expect(machine.activeTurn).toBeDefined();
    expect(machine.advanceCall('call-auto', 'parsed')).toBe(true);

    // Idempotent re-registration preserves existing stage and history
    const again = machine.registerCall('call-auto', 'detected');
    expect(again).toBe(first);
    expect(again.stage).toBe('parsed');
    expect(again.history).toHaveLength(2);
  });

  it('tracks settleCall, settleTurn, allCallsSettled, and hasPendingCalls accurately', () => {
    const machine = new AutomationStateMachine();
    machine.beginTurn('https://chatgpt.com/c/settle');
    machine.registerCall('c1');
    machine.registerCall('c2');

    expect(machine.allCallsSettled()).toBe(false);
    expect(machine.hasPendingCalls()).toBe(true);

    expect(machine.settleCall('missing', 'failed', 'not_found')).toBe(false);
    expect(machine.settleCall('c1', 'blocked', 'approval_required')).toBe(true);
    // Double settle rejected
    expect(machine.settleCall('c1', 'completed')).toBe(false);
    // Cannot advance a settled call
    expect(machine.advanceCall('c1', 'parsed')).toBe(false);

    // Still pending because c2 is open
    expect(machine.allCallsSettled()).toBe(false);
    expect(machine.hasPendingCalls()).toBe(true);

    // Advance c2 to processed
    for (const s of ['parsed', 'validated', 'approved', 'executed', 'processed'] as const) {
      expect(machine.advanceCall('c2', s)).toBe(true);
    }
    expect(machine.allCallsSettled()).toBe(true);
    expect(machine.hasPendingCalls()).toBe(false);

    expect(machine.settleTurn('completed', 'done')).toBe(true);
    expect(machine.settleTurn('failed', 'late')).toBe(false);
    expect(machine.advanceDelivery('attaching')).toBe(false);
    expect(machine.advanceCall('c2', 'detected')).toBe(false);
  });

  it.each<CancelReason>(['navigation', 'user_edit', 'turn_invalidated', 'superseded', 'user_abort'])(
    'cancelTurn(%s) aborts signal, settles open calls without overwriting settled calls, and rejects queued attachments',
    async reason => {
      const machine = new AutomationStateMachine();
      const turn = machine.beginTurn('https://chatgpt.com/c/cancel');
      const openCall = machine.registerCall('open-call');
      const doneCall = machine.registerCall('done-call');
      machine.settleCall('done-call', 'completed', 'already_done');

      let releaseFirst!: () => void;
      const firstStarted = vi.fn();
      const secondStarted = vi.fn();
      const p1 = machine.enqueueAttachment(
        'open-call',
        async signal => {
          firstStarted();
          await new Promise<void>(resolve => {
            releaseFirst = resolve;
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
          return 'first';
        },
        5000,
      );
      const p2 = machine.enqueueAttachment(
        'done-call',
        async () => {
          secondStarted();
          return 'second';
        },
        5000,
      );

      await flushMicrotasks();
      expect(firstStarted).toHaveBeenCalledTimes(1);
      expect(secondStarted).not.toHaveBeenCalled();

      expect(machine.cancelTurn(reason)).toBe(true);
      expect(machine.cancelTurn(reason)).toBe(false);
      expect(turn.signal.aborted).toBe(true);
      expect(turn.outcome).toBe('cancelled');
      expect(turn.reason).toBe(reason);
      expect(openCall.outcome).toBe('cancelled');
      expect(openCall.reason).toBe(reason);
      expect(doneCall.outcome).toBe('completed');
      expect(doneCall.reason).toBe('already_done');

      releaseFirst();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.status).toBe('aborted');
      expect(r2.status).toBe('aborted');
      expect(secondStarted).not.toHaveBeenCalled();
    },
  );

  it('onConversationChange cancels only when normalized conversationKey differs', () => {
    const machine = new AutomationStateMachine();
    expect(machine.onConversationChange('https://chatgpt.com/c/none')).toBe(false);

    const turn = machine.beginTurn(normalizeConversationKey('https://chatgpt.com/c/one?utm=1#top'));
    expect(machine.onConversationChange(normalizeConversationKey('https://chatgpt.com/c/one?utm=2#bot'))).toBe(false);
    expect(turn.signal.aborted).toBe(false);
    expect(turn.outcome).toBeUndefined();

    expect(machine.onConversationChange(normalizeConversationKey('https://chatgpt.com/c/two'))).toBe(true);
    expect(turn.signal.aborted).toBe(true);
    expect(turn.outcome).toBe('cancelled');
    expect(turn.reason).toBe('navigation');
  });
});

describe('enqueueAttachment FIFO serialization and timeout slot-hold invariant', () => {
  it('serializes concurrent attachments strictly FIFO and continues after a failed attachment', async () => {
    const machine = new AutomationStateMachine();
    machine.beginTurn('https://chatgpt.com/c/fifo');
    const order: string[] = [];
    const resolvers: Array<() => void> = [];

    const makeWork =
      (id: string, shouldFail = false) =>
      async () => {
        order.push(`start:${id}`);
        await new Promise<void>(resolve => resolvers.push(resolve));
        order.push(`end:${id}`);
        if (shouldFail) throw new Error('upload_error');
        return id;
      };

    const p1 = machine.enqueueAttachment('c1', makeWork('1'), 5000);
    const p2 = machine.enqueueAttachment('c2', makeWork('2', true), 5000);
    const p3 = machine.enqueueAttachment('c3', makeWork('3'), 5000);

    await flushMicrotasks();
    expect(order).toEqual(['start:1']);
    expect(machine.getSnapshot()?.attachmentQueueLength).toBeGreaterThanOrEqual(2);

    resolvers[0]();
    expect(await p1).toEqual({ status: 'ok', value: '1', effectSettled: true });
    await flushMicrotasks();
    expect(order).toEqual(['start:1', 'end:1', 'start:2']);

    resolvers[1]();
    expect((await p2).status).toBe('failed');
    await flushMicrotasks();
    expect(order).toEqual(['start:1', 'end:1', 'start:2', 'end:2', 'start:3']);

    resolvers[2]();
    expect(await p3).toEqual({ status: 'ok', value: '3', effectSettled: true });
    expect(machine.getSnapshot()?.attachmentQueueLength).toBe(0);
  });

  it('leaves turn open for inline fallback on timeout, holds the attachment slot until the late promise settles, and blocks same-turn follow-ups', async () => {
    const machine = new AutomationStateMachine({ budgets: { attachMs: 1000 } });
    const firstTurn = machine.beginTurn('https://chatgpt.com/c/slot-hold');
    machine.registerCall('c1', 'processed');
    machine.registerCall('c2', 'processed');

    let settleLate!: (val: string) => void;
    const work1 = vi.fn(
      () =>
        new Promise<string>(resolve => {
          settleLate = resolve;
        }),
    );
    const work2 = vi.fn(async () => 'second');
    const work3 = vi.fn(async () => 'third');
    const work4 = vi.fn(async () => 'fourth');

    const p1 = machine.enqueueAttachment('c1', work1);
    const p2 = machine.enqueueAttachment('c2', work2);

    await flushMicrotasks();
    expect(work1).toHaveBeenCalledTimes(1);
    expect(work2).not.toHaveBeenCalled();

    // Advance past attachMs timeout
    await vi.advanceTimersByTimeAsync(1100);
    const r1 = await p1;
    const r2 = await p2;

    expect(r1).toEqual({ status: 'timed_out', reason: 'attachment_timeout', effectSettled: false });
    expect(r2.status).not.toBe('ok');
    expect(work2).not.toHaveBeenCalled();
    expect(firstTurn.outcome).toBeUndefined();

    // Start a fresh turn while work1's DOM promise is STILL unsettled — slot must remain held
    machine.beginTurn('https://chatgpt.com/c/slot-hold');
    const p3 = machine.enqueueAttachment('c3', work3);
    await vi.advanceTimersByTimeAsync(200);
    await flushMicrotasks();
    expect(work3).not.toHaveBeenCalled();

    // Late resolution must NOT set a review_needed outcome on firstTurn
    settleLate('late_success');
    await flushMicrotasks();
    expect(firstTurn.outcome).not.toBe('review_needed');

    // Wait for p3 (whether it rejected while held or waited for release)
    await p3;

    // A fresh turn after the slot is released completes normally
    machine.beginTurn('https://chatgpt.com/c/slot-hold');
    const r4 = await machine.enqueueAttachment('c4', work4);
    expect(r4).toEqual({ status: 'ok', value: 'fourth', effectSettled: true });
    expect(work4).toHaveBeenCalledTimes(1);
  });
});

describe('runStage', () => {
  it('links a child AbortController to activeTurn.signal, timeout, and failures', async () => {
    const machine = new AutomationStateMachine();
    machine.beginTurn('https://chatgpt.com/c/stage');
    machine.registerCall('c1');

    // Success
    const okRes = await machine.runStage(
      'parsed',
      500,
      async signal => {
        expect(signal.aborted).toBe(false);
        return 42;
      },
      { callKey: 'c1' },
    );
    expect(okRes).toEqual({ status: 'ok', value: 42 });

    // Failure
    const failRes = await machine.runStage(
      'validated',
      500,
      async () => {
        throw new Error('bad_schema');
      },
      { callKey: 'c1' },
    );
    expect(failRes.status).toBe('failed');

    // Timeout aborts child signal
    let timedOutSignal!: AbortSignal;
    const timeoutPromise = machine.runStage(
      'executed',
      300,
      async signal => {
        timedOutSignal = signal;
        await new Promise(() => {});
      },
      { callKey: 'c1' },
    );
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(350);
    expect((await timeoutPromise).status).toBe('timed_out');
    expect(timedOutSignal.aborted).toBe(true);

    // Turn abort propagates immediately to child signal
    let abortedSignal!: AbortSignal;
    const abortPromise = machine.runStage(
      'processed',
      5000,
      async signal => {
        abortedSignal = signal;
        await new Promise(() => {});
      },
      { callKey: 'c1' },
    );
    await flushMicrotasks();
    machine.cancelTurn('user_abort');
    expect((await abortPromise).status).toBe('aborted');
    expect(abortedSignal.aborted).toBe(true);
  });
});

describe('waitForCondition', () => {
  it('returns met immediately when check() is true', async () => {
    const outcome = await waitForCondition({ check: () => true, timeoutMs: 100 });
    expect(outcome).toBe('met');
  });

  it('wakes immediately via MutationObserver without waiting for pollMs', async () => {
    const target = document.createElement('div');
    document.body.appendChild(target);
    let ready = false;
    const promise = waitForCondition({
      check: () => ready,
      timeoutMs: 5000,
      pollMs: 10_000,
      observeTarget: target,
    });

    ready = true;
    target.appendChild(document.createElement('span'));
    await flushMicrotasks();
    expect(await promise).toBe('met');
  });

  it('pauses timeout budget while hidden when pauseWhileHidden is true, and wakes on visibilitychange or check() becoming true', async () => {
    let hidden = true;
    let ready = false;
    const listeners = new Set<() => void>();
    const onVisibilityChange = (cb: () => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    };
    const emitVisibility = () => {
      for (const cb of [...listeners]) cb();
    };

    const promise = waitForCondition({
      check: () => ready,
      timeoutMs: 500,
      pollMs: 100,
      pauseWhileHidden: true,
      isHidden: () => hidden,
      onVisibilityChange,
    });

    // Hidden for 10x the timeout budget — must NOT time out
    await vi.advanceTimersByTimeAsync(5000);
    let settled: string | undefined;
    void promise.then(res => {
      settled = res;
    });
    await flushMicrotasks();
    expect(settled).toBeUndefined();

    // Becomes visible with 500ms budget still intact
    hidden = false;
    emitVisibility();
    await vi.advanceTimersByTimeAsync(200);
    expect(settled).toBeUndefined();

    // Turns ready before remaining budget expires -> met
    ready = true;
    emitVisibility();
    expect(await promise).toBe('met');
  });

  it('times out after remaining visible budget elapses once visibility returns', async () => {
    let hidden = true;
    const listeners = new Set<() => void>();
    const promise = waitForCondition({
      check: () => false,
      timeoutMs: 400,
      pollMs: 100,
      pauseWhileHidden: true,
      isHidden: () => hidden,
      onVisibilityChange: cb => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    });

    await vi.advanceTimersByTimeAsync(2000);
    hidden = false;
    for (const cb of [...listeners]) cb();
    await vi.advanceTimersByTimeAsync(450);
    expect(await promise).toBe('timed_out');
  });

  it('aborts immediately via AbortSignal and works when MutationObserver is unavailable (Node guard)', async () => {
    vi.stubGlobal('MutationObserver', undefined);
    const controller = new AbortController();
    const promise = waitForCondition({
      check: () => false,
      timeoutMs: 5000,
      pollMs: 200,
      signal: controller.signal,
    });

    controller.abort();
    expect(await promise).toBe('aborted');
  });
});

describe('subscribe, reset, and privacy boundary', () => {
  it('notifies subscribers on state changes, supports unsubscribe, and clears on reset()', () => {
    const machine = new AutomationStateMachine();
    const seen: Array<string | null> = [];
    const unsubscribe = machine.subscribe(snap => seen.push(snap ? snap.deliveryStage : null));

    machine.beginTurn('https://chatgpt.com/c/sub');
    machine.registerCall('c1');
    machine.advanceDelivery('verified');
    unsubscribe();

    machine.advanceDelivery('submitting');
    expect(seen).toEqual(['idle', 'idle', 'verified']);

    const seenAfter = vi.fn();
    machine.subscribe(seenAfter);
    machine.reset();
    expect(machine.getSnapshot()).toBeNull();
    expect(seenAfter).toHaveBeenCalledWith(null);
  });

  it('keeps getSnapshot() strictly free of raw query strings, args, commands, and results', () => {
    const machine = new AutomationStateMachine();
    const rawUrl = 'https://chatgpt.com/c/privacy?token=SECRET_URL_TOKEN&code=SECRET_CODE#SECRET_HASH';
    machine.beginTurn(normalizeConversationKey(rawUrl));
    machine.registerCall('opaque-call-1');
    machine.advanceCall('opaque-call-1', 'parsed');
    machine.advanceCall('opaque-call-1', 'validated');
    machine.advanceDelivery('attaching', 'attach_started');

    const snapshot = machine.getSnapshot();
    expect(snapshot).not.toBeNull();
    const json = JSON.stringify(snapshot);
    expect(json).not.toMatch(/SECRET_URL_TOKEN|SECRET_CODE|SECRET_HASH|\?token=/);
    expect(Object.keys(snapshot!).sort()).toEqual(
      [
        'attachmentQueueLength',
        'calls',
        'circuitBreakerBlocked',
        'conversationKey',
        'deliveryStage',
        'generation',
        'history',
        'turnId',
      ].sort(),
    );
  });
});
