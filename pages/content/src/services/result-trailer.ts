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

export const RESULT_TRAILER = 'Done—answer directly or emit your next @@DW_CALL.';
export const EMPTY_OUTPUT_TRAILER = 'Ran cleanly (no output). Confirm or move to the next step.';

export const ATTACHMENT_PROMPTS = [
  'Search the attached files for details relevant to my original request. Answer or make the next necessary tool call.',
  'Search the attached files for evidence that answers my question. Give the answer or call the next tool you need.',
  'Search the attached tool results for clues to my question. Use them to answer or make the next required tool call.',
  'Search the attachments for what you need to answer my original question. Call another tool only if necessary.',
  'Search the attached results for facts that address my request. Answer directly or call another tool if needed.',
];

let previousPrompt: string | undefined;

function nextPrompt() {
  const choices = ATTACHMENT_PROMPTS.filter(prompt => prompt !== previousPrompt);
  previousPrompt = choices[Math.floor(Math.random() * choices.length)]!;
  return previousPrompt;
}

export function attachmentReceipt(
  fileName: string,
  isError = false,
  diagnosis?: string,
  includePrompt = true,
  nudge?: string,
) {
  const line = isError ? `Tool error in ${fileName}—adjust and retry, or explain the blocker.` : fileName;
  return [includePrompt && nextPrompt(), line, diagnosis?.trim(), nudge].filter(Boolean).join('\n');
}

export function withResultTrailer(confirmation: string, diagnosis?: string, nudge?: string): string {
  const diagnosed = diagnosis?.trim();
  const fallback = confirmation.trim() ? RESULT_TRAILER : EMPTY_OUTPUT_TRAILER;
  return [confirmation, diagnosed || null, nudge || fallback].filter(Boolean).join('\n');
}
