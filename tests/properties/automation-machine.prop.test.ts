import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  ALLOWED_CALL_TRANSITIONS,
  ALLOWED_DELIVERY_TRANSITIONS,
  AutomationStateMachine,
  type CallStage,
  type DeliveryStage,
  type TerminalOutcome,
} from '../../packages/core-automation/src/automation-machine';
import { CircuitBreaker, normalizeEditTarget } from '../../packages/core-automation/src/circuit-breaker';
import {
  canPromoteConversation,
  isConcreteConversation,
  isEphemeralConversation,
  normalizeConversationKey,
} from '../../packages/core-automation/src/conversation-scope';

const SEED = Number(process.env.FC_SEED ?? 20261229);
const RUNS = Number(process.env.FC_RUNS ?? 60);

const CALL_STAGES: CallStage[] = ['detected', 'parsed', 'validated', 'approved', 'executed', 'processed'];
const DELIVERY_STAGES: DeliveryStage[] = ['idle', 'attaching', 'verified', 'submitting', 'submitted', 'completed'];
const OUTCOMES: TerminalOutcome[] = ['completed', 'blocked', 'review_needed', 'failed', 'cancelled', 'skipped'];

describe('AutomationStateMachine, CircuitBreaker, and ConversationScope properties', () => {
  it('model-based fc.commands: strict generation monotonicity, valid transitions, and terminal turn immutability', async () => {
    interface Model {
      lastGen: number;
      terminal: boolean;
      callIds: string[];
      frozenCalls: Map<string, { stage: CallStage; outcome?: TerminalOutcome }>;
      frozenDelivery?: DeliveryStage;
    }

    const cmdsArb = fc.commands(
      [
        fc.constant({
          check: () => true,
          run(m: Model, real: AutomationStateMachine) {
            const turn = real.beginTurn('https://chatgpt.com/');
            expect(turn.generation).toBeGreaterThan(m.lastGen);
            m.lastGen = turn.generation;
            m.terminal = false;
            m.callIds = [];
            m.frozenCalls.clear();
            m.frozenDelivery = undefined;
          },
          toString: () => 'beginTurn',
        }),
        fc.constantFrom('c1', 'c2', 'c3').map(id => ({
          check: (m: Readonly<Model>) => !m.terminal && m.lastGen > 0,
          run(m: Model, real: AutomationStateMachine) {
            real.registerCall(id);
            if (!m.callIds.includes(id)) m.callIds.push(id);
          },
          toString: () => `registerCall(${id})`,
        })),
        fc.tuple(fc.constantFrom('c1', 'c2', 'c3'), fc.constantFrom(...CALL_STAGES)).map(([id, target]) => ({
          check: (m: Readonly<Model>) => m.lastGen > 0,
          run(m: Model, real: AutomationStateMachine) {
            const before = real.activeTurn?.calls.get(id)?.stage;
            const ok = real.advanceCall(id, target);
            if (m.terminal) {
              expect(ok).toBe(false);
            } else if (ok && before) {
              expect(ALLOWED_CALL_TRANSITIONS[before]).toContain(target);
            }
          },
          toString: () => `advanceCall(${id},${target})`,
        })),
        fc.tuple(fc.constantFrom('c1', 'c2', 'c3'), fc.constantFrom(...OUTCOMES)).map(([id, outcome]) => ({
          check: (m: Readonly<Model>) => m.callIds.includes(id),
          run(m: Model, real: AutomationStateMachine) {
            real.settleCall(id, outcome);
            if (m.terminal) {
              const snap = real.activeTurn?.calls.get(id);
              const frozen = m.frozenCalls.get(id);
              if (frozen) expect({ stage: snap?.stage, outcome: snap?.outcome }).toEqual(frozen);
            }
          },
          toString: () => `settleCall(${id},${outcome})`,
        })),
        fc.constantFrom('c1', 'c2', 'c3').map(id => ({
          check: (m: Readonly<Model>) => m.callIds.includes(id),
          run(m: Model, real: AutomationStateMachine) {
            real.reopenSkippedCall(id);
            if (m.terminal) {
              const snap = real.activeTurn?.calls.get(id);
              const frozen = m.frozenCalls.get(id);
              if (frozen) {
                expect({ stage: snap?.stage, outcome: snap?.outcome }).toEqual(frozen);
              }
            }
          },
          toString: () => `reopenSkippedCall(${id})`,
        })),
        fc.constantFrom(...DELIVERY_STAGES).map(stage => ({
          check: (m: Readonly<Model>) => m.lastGen > 0,
          run(m: Model, real: AutomationStateMachine) {
            const before = real.activeTurn?.deliveryStage;
            const ok = real.advanceDelivery(stage);
            if (m.terminal) {
              expect(ok).toBe(false);
              expect(real.activeTurn?.deliveryStage).toBe(m.frozenDelivery);
            } else if (ok && before) {
              expect(ALLOWED_DELIVERY_TRANSITIONS[before]).toContain(stage);
            }
          },
          toString: () => `advanceDelivery(${stage})`,
        })),
        fc.constant({
          check: (m: Readonly<Model>) => m.lastGen > 0,
          run(m: Model, real: AutomationStateMachine) {
            const ok = real.cancelTurn('navigation');
            if (!m.terminal) {
              expect(ok).toBe(true);
              expect(real.hasPendingCalls()).toBe(false);
              m.terminal = true;
              m.frozenDelivery = real.activeTurn?.deliveryStage;
              m.frozenCalls.clear();
              for (const [k, v] of real.activeTurn?.calls.entries() ?? []) {
                m.frozenCalls.set(k, { stage: v.stage, outcome: v.outcome });
              }
            } else {
              expect(ok).toBe(false);
            }
          },
          toString: () => 'cancelTurn',
        }),
        fc.constantFrom(...OUTCOMES).map(outcome => ({
          check: (m: Readonly<Model>) => m.lastGen > 0,
          run(m: Model, real: AutomationStateMachine) {
            const ok = real.settleTurn(outcome);
            if (!m.terminal) {
              expect(ok).toBe(true);
              m.terminal = true;
              m.frozenDelivery = real.activeTurn?.deliveryStage;
              m.frozenCalls.clear();
              for (const [k, v] of real.activeTurn?.calls.entries() ?? []) {
                m.frozenCalls.set(k, { stage: v.stage, outcome: v.outcome });
              }
            } else {
              expect(ok).toBe(false);
            }
          },
          toString: () => `settleTurn(${outcome})`,
        })),
      ],
      { maxCommands: 20 },
    );

    await fc.assert(
      fc.property(cmdsArb, cmds => {
        const machine = new AutomationStateMachine({ budgets: { attachMs: 50 } });
        const model: Model = { lastGen: 0, terminal: false, callIds: [], frozenCalls: new Map() };
        fc.modelRun(() => ({ model, real: machine }), cmds);
      }),
      { seed: SEED, numRuns: RUNS },
    );
  });

  it('enqueueAttachment serializes concurrent work and reset() frees a wedged timeout slot', async () => {
    const machine = new AutomationStateMachine({ budgets: { attachMs: 15 } });
    machine.beginTurn('https://chatgpt.com/c/1');

    let inFlight = 0;
    let maxInFlight = 0;
    const runWork = async (ms: number) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(r => setTimeout(r, ms));
      inFlight--;
      return 'ok';
    };

    const results = await Promise.all([
      machine.enqueueAttachment('a', () => runWork(8), 200),
      machine.enqueueAttachment('b', () => runWork(6), 200),
      machine.enqueueAttachment('c', () => runWork(4), 200),
    ]);
    expect(maxInFlight).toBe(1);
    expect(results.every(r => r.status === 'ok')).toBe(true);

    // Timed-out unsettled DOM attachment holds the slot across reset() to prevent overlapping uploads,
    // and releases immediately once the underlying promise settles.
    let settleHung!: (v: string) => void;
    const timedOut = await machine.enqueueAttachment(
      'hung',
      () =>
        new Promise<string>(resolve => {
          settleHung = resolve;
        }),
      15,
    );
    expect(timedOut.status).toBe('timed_out');
    machine.reset();
    machine.beginTurn('https://chatgpt.com/c/2');
    const whileHung = await machine.enqueueAttachment('blocked', async () => 'nope', 100);
    expect(whileHung).toEqual({ status: 'failed', reason: 'attachment_slot_held' });
    settleHung('late-done');
    await new Promise(r => setTimeout(r, 5));
    const afterSettle = await machine.enqueueAttachment('fresh', async () => 'recovered', 100);
    expect(afterSettle.status).toBe('ok');
  });

  it('conversation-scope invariants: idempotence, irreflexivity, asymmetry, same-origin ephemeral->concrete only', async () => {
    const originArb = fc.constantFrom('https://chatgpt.com', 'https://gemini.google.com', 'https://www.google.com');
    const pathArb = fc.constantFrom(
      '/',
      '/new',
      '/app',
      '/c/123',
      '/c/456',
      '/app/abc',
      '/search?q=hi&udm=50',
      '/search?q=bye',
    );
    const urlArb = fc
      .tuple(originArb, pathArb, fc.constantFrom('', '#frag', '?foo=bar'))
      .map(([o, p, s]) => (p.includes('?') ? `${o}${p}` : `${o}${p}${s}`));

    await fc.assert(
      fc.property(urlArb, urlArb, (u1, u2) => {
        expect(normalizeConversationKey(normalizeConversationKey(u1))).toBe(normalizeConversationKey(u1));
        expect(canPromoteConversation(u1, u1)).toBe(false);
        if (canPromoteConversation(u1, u2)) {
          expect(canPromoteConversation(u2, u1)).toBe(false);
          expect(isEphemeralConversation(u1)).toBe(true);
          expect(isConcreteConversation(u2)).toBe(true);
          expect(new URL(u1).origin).toBe(new URL(u2).origin);
        }
      }),
      { seed: SEED, numRuns: RUNS * 2 },
    );
  });

  it('CircuitBreaker normalizes edit paths consistently and resets cleanly', async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom('src/a.ts', './src/a.ts', 'src\\a.ts', 'src//a.ts/'),
        fc.integer({ min: 1, max: 6 }),
        (p, limit) => {
          expect(normalizeEditTarget(p)).toBe('src/a.ts');
          const cb = new CircuitBreaker(limit, 3);
          for (let i = 0; i < limit; i++) cb.submitted();
          expect(cb.blocked).toBe(true);
          cb.reset();
          expect(cb.blocked).toBe(false);
          expect(cb.editLoopBlocked).toBe(false);
        },
      ),
      { seed: SEED, numRuns: 40 },
    );
  });
});
