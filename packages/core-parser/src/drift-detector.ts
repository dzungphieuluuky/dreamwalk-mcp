import { parseTurnCalls } from './xml-stream-parser';

const TEMPLATE =
  '<function_calls><invoke name="NAME" call_id="1"><parameter name="key">value</parameter></invoke></function_calls>';

/**
 * Classify a call-format failure in model text into one actionable line.
 * Pure/deterministic; returns null when the text shows no drift.
 * Canonical format is antml raw-text parameters; legacy <mcp_call>/JSONL
 * output gets steered there (both still parse, but antml string values
 * carry quotes/newlines/backslashes literally — no JSON escape layer).
 */
export function diagnoseDrift(text: string): string | null {
  if (/<mcp_call\b/.test(text)) {
    const calls = parseTurnCalls(text);
    if (calls.some(call => call.status === 'complete')) return null;
    return `Format fix: <mcp_call> JSON args are escape-prone — send antml raw-text parameters instead: ${TEMPLATE}`;
  }
  if (/"type"\s*:\s*"function_call_start"/.test(text) && !/<invoke\b/.test(text)) {
    return `Format fix: use the antml block instead of JSONL — ${TEMPLATE}`;
  }
  if (/<invoke\b(?![^>]*\bname\s*=)/.test(text)) {
    return `Format fix: <invoke> is missing its name attribute — use: ${TEMPLATE}`;
  }
  if (/<parameter\b(?![^>]*\bname\s*=)/.test(text)) {
    return `Format fix: <parameter> is missing its name attribute — use: ${TEMPLATE}`;
  }
  if (/<invoke\b/.test(text) && !/<\/invoke>/.test(text)) {
    return `Format fix: call block looks truncated (no </invoke>) — resend it complete: ${TEMPLATE}`;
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
    // Suffix, not prefix: the repair line must sit closest to generation.
    return `${text}\n${diagnosis}`;
  }
}
