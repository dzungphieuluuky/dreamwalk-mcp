import { approve } from '../../core-rust/src';
export interface ToolPolicy { trusted: boolean; allowlisted?: boolean; readOnlyHint?: boolean; destructiveHint?: boolean }
export function approvalPolicy(policy: ToolPolicy) {
  return approve(policy.trusted, policy.allowlisted, policy.readOnlyHint, policy.destructiveHint)
    ? 'auto_approve' : 'manual';
}
