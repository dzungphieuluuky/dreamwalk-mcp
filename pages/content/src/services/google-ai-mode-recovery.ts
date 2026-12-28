import { useAppState } from '../stores/appState';
import { ATTACHMENT_PROMPTS, EMPTY_OUTPUT_TRAILERS, RESULT_TRAILERS } from './result-trailer';

export const AI_MODE_NO_RESPONSE_RE =
  /it looks like there['’]s no response available for this search\.\s*try asking something else\./i;

export const MAX_AI_MODE_NO_RESPONSE_RETRIES = 2;

const TOOL_RESULT_MARKER_RE = /dw-result-|Tool error in |\[Dreamwalk MCP|Last auto-retry—emit ONLY/i;

// Reuse the exported pools so diversified announcements stay recognized without regex drift.
const TRAILER_MARKERS = [...ATTACHMENT_PROMPTS, ...RESULT_TRAILERS, ...EMPTY_OUTPUT_TRAILERS];

export function hasNoResponseError(turn?: Element | null): boolean {
  const text = turn?.textContent;
  return Boolean(text && AI_MODE_NO_RESPONSE_RE.test(text));
}

export function isToolResultMessage(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  return TOOL_RESULT_MARKER_RE.test(trimmed) || TRAILER_MARKERS.some(marker => trimmed.includes(marker));
}

export function getAutoSubmitDelayMs(): number {
  const delay = useAppState.getState().preferences?.autoSubmitDelay;
  return Math.max(0, Number(delay) || 0) * 1000;
}
