import { toolCapability } from '../../../../packages/core-protocol/src/tool-identity';
import { shellSubject, sourceName } from './result-filename';
import type { TurnSession } from '../../../../packages/core-automation/src/automation-machine';

export const NUDGES = {
  failure: 'Command hit an error—adjust and retry, or explain the blocker. Skip apologies.',
  edit: 'Verify the changed behavior against the original request and check for regressions before concluding.',
  verification:
    'What does this check prove about the requested behavior? Verify any important gaps. Finish if the evidence is sufficient.',
  staleSnapshot: 'Read the affected region again and rebuild the patch.',
  invalidRange: 'Use line numbers from the latest read.',
  overlap: 'Combine or separate conflicting ranges.',
  editLoop: '3 consecutive edits failed on this file. Read the affected lines fresh before attempting another edit.',
} as const;
export type Nudge = keyof typeof NUDGES;

const HASHLINE_ERROR_NUDGES: Record<string, Nudge> = {
  EDIT_STALE_SNAPSHOT: 'staleSnapshot',
  EDIT_UNKNOWN_SNAPSHOT: 'staleSnapshot',
  EDIT_FILE_CHANGED: 'staleSnapshot',
  EDIT_INVALID_RANGE: 'invalidRange',
  EDIT_UNSEEN_RANGE: 'invalidRange',
  EDIT_OVERLAP: 'overlap',
};

const NUDGE_PRIORITY: Record<Nudge, number> = {
  editLoop: 4,
  staleSnapshot: 3,
  invalidRange: 3,
  overlap: 3,
  failure: 2,
  edit: 1,
  verification: 1,
};

export function codingNudge(
  tool: string,
  args: Record<string, unknown> = {},
  failed = false,
  errorCode?: string,
): Nudge | undefined {
  const capability = toolCapability(tool);
  if (capability === 'edit' || /(?:^|\.)edit_file$/.test(tool)) {
    if (failed && errorCode && Object.hasOwn(HASHLINE_ERROR_NUDGES, errorCode)) {
      return HASHLINE_ERROR_NUDGES[errorCode];
    }
    const file = sourceName(args.path ?? args.file_path);
    if (file && !/\.md$/i.test(file)) return failed ? 'failure' : 'edit';
  }
  const shell =
    capability === 'sh' || capability === 'start_process' || /(?:^|\.)(bash|shell|execute_command)$/.test(tool);
  const command = shell && typeof args.command === 'string' ? shellSubject(args.command) : '';
  if (
    /(?:^|\.)run_tests$/.test(tool) ||
    /^(?:pytest|vitest|(?:npm|pnpm|yarn|cargo) (?:test|build|lint|typecheck|check|clippy))\b/.test(command)
  ) {
    return failed ? 'failure' : 'verification';
  }
  return undefined;
}

// A turn can deliver several files, inline results, or a mix of both.
const byTurn = new WeakMap<TurnSession, Nudge | 'sent'>();

export function turnNudge(turn: TurnSession | undefined, kind?: Nudge, more = false): string | undefined {
  const previous = turn && byTurn.get(turn);
  if (previous === 'sent') return;
  const best =
    previous && kind ? (NUDGE_PRIORITY[kind] > NUDGE_PRIORITY[previous] ? kind : previous) : (kind ?? previous);
  if (!best || !Object.hasOwn(NUDGES, best)) return;
  if (turn) byTurn.set(turn, best);
  return more ? undefined : NUDGES[best];
}

export function markNudged(turn: TurnSession | undefined) {
  if (turn) byTurn.set(turn, 'sent');
}

export const RESULT_TRAILERS = [
  'Done—answer directly or emit your next @@DW_CALL.',
  'Result ready—synthesize and reply, or fire the next @@DW_CALL.',
  'Step complete—verify and answer, or push forward with @@DW_CALL.',
  'Output captured—conclude clearly or run your next @@DW_CALL.',
  'Got it—respond now or issue another @@DW_CALL.',
  'Finished—act on this and wrap up, or chain the next @@DW_CALL.',
] as const;

export const EMPTY_OUTPUT_TRAILERS = [
  'Clean run, zero output. Confirm and continue.',
  'Passed silently. Verify status or take the next step.',
  'Succeeded with no output. Move forward.',
  'Clean exit—no output. Proceed or conclude.',
] as const;

export const ATTACHMENT_PROMPTS = [
  'Inspect the attached results. Answer now or call the next tool.',
  'Check the attachments and act: answer or invoke the next tool.',
  'Scan the attached output, extract key facts, and move forward.',
  'Verify findings in the attachment. Reply directly or continue.',
  'Pull what matters from the attached files and respond decisively.',
  'Read the attached evidence and drive the next step.',
  'Dig into the attached results. Conclude or fire your next call.',
  'Audit the attached output and answer or iterate.',
  'Grab the facts from the attachment and finish or follow up.',
  'Mine the attached files for answers, then act.',
  'Review the attached output. Deliver the answer or keep digging.',
  'Analyze the attachments. Answer clearly or issue the next call.',
] as const;

const previousByPool = new Map<string, string>();

// Avoid immediate consecutive repeats so repeated turns don't feel stuck on one phrasing.
function pickNonRepeating(pool: readonly string[], key: string): string {
  const prev = previousByPool.get(key);
  const choices = pool.length > 1 ? pool.filter(item => item !== prev) : pool;
  const picked = choices[Math.floor(Math.random() * choices.length)]!;
  previousByPool.set(key, picked);
  return picked;
}

export function attachmentReceipt(
  fileName: string,
  isError = false,
  diagnosis?: string,
  includePrompt = true,
  nudge?: string,
) {
  const line = isError ? `Tool error in ${fileName}—adjust and retry, or explain the blocker.` : fileName;
  return [includePrompt && pickNonRepeating(ATTACHMENT_PROMPTS, 'attachment'), line, diagnosis?.trim(), nudge]
    .filter(Boolean)
    .join('\n');
}

export function withResultTrailer(confirmation: string, diagnosis?: string, nudge?: string): string {
  const diagnosed = diagnosis?.trim();
  const fallback = confirmation.trim()
    ? pickNonRepeating(RESULT_TRAILERS, 'result')
    : pickNonRepeating(EMPTY_OUTPUT_TRAILERS, 'empty');
  return [confirmation, diagnosed || null, nudge || fallback].filter(Boolean).join('\n');
}
