import { diagnoseDrift } from './drift-detector';

export const SELF_REFLECTION_PREFIX = '[SELF-REFLECTION]:';
export const MAX_SELF_REFLECTIONS = 6;
export const MAX_SELF_REFLECTION_CHARS = 160;
export const MAX_CONSECUTIVE_RECOVERY_LOOPS = 3;

export type RecoveryFailureKind =
  | 'exec_error'
  | 'tool_error'
  | 'invalid_header'
  | 'invalid_jsonl'
  | 'split_fence'
  | 'stalled_stream'
  | 'duplicate_completed'
  | 'duplicate_unknown'
  | 'plain_text_unparsed';

export type ExcludedFailureKind =
  | 'approval_required'
  | 'policy_denied'
  | 'auto_run_denied'
  | 'awaiting_manual_start'
  | 'duplicate_repeat'
  | 'tool_unavailable';

export interface RecoveryFailureItem {
  id: string;
  kind: RecoveryFailureKind;
  toolName?: string;
  callId?: string;
  message: string;
}

const EXCLUDED_ERROR_CODES = new Set<string>([
  'approval_required',
  'policy_denied',
  'auto_run_denied',
  'awaiting_manual_start',
  'duplicate_repeat',
  'tool_unavailable',
]);

const FENCED_CODE_BLOCK_RE = /(?:^|\n)[ \t]*(~{3,}|`{3,})[^\n]*\n[\s\S]*?\n[ \t]*\1[ \t]*(?=\n|$)/g;
const REFLECTION_LINE_RE = /^\s*(?:[-*•]\s*)?\[SELF-REFLECTION\]:\s*(.+)$/i;
const REFLECTION_STRIP_RE = /^\s*(?:[-*•]\s*)?\[SELF-REFLECTION\]:.*$/gim;
const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/g;
const FORBIDDEN_TAG_RE = /<\/?(?:function_result|system)(?:\s[^>]*)?>/gi;
const SESSION_TOKEN_RE = /\/\/[ \t]*@dw:(run|end)[ \t]+[A-Z0-9]{4,16}(?:_[A-Z0-9]{1,8})?(?=[ \t]+#|\b)/g;
const DW_END_TOKEN_RE = /\bDW_END_[A-Z0-9]{4,16}(?:_[A-Z0-9]{1,8})?\b/g;
const INLINE_BACKTICK_RE = /`[^`\n]+`/g;
const RAW_JSON_TOOL_RE =
  /^\s*\{[^}\n]*"tool"\s*:\s*"[a-zA-Z0-9_.-]+"[^}\n]*(?:"id"|"args"|"arguments"|"timeout_ms")\s*:/m;

const PLAIN_TEXT_UNPARSED_MSG =
  'Plain-text tool call could not be parsed into a runnable card — emit one valid fenced ```js // @dw:run <TOKEN> #1 ... // @dw:end <TOKEN> #1 block.';

export function isRecoveryEligibleErrorCode(code?: string): boolean {
  if (!code) return true;
  return !EXCLUDED_ERROR_CODES.has(code);
}

function sanitizeReflectionBody(raw: string): string {
  const cleaned = raw
    .replace(FORBIDDEN_TAG_RE, '')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(SESSION_TOKEN_RE, '// @dw:$1 <TOKEN>')
    .replace(DW_END_TOKEN_RE, 'DW_END_<TOKEN>')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > MAX_SELF_REFLECTION_CHARS ? cleaned.slice(0, MAX_SELF_REFLECTION_CHARS).trim() : cleaned;
}

export function extractSelfReflections(rawText: string): string[] {
  if (!rawText) return [];
  const withoutFences = rawText.replace(FENCED_CODE_BLOCK_RE, '\n');
  const seen = new Set<string>();
  const results: string[] = [];

  for (const line of withoutFences.split(/\r?\n/)) {
    const match = REFLECTION_LINE_RE.exec(line);
    if (!match) continue;
    const body = sanitizeReflectionBody(match[1]!);
    if (body.length < 8) continue;
    const key = body.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    results.push(body);
  }
  return results;
}

export function mergeSelfReflections(
  existing: readonly string[],
  incoming: readonly string[],
  max = MAX_SELF_REFLECTIONS,
): string[] {
  if (max <= 0) return [];
  const seen = new Set<string>();
  const merged: string[] = [];

  for (const item of [...existing, ...incoming]) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(trimmed);
  }
  return merged.slice(-max);
}

export function detectPlainTextToolCallFailure(turnText: string, hasAnyCard: boolean): string | null {
  if (!turnText) return null;
  const cleaned = turnText.replace(REFLECTION_STRIP_RE, '');

  if (!hasAnyCard) {
    const withoutInline = cleaned.replace(INLINE_BACKTICK_RE, '');
    if (
      /"type"\s*:\s*"function_call_start"/.test(withoutInline) ||
      /"function_call_start"/.test(withoutInline) ||
      /<function_calls\b/i.test(withoutInline) ||
      /<invoke\b/i.test(withoutInline) ||
      /^\s*\/\/\s*@dw:end\b/m.test(withoutInline) ||
      RAW_JSON_TOOL_RE.test(withoutInline)
    ) {
      return PLAIN_TEXT_UNPARSED_MSG;
    }
  }
  return diagnoseDrift(cleaned);
}

function singleLine(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return collapsed.length > maxChars ? `${collapsed.slice(0, maxChars).trim()}…` : collapsed;
}

export function formatRecoveryPrompt(opts: {
  failures: ReadonlyArray<Pick<RecoveryFailureItem, 'toolName' | 'callId' | 'message'> & { id?: string; kind: string }>;
  attempt: number;
  maxAttempts?: number;
  repairHint?: string;
  compactInstructions?: string;
}): string {
  const maxAttempts = opts.maxAttempts ?? MAX_CONSECUTIVE_RECOVERY_LOOPS;
  const lines: string[] = [`[TOOL CALL FAILURE — AUTO RECOVERY ${opts.attempt}/${maxAttempts}]`];

  const hint = opts.repairHint?.trim();
  if (hint) lines.push(hint);

  for (const f of opts.failures) {
    const meta = [f.kind, f.toolName ? `· ${f.toolName}` : '', f.callId ? `#${f.callId}` : '']
      .filter(Boolean)
      .join(' ');
    lines.push(`- (${meta}): ${singleLine(f.message, 220)}`);
  }

  lines.push(
    '',
    'In your next response, you MUST:',
    '1. Write one single line starting with `[SELF-REFLECTION]: the tool call must ...` for each failure above.',
    '2. Regenerate and emit the corrected tool call in the same response.',
  );

  const compact = opts.compactInstructions?.trim();
  if (compact) lines.push('', compact);

  return lines.join('\n');
}
