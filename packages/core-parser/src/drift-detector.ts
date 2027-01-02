// Complete V3 // @dw:run Code Mode blocks inside 3+ backtick or tilde fences carry JS payloads.
const V3_RUN_FENCE_RE =
  /^(~{3,}|`{3,})[^\n]*\n[ \t]*\/\/[ \t]*@dw:run\b[\s\S]*?\n[ \t]*\/\/[ \t]*@dw:end[ \t]+[A-Z0-9]{4,16}(?:_[A-Z0-9]{1,8})?[ \t]+#\d+[.,;:`~\s]*\n\1[ \t]*$/gm;
const INLINE_CODE_SPAN_RE = /`[^`\n]+`/g;

function stripLiteralZones(text: string): string {
  return text.replace(V3_RUN_FENCE_RE, '').replace(INLINE_CODE_SPAN_RE, '');
}

const CANONICAL_EXAMPLE = '```js\n// @dw:run <TOKEN> #1\n...\n// @dw:end <TOKEN> #1\n```';

/**
 * Classify a call-format failure in model text into one actionable line.
 * Pure/deterministic; returns null when the text shows no drift.
 * Canonical format is fenced ```js // @dw:run <TOKEN> #<ID> ... // @dw:end <TOKEN> #<ID>.
 */
export function diagnoseDrift(text: string): string | null {
  const sanitized = stripLiteralZones(text);
  if (/^[ \t]*\/\/[ \t]*@dw:run\b/m.test(sanitized)) {
    if (/^[ \t]*\/\/[ \t]*@dw:end\b/m.test(sanitized)) {
      return `Format fix: // @dw:run must be wrapped inside a \`\`\`js ... \`\`\` code fence (not plain text) — resend fenced:\n${CANONICAL_EXAMPLE}`;
    }
    return 'Format fix: // @dw:run looks truncated (missing // @dw:end <TOKEN> #<ID>) — resend complete inside ```js ... ```.';
  }
  if (/^[ \t]*@@DW_CALL\b/m.test(sanitized)) {
    return `Format fix: @@DW_CALL is retired — send a fenced Code Mode block instead:\n${CANONICAL_EXAMPLE}`;
  }
  if (/<mcp_call\b/.test(sanitized)) {
    return `Format fix: <mcp_call> is retired — send a fenced Code Mode block instead:\n${CANONICAL_EXAMPLE}`;
  }
  if (/"function_call_start"/.test(sanitized)) {
    return `Format fix: JSONL function_call_start is retired — send a fenced Code Mode block instead:\n${CANONICAL_EXAMPLE}`;
  }
  if (/<invoke\b/.test(sanitized)) {
    return `Format fix: <invoke> XML is retired — send a fenced Code Mode block instead:\n${CANONICAL_EXAMPLE}`;
  }
  return null;
}

export class DriftDetector {
  private diagnosis: string | null = null;
  observeFinal(text: string) {
    this.diagnosis ??= diagnoseDrift(text);
  }
  nextResult(text: string) {
    if (!this.diagnosis) return text;
    const diagnosis = this.diagnosis;
    this.diagnosis = null;
    return `${text}\n${diagnosis}`;
  }
}
