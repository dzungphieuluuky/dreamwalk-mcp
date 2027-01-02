// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { armAutomationSession, disarmAutomationSession } from '../../pages/content/src/services/automation-batch';
import {
  announceUnrunnableBlock,
  formatParseErrorAnnouncement,
  MAX_CONSECUTIVE_PARSE_ERROR_ANNOUNCEMENTS,
  PARSE_ERROR_FUNCTION_NAME,
  resetParseErrorState,
  resetParseErrorStreak,
} from '../../pages/content/src/services/parse-error-announcer';
import { useAppState } from '../../pages/content/src/stores/appState';

describe('parse-error-announcer', () => {
  let received: CustomEvent[];
  let listener: (ev: Event) => void;

  beforeEach(() => {
    resetParseErrorState();
    armAutomationSession();
    received = [];
    listener = (ev: Event) => received.push(ev as CustomEvent);
    document.addEventListener('mcp:tool-execution-complete', listener);
  });

  afterEach(() => {
    document.removeEventListener('mcp:tool-execution-complete', listener);
    disarmAutomationSession();
    resetParseErrorState();
    vi.restoreAllMocks();
  });

  it('reports malformed model blocks once without sending raw text', () => {
    const sendMessage = vi.fn();
    vi.stubGlobal('chrome', { runtime: { sendMessage } });
    try {
      const block = { cardId: 'bad', reason: 'invalid_header' as const, message: 'secret', hostIsBusy: false };
      announceUnrunnableBlock(block);
      announceUnrunnableBlock(block);
      received[0].detail.onDeliveryResult(false);
      announceUnrunnableBlock(block);
      expect(sendMessage).toHaveBeenCalledExactlyOnceWith({
        type: 'mcp:metrics',
        event: { kind: 'model_call', outcome: 'malformed' },
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('dispatches mcp:tool-execution-complete with formatRecoveryPrompt header, hint, and golden skeleton on invalid_header', () => {
    const res = announceUnrunnableBlock({
      cardId: 'card-header-1',
      message: 'Not runnable. Invalid @@DW_CALL header fields. Resend the corrected block.',
      reason: 'invalid_header',
      callId: '42',
      hostIsBusy: false,
    });

    expect(res.status).toBe('dispatched');
    expect(received).toHaveLength(1);
    const detail = received[0].detail;
    expect(detail.isError).toBe(true);
    expect(detail.functionName).toBe(PARSE_ERROR_FUNCTION_NAME);
    expect(detail.callId).toBe('42');
    expect(detail.diagnosis).toBe('invalid_header');
    expect(detail.result).toContain('[TOOL CALL FAILURE — AUTO RECOVERY 1/3]');
    expect(detail.result).toContain('Almost! Fix the @@DW_CALL header JSON');
    expect(detail.result).toContain('Use: @@DW_CALL <TOKEN> {"id":1,"tool":"dreamwalk.sh","timeout_ms":30000}');
    expect(detail.result).toContain('[SELF-REFLECTION]: the tool call must');
    expect(detail.result).toMatch(/regenerat|emit.*corrected/i);
    expect(detail.result).toContain('Detail: Not runnable. Invalid @@DW_CALL header fields.');
  });

  it('dispatches on split_fence with fence/base64 recovery hint', () => {
    const res = announceUnrunnableBlock({
      cardId: 'card-split-1',
      message: 'Not runnable: block split at line 4 before closing delimiter.',
      reason: 'split_fence',
      hostIsBusy: false,
    });

    expect(res.status).toBe('dispatched');
    expect(received).toHaveLength(1);
    expect(received[0].detail.diagnosis).toBe('split_fence');
    expect(received[0].detail.result).toContain('[TOOL CALL FAILURE — AUTO RECOVERY 1/3]');
    expect(received[0].detail.result).toContain('~~~~text');
    expect(received[0].detail.result).toContain('base64');
    expect(received[0].detail.result).toContain('[SELF-REFLECTION]: the tool call must');
  });

  it('escalates attempt counter 1/3 -> 2/3 -> 3/3 and caps at 3 consecutive announcements', () => {
    expect(MAX_CONSECUTIVE_PARSE_ERROR_ANNOUNCEMENTS).toBe(3);

    const r1 = announceUnrunnableBlock({
      cardId: 'card-cap-1',
      message: 'Malformed JSONL',
      reason: 'invalid_jsonl',
      hostIsBusy: false,
    });
    const r2 = announceUnrunnableBlock({
      cardId: 'card-cap-2',
      message: 'Still malformed header',
      reason: 'invalid_header',
      hostIsBusy: false,
    });
    const r3 = announceUnrunnableBlock({
      cardId: 'card-cap-3',
      message: 'Still malformed JSONL',
      reason: 'invalid_jsonl',
      hostIsBusy: false,
    });
    const r4 = announceUnrunnableBlock({
      cardId: 'card-cap-4',
      message: 'Error 4',
      reason: 'invalid_jsonl',
      hostIsBusy: false,
    });

    expect(r1.status).toBe('dispatched');
    expect(r1.text).toContain('[TOOL CALL FAILURE — AUTO RECOVERY 1/3]');
    expect(r1.text).toContain('Tiny syntax snag');

    expect(r2.status).toBe('dispatched');
    expect(r2.text).toContain('[TOOL CALL FAILURE — AUTO RECOVERY 2/3]');
    expect(r2.text).toContain('Almost! Fix the @@DW_CALL header JSON');
    expect(r2.text).toContain('Use: @@DW_CALL <TOKEN> {"id":1,"tool":"dreamwalk.sh","timeout_ms":30000}');

    expect(r3.status).toBe('dispatched');
    expect(r3.text).toContain('[TOOL CALL FAILURE — AUTO RECOVERY 3/3]');
    expect(r3.text).toContain('Tiny syntax snag');

    expect(r4.status).toBe('capped');
    expect(received).toHaveLength(3);
  });

  it('deduplicates repeated announcements for the same cardId', () => {
    const first = announceUnrunnableBlock({
      cardId: 'card-dup-1',
      message: 'Not runnable. Malformed JSONL.',
      reason: 'invalid_jsonl',
      hostIsBusy: false,
    });
    const second = announceUnrunnableBlock({
      cardId: 'card-dup-1',
      message: 'Not runnable. Malformed JSONL.',
      reason: 'invalid_jsonl',
      hostIsBusy: false,
    });

    expect(first.status).toBe('dispatched');
    expect(second.status).toBe('duplicate');
    expect(received).toHaveLength(1);
  });

  it('re-enables auto-announcements after resetParseErrorStreak()', () => {
    announceUnrunnableBlock({ cardId: 'card-s-1', message: 'E1', reason: 'invalid_jsonl', hostIsBusy: false });
    announceUnrunnableBlock({ cardId: 'card-s-2', message: 'E2', reason: 'invalid_jsonl', hostIsBusy: false });
    announceUnrunnableBlock({ cardId: 'card-s-3', message: 'E3', reason: 'invalid_jsonl', hostIsBusy: false });
    expect(
      announceUnrunnableBlock({ cardId: 'card-s-4', message: 'E4', reason: 'invalid_jsonl', hostIsBusy: false }).status,
    ).toBe('capped');

    resetParseErrorStreak();

    const afterReset = announceUnrunnableBlock({
      cardId: 'card-s-5',
      message: 'E5',
      reason: 'invalid_header',
      hostIsBusy: false,
    });
    expect(afterReset.status).toBe('dispatched');
    expect(afterReset.text).toContain('[TOOL CALL FAILURE — AUTO RECOVERY 1/3]');
    expect(afterReset.text).toContain('Almost! Fix the @@DW_CALL header JSON');
    expect(received).toHaveLength(4);
  });

  it('skips when host is busy, inside a user message, disarmed, or autoAllowed is false', () => {
    expect(
      announceUnrunnableBlock({
        cardId: 'card-busy',
        message: 'Error',
        reason: 'invalid_jsonl',
        hostIsBusy: true,
      }).status,
    ).toBe('skipped');

    expect(
      announceUnrunnableBlock({
        cardId: 'card-user',
        message: 'Error',
        reason: 'invalid_jsonl',
        inUserMessage: true,
        hostIsBusy: false,
      }).status,
    ).toBe('skipped');

    expect(
      announceUnrunnableBlock({
        cardId: 'card-no-auto',
        message: 'Error',
        reason: 'invalid_jsonl',
        autoAllowed: false,
        hostIsBusy: false,
      }).status,
    ).toBe('skipped');

    disarmAutomationSession();
    expect(
      announceUnrunnableBlock({
        cardId: 'card-disarmed',
        message: 'Error',
        reason: 'invalid_jsonl',
        hostIsBusy: false,
      }).status,
    ).toBe('skipped');

    expect(received).toHaveLength(0);
  });

  it('allows manual forced dispatch even when disarmed without double-wrapping', () => {
    disarmAutomationSession();
    const res = announceUnrunnableBlock({
      cardId: 'card-force',
      message: 'Manual send',
      reason: 'invalid_header',
      force: true,
    });
    expect(res.status).toBe('dispatched');
    expect(received).toHaveLength(1);
    expect(received[0].detail.forceManualInsert).toBe(true);
    expect(received[0].detail.skipAutoInsertCheck).toBeUndefined();
    expect(received[0].detail.result).toBe(
      formatParseErrorAnnouncement({ message: 'Manual send', reason: 'invalid_header', attempt: 1 }),
    );
  });

  it('appends compact MCP format instructions on every parse-error announcement without custom instructions', () => {
    const prevTools = useAppState.getState();
    const prevUI = useAppState.getState();
    try {
      useAppState.setState({
        preferences: { ...prevUI.preferences, customInstructionsEnabled: true, customInstructions: 'SECRET_CUSTOM' },
      });
      useAppState.setState({
        availableTools: [
          { name: 'dreamwalk.sh', description: 'Run shell', schema: '{}', input_schema: { type: 'object' } },
        ],
        isToolEnabled: () => true,
      });

      const r1 = announceUnrunnableBlock({
        cardId: 'card-inst-1',
        message: 'Bad JSON',
        reason: 'invalid_jsonl',
        hostIsBusy: false,
      });
      const r2 = announceUnrunnableBlock({
        cardId: 'card-inst-2',
        message: 'Bad header',
        reason: 'invalid_header',
        hostIsBusy: false,
      });
      expect(r1.status).toBe('dispatched');
      expect(r2.status).toBe('dispatched');
      for (const res of [r1, r2]) {
        expect(res.text).toContain('# How to call the tools');
        expect(res.text).toContain('@@DW_CALL');
        expect(res.text).toContain('[SELF-REFLECTION]: the tool call must');
        expect(res.text).not.toContain('SECRET_CUSTOM');
      }
    } finally {
      useAppState.setState({ availableTools: prevTools.availableTools, isToolEnabled: prevTools.isToolEnabled });
      useAppState.setState({ preferences: prevUI.preferences });
    }

    const blank = formatParseErrorAnnouncement({
      message: 'Bad JSON',
      reason: 'invalid_jsonl',
      attempt: 1,
      instructions: '   ',
    });
    expect(blank).toContain('Detail: Bad JSON');
    expect(blank).not.toContain('# How to call the tools');
  });
});
