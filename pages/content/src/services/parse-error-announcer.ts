import {
  MAX_CONSECUTIVE_RECOVERY_LOOPS,
  formatRecoveryPrompt,
} from '../../../../packages/core-parser/src/self-reflection';
import { reportModelCall } from './client-metric';
import { hostBusy, isAutomationArmed } from './automation-batch';
import { buildCompactInstructions } from '../components/sidebar/Instructions/instructionsService';
import {
  consumeRecoveryAttempt,
  flushPendingSelfReflectionsFromLatestTurn,
  getRecoveryStreak,
  isRecoveryCapped,
  markAwaitingReflection,
  registerRecoveryResetHook,
  resetRecoveryState,
  resetRecoveryStreak,
} from './self-reflection-recovery';

export const PARSE_ERROR_FUNCTION_NAME = 'dreamwalk.parse_error';
export const MAX_CONSECUTIVE_PARSE_ERROR_ANNOUNCEMENTS = MAX_CONSECUTIVE_RECOVERY_LOOPS;

export type ParseErrorReason =
  'invalid_header' | 'invalid_jsonl' | 'split_fence' | 'stalled_stream' | 'plain_text_unparsed';
export type ParseErrorAnnouncementStatus = 'dispatched' | 'capped' | 'duplicate' | 'skipped';

const HEADER_SKELETON = 'Use: @@DW_CALL <TOKEN> {"id":1,"tool":"dreamwalk.sh","timeout_ms":30000}';

const announcedCards = new Set<string>();
// Delivery retries may clear announcedCards without a new model response.
const measuredCards = new Set<string>();
// Only the exact event created for a fresh header may pass the manual-start gate once.
export const headerRecoveryEvents = new WeakSet<Event>();
let resetHookRegistered = false;

function ensureResetHookRegistered(): void {
  if (resetHookRegistered) return;
  resetHookRegistered = true;
  registerRecoveryResetHook(() => {
    announcedCards.clear();
    measuredCards.clear();
  });
}

export function resetParseErrorStreak(): void {
  resetRecoveryStreak();
}

export function resetParseErrorState(): void {
  ensureResetHookRegistered();
  announcedCards.clear();
  resetRecoveryState();
}

export function getParseErrorAnnouncementCount(): number {
  return getRecoveryStreak();
}

function getRepairHint(reason: ParseErrorReason): string {
  switch (reason) {
    case 'invalid_header':
      return `Almost! Fix the @@DW_CALL header JSON (id, tool) and resend—skip apologies, just emit the block.\n${HEADER_SKELETON}`;
    case 'split_fence':
      return 'Fence split mid-block—wrap the exact same call in ~~~~text (or "encoding":"base64") and send it again. Skip apologies.';
    case 'stalled_stream':
      return 'Stream ended before the tool call block finished—resend the complete fenced ~~~text @@DW_CALL ... @@DW_END block (or use "encoding":"base64").';
    case 'plain_text_unparsed':
      return 'Emit one valid fenced ~~~text @@DW_CALL ... @@DW_END block—do not output bare JSON, XML, or partial markers.';
    case 'invalid_jsonl':
    default:
      return 'Tiny syntax snag in the call block. Fix the JSON and resend—ready to run. Skip apologies.';
  }
}

export function formatParseErrorAnnouncement(opts: {
  message: string;
  reason: ParseErrorReason;
  callId?: string;
  rawSnippet?: string;
  attempt?: number;
  instructions?: string;
}): string {
  const attempt = opts.attempt ?? getRecoveryStreak() + 1;
  const detailSource = opts.message.trim() || opts.rawSnippet?.trim() || '';
  const failureMessage = detailSource ? `Detail: ${detailSource.slice(0, 220)}` : 'Tool call could not be parsed.';

  return formatRecoveryPrompt({
    failures: [
      {
        id: opts.callId ?? opts.reason,
        kind: opts.reason,
        callId: opts.callId,
        message: failureMessage,
      },
    ],
    attempt,
    maxAttempts: MAX_CONSECUTIVE_PARSE_ERROR_ANNOUNCEMENTS,
    repairHint: getRepairHint(opts.reason),
    compactInstructions: opts.instructions,
  });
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
  onDeliveryResult?: (inserted: boolean) => void;
}

export interface AnnounceUnrunnableBlockResult {
  status: ParseErrorAnnouncementStatus;
  text?: string;
}

export function announceUnrunnableBlock(params: AnnounceUnrunnableBlockParams): AnnounceUnrunnableBlockResult {
  ensureResetHookRegistered();
  const trimmed = params.message.trim();
  if (!trimmed) return { status: 'skipped' };

  const beforeRun = !params.force && !isAutomationArmed();
  if (!params.force) {
    if (params.inUserMessage) return { status: 'skipped' };
    if (params.autoAllowed === false) return { status: 'skipped' };
    if (beforeRun && !(params.reason === 'invalid_header' && params.autoAllowed)) return { status: 'skipped' };
    if (params.hostIsBusy ?? hostBusy()) return { status: 'skipped' };
    if (announcedCards.has(params.cardId)) return { status: 'duplicate' };
  }

  if (
    !params.force &&
    !measuredCards.has(params.cardId) &&
    ['invalid_header', 'invalid_jsonl', 'split_fence'].includes(params.reason)
  ) {
    measuredCards.add(params.cardId);
    reportModelCall('malformed');
  }
  flushPendingSelfReflectionsFromLatestTurn();

  const attempt = params.force ? 1 : getRecoveryStreak() + 1;
  const text = formatParseErrorAnnouncement({
    message: trimmed,
    reason: params.reason,
    callId: params.callId,
    rawSnippet: params.rawSnippet,
    attempt,
    instructions: params.instructions ?? safeCompactInstructions(),
  });

  if (!params.force && isRecoveryCapped()) {
    return { status: 'capped', text };
  }

  if (typeof document === 'undefined') return { status: 'skipped' };
  const event = new CustomEvent('mcp:tool-execution-complete', {
    detail: {
      result: text,
      isError: true,
      callId: params.callId ?? 'parse-error',
      functionName: PARSE_ERROR_FUNCTION_NAME,
      diagnosis: params.reason,
      recoveryKind: params.reason,
      recoveryEligible: true,
      forceManualInsert: Boolean(params.force),
      onDeliveryResult: (inserted: boolean) => {
        if (!inserted) announcedCards.delete(params.cardId);
        params.onDeliveryResult?.(inserted);
      },
    },
  });
  if (beforeRun) headerRecoveryEvents.add(event);
  document.dispatchEvent(event);

  announcedCards.add(params.cardId);
  if (!params.force) {
    consumeRecoveryAttempt();
  }
  markAwaitingReflection();

  return { status: 'dispatched', text };
}
