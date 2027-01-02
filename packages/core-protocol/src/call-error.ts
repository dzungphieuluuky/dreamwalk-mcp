export type CallErrorCode =
  | 'validation_error'
  | 'tool_disabled'
  | 'tool_unavailable'
  | 'approval_required'
  | 'policy_denied'
  | 'invalid_manual_approval'
  | 'duplicate_completed'
  | 'duplicate_unknown'
  | 'duplicate_repeat'
  | 'connection_error'
  | 'timeout'
  | 'unknown_outcome'
  | 'tool_result_error';

const CALL_ERROR_CODES: ReadonlySet<string> = new Set<CallErrorCode>([
  'validation_error',
  'tool_disabled',
  'tool_unavailable',
  'approval_required',
  'policy_denied',
  'invalid_manual_approval',
  'duplicate_completed',
  'duplicate_unknown',
  'duplicate_repeat',
  'connection_error',
  'timeout',
  'unknown_outcome',
  'tool_result_error',
]);

export function isCallErrorCode(value: unknown): value is CallErrorCode {
  return typeof value === 'string' && CALL_ERROR_CODES.has(value);
}

export class McpCallError extends Error {
  readonly code: CallErrorCode;

  constructor(code: CallErrorCode, message: string) {
    super(message);
    this.name = 'McpCallError';
    this.code = code;
  }
}

export function getCallErrorCode(error: unknown): CallErrorCode | undefined {
  if (error instanceof McpCallError) return error.code;
  if (error && typeof error === 'object' && 'code' in error) {
    const candidate = (error as { code?: unknown }).code;
    if (isCallErrorCode(candidate)) return candidate;
  }
  return undefined;
}
