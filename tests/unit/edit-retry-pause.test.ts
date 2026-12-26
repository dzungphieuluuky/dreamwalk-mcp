// @vitest-environment jsdom
import { File as NodeFile } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  armAutomationSession,
  automationMachine,
  disarmAutomationSession,
  isAutomationArmed,
} from '../../pages/content/src/services/automation-batch';
import { NUDGES } from '../../pages/content/src/services/result-trailer';
import { formatLifecycleStatus } from '../../pages/content/src/render_prescript/src/renderer/cardTransparency';
import type { ToolExecutionCompleteDetail } from '../../pages/content/src/services/automation.service';

vi.mock('../../pages/content/src/render_prescript/src/mcpexecute/storage', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    isExecutionHistoryHydrated: () => true,
    getPreviousExecution: () => null,
    getExecutedFunctionsForCurrentUrl: () => [],
    generateContentSignature: (name: string, params: Record<string, unknown>) => `${name}:${JSON.stringify(params)}`,
    storeExecutedFunction: () => ({ callId: 'stored', executions: [] }),
  };
});

async function setupAutomationService() {
  vi.useFakeTimers();
  vi.stubGlobal('File', NodeFile);
  const { useUIStore } = await import('../../pages/content/src/stores/ui.store');
  const { useAdapterStore } = await import('../../pages/content/src/stores/adapter.store');
  const { AutomationService } = await import('../../pages/content/src/services/automation.service');

  const attachFile = vi.fn(async (_file: File) => true);
  const insertText = vi.fn(async (_text: string) => true);
  const submitForm = vi.fn(async () => {
    const turn = document.createElement('article');
    turn.dataset.messageAuthorRole = 'user';
    document.body.appendChild(turn);
    return true;
  });
  const addNotification = vi.fn();

  vi.spyOn(useUIStore, 'getState').mockReturnValue({
    preferences: {
      autoExecute: true,
      autoInsert: true,
      autoSubmit: true,
      autoExecuteDelay: 0,
      autoInsertDelay: 0,
      autoSubmitDelay: 0,
    },
    addNotification,
  } as any);
  vi.spyOn(useUIStore, 'subscribe').mockReturnValue(() => {});
  vi.spyOn(useAdapterStore, 'getState').mockReturnValue({
    lastAdapterError: null,
    getActiveAdapter: () => ({
      status: 'active',
      plugin: { name: 'TestAdapter', attachFile, insertText, submitForm },
    }),
  } as any);

  document.body.innerHTML = '<form><textarea id="prompt-textarea"></textarea></form>';
  const service = AutomationService.getInstance();
  service.cleanup();
  await service.initialize();
  armAutomationSession(location.href);

  const emitComplete = async (detail: ToolExecutionCompleteDetail) => {
    document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail }));
    await vi.advanceTimersByTimeAsync(2500);
  };

  return { service, attachFile, insertText, submitForm, addNotification, emitComplete };
}

function mountEditCard(callId: string): HTMLElement {
  const card = document.createElement('div');
  card.className = 'function-block';
  card.innerHTML = `
    <div class="function-name"><div class="function-name-left">dreamwalk.edit</div></div>
    <div class="function-results-panel" data-call-id="${callId}"><span class="result-label">Result</span></div>
  `;
  document.body.appendChild(card);
  return card;
}

