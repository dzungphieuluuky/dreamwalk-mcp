// Complete v2 @@DW_CALL envelopes inside 3+ tilde or backtick fences carry literal payloads.
const V2_ENVELOPE_RE =
  /^(~{3,}|`{3,})[^\n]*\n[ \t]*@@DW_CALL\b[\s\S]*?\n[ \t]*(?:@@DW_END[ \t]+[A-Z0-9]{4,16}(?:_[A-Z0-9]{1,8})?[ \t]+\d+[.,;:`~\s]*|@@END_DW_CALL[ \t]*)\n\1[ \t]*$/gm;
const INLINE_CODE_SPAN_RE = /`[^`\n]+`/g;

function stripLiteralZones(text: string): string {
  return text.replace(V2_ENVELOPE_RE, '').replace(INLINE_CODE_SPAN_RE, '');
}

/**
 * Classify a call-format failure in model text into one actionable line.
 * Pure/deterministic; returns null when the text shows no drift.
 * Canonical format is fenced ~~~text @@DW_CALL ... @@DW_END <token> <id>.
 */
export function diagnoseDrift(text: string): string | null {
  const sanitized = stripLiteralZones(text);
  if (/^[ \t]*@@DW_CALL\b/m.test(sanitized)) {
    if (/^[ \t]*@@DW_END\b/m.test(sanitized)) {
      return 'Format fix: @@DW_CALL must be wrapped inside a ~~~text ... ~~~ code fence (not plain text) — resend fenced: ~~~text\n@@DW_CALL ...\n@@DW_END <token> <id>\n~~~';
    }
    return 'Format fix: @@DW_CALL looks truncated (missing @@DW_END <token> <id>) — resend complete inside ~~~text ... ~~~ (or use "encoding":"base64").';
  }
  if (/<mcp_call\b/.test(sanitized)) {
    return 'Format fix: <mcp_call> is retired — send a fenced ~~~text @@DW_CALL ... @@DW_END <token> <id> block instead.';
  }
  if (/"function_call_start"/.test(sanitized)) {
    return 'Format fix: JSONL function_call_start is retired — send a fenced ~~~text @@DW_CALL ... @@DW_END <token> <id> block instead.';
  }
  if (/<invoke\b/.test(sanitized)) {
    return 'Format fix: <invoke> XML is retired — send a fenced ~~~text @@DW_CALL ... @@DW_END <token> <id> block instead.';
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
