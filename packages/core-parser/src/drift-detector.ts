import { parseTurnCalls } from './xml-stream-parser';

const TEMPLATE = '<mcp_call id="1" tool="NAME"><args>{...}</args></mcp_call>';

/**
 * Classify a call-format failure in model text into one actionable line.
 * Pure/deterministic; returns null when the text shows no drift.
 */
export function diagnoseDrift(text: string): string | null {
  if (/```[\s\S]*?<mcp_call\b[\s\S]*?```/.test(text) || /```[\s\S]*?"function_call_start"[\s\S]*?```/.test(text)) {
    return `Format fix: your last call was fenced — send it unfenced as plain text: ${TEMPLATE}`;
  }
  if (/<mcp_call\b(?![^>]*\bid\s*=)/.test(text)) {
    return `Format fix: <mcp_call> is missing its id attribute — use: ${TEMPLATE}`;
  }
  const calls = parseTurnCalls(text);
  if (calls.some(call => call.status === 'malformed')) {
    return `Format fix: call args must be one JSON object inside <args> — use: ${TEMPLATE}`;
  }
  if (calls.some(call => call.status === 'streaming')) {
    return `Format fix: call block looks truncated — resend it complete: ${TEMPLATE}`;
  }
  if (/"type"\s*:\s*"function_call_start"/.test(text) && !/<mcp_call\b/.test(text)) {
    return `Format fix: JSONL function_call_start is not read here — use: ${TEMPLATE}`;
  }
  if (/<mcp_call\b/.test(text) && !calls.length) {
    return `Format fix: call was not parseable — use: ${TEMPLATE}`;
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
