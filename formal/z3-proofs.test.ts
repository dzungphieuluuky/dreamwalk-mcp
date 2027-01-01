import { describe, expect, it } from 'vitest';
import { init } from 'z3-solver';

describe('Z3 SMT formal proofs', () => {
  it('CallGate & approvalPolicy fail-closed + non-loosening proofs (UNSAT)', async () => {
    const { Context } = await init();
    const Z3 = Context('callgate');
    const { Solver, Bool, Not, And, Or, Implies } = Z3;

    const enabled = Bool.const('enabled');
    const automated = Bool.const('automated');
    const isBrowserTool = Bool.const('isBrowserTool');
    const isLocalBridge = Bool.const('isLocalBridge');
    const hasExplicitPolicy = Bool.const('hasExplicitPolicy');
    const hasLegacyPolicy = Bool.const('hasLegacyPolicy');
    const processTool = Bool.const('processTool');
    const commandGuardrail = Bool.const('commandGuardrail');
    const commandOk = Bool.const('commandOk');
    const needsCmdGuard = Bool.const('needsCmdGuard');
    const trusted = Bool.const('trusted');
    const allowlisted = Bool.const('allowlisted');
    const readOnly = Bool.const('readOnly');
    const destructive = Bool.const('destructive');

    const policyStateNoPolicy = And(Not(hasExplicitPolicy), Not(isLocalBridge), Not(hasLegacyPolicy));
    const policyStateLocalDefaultDeny = And(Not(hasExplicitPolicy), isLocalBridge);
    const approvalAllows = Or(allowlisted, And(trusted, readOnly, Not(destructive)));

    // Mirrors callGate: manual approval applies only when commandGuardrail === true.
    const allowed = And(
      enabled,
      Implies(
        And(Not(isBrowserTool), automated, commandGuardrail),
        And(
          Implies(needsCmdGuard, commandOk),
          Not(policyStateLocalDefaultDeny),
          Implies(Not(policyStateNoPolicy), approvalAllows),
          Implies(And(policyStateNoPolicy, Not(processTool)), Not(destructive)),
        ),
      ),
    );

    // Proof 1: !enabled => !allowed
    {
      const s = new Solver();
      s.add(Not(Implies(Not(enabled), Not(allowed))));
      expect(await s.check()).toBe('unsat');
    }

    // Proof 2: local bridge without explicit policy denies automated non-browser calls (guardrail on)
    {
      const s = new Solver();
      s.add(
        Not(
          Implies(
            And(isLocalBridge, Not(hasExplicitPolicy), automated, Not(isBrowserTool), commandGuardrail),
            Not(allowed),
          ),
        ),
      );
      expect(await s.check()).toBe('unsat');
    }

    // Proof 3: no policy + !processTool + destructive + automated + guardrail on => !allowed
    {
      const s = new Solver();
      s.add(
        Not(
          Implies(
            And(policyStateNoPolicy, Not(processTool), destructive, automated, Not(isBrowserTool), commandGuardrail),
            Not(allowed),
          ),
        ),
      );
      expect(await s.check()).toBe('unsat');
    }

    // Proof 4: approvalPolicy monotonicity (guardrail on) — trusted read-only non-destructive or allowlisted required when policy exists
    {
      const s = new Solver();
      s.add(
        Not(
          Implies(
            And(automated, Not(isBrowserTool), commandGuardrail, Or(hasExplicitPolicy, hasLegacyPolicy), allowed),
            Or(allowlisted, And(trusted, readOnly, Not(destructive))),
          ),
        ),
      );
      expect(await s.check()).toBe('unsat');
    }

    // Proof 5: command guard fail-closed (guardrail on)
    {
      const s = new Solver();
      s.add(
        Not(Implies(And(automated, Not(isBrowserTool), commandGuardrail, needsCmdGuard, Not(commandOk)), Not(allowed))),
      );
      expect(await s.check()).toBe('unsat');
    }

    // Proof 6: guardrail off (default) => no approval gate; enabled calls allowed regardless of policy/command/destructive
    {
      const s = new Solver();
      s.add(Not(Implies(And(enabled, Not(commandGuardrail)), allowed)));
      expect(await s.check()).toBe('unsat');
    }
  }, 20_000);

  it('Hashline disjoint edit commutativity & computeChainedIntervals bounds proofs (UNSAT)', async () => {
    const { Context } = await init();
    const Z3 = Context('hashline');
    const { Solver, Int, And, Or, Not, Implies, If } = Z3;

    // Proof 1: two disjoint half-open edits [s1, e1) with p1 inserted lines and [s2, e2) with p2 inserted lines
    // commute on final line count regardless of application order.
    {
      const n = Int.const('n');
      const s1 = Int.const('s1');
      const e1 = Int.const('e1');
      const p1 = Int.const('p1');
      const s2 = Int.const('s2');
      const e2 = Int.const('e2');
      const p2 = Int.const('p2');
      const s = new Solver();
      s.add(
        n.ge(0),
        s1.ge(0),
        e1.ge(s1),
        e1.le(n),
        p1.ge(0),
        s2.ge(0),
        e2.ge(s2),
        e2.le(n),
        p2.ge(0),
        Or(e1.le(s2), e2.le(s1)),
      );
      const count12 = n.sub(e1.sub(s1)).add(p1).sub(e2.sub(s2)).add(p2);
      const count21 = n.sub(e2.sub(s2)).add(p2).sub(e1.sub(s1)).add(p1);
      s.add(count12.neq(count21));
      expect(await s.check()).toBe('unsat');
    }

    // Proof 2: computeChainedIntervals clips every surviving interval [a, b] to 1 <= a <= b <= unshiftedLimit <= afterLineCount
    // whenever firstShiftOp shifts lines at 0-based offset `firstShiftStart`.
    {
      const afterLines = Int.const('afterLines');
      const firstShiftStart = Int.const('firstShiftStart');
      const prevA = Int.const('prevA');
      const prevB = Int.const('prevB');
      const s = new Solver();
      s.add(afterLines.ge(1), firstShiftStart.ge(0), firstShiftStart.le(afterLines), prevA.ge(1), prevB.ge(prevA));
      const kept = prevA.le(firstShiftStart);
      const clippedEnd = If(prevB.lt(firstShiftStart), prevB, firstShiftStart);
      const emitted = And(kept, clippedEnd.ge(prevA));
      const valid = And(prevA.ge(1), clippedEnd.ge(prevA), clippedEnd.le(firstShiftStart), clippedEnd.le(afterLines));
      s.add(Not(Implies(emitted, valid)));
      expect(await s.check()).toBe('unsat');
    }
  }, 20_000);

  it('computeReconnectBackoffMs & ExecutionLedger eviction rank preorder proofs (UNSAT)', async () => {
    const { Context } = await init();
    const Z3 = Context('lifecycle');
    const { Solver, Int, Bool, If, And, Not } = Z3;

    // Proof 1: bounded non-decreasing backoff for all integer attempts, baseMs > 0, maxMs >= baseMs
    // Factor nonlinear `base * mult` into two linear lemmas (mult monotonic in [0, 1024]; clamp min(raw, max) monotonic).
    {
      const a1 = Int.const('a1');
      const a2 = Int.const('a2');
      const expOf = (a: ReturnType<typeof Int.const>) => If(a.le(0), Int.val(0), If(a.ge(11), Int.val(10), a.sub(1)));
      const multOf = (a: ReturnType<typeof Int.const>) => {
        const clamped = expOf(a);
        return If(
          a.le(0),
          Int.val(0),
          If(
            clamped.eq(0),
            Int.val(1),
            If(
              clamped.eq(1),
              Int.val(2),
              If(
                clamped.eq(2),
                Int.val(4),
                If(
                  clamped.eq(3),
                  Int.val(8),
                  If(
                    clamped.eq(4),
                    Int.val(16),
                    If(
                      clamped.eq(5),
                      Int.val(32),
                      If(
                        clamped.eq(6),
                        Int.val(64),
                        If(
                          clamped.eq(7),
                          Int.val(128),
                          If(clamped.eq(8), Int.val(256), If(clamped.eq(9), Int.val(512), Int.val(1024))),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        );
      };

      const s1 = new Solver();
      s1.add(a2.ge(a1));
      const m1 = multOf(a1);
      const m2 = multOf(a2);
      s1.add(Not(And(m1.ge(0), m1.le(1024), m2.ge(0), m2.le(1024), m2.ge(m1))));
      expect(await s1.check()).toBe('unsat');

      const r1 = Int.const('r1');
      const r2 = Int.const('r2');
      const max = Int.const('max');
      const clamp = (r: ReturnType<typeof Int.const>) => If(r.lt(max), r, max);
      const s2 = new Solver();
      s2.add(max.ge(0), r1.ge(0), r2.ge(r1));
      const c1 = clamp(r1);
      const c2 = clamp(r2);
      s2.add(Not(And(c1.ge(0), c1.le(max), c2.ge(0), c2.le(max), c2.ge(c1))));
      expect(await s2.check()).toBe('unsat');
    }

    // Proof 2: ExecutionLedger eviction rank strictly orders active > inflight > recentUnknown > oldUnknown > settled
    {
      const active = Bool.const('active');
      const inflight = Bool.const('inflight');
      const unknown = Bool.const('unknown');
      const recent = Bool.const('recent');
      const rank = (isAct: typeof active, isInf: typeof inflight, isUnk: typeof unknown, isRec: typeof recent) =>
        If(isAct, Int.val(4), If(isInf, Int.val(3), If(isUnk, If(isRec, Int.val(2), Int.val(1)), Int.val(0))));
      const s = new Solver();
      const rAct = rank(Bool.val(true), inflight, unknown, recent);
      const rInf = rank(Bool.val(false), Bool.val(true), unknown, recent);
      const rRecUnk = rank(Bool.val(false), Bool.val(false), Bool.val(true), Bool.val(true));
      const rOldUnk = rank(Bool.val(false), Bool.val(false), Bool.val(true), Bool.val(false));
      const rSet = rank(Bool.val(false), Bool.val(false), Bool.val(false), recent);
      s.add(Not(And(rAct.gt(rInf), rInf.gt(rRecUnk), rRecUnk.gt(rOldUnk), rOldUnk.gt(rSet))));
      expect(await s.check()).toBe('unsat');
    }
  }, 20_000);
});
