// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';

import { diagnoseDrift, DriftDetector } from '../../packages/core-parser/src/drift-detector';
import { getCallErrorCode } from '../../packages/core-protocol/src/call-error';
import type { TurnSession } from '../../packages/core-automation/src/automation-machine';
import { describeCallError } from '../../pages/content/src/render_prescript/src/renderer/functionHistory';
import {
  ATTACHMENT_PROMPTS,
  RESULT_TRAILER,
  withResultTrailer,
  codingNudge,
  markNudged,
  NUDGES,
  attachmentReceipt,
  turnNudge,
} from '../../pages/content/src/services/result-trailer';
import { ToolResultError } from '../../pages/content/src/types/mcp';

type NudgeMap = Record<string, string>;
type ExtendedCodingNudge = (
  tool: string,
  args?: Record<string, unknown>,
  failed?: boolean,
  errorCode?: string,
) => string | undefined;
type ExtendedTurnNudge = (turn: TurnSession | undefined, kind?: string, more?: boolean) => string | undefined;
type ToolResultErrorCtor = new (
  message: string,
  structuredContent?: unknown,
) => ToolResultError & { errorCode?: string; structuredContent?: Record<string, unknown> };

const nudgeMap = NUDGES as NudgeMap;
const codingNudgeWithCode = codingNudge as ExtendedCodingNudge;
const turnNudgeAny = turnNudge as ExtendedTurnNudge;
const ExtendedToolResultError = ToolResultError as unknown as ToolResultErrorCtor;

describe('coding guidance', () => {
  it.each([
    ['dreamwalk.edit', { path: 'src/main.ts' }, 'edit'],
    ['desktop.edit_file', { file_path: 'main.rs' }, 'edit'],
    ['dreamwalk.sh', { command: 'cargo test --workspace' }, 'verification'],
    ['desktop.start_process', { command: 'pnpm run build' }, 'verification'],
    ['ci.run_tests', {}, 'verification'],
  ] as const)('uses the outcome for %s', (tool, args, kind) => {
    expect(codingNudge(tool, args)).toBe(kind);
    expect(codingNudge(tool, args, true)).toBe('failure');
  });

  it('leaves unrelated tools and ambiguous commands generic, even on error', () => {
    for (const failed of [true, false]) {
      for (const tool of ['browser_read_tab', 'search', 'read', 'echo']) {
        expect(codingNudge(tool, { command: 'cargo test', path: 'a.ts' }, failed)).toBeUndefined();
      }
      expect(codingNudge('sh', { command: 'echo "pytest failed"' }, failed)).toBeUndefined();
      expect(codingNudge('edit', { path: 'notes.md' }, failed)).toBeUndefined();
    }
  });

  it('preserves format corrections, filenames and raw output across delivery modes', () => {
    for (const nudge of Object.values(NUDGES)) {
      const receipt = attachmentReceipt('result.txt', false, 'Format fix', true, nudge);
      expect(receipt).toMatch(/search/i);
      expect(receipt.endsWith('result.txt\nFormat fix\n' + nudge)).toBe(true);
      expect(withResultTrailer('original', 'Format fix', nudge)).toBe('original\nFormat fix\n' + nudge);
    }
  });
});

