import { describe, expect, it } from 'vitest';
import { AutomationStateMachine } from '../../packages/core-automation/src/automation-machine';
import { CircuitBreaker } from '../../packages/core-automation/src/circuit-breaker';
import { approvalPolicy } from '../../packages/core-automation/src/approval-policy';

it('requires trust or explicit allowlisting and limits unattended replies', () => {
  expect(approvalPolicy({ trusted: false, readOnlyHint: true })).toBe('manual');
  expect(approvalPolicy({ trusted: true, readOnlyHint: true, destructiveHint: true })).toBe('manual');
  const breaker = new CircuitBreaker();
  breaker.settled('a', true);
  breaker.settled('a', true);
  expect(breaker.blocked).toBe(true);
  breaker.reset();
  for (let i = 0; i < 5; i++) {
    expect(breaker.blocked).toBe(false);
    breaker.submitted();
  }
  expect(breaker.blocked).toBe(true);
});

describe('CircuitBreaker per-file edit retry limit', () => {
  it('trips on the 3rd consecutive failed edit for the same normalized path across submissions', () => {
    const breaker = new CircuitBreaker();

    expect(breaker.recordEditOutcome('src/app.ts', true)).toBe(false);
    breaker.submitted();
    expect(breaker.editLoopBlocked).toBe(false);

    expect(breaker.recordEditOutcome('src/app.ts', true)).toBe(false);
    breaker.submitted();
    expect(breaker.editLoopBlocked).toBe(false);

    expect(breaker.recordEditOutcome('./src/app.ts', true)).toBe(true);
    expect(breaker.editLoopBlocked).toBe(true);
    expect(breaker.editLoopFile).toBe('src/app.ts');
    expect(breaker.blocked).toBe(true);

    breaker.clearEditLoop();
    expect(breaker.editLoopBlocked).toBe(false);
    expect(breaker.editLoopFile).toBeUndefined();

    // Windows-style separators normalize to the same file path.
    expect(breaker.recordEditOutcome('src\\app.ts', true)).toBe(false);
    expect(breaker.recordEditOutcome('./src/app.ts', true)).toBe(false);
    expect(breaker.recordEditOutcome('src/app.ts', true)).toBe(true);
    expect(breaker.editLoopBlocked).toBe(true);
    expect(breaker.editLoopFile).toBe('src/app.ts');
  });

  it('resets a file counter on edit success or file read and isolates independent files', () => {
    const breaker = new CircuitBreaker();

    breaker.recordEditOutcome('src/app.ts', true);
    breaker.recordEditOutcome('src/app.ts', true);
    breaker.recordEditOutcome('src/app.ts', false);
    expect(breaker.editLoopBlocked).toBe(false);
    expect(breaker.recordEditOutcome('src/app.ts', true)).toBe(false);
    expect(breaker.recordEditOutcome('src/app.ts', true)).toBe(false);

    // Reading the file after 2 failures resets the counter so the next failure is count 1.
    breaker.recordFileRead('./src/app.ts');
    expect(breaker.recordEditOutcome('src/app.ts', true)).toBe(false);
    expect(breaker.editLoopBlocked).toBe(false);

    // Independent files do not share failure counters.
    breaker.recordEditOutcome('a.ts', true);
    breaker.recordEditOutcome('a.ts', true);
    breaker.recordEditOutcome('b.ts', true);
    breaker.recordEditOutcome('b.ts', true);
    expect(breaker.editLoopBlocked).toBe(false);

    breaker.reset();
    expect(breaker.editLoopBlocked).toBe(false);
    expect(breaker.editLoopFile).toBeUndefined();
    expect(breaker.blocked).toBe(false);
  });
});

describe('AutomationStateMachine.reset()', () => {
  it('resets breaker submission limit and editLoopBlocked state', () => {
    const machine = new AutomationStateMachine();
    for (let i = 0; i < 5; i++) machine.breaker.submitted();
    machine.breaker.recordEditOutcome('src/app.ts', true);
    machine.breaker.recordEditOutcome('src/app.ts', true);
    machine.breaker.recordEditOutcome('src/app.ts', true);
    expect(machine.breaker.blocked).toBe(true);
    expect(machine.breaker.editLoopBlocked).toBe(true);

    machine.reset();

    expect(machine.breaker.blocked).toBe(false);
    expect(machine.breaker.editLoopBlocked).toBe(false);
    expect(machine.breaker.editLoopFile).toBeUndefined();
  });
});
