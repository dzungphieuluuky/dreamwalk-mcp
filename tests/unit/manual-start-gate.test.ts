// @vitest-environment jsdom
import { File as NodeFile } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  armAutomationSession,
  disarmAutomationSession,
  isAutomationArmed,
  syncAutomationArmingForUrl,
} from '../../pages/content/src/services/automation-batch';
import { formatLifecycleStatus } from '../../pages/content/src/render_prescript/src/renderer/cardTransparency';

describe('manual-start automation arming gate', () => {
  beforeEach(() => {
    disarmAutomationSession();
  });

  afterEach(() => {
    disarmAutomationSession();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('starts disarmed on fresh page load', () => {
    expect(isAutomationArmed('https://chatgpt.com/c/existing')).toBe(false);
  });

  it('arms only the current conversation and stays armed for the same key', () => {
    armAutomationSession('https://chatgpt.com/c/abc');
    expect(isAutomationArmed('https://chatgpt.com/c/abc')).toBe(true);
    expect(isAutomationArmed('https://chatgpt.com/c/abc?model=gpt-5')).toBe(true);
    expect(isAutomationArmed('https://chatgpt.com/c/abc#turn-2')).toBe(true);
  });

  it.each([
    ['https://chatgpt.com/', 'https://chatgpt.com/c/123'],
    ['https://chatgpt.com/new', 'https://chatgpt.com/c/456'],
    ['https://claude.ai/new', 'https://claude.ai/chat/xyz'],
    ['https://gemini.google.com/app', 'https://gemini.google.com/app/456'],
    ['https://aistudio.google.com/prompts/new_chat', 'https://aistudio.google.com/prompts/789'],
  ])('promotes ephemeral %s -> %s and keeps the session armed', (ephemeral, concrete) => {
    armAutomationSession(ephemeral);
    expect(isAutomationArmed(concrete)).toBe(true);
    // Once promoted, navigating to a different concrete conversation disarms.
    expect(isAutomationArmed(concrete + '-other')).toBe(false);
    // Navigating back stays disarmed.
    expect(isAutomationArmed(concrete)).toBe(false);
  });

  it('disarms when switching between concrete conversations and stays disarmed when returning', () => {
    armAutomationSession('https://chatgpt.com/c/chat-a');
    expect(syncAutomationArmingForUrl('https://chatgpt.com/c/chat-b')).toBe(false);
    expect(isAutomationArmed('https://chatgpt.com/c/chat-a')).toBe(false);
  });

  it('disarms when switching from a concrete conversation to /new', () => {
    armAutomationSession('https://chatgpt.com/c/chat-a');
    expect(isAutomationArmed('https://chatgpt.com/new')).toBe(false);
  });

  it('disarms on cross-origin navigation even from an ephemeral path', () => {
    armAutomationSession('https://chatgpt.com/');
    expect(isAutomationArmed('https://claude.ai/chat/123')).toBe(false);
  });

  describe('Google AI Mode conversation scope', () => {
    it.each(['https://www.google.com/webhp?sourceid=chrome', 'https://www.google.com/search?udm=50&aep=11'])(
      'promotes ephemeral %s -> concrete search conversation and keeps armed',
      ephemeral => {
        armAutomationSession(ephemeral);
        expect(isAutomationArmed('https://www.google.com/search?q=hello&udm=50&mstk=A')).toBe(true);
      },
    );

    it('stays armed across same-conversation query and hash changes', () => {
      armAutomationSession('https://www.google.com/search?q=hello&udm=50&mstk=A');
      expect(isAutomationArmed('https://www.google.com/search?q=hello&udm=50&mstk=B&csuir=1&ved=xyz#top')).toBe(true);
    });

    it('disarms on concrete switch, concrete -> ephemeral, and ephemeral -> non-search Google page', () => {
      armAutomationSession('https://www.google.com/search?q=hello&udm=50');
      expect(isAutomationArmed('https://www.google.com/search?q=other&udm=50')).toBe(false);

      armAutomationSession('https://www.google.com/search?q=hello&udm=50');
      expect(isAutomationArmed('https://www.google.com/search?udm=50')).toBe(false);

      armAutomationSession('https://www.google.com/search?udm=50');
      expect(isAutomationArmed('https://www.google.com/maps')).toBe(false);
    });
  });

  it('disarmAutomationSession resets armed state immediately', () => {
    armAutomationSession('https://chatgpt.com/c/chat-a');
    expect(isAutomationArmed('https://chatgpt.com/c/chat-a')).toBe(true);
    disarmAutomationSession();
    expect(isAutomationArmed('https://chatgpt.com/c/chat-a')).toBe(false);
  });

  it('formats awaiting_manual_start lifecycle pill distinctly while preserving Ready', () => {
    expect(
      formatLifecycleStatus(
        { stage: 'detected', outcome: 'skipped', reason: 'awaiting_manual_start' },
        { deliveryStage: 'completed', outcome: 'completed' },
      ),
    ).toEqual({
      tone: 'neutral',
      label: 'Paused · Click Run',
      detail: expect.stringContaining('click Run'),
    });
    expect(formatLifecycleStatus({ stage: 'detected', outcome: 'skipped', reason: 'auto_execute_skipped' })).toEqual({
      tone: 'neutral',
      label: 'Ready',
    });
  });

  it('blocks autoInsert and autoSubmit in AutomationService until armed, and disarms on cleanup', async () => {
    const { useAppState } = await import('../../pages/content/src/stores/appState');
    const { AutomationService } = await import('../../pages/content/src/services/automation.service');
    vi.stubGlobal('File', NodeFile);
    vi.useFakeTimers();

    const attachFile = vi.fn(async () => true);
    const insertText = vi.fn(async () => true);
    const submitForm = vi.fn(async () => true);

    vi.spyOn(useAppState, 'subscribe').mockReturnValue(() => {});
    vi.spyOn(useAppState, 'getState').mockReturnValue({
      preferences: {
        autoExecute: true,
        autoInsert: true,
        autoSubmit: true,
        autoExecuteDelay: 0,
        autoInsertDelay: 0,
        autoSubmitDelay: 0,
      },
      addNotification: vi.fn(),

      lastAdapterError: null,
      getActiveAdapter: () => ({
        status: 'active',
        plugin: { name: 'TestAdapter', attachFile, insertText, submitForm },
      }),
    } as any);

    const service = AutomationService.getInstance();
    service.cleanup();
    await service.initialize();

    try {
      // Disarmed: completion must not auto-attach, auto-insert, or auto-submit.
      await service.triggerTestAutomation({ callId: 'old-1', result: 'should not deliver' });
      await vi.advanceTimersByTimeAsync(2000);
      expect(attachFile).not.toHaveBeenCalled();
      expect(insertText).not.toHaveBeenCalled();
      expect(submitForm).not.toHaveBeenCalled();

      // Armed: completion now auto-attaches and auto-submits.
      armAutomationSession();
      const pending = service.triggerTestAutomation({ callId: 'live-2', result: 'deliver me' });
      await vi.advanceTimersByTimeAsync(3000);
      await pending;
      expect(attachFile).toHaveBeenCalledTimes(1);
      expect(submitForm).toHaveBeenCalledTimes(1);
    } finally {
      service.cleanup();
    }

    expect(isAutomationArmed()).toBe(false);
  });

  it('restricts isInLatestTurn to connected nodes in the latest assistant turn not followed by a user turn', async () => {
    const batchMod = (await import('../../pages/content/src/services/automation-batch')) as Record<string, any>;
    expect(typeof batchMod.isInLatestTurn).toBe('function');
    const isInLatestTurn: (node: Element) => boolean = batchMod.isInLatestTurn;

    const root = document.createElement('div');
    document.body.append(root);
    try {
      // Two <model-response> turns: Turn 1 -> false, Turn 2 -> true.
      const turn1 = document.createElement('model-response');
      const pre1 = document.createElement('pre');
      turn1.append(pre1);
      const turn2 = document.createElement('model-response');
      const pre2 = document.createElement('pre');
      turn2.append(pre2);
      root.append(turn1, turn2);
      expect(isInLatestTurn(pre1)).toBe(false);
      expect(isInLatestTurn(pre2)).toBe(true);

      // A <model-response> followed by <user-query> (user already replied) -> false.
      const userAfter = document.createElement('user-query');
      root.append(userAfter);
      expect(isInLatestTurn(pre2)).toBe(false);

      // A <user-query> followed by a new <model-response> -> true.
      const turn3 = document.createElement('model-response');
      const pre3 = document.createElement('pre');
      turn3.append(pre3);
      root.append(turn3);
      expect(isInLatestTurn(pre3)).toBe(true);

      // A disconnected <pre> -> false.
      const detached = document.createElement('pre');
      expect(isInLatestTurn(detached)).toBe(false);
    } finally {
      root.remove();
    }
  });

  it('promotes AutomationBatch.url and migrates execution history scope on ephemeral-to-concrete transition', async () => {
    const batchMod = (await import('../../pages/content/src/services/automation-batch')) as Record<string, any>;
    const storage = (await import('../../pages/content/src/render_prescript/src/mcpexecute/storage')) as Record<
      string,
      any
    >;
    const origHref = window.location.href;
    const base = window.location.origin;

    try {
      window.history.replaceState({}, '', `${base}/app`);
      batchMod.retireAutomationBatch();
      const batch = batchMod.automationBatch();
      expect(batch.promoteIfPossible(`${base}/app/promoted-42`)).toBe(true);
      expect.soft(batch.url).toBe(`${base}/app/promoted-42`);

      expect(typeof storage.promoteExecutedFunctionScope).toBe('function');
      storage.storeExecutedFunction('sample.echo', '320', { message: 'hi' }, 'sig320', 'https://gemini.google.com/app');
      storage.promoteExecutedFunctionScope(
        'https://gemini.google.com/app',
        'https://gemini.google.com/app/promoted-42',
      );
      const promoted = storage.getExecutedFunctionsForUrl('https://gemini.google.com/app/promoted-42');
      expect(promoted).toHaveLength(1);
      expect(promoted[0].callId).toBe('320');
      expect(storage.getExecutedFunctionsForUrl('https://gemini.google.com/app')).toHaveLength(0);
    } finally {
      batchMod.retireAutomationBatch();
      window.history.replaceState({}, '', origHref);
    }
  });

  it('disarms on ephemeral-to-old-chat transition when the arming anchor disconnects, while preserving legitimate promotion', () => {
    const anchor = document.createElement('div');
    document.body.append(anchor);
    const anchor2 = document.createElement('div');
    try {
      // Legitimate promotion: anchor remains connected in DOM.
      (armAutomationSession as (...args: any[]) => void)('https://gemini.google.com/app', anchor);
      expect(isAutomationArmed('https://gemini.google.com/app/new-chat-1')).toBe(true);

      // Simulate SPA unmount after URL push (old chat replaces DOM).
      anchor.remove();
      expect.soft(isAutomationArmed('https://gemini.google.com/app/new-chat-1')).toBe(false);

      // Anchor removed before popstate / URL transition.
      document.body.append(anchor2);
      (armAutomationSession as (...args: any[]) => void)('https://gemini.google.com/app', anchor2);
      anchor2.remove();
      expect(isAutomationArmed('https://gemini.google.com/app/old-chat-3')).toBe(false);
    } finally {
      anchor.remove();
      anchor2.remove();
    }
  });
});