describe('diagnoseDrift', () => {
  it('steers legacy <mcp_call> output to jsonl (not read by prescript)', () => {
    expect(diagnoseDrift('<mcp_call id="1" tool="read"><args>{"path":"x"}</args></mcp_call>')).toContain(
      'not read here',
    );
    expect(diagnoseDrift('<mcp_call tool="read"><args>{}</args></mcp_call>')).toContain('jsonl');
  });

  it('classifies truncated jsonl (missing function_call_end)', () => {
    expect(diagnoseDrift('{"type":"function_call_start","name":"read","call_id":1}')).toContain('truncated');
  });

  it('returns null for clean complete jsonl and antml calls', () => {
    const jsonl =
      '{"type":"function_call_start","name":"read","call_id":1}\n' +
      '{"type":"parameter","key":"path","value":"x"}\n' +
      '{"type":"function_call_end","call_id":1}';
    expect(diagnoseDrift(jsonl)).toBeNull();
    expect(
      diagnoseDrift(
        '<function_calls><invoke name="read" call_id="1"><parameter name="path">x</parameter></invoke></function_calls>',
      ),
    ).toBeNull();
  });

  it('classifies truncated antml (missing </invoke>)', () => {
    expect(diagnoseDrift('<function_calls><invoke name="read" call_id="1"><parameter name="path">x')).toContain(
      'truncated',
    );
  });

  it('classifies invoke missing name', () => {
    expect(diagnoseDrift('<invoke call_id="1"></invoke>')).toContain('missing its name');
  });
});

describe('DriftDetector suffix semantics', () => {
  it('appends the diagnosis after the result, once', () => {
    const detector = new DriftDetector();
    detector.observeFinal('<mcp_call id="1" tool="read"><args>{}</args></mcp_call>');
    const reminded = detector.nextResult('result body');
    expect(reminded.startsWith('result body\nFormat fix:')).toBe(true);
    expect(detector.nextResult('result body')).toBe('result body');
  });
});

it('offers five distinct search instructions for attached results', () => {
  expect(ATTACHMENT_PROMPTS).toHaveLength(5);
  expect(new Set(ATTACHMENT_PROMPTS).size).toBe(5);
  for (const prompt of ATTACHMENT_PROMPTS) expect(prompt).toMatch(/search/i);
});

describe('withResultTrailer', () => {
  it('orders confirmation, diagnosis, trailer', () => {
    expect(withResultTrailer('result body', 'Format fix: fenced')).toBe(
      `result body\nFormat fix: fenced\n${RESULT_TRAILER}`,
    );
  });

  it('omits the diagnosis line when absent', () => {
    expect(withResultTrailer('ok')).toBe(`ok\n${RESULT_TRAILER}`);
    expect(withResultTrailer('ok', '  ')).toBe(`ok\n${RESULT_TRAILER}`);
  });

  it('preserves inline results with only a short next-step reminder', () => {
    const result = '<function_result call_id="7">\nhello\n</function_result>';
    expect(withResultTrailer(result)).toBe(`${result}\nDone—answer directly or emit your next @@DW_CALL.`);
  });

  it('uses an encouraging empty-output trailer when confirmation is blank', () => {
    expect(withResultTrailer('')).toBe('Ran cleanly (no output). Confirm or move to the next step.');
  });
});

