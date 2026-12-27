import { useUIStore } from '../stores/ui.store';

export const AI_MODE_NO_RESPONSE_RE =
  /it looks like there['’]s no response available for this search\.\s*try asking something else\./i;

export const MAX_AI_MODE_NO_RESPONSE_RETRIES = 2;

const TOOL_RESULT_MARKER_RE =
  /dw-result-|Search the attached files|Search the attached tool results|Search the attachments for|Done—answer directly|Ran cleanly \(no output\)|Tool error in |\[Dreamwalk MCP|Last auto-retry—emit ONLY/i;

export function hasNoResponseError(turn?: Element | null): boolean {
  const text = turn?.textContent;
  return Boolean(text && AI_MODE_NO_RESPONSE_RE.test(text));
}

export function isToolResultMessage(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  return TOOL_RESULT_MARKER_RE.test(trimmed);
}

export function getAutoSubmitDelayMs(): number {
  const delay = useUIStore.getState().preferences?.autoSubmitDelay;
  return Math.max(0, Number(delay) || 0) * 1000;
}