describe('consecutive per-file edit retry limit pause', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    window.history.replaceState({}, '', '/c/edit-retry-a');
    disarmAutomationSession();
    automationMachine.reset();
    delete (window as { mcpClient?: unknown }).mcpClient;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('pauses on the 3rd consecutive failed edit for the same file with editLoop nudge and Review needed UI', async () => {
    const { service, insertText, submitForm, emitComplete } = await setupAutomationService();
    try {
      const card3 = mountEditCard('edit-3');

      await emitComplete({
        callId: 'edit-1',
        functionName: 'dreamwalk.edit',
        filePath: 'src/app.ts',
        isError: true,
        result: '<function_result call_id="edit-1">\nERROR: old text missing #1\n</function_result>',
      });
      await emitComplete({
        callId: 'edit-2',
        functionName: 'dreamwalk.edit',
        filePath: 'src/app.ts',
        isError: true,
        result: '<function_result call_id="edit-2">\nERROR: old text missing #2\n</function_result>',
      });
      expect(submitForm).toHaveBeenCalledTimes(2);
      expect(isAutomationArmed()).toBe(true);

      await emitComplete({
        callId: 'edit-3',
        functionName: 'dreamwalk.edit',
        filePath: './src/app.ts',
        isError: true,
        result: '<function_result call_id="edit-3">\nERROR: old text missing #3\n</function_result>',
      });

      expect(submitForm).toHaveBeenCalledTimes(2);
      const inserted = insertText.mock.calls.map(([text]) => text).join('\n');
      expect(inserted).toContain(NUDGES.editLoop);
      expect(inserted).toContain('3 consecutive edits failed on this file');

      const snap = service.machine.getSnapshot();
      expect(snap?.outcome).toBe('review_needed');
      expect(snap?.reason).toBe('edit_retry_limit');
      expect(snap?.circuitBreakerBlocked).toBe(true);
      expect(isAutomationArmed()).toBe(false);

      expect(card3.querySelector('.dw-lifecycle-pill')?.textContent).toBe('Review needed');
      expect(card3.querySelector('.dw-action-strip')?.getAttribute('data-tone')).toBe('warning');
    } finally {
      service.cleanup();
    }
  });

  it('resets the failure counter on an intervening successful dreamwalk.read', async () => {
    const { service, submitForm, emitComplete } = await setupAutomationService();
    try {
      await emitComplete({
        callId: 'r-fail-1',
        functionName: 'dreamwalk.edit',
        filePath: 'src/app.ts',
        isError: true,
        result: 'ERROR: miss 1',
      });
      await emitComplete({
        callId: 'r-fail-2',
        functionName: 'dreamwalk.edit',
        filePath: 'src/app.ts',
        isError: true,
        result: 'ERROR: miss 2',
      });
      await emitComplete({
        callId: 'r-read',
        functionName: 'dreamwalk.read',
        filePath: 'src/app.ts',
        isError: false,
        result: '1: export const x = 1;',
      });
      await emitComplete({
        callId: 'r-fail-3',
        functionName: 'dreamwalk.edit',
        filePath: 'src/app.ts',
        isError: true,
        result: 'ERROR: miss 3',
      });
      // Read resets the counter so all 3 failed edits auto-submit (+ the read = 4 total).
      expect(submitForm).toHaveBeenCalledTimes(4);
      expect(isAutomationArmed()).toBe(true);
      expect(service.machine.breaker.editLoopBlocked).toBe(false);
    } finally {
      service.cleanup();
    }
  });

  it('resets the failure counter on an intervening successful dreamwalk.edit', async () => {
    const { service, submitForm, emitComplete } = await setupAutomationService();
    try {
      await emitComplete({
        callId: 's-fail-1',
        functionName: 'dreamwalk.edit',
        filePath: 'src/app.ts',
        isError: true,
        result: 'ERROR: miss 1',
      });
      await emitComplete({
        callId: 's-fail-2',
        functionName: 'dreamwalk.edit',
        filePath: 'src/app.ts',
        isError: true,
        result: 'ERROR: miss 2',
      });
      await emitComplete({
        callId: 's-ok',
        functionName: 'dreamwalk.edit',
        filePath: 'src/app.ts',
        isError: false,
        result: 'Edited src/app.ts',
      });
      await emitComplete({
        callId: 's-fail-3',
        functionName: 'dreamwalk.edit',
        filePath: 'src/app.ts',
        isError: true,
        result: 'ERROR: miss 3',
      });
      expect(submitForm).toHaveBeenCalledTimes(4);
      expect(isAutomationArmed()).toBe(true);
      expect(service.machine.breaker.editLoopBlocked).toBe(false);
    } finally {
      service.cleanup();
    }
  });

  it('does not count failed edits without filePath (policy/guardrail block)', async () => {
    const { service, submitForm, emitComplete } = await setupAutomationService();
    try {
      for (let i = 1; i <= 3; i++) {
        await emitComplete({
          callId: `blocked-${i}`,
          functionName: 'dreamwalk.edit',
          isError: true,
          result: `ERROR: requires manual approval #${i}`,
        });
      }
      expect(submitForm).toHaveBeenCalledTimes(3);
      expect(service.machine.breaker.editLoopBlocked).toBe(false);
      expect(isAutomationArmed()).toBe(true);
    } finally {
      service.cleanup();
    }
  });

  it('clears editLoopBlocked on manual Run click and omits filePath for approval-blocked errors in components.ts', async () => {
    const { addExecuteButton, executeActions } =
      await import('../../pages/content/src/render_prescript/src/renderer/components');

    const block = document.createElement('div');
    block.className = 'function-block';
    block.setAttribute('data-block-id', 'approval-1');
    const buttons = document.createElement('div');
    buttons.className = 'function-buttons';
    block.appendChild(buttons);
    document.body.appendChild(block);

    const jsonCall = [
      '{"type":"function_call_start","name":"dreamwalk.edit","call_id":"approval-1"}',
      '{"type":"parameter","key":"path","value":"src/app.ts"}',
      '{"type":"parameter","key":"old","value":"a"}',
      '{"type":"parameter","key":"new","value":"b"}',
      '{"type":"function_call_end","call_id":"approval-1"}',
    ].join('\n');

    (window as any).mcpClient = {
      isReady: () => true,
      callTool: vi.fn(async () => {
        const err = new Error('Action requires manual approval') as Error & { code?: string };
        err.code = 'approval_required';
        throw err;
      }),
    };

    const details: ToolExecutionCompleteDetail[] = [];
    const listener = (ev: Event) => {
      details.push((ev as CustomEvent<ToolExecutionCompleteDetail>).detail);
    };
    document.addEventListener('mcp:tool-execution-complete', listener);

    try {
      addExecuteButton(buttons, jsonCall);
      const execBtn = buttons.querySelector('.execute-button') as HTMLButtonElement;
      const run = executeActions.get(execBtn) as (ev?: Event) => Promise<void>;

      // Pre-trip editLoopBlocked and verify manual trusted Run clears it.
      automationMachine.breaker.recordEditOutcome('src/app.ts', true);
      automationMachine.breaker.recordEditOutcome('src/app.ts', true);
      automationMachine.breaker.recordEditOutcome('src/app.ts', true);
      expect(automationMachine.breaker.editLoopBlocked).toBe(true);

      await run({ isTrusted: true } as Event);

      expect(automationMachine.breaker.editLoopBlocked).toBe(false);
      expect(details).toHaveLength(1);
      expect(details[0]?.isError).toBe(true);
      expect(details[0]?.filePath).toBeUndefined();
    } finally {
      document.removeEventListener('mcp:tool-execution-complete', listener);
    }
  });

  it('clears editLoopBlocked on conversation switch and cleanup()', async () => {
    const { service, emitComplete } = await setupAutomationService();
    try {
      automationMachine.breaker.recordEditOutcome('src/app.ts', true);
      automationMachine.breaker.recordEditOutcome('src/app.ts', true);
      automationMachine.breaker.recordEditOutcome('src/app.ts', true);
      expect(service.machine.breaker.editLoopBlocked).toBe(true);

      // Switching conversation URL triggers checkConversation() -> clearResults().
      window.history.replaceState({}, '', '/c/edit-retry-b');
      window.dispatchEvent(new PopStateEvent('popstate'));
      await emitComplete({
        callId: 'after-switch',
        functionName: 'dreamwalk.read',
        filePath: 'src/other.ts',
        isError: false,
        result: 'ok',
      });
      expect(service.machine.breaker.editLoopBlocked).toBe(false);

      automationMachine.breaker.recordEditOutcome('src/app.ts', true);
      automationMachine.breaker.recordEditOutcome('src/app.ts', true);
      automationMachine.breaker.recordEditOutcome('src/app.ts', true);
      expect(service.machine.breaker.editLoopBlocked).toBe(true);
    } finally {
      service.cleanup();
    }
    expect(service.machine.breaker.editLoopBlocked).toBe(false);
  });

  it('formats edit_retry_limit review_needed lifecycle status clearly', () => {
    expect(
      formatLifecycleStatus(undefined, {
        deliveryStage: 'verified',
        outcome: 'review_needed',
        reason: 'edit_retry_limit',
      }),
    ).toEqual({
      tone: 'warning',
      label: 'Review needed',
      detail: expect.stringContaining('3 consecutive failed edits'),
    });
  });
});
