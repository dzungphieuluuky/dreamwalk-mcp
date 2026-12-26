// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AutomationService } from '../../pages/content/src/services/automation.service';
import { armAutomationSession, retireAutomationBatch } from '../../pages/content/src/services/automation-batch';
import { useUIStore } from '../../pages/content/src/stores/ui.store';
import { useAdapterStore } from '../../pages/content/src/stores/adapter.store';

vi.mock('../../pages/content/src/render_prescript/src/mcpexecute/storage', () => ({
  isExecutionHistoryHydrated: () => true,
  getPreviousExecution: () => undefined,
}));

describe('Auto-submit after reload with historical tool error cards', () => {
  let service: AutomationService;
  let submitCount = 0;

  beforeEach(async () => {
    vi.useFakeTimers();
    submitCount = 0;
    (window as any).__mcpExecPending = 0;
    document.body.innerHTML =
      '<form><div class="ql-editor" contenteditable="true"></div><button type="button" class="send-button">Send</button></form>';

    vi.spyOn(useUIStore, 'getState').mockReturnValue({
      preferences: {
        autoExecute: true,
        autoInsert: true,
        autoSubmit: true,
        autoExecuteDelay: 0,
        autoInsertDelay: 0,
        autoSubmitDelay: 0,
        autoDiscovery: true,
      },
    } as any);
    vi.spyOn(useUIStore, 'subscribe').mockReturnValue(() => {});
    vi.spyOn(useAdapterStore, 'getState').mockReturnValue({
      lastAdapterError: null,
      getActiveAdapter: () => ({
        status: 'active',
        plugin: {
          name: 'TestAdapter',
          insertText: async () => true,
          submitForm: async () => {
            submitCount++;
            return true;
          },
        },
      }),
    } as any);

    service = AutomationService.getInstance();
    service.cleanup();
    await service.initialize();
    armAutomationSession();
  });

  afterEach(() => {
    service.cleanup();
    retireAutomationBatch();
    delete (window as any).__mcpExecPending;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const dispatchComplete = (callId: string) => {
    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId, result: `<function_result call_id="${callId}">ok</function_result>` },
      }),
    );
  };

  it('does not deadlock on historical ledger-hydrated exec-error card in flat DOM without turn wrapper', async () => {
    document.body.insertAdjacentHTML(
      'afterbegin',
      `<div class="function-block exec-error" data-ledger-status="tool_error">
        <div class="function-results-panel" data-call-id="old-err"></div>
      </div>`,
    );

    dispatchComplete('new-1');
    await vi.advanceTimersByTimeAsync(2500);

    expect(submitCount).toBe(1);
  });

  it('does not deadlock on historical ledger-hydrated exec-error card wrapped in an assistant turn', async () => {
    document.body.insertAdjacentHTML(
      'afterbegin',
      `<model-response>
        <div class="function-block exec-error" data-ledger-status="tool_error">
          <div class="function-results-panel" data-call-id="old-err"></div>
        </div>
      </model-response>
      <model-response>
        <div class="function-block exec-success">
          <div class="function-results-panel" data-call-id="new-1">
            <div class="function-result-success">ok</div>
          </div>
        </div>
      </model-response>`,
    );

    dispatchComplete('new-1');
    await vi.advanceTimersByTimeAsync(2500);

    expect(submitCount).toBe(1);
  });

  it('does not deadlock on a ledger-hydrated duplicate card with empty panel in the active turn', async () => {
    document.body.insertAdjacentHTML(
      'afterbegin',
      `<model-response>
        <div class="function-block exec-error" data-ledger-status="unknown">
          <div class="function-results-panel" data-call-id="dup-1" style="display:none"></div>
        </div>
      </model-response>`,
    );

    dispatchComplete('new-2');
    await vi.advanceTimersByTimeAsync(2500);

    expect(submitCount).toBe(1);
  });

  it('ignores an older turn function-loading card when a newer assistant turn exists', async () => {
    document.body.insertAdjacentHTML(
      'afterbegin',
      `<model-response>
        <div class="function-block function-loading">
          <div class="function-results-panel" data-call-id="stale-loading"></div>
        </div>
      </model-response>
      <model-response>
        <div class="function-block exec-success">
          <div class="function-results-panel" data-call-id="new-3">
            <div class="function-result-success">ok</div>
          </div>
        </div>
      </model-response>`,
    );

    dispatchComplete('new-3');
    await vi.advanceTimersByTimeAsync(2500);

    expect(submitCount).toBe(1);
  });

  it('still holds submit while a function-block.exec-running exists anywhere', async () => {
    document.body.insertAdjacentHTML(
      'afterbegin',
      `<model-response>
        <div class="function-block exec-running" data-ledger-status="tool_error">
          <div class="function-results-panel" data-call-id="running-old"></div>
        </div>
      </model-response>
      <model-response>
        <div class="function-block exec-success">
          <div class="function-results-panel" data-call-id="new-4">
            <div class="function-result-success">ok</div>
          </div>
        </div>
      </model-response>`,
    );

    dispatchComplete('new-4');
    await vi.advanceTimersByTimeAsync(2500);
    expect(submitCount).toBe(0);

    const runningBlock = document.querySelector('.function-block.exec-running')!;
    runningBlock.classList.remove('exec-running');
    runningBlock.classList.add('exec-error');

    await vi.advanceTimersByTimeAsync(2500);
    expect(submitCount).toBe(1);
  });

  it.each(['div', 'ms-chat-turn', 'div data-role="assistant"', 'div class="assistant-message"'])(
    'ignores stale cards but waits for later loading cards in %s',
    async wrapper => {
      const close = wrapper.split(' ')[0];
      document.body.insertAdjacentHTML(
        'afterbegin',
        `<${wrapper}><div class="function-block function-loading"></div></${close}>
         <${wrapper}><div class="function-block exec-success"></div>
         <div id="live" class="function-block function-loading"></div></${close}>`,
      );
      dispatchComplete('current');
      await vi.advanceTimersByTimeAsync(2500);
      expect(submitCount).toBe(0);
      document.getElementById('live')!.remove();
      await vi.advanceTimersByTimeAsync(2500);
      expect(submitCount).toBe(1);
    },
  );

  it('still holds submit while an active-turn function-block.function-loading is present', async () => {
    document.body.insertAdjacentHTML(
      'afterbegin',
      `<model-response>
        <div class="function-block function-loading">
          <div class="function-results-panel" data-call-id="live-loading"></div>
        </div>
      </model-response>`,
    );

    dispatchComplete('new-5');
    await vi.advanceTimersByTimeAsync(2500);
    expect(submitCount).toBe(0);

    const loadingBlock = document.querySelector('.function-block.function-loading')!;
    loadingBlock.classList.remove('function-loading');
    loadingBlock.classList.add('exec-success');
    loadingBlock
      .querySelector('.function-results-panel')!
      .insertAdjacentHTML('beforeend', '<div class="function-result-success">done</div>');

    await vi.advanceTimersByTimeAsync(2500);
    expect(submitCount).toBe(1);
  });
});
