// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getAutoSubmitDelayMs,
  hasNoResponseError,
  isToolResultMessage,
  MAX_AI_MODE_NO_RESPONSE_RETRIES,
} from '../../pages/content/src/services/google-ai-mode-recovery';
import { useUIStore } from '../../pages/content/src/stores/ui.store';

function makeTurn(text: string): HTMLDivElement {
  const el = document.createElement('div');
  el.textContent = text;
  return el;
}

describe('google-ai-mode-recovery', () => {
  const initialState = useUIStore.getState();

  beforeEach(() => {
    vi.useFakeTimers();
    useUIStore.setState({
      mcpEnabled: true,
      preferences: { ...initialState.preferences, autoSubmit: true, autoSubmitDelay: 2 },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    useUIStore.setState({
      mcpEnabled: initialState.mcpEnabled,
      preferences: initialState.preferences,
    });
    vi.restoreAllMocks();
  });

  it('hasNoResponseError matches ASCII and smart apostrophes case-insensitively', () => {
    expect(
      hasNoResponseError(
        makeTurn("It looks like there's no response available for this search. Try asking something else."),
      ),
    ).toBe(true);
    expect(
      hasNoResponseError(
        makeTurn('IT LOOKS LIKE THERE’S NO RESPONSE AVAILABLE FOR THIS SEARCH. TRY ASKING SOMETHING ELSE.'),
      ),
    ).toBe(true);
    expect(hasNoResponseError(makeTurn('Here is a normal answer from Google AI Mode.'))).toBe(false);
    expect(hasNoResponseError(null)).toBe(false);
    expect(hasNoResponseError(undefined)).toBe(false);
  });

  it('isToolResultMessage filters receipts, dw-result- names, notices, and blank prompts', () => {
    expect(isToolResultMessage('')).toBe(true);
    expect(isToolResultMessage('   ')).toBe(true);
    expect(isToolResultMessage('dw-result-042-batch.txt')).toBe(true);
    expect(isToolResultMessage('Search the attached files for details relevant to my original request.')).toBe(true);
    expect(isToolResultMessage('Done—answer directly or emit your next @@DW_CALL.')).toBe(true);
    expect(isToolResultMessage('Ran cleanly (no output). Confirm or move to the next step.')).toBe(true);
    expect(isToolResultMessage('Tool error in foo.txt—adjust and retry.')).toBe(true);
    expect(isToolResultMessage('[Dreamwalk MCP — Tool Call Error]')).toBe(true);
    expect(isToolResultMessage('Last auto-retry—emit ONLY one block.')).toBe(true);

    expect(isToolResultMessage('Explain how React Server Components work')).toBe(false);
    expect(isToolResultMessage('Fix the bug in src/parser.ts and run vitest')).toBe(false);
  });

  it('getAutoSubmitDelayMs converts seconds to milliseconds and clamps negative values to 0', () => {
    useUIStore.setState({ preferences: { ...initialState.preferences, autoSubmitDelay: 3 } });
    expect(getAutoSubmitDelayMs()).toBe(3000);

    useUIStore.setState({ preferences: { ...initialState.preferences, autoSubmitDelay: 0 } });
    expect(getAutoSubmitDelayMs()).toBe(0);

    useUIStore.setState({ preferences: { ...initialState.preferences, autoSubmitDelay: -5 } });
    expect(getAutoSubmitDelayMs()).toBe(0);
  });

  it('waits autoSubmitDelay * 1000 ms, cancels on user typing, and caps retries at 2', async () => {
    const input = document.createElement('textarea');
    document.body.appendChild(input);

    const resendPrompt = vi.fn().mockResolvedValue(true);
    const handled = new WeakSet<Element>();
    let timer: number | undefined;
    let retryCount = 0;
    const lastUserPrompt = 'Summarize the architecture doc';

    const scheduleOnTurn = (turn: Element) => {
      if (!hasNoResponseError(turn) || handled.has(turn) || retryCount >= MAX_AI_MODE_NO_RESPONSE_RETRIES) return;
      handled.add(turn);
      const delayMs = getAutoSubmitDelayMs();
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = undefined;
        if (input.value.trim()) return;
        const { mcpEnabled, preferences } = useUIStore.getState();
        if (!mcpEnabled || !preferences.autoSubmit) return;
        retryCount += 1;
        void resendPrompt(lastUserPrompt);
      }, delayMs);
    };

    // 1. Waits exact delay before resending.
    const turn1 = makeTurn("It looks like there's no response available for this search. Try asking something else.");
    scheduleOnTurn(turn1);
    vi.advanceTimersByTime(1999);
    expect(resendPrompt).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(resendPrompt).toHaveBeenCalledTimes(1);
    expect(resendPrompt).toHaveBeenCalledWith(lastUserPrompt);

    // 2. Duplicate scan of same turn does not re-schedule.
    scheduleOnTurn(turn1);
    vi.advanceTimersByTime(2000);
    expect(resendPrompt).toHaveBeenCalledTimes(1);

    // 3. Typing before the timer fires cancels the resend.
    const turnCancel = makeTurn(
      "It looks like there's no response available for this search. Try asking something else.",
    );
    scheduleOnTurn(turnCancel);
    input.value = 'User started typing';
    vi.advanceTimersByTime(2000);
    expect(resendPrompt).toHaveBeenCalledTimes(1);
    input.value = '';

    // 4. Second retry succeeds, third is capped at MAX_AI_MODE_NO_RESPONSE_RETRIES (2).
    const turn2 = makeTurn("It looks like there's no response available for this search. Try asking something else.");
    scheduleOnTurn(turn2);
    vi.advanceTimersByTime(2000);
    expect(resendPrompt).toHaveBeenCalledTimes(2);

    const turn3 = makeTurn("It looks like there's no response available for this search. Try asking something else.");
    scheduleOnTurn(turn3);
    vi.advanceTimersByTime(2000);
    expect(resendPrompt).toHaveBeenCalledTimes(2);

    input.remove();
  });
});
