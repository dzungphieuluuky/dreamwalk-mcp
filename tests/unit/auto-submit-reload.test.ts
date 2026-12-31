// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AutomationService } from '../../pages/content/src/services/automation.service';
import { armAutomationSession, retireAutomationBatch } from '../../pages/content/src/services/automation-batch';
import { useAppState } from '../../pages/content/src/stores/appState';

vi.mock('../../pages/content/src/render_prescript/src/mcpexecute/storage', () => ({
  isExecutionHistoryHydrated: () => true,
  getPreviousExecution: () => undefined,
}));

describe('Auto-submit after reload with historical tool error cards', () => {
  let service: AutomationService;
  let submitCount = 0;
  let submitTimes: number[] = [];
  let preferences: Record<string, any>;
  let insertImpl: (text: string) => Promise<boolean>;
  let submitImpl: () => Promise<boolean>;
  let pluginExtra: Record<string, any>;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    submitCount = 0;
    submitTimes = [];
    pluginExtra = {};
    insertImpl = async () => true;
    submitImpl = async () => {
      submitCount++;
      submitTimes.push(Date.now());
      return true;
    };
    preferences = {
      autoExecute: true,
      autoInsert: true,
      autoSubmit: true,
      autoExecuteDelay: 0,
      autoInsertDelay: 0,
      autoSubmitDelay: 0,
      autoDiscovery: true,
    };
    (window as any).__mcpExecPending = 0;
    document.body.innerHTML =
      '<form><div class="ql-editor" contenteditable="true"></div><button type="button" class="send-button">Send</button></form>';

    vi.spyOn(useAppState, 'subscribe').mockReturnValue(() => {});
    vi.spyOn(useAppState, 'getState').mockImplementation(
      () =>
        ({
          preferences,
          lastAdapterError: null,
          addNotification: () => {},
          getActiveAdapter: () => ({
            status: 'active',
            plugin: {
              name: 'TestAdapter',
              insertText: (text: string) => insertImpl(text),
              submitForm: () => submitImpl(),
              ...pluginExtra,
            },
          }),
        }) as any,
    );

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

  const dispatchComplete = (callId: string, extra: Record<string, any> = {}) => {
    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId, result: `<function_result call_id="${callId}">ok</function_result>`, ...extra },
      }),
    );
  };

  const setHostBusy = (busy: boolean) => {
    document.querySelector('[data-testid="stop-button"]')?.remove();
    if (!busy) return;
    const btn = document.createElement('button');
    btn.dataset.testid = 'stop-button';
    btn.textContent = 'Stop';
    btn.getClientRects = () => [{} as DOMRect] as unknown as DOMRectList;
    document.body.append(btn);
  };

  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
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
    expect(submitCount).toBe(1);
  });

  describe('Phase 5 event-driven submission timing and guards', () => {
    it('submits at exactly 800 ms when ready at insertion with delay 0', async () => {
      const t0 = Date.now();
      dispatchComplete('p5-delay0');
      await flushMicrotasks();

      await vi.advanceTimersByTimeAsync(799);
      expect(submitCount).toBe(0);

      await vi.advanceTimersByTimeAsync(1);
      expect(submitCount).toBe(1);
      expect(submitTimes[0]! - t0).toBe(800);

      await vi.advanceTimersByTimeAsync(5000);
      expect(submitCount).toBe(1);
    });

    it('submits at exactly 2000 ms when ready at insertion with delay 2 seconds', async () => {
      preferences.autoSubmitDelay = 2;
      const t0 = Date.now();
      dispatchComplete('p5-delay2');
      await flushMicrotasks();

      await vi.advanceTimersByTimeAsync(1999);
      expect(submitCount).toBe(0);

      await vi.advanceTimersByTimeAsync(1);
      expect(submitCount).toBe(1);
      expect(submitTimes[0]! - t0).toBe(2000);

      await vi.advanceTimersByTimeAsync(5000);
      expect(submitCount).toBe(1);
    });

    it('waits 800 ms continuous readiness after busy clears at 3000 ms with delay 2 seconds', async () => {
      preferences.autoSubmitDelay = 2;
      setHostBusy(true);
      const t0 = Date.now();
      dispatchComplete('p5-busy-3000');
      await flushMicrotasks();

      await vi.advanceTimersByTimeAsync(3000);
      expect(submitCount).toBe(0);
      setHostBusy(false);
      await flushMicrotasks();

      await vi.advanceTimersByTimeAsync(799);
      expect(submitCount).toBe(0);

      await vi.advanceTimersByTimeAsync(1);
      expect(submitCount).toBe(1);
      expect(submitTimes[0]! - t0).toBe(3800);
    });

    it('restarts the 800 ms grace period if a second busy interval occurs during the grace window', async () => {
      preferences.autoSubmitDelay = 2;
      setHostBusy(true);
      const t0 = Date.now();
      dispatchComplete('p5-busy-twice');
      await flushMicrotasks();

      await vi.advanceTimersByTimeAsync(3000);
      setHostBusy(false);
      await flushMicrotasks();

      await vi.advanceTimersByTimeAsync(400);
      expect(submitCount).toBe(0);
      setHostBusy(true);
      await flushMicrotasks();

      await vi.advanceTimersByTimeAsync(200);
      setHostBusy(false);
      await flushMicrotasks();

      // Original 3800 ms boundary must not submit.
      await vi.advanceTimersByTimeAsync(200);
      expect(submitCount).toBe(0);

      // Still not ready at 3600 + 799 = 4399 ms.
      await vi.advanceTimersByTimeAsync(599);
      expect(submitCount).toBe(0);

      // Submits at 3600 + 800 = 4400 ms.
      await vi.advanceTimersByTimeAsync(1);
      expect(submitCount).toBe(1);
      expect(submitTimes[0]! - t0).toBe(4400);
    });

    it('replaces the pending schedule on a new result at 700 ms without letting the old timer click', async () => {
      const t0 = Date.now();
      dispatchComplete('p5-first');
      await flushMicrotasks();

      await vi.advanceTimersByTimeAsync(700);
      expect(submitCount).toBe(0);

      dispatchComplete('p5-second');
      await flushMicrotasks();

      // Old 800 ms boundary must not click.
      await vi.advanceTimersByTimeAsync(100);
      expect(submitCount).toBe(0);

      // Earliest click is 700 + 800 = 1500 ms.
      await vi.advanceTimersByTimeAsync(699);
      expect(submitCount).toBe(0);

      await vi.advanceTimersByTimeAsync(1);
      expect(submitCount).toBe(1);
      expect(submitTimes[0]! - t0).toBe(1500);

      await vi.advanceTimersByTimeAsync(3000);
      expect(submitCount).toBe(1);
    });

    it('wakes via fallback poll when the last pending completion clears without a DOM change', async () => {
      let releaseSecond!: () => void;
      let exposeCount = 0;
      const origExpose = (service as any).exposeAutomationStateToWindow.bind(service);
      vi.spyOn(service as any, 'exposeAutomationStateToWindow').mockImplementation(async () => {
        exposeCount++;
        if (exposeCount === 2) {
          await new Promise<void>(resolve => {
            releaseSecond = resolve;
          });
        }
        return origExpose();
      });

      dispatchComplete('p5-q1');
      dispatchComplete('p5-q2', { skipAutoInsertCheck: true });
      await flushMicrotasks();

      await vi.advanceTimersByTimeAsync(1500);
      expect(submitCount).toBe(0);

      // Release second completion: pendingCompletions drops to 0 in queue finalizer with no DOM mutation.
      releaseSecond();
      await flushMicrotasks();

      await vi.advanceTimersByTimeAsync(2000);
      expect(submitCount).toBe(1);

      await vi.advanceTimersByTimeAsync(3000);
      expect(submitCount).toBe(1);
    });

    it('aborts on cancel or persistent busy host past deadline without forcing a click, then allows a fresh turn', async () => {
      // Cancel mid-window
      dispatchComplete('p5-cancel-1');
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(300);
      service.cancelTurn('user_abort');
      await vi.advanceTimersByTimeAsync(5000);
      expect(submitCount).toBe(0);

      // Persistent busy host past 60s deadline
      setHostBusy(true);
      dispatchComplete('p5-deadline-1');
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(65_000);
      expect(submitCount).toBe(0);

      // Fresh turn succeeds once host is idle
      setHostBusy(false);
      dispatchComplete('p5-fresh-1');
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(2500);
      expect(submitCount).toBe(1);
    });

    it('preserves draft on user edit and allows a subsequent clean turn to submit', async () => {
      const editor = document.querySelector<HTMLElement>('.ql-editor')!;
      pluginExtra.getChipAnchors = () => ({ input: editor });
      dispatchComplete('p5-draft-1');
      await flushMicrotasks();

      await vi.advanceTimersByTimeAsync(300);
      editor.textContent = 'my draft';
      await vi.advanceTimersByTimeAsync(2000);
      expect(submitCount).toBe(0);
      expect(editor.textContent).toBe('my draft');

      editor.textContent = '';
      dispatchComplete('p5-draft-2');
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(2500);
      expect(submitCount).toBe(1);
    });

    it('pauses readiness countdown while tab is hidden and never retries an uncertain receipt', async () => {
      let hidden = true;
      const hiddenSpy = vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
      try {
        dispatchComplete('p5-hidden');
        await flushMicrotasks();
        await vi.advanceTimersByTimeAsync(5000);
        expect(submitCount).toBe(0);

        hidden = false;
        document.dispatchEvent(new Event('visibilitychange'));
        await flushMicrotasks();
        await vi.advanceTimersByTimeAsync(800);
        expect(submitCount).toBe(1);

        // Receipt timeout (1500 ms) with no busy/turn change must not retry click.
        await vi.advanceTimersByTimeAsync(5000);
        expect(submitCount).toBe(1);
      } finally {
        hiddenSpy.mockRestore();
      }
    });

    it('preserves pending chips flush behavior when composer text is empty', async () => {
      const editor = document.querySelector<HTMLElement>('.ql-editor')!;
      pluginExtra.getChipAnchors = () => ({ input: editor });
      pluginExtra.hasPendingChips = () => true;

      dispatchComplete('p5-chips');
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(2500);
      expect(submitCount).toBe(1);
      expect(submitCount).toBe(1);
    });
  });

  describe('Phase 6 batched inline result insertion', () => {
    it('batches 1, 2 and 8 queued same-turn inline successes into one insertText call and one submit', async () => {
      for (const count of [1, 2, 8]) {
        submitCount = 0;
        const insertedPayloads: string[] = [];
        insertImpl = async (text: string) => {
          insertedPayloads.push(text);
          return true;
        };
        for (let i = 1; i <= count; i++) {
          dispatchComplete(`p6-${count}-${i}`);
        }
        await flushMicrotasks();
        await vi.advanceTimersByTimeAsync(2500);

        expect(insertedPayloads.length, `count=${count} insertText calls`).toBe(1);
        expect(submitCount, `count=${count} submit calls`).toBe(1);
        const body = insertedPayloads[0]!;
        let lastIdx = -1;
        for (let i = 1; i <= count; i++) {
          const marker = `<function_result call_id="p6-${count}-${i}">ok</function_result>`;
          const idx = body.indexOf(marker);
          expect(idx, `count=${count} contains ${marker}`).toBeGreaterThan(lastIdx);
          lastIdx = idx;
        }
      }
    });

    it('passes ordered blocks metadata to insertText for chip capture on an 8-result burst', async () => {
      const calls: Array<{ text: string; options: any }> = [];
      vi.spyOn(useAppState, 'getState').mockImplementation(
        () =>
          ({
            preferences,
            lastAdapterError: null,
            addNotification: () => {},
            getActiveAdapter: () => ({
              status: 'active',
              plugin: {
                name: 'TestAdapter',
                capabilities: ['text-insertion'],
                insertText: async (text: string, options?: any) => {
                  calls.push({ text, options });
                  return true;
                },
                submitForm: () => submitImpl(),
              },
            }),
          }) as any,
      );

      for (let i = 1; i <= 8; i++) {
        dispatchComplete(`p6-meta-${i}`);
      }
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(2500);

      expect(calls).toHaveLength(1);
      expect(calls[0]!.options?.blocks).toHaveLength(8);
      expect(submitCount).toBe(1);
    });

    it('flushes around ineligible barriers (error call) without merging error into inline group', async () => {
      const insertedPayloads: string[] = [];
      insertImpl = async (text: string) => {
        insertedPayloads.push(text);
        return true;
      };

      dispatchComplete('p6-mix-1');
      dispatchComplete('p6-mix-2');
      dispatchComplete('p6-mix-err', {
        isError: true,
        result: '<function_result call_id="p6-mix-err">boom</function_result>',
      });
      dispatchComplete('p6-mix-3');
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(2500);

      expect(insertedPayloads).toHaveLength(3);
      expect(insertedPayloads[0]).toContain('p6-mix-1');
      expect(insertedPayloads[0]).toContain('p6-mix-2');
      expect(insertedPayloads[1]).toContain('p6-mix-err');
      expect(insertedPayloads[2]).toContain('p6-mix-3');
      expect(submitCount).toBe(1);
    });

    it('respects Auto Submit off and delivers a single batched insert without submitting', async () => {
      preferences.autoSubmit = false;
      const insertedPayloads: string[] = [];
      insertImpl = async (text: string) => {
        insertedPayloads.push(text);
        return true;
      };
      for (let i = 1; i <= 4; i++) {
        dispatchComplete(`p6-nosub-${i}`);
      }
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(2500);

      expect(insertedPayloads).toHaveLength(1);
      expect(submitCount).toBe(0);
    });

    it('delivers the first ready result promptly and groups late arrivals separately', async () => {
      const insertedPayloads: string[] = [];
      insertImpl = async (text: string) => {
        insertedPayloads.push(text);
        return true;
      };
      dispatchComplete('p6-late-1');
      await flushMicrotasks();
      expect(insertedPayloads).toHaveLength(1);
      expect(submitCount).toBe(0);

      await vi.advanceTimersByTimeAsync(300);
      dispatchComplete('p6-late-2');
      dispatchComplete('p6-late-3');
      await flushMicrotasks();
      expect(insertedPayloads).toHaveLength(2);
      expect(insertedPayloads[1]).toContain('p6-late-2');
      expect(insertedPayloads[1]).toContain('p6-late-3');

      await vi.advanceTimersByTimeAsync(2500);
      expect(submitCount).toBe(1);
    });

    it('releases pending counters when batched insertText returns false without blind replay', async () => {
      let insertCalls = 0;
      insertImpl = async () => {
        insertCalls++;
        return false;
      };
      for (let i = 1; i <= 3; i++) {
        dispatchComplete(`p6-reject-${i}`);
      }
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(2500);

      expect(insertCalls).toBe(1);
      expect(submitCount).toBe(0);
      expect(service.deliveryPending).toBe(false);
    });

    it('discards stale queued members on cancel mid-delay and allows a fresh turn', async () => {
      preferences.autoInsertDelay = 1;
      const insertedPayloads: string[] = [];
      insertImpl = async (text: string) => {
        insertedPayloads.push(text);
        return true;
      };
      dispatchComplete('p6-cancel-1');
      dispatchComplete('p6-cancel-2');
      await vi.advanceTimersByTimeAsync(300);
      service.cancelTurn('user_abort');
      await vi.advanceTimersByTimeAsync(2500);
      expect(insertedPayloads).toHaveLength(0);
      expect(submitCount).toBe(0);

      preferences.autoInsertDelay = 0;
      dispatchComplete('p6-after-cancel');
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(2500);
      expect(insertedPayloads).toHaveLength(1);
      expect(insertedPayloads[0]).toContain('p6-after-cancel');
      expect(submitCount).toBe(1);
    });
  });
});
