import { expect, it } from 'vitest';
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
