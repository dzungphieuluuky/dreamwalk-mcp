import { hostBusy, isAutomationArmed } from './automation-batch';

export const PARSE_ERROR_FUNCTION_NAME = 'dreamwalk.parse_error';
export const MAX_CONSECUTIVE_PARSE_ERROR_ANNOUNCEMENTS = 2;

export type ParseErrorReason = 'invalid_header' | 'invalid_jsonl' | 'split_fence';
export type ParseErrorAnnouncementStatus = 'dispatched' | 'capped' | 'duplicate' | 'skipped';

const announcedCards = new Set<string>();
let consecutiveAnnouncements = 0;

export function resetParseErrorStreak(): void {
  consecutiveAnnouncements = 0;
}

export function resetParseErrorState(): void {
  consecutiveAnnouncements = 0;
  announcedCards.clear();
}

export function getParseErrorAnnouncementCount(): number {
  return consecutiveAnnouncements;
}

export function formatParseErrorAnnouncement(opts: {
  message: string;
  reason: ParseErrorReason;
  callId?: string;
  rawSnippet?: string;
}): string {
  const cleanMessage = opts.message.trim();
  const hint =
    opts.reason === 'split_fence'
      ? 'Resend the block wrapped in a tilde outer fence (~~~text or ~~~~text) or use "encoding":"base64".'
      : 'Fix the @@DW_CALL / @@DW_END format and resend a single valid tool call block.';

  const lines = ['[Dreamwalk MCP — Tool Call Error]', cleanMessage, hint];
  if (opts.rawSnippet?.trim()) {
    lines.push(`Snippet: ${opts.rawSnippet.trim().slice(0, 120)}`);
  }
  return lines.join('\n');
}

export interface AnnounceUnrunnableBlockParams {
  cardId: string;
  message: string;
  reason: ParseErrorReason;
  callId?: string;
  rawSnippet?: string;
  inUserMessage?: boolean;
  hostIsBusy?: boolean;
  autoAllowed?: boolean;
  force?: boolean;
}

export interface AnnounceUnrunnableBlockResult {
  status: ParseErrorAnnouncementStatus;
  text?: string;
}

export function announceUnrunnableBlock(params: AnnounceUnrunnableBlockParams): AnnounceUnrunnableBlockResult {
  const trimmed = params.message.trim();
  if (!trimmed) return { status: 'skipped' };

  const text = formatParseErrorAnnouncement({
    message: trimmed,
    reason: params.reason,
    callId: params.callId,
    rawSnippet: params.rawSnippet,
  });

  if (!params.force) {
    if (params.inUserMessage) return { status: 'skipped' };
    if (params.autoAllowed === false) return { status: 'skipped' };
    if (!isAutomationArmed()) return { status: 'skipped' };
    if (params.hostIsBusy ?? hostBusy()) return { status: 'skipped' };
    if (announcedCards.has(params.cardId)) return { status: 'duplicate' };
    if (consecutiveAnnouncements >= MAX_CONSECUTIVE_PARSE_ERROR_ANNOUNCEMENTS) {
      return { status: 'capped', text };
    }
  }

  if (typeof document === 'undefined') return { status: 'skipped' };

  document.dispatchEvent(
    new CustomEvent('mcp:tool-execution-complete', {
      detail: {
        result: text,
        isError: true,
        callId: params.callId ?? 'parse-error',
        functionName: PARSE_ERROR_FUNCTION_NAME,
        diagnosis: params.reason,
        forceManualInsert: Boolean(params.force),
      },
    }),
  );

  announcedCards.add(params.cardId);
  if (!params.force) {
    consecutiveAnnouncements += 1;
  }

  return { status: 'dispatched', text };
}