describe('Phase 5 structured contextual nudges', () => {
  const EXPECTED = {
    staleSnapshot: 'Read the affected region again and rebuild the patch.',
    invalidRange: 'Use line numbers from the latest read.',
    overlap: 'Combine or separate conflicting ranges.',
  } as const;

  it('defines Hashline recovery entries in NUDGES', () => {
    expect(nudgeMap.staleSnapshot).toBe(EXPECTED.staleSnapshot);
    expect(nudgeMap.invalidRange).toBe(EXPECTED.invalidRange);
    expect(nudgeMap.overlap).toBe(EXPECTED.overlap);
  });

  it('maps structured Hashline error codes on edit and edit_file (including .md files)', () => {
    const cases = [
      ['EDIT_STALE_SNAPSHOT', 'staleSnapshot'],
      ['EDIT_UNKNOWN_SNAPSHOT', 'staleSnapshot'],
      ['EDIT_FILE_CHANGED', 'staleSnapshot'],
      ['EDIT_INVALID_RANGE', 'invalidRange'],
      ['EDIT_UNSEEN_RANGE', 'invalidRange'],
      ['EDIT_OVERLAP', 'overlap'],
    ] as const;

    for (const [code, expected] of cases) {
      for (const tool of ['dreamwalk.edit', 'desktop.edit_file']) {
        expect(codingNudgeWithCode(tool, { path: 'src/app.ts' }, true, code), `${tool}/${code}`).toBe(expected);
        expect(codingNudgeWithCode(tool, { file_path: 'README.md' }, true, code), `${tool}/md/${code}`).toBe(expected);
      }
      // Unrelated tools stay undefined even if given a Hashline error code.
      for (const unrelated of ['dreamwalk.read', 'search', 'echo', 'browser_read_tab']) {
        expect(codingNudgeWithCode(unrelated, { path: 'src/app.ts' }, true, code), unrelated).toBeUndefined();
      }
      // Success on code edit returns 'edit' regardless of errorCode argument.
      expect(codingNudgeWithCode('dreamwalk.edit', { path: 'src/app.ts' }, false, code)).toBe('edit');
    }

    // Fallback codes stay generic 'failure' on code files and undefined on .md files.
    for (const fallbackCode of ['EDIT_INVALID_PATCH', 'EDIT_WRITE_FAILED', 'OTHER_CODE', undefined]) {
      expect(codingNudgeWithCode('dreamwalk.edit', { path: 'src/app.ts' }, true, fallbackCode)).toBe('failure');
      expect(codingNudgeWithCode('dreamwalk.edit', { path: 'notes.md' }, true, fallbackCode)).toBeUndefined();
    }
  });

  it('prioritizes Hashline recovery > failure > edit/verification and enforces one nudge per turn', () => {
    const makeTurn = () => ({}) as TurnSession;

    // failure then staleSnapshot -> staleSnapshot
    const t1 = makeTurn();
    expect(turnNudgeAny(t1, 'failure', true)).toBeUndefined();
    expect(turnNudgeAny(t1, 'staleSnapshot', false)).toBe(EXPECTED.staleSnapshot);

    // staleSnapshot then failure -> staleSnapshot
    const t2 = makeTurn();
    expect(turnNudgeAny(t2, 'staleSnapshot', true)).toBeUndefined();
    expect(turnNudgeAny(t2, 'failure', false)).toBe(EXPECTED.staleSnapshot);

    // edit then invalidRange -> invalidRange
    const t3 = makeTurn();
    expect(turnNudgeAny(t3, 'edit', true)).toBeUndefined();
    expect(turnNudgeAny(t3, 'invalidRange', false)).toBe(EXPECTED.invalidRange);

    // overlap then verification -> overlap
    const t4 = makeTurn();
    expect(turnNudgeAny(t4, 'overlap', true)).toBeUndefined();
    expect(turnNudgeAny(t4, 'verification', false)).toBe(EXPECTED.overlap);

    // markNudged prevents any later nudge in the same turn.
    markNudged(t4);
    expect(turnNudgeAny(t4, 'staleSnapshot', false)).toBeUndefined();
  });

  it('ToolResultError preserves errorCode and structuredContent without setting .code', () => {
    const payload = {
      code: 'EDIT_STALE_SNAPSHOT',
      expectedSnapshot: 'A7F29C81D402',
      currentSnapshot: 'B8E3AD92E513',
    };
    const err = new ExtendedToolResultError('File changed.', payload);
    expect(err).toBeInstanceOf(ToolResultError);
    expect(err.message).toBe('File changed.');
    expect(err.errorCode).toBe('EDIT_STALE_SNAPSHOT');
    expect(err.structuredContent).toEqual(payload);
    expect('code' in err).toBe(false);
    expect(getCallErrorCode(err)).toBeUndefined();
    expect(describeCallError(err)).toMatchObject({ code: 'tool_result_error' });

    const nonString = new ExtendedToolResultError('numeric code', { code: 42 });
    expect(nonString.errorCode).toBeUndefined();

    const plain = new ExtendedToolResultError('plain error');
    expect(plain.errorCode).toBeUndefined();
    expect(plain.structuredContent).toBeUndefined();
  });
});
