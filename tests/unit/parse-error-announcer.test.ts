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
import { useToolStore } from '../../pages/content/src/stores/tool.store';
import { useUIStore } from '../../pages/content/src/stores/ui.store';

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

  it('dispatches mcp:tool-execution-complete with golden skeleton on Invalid @@DW_CALL header fields', () => {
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
    expect(detail.result).toContain('Almost! Fix the @@DW_CALL header JSON');
    expect(detail.result).toContain('Use: @@DW_CALL <TOKEN> {"id":1,"tool":"dreamwalk.sh","timeout_ms":30000}');
    expect(detail.result).toMatch(/skip apologies/i);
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
    expect(received[0].detail.result).toContain('~~~~text');
    expect(received[0].detail.result).toContain('base64');
    expect(received[0].detail.result).toMatch(/skip apologies/i);
  });

  it('escalates copy from Attempt 1 to Attempt 2 and caps at 2 consecutive announcements', () => {
    expect(MAX_CONSECUTIVE_PARSE_ERROR_ANNOUNCEMENTS).toBe(2);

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
      message: 'Error 3',
      reason: 'invalid_jsonl',
      hostIsBusy: false,
    });

    expect(r1.status).toBe('dispatched');
    expect(r1.text).toContain('Tiny syntax snag in the call block.');
    expect(r1.text).not.toContain('Last auto-retry');

    expect(r2.status).toBe('dispatched');
    expect(r2.text).toContain('Last auto-retry');
    expect(r2.text).toContain('No prose.');
    expect(r2.text).toContain('Use: @@DW_CALL <TOKEN> {"id":1,"tool":"dreamwalk.sh","timeout_ms":30000}');

    expect(r3.status).toBe('capped');
    expect(received).toHaveLength(2);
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
    expect(
      announceUnrunnableBlock({ cardId: 'card-s-3', message: 'E3', reason: 'invalid_jsonl', hostIsBusy: false }).status,
    ).toBe('capped');

    resetParseErrorStreak();

    const afterReset = announceUnrunnableBlock({
      cardId: 'card-s-4',
      message: 'E4',
      reason: 'invalid_header',
      hostIsBusy: false,
    });
    expect(afterReset.status).toBe('dispatched');
    expect(afterReset.text).toContain('Almost! Fix the @@DW_CALL header JSON');
    expect(received).toHaveLength(3);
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
    const prevTools = useToolStore.getState();
    const prevUI = useUIStore.getState();
    try {
      useUIStore.setState({
        preferences: { ...prevUI.preferences, customInstructionsEnabled: true, customInstructions: 'SECRET_CUSTOM' },
      });
      useToolStore.setState({
        availableTools: [
          { name: 'dreamwalk.sh', description: 'Run shell', schema: '{}', inputSchema: { type: 'object' } },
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
        expect(res.text).toContain('HOW TO CALL THE TOOL');
        expect(res.text).toContain('@@DW_CALL');
        expect(res.text).not.toContain('SECRET_CUSTOM');
      }
    } finally {
      useToolStore.setState({ availableTools: prevTools.availableTools, isToolEnabled: prevTools.isToolEnabled });
      useUIStore.setState({ preferences: prevUI.preferences });
    }

    const blank = formatParseErrorAnnouncement({
      message: 'Bad JSON',
      reason: 'invalid_jsonl',
      attempt: 1,
      instructions: '   ',
    });
    expect(blank.endsWith('Detail: Bad JSON')).toBe(true);
  });
});
