export interface ToolPolicy {
  trusted: boolean;
  allowlisted?: boolean;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
}

export function approvalPolicy(policy: ToolPolicy) {
  return policy.allowlisted === true ||
    (policy.trusted === true && policy.readOnlyHint === true && policy.destructiveHint !== true)
    ? 'auto_approve'
    : 'manual';
}
