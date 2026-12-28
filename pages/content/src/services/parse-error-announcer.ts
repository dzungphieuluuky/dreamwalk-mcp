import { hostBusy, isAutomationArmed } from './automation-batch';
import { buildCompactInstructions } from '../components/sidebar/Instructions/instructionsService';

export const PARSE_ERROR_FUNCTION_NAME = 'dreamwalk.parse_error';
export const MAX_CONSECUTIVE_PARSE_ERROR_ANNOUNCEMENTS = 2;

export type ParseErrorReason = 'invalid_header' | 'invalid_jsonl' | 'split_fence';
export type ParseErrorAnnouncementStatus = 'dispatched' | 'capped' | 'duplicate' | 'skipped';

const HEADER_SKELETON = 'Use: @@DW_CALL <TOKEN> {"id":1,"tool":"dreamwalk.sh","timeout_ms":30000}';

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
  attempt?: number;
  instructions?: string;
}): string {
  const attempt = opts.attempt ?? consecutiveAnnouncements + 1;
  const lines: string[] = [];

  if (attempt >= 2) {
    lines.push(
      'Last auto-retry—emit ONLY one ~~~text block with a valid @@DW_CALL header JSON and @@DW_END on its own line. No prose.',
    );
    if (opts.reason === 'invalid_header') {
      lines.push(HEADER_SKELETON);
    }
  } else if (opts.reason === 'invalid_header') {
    lines.push('Almost! Fix the @@DW_CALL header JSON (id, tool) and resend—skip apologies, just emit the block.');
    lines.push(HEADER_SKELETON);
  } else if (opts.reason === 'split_fence') {
    lines.push(
      'Fence split mid-block—wrap the exact same call in ~~~~text (or "encoding":"base64") and send it again. Skip apologies.',
    );
  } else {
    lines.push('Tiny syntax snag in the call block. Fix the JSON and resend—ready to run. Skip apologies.');
  }

  const detailSource = opts.message.trim() || opts.rawSnippet?.trim() || '';
  if (detailSource) {
    lines.push(`Detail: ${detailSource.slice(0, 120)}`);
  }

  const trimmedInstructions = opts.instructions?.trim();
  if (trimmedInstructions) {
    lines.push('', trimmedInstructions);
  }

  return lines.join('\n');
}

function safeCompactInstructions(): string {
  try {
    return buildCompactInstructions();
  } catch {
    return '';
  }
}

export interface AnnounceUnrunnableBlockParams {
  cardId: string;
  message: string;
  reason: ParseErrorReason;
  callId?: string;
  rawSnippet?: string;
  instructions?: string;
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

  if (!params.force) {
    if (params.inUserMessage) return { status: 'skipped' };
    if (params.autoAllowed === false) return { status: 'skipped' };
    if (!isAutomationArmed()) return { status: 'skipped' };
    if (params.hostIsBusy ?? hostBusy()) return { status: 'skipped' };
    if (announcedCards.has(params.cardId)) return { status: 'duplicate' };
  }

  const attempt = params.force ? 1 : consecutiveAnnouncements + 1;
  const text = formatParseErrorAnnouncement({
    message: trimmed,
    reason: params.reason,
    callId: params.callId,
    rawSnippet: params.rawSnippet,
    attempt,
    instructions: params.instructions ?? safeCompactInstructions(),
  });

  if (!params.force && consecutiveAnnouncements >= MAX_CONSECUTIVE_PARSE_ERROR_ANNOUNCEMENTS) {
    return { status: 'capped', text };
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
