// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { attachmentsReady, uploadToInput } from '../../packages/host-adapters/src/result-attachments';
import { hostBusy } from '../../pages/content/src/services/automation-batch';

const previous = vi.hoisted(() => vi.fn());
vi.mock('../../pages/content/src/render_prescript/src/mcpexecute/storage', () => ({
  isExecutionHistoryHydrated: () => true,
  getPreviousExecution: previous,
}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal(
    'DataTransfer',
    class {
      files: File[] = [];
      items = { add: (file: File) => this.files.push(file) };
    },
  );
  vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue(Object.assign([new DOMRect()], { item: () => null }));
  document.body.innerHTML =
    '<form><input type="file" multiple><div class="ql-editor" contenteditable="true"></div><button type="button" class="send-button">Send</button></form>';
  Object.defineProperty(document.querySelector('input'), 'files', { writable: true, value: [] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('keeps earlier files, replaces duplicate names and isolates progress from history and siblings', () => {
  const input = document.querySelector('input')!;
  for (const name of ['a', 'b', 'b']) uploadToInput(input, new File([], name));
  expect(Array.from(input.files!, f => f.name)).toEqual(['a', 'b']);
  document.body.insertAdjacentHTML(
    'beforeend',
    `
    <user-query><div class="file-preview" title="old"></div></user-query>
    <div class="prompt-input-file-list"><div class="file-preview" title="ready"></div>
    <div class="file-preview" title="busy"><progress></progress></div></div>`,
  );
  expect(attachmentsReady(['ready'])).toBe(true);
  expect(attachmentsReady(['busy'])).toBe(false);
  expect(attachmentsReady(['old'])).toBe(false);
});

it('accepts a Gemini TXT tile only for the exact stem of a ready result in the current composer', () => {
  const name = 'dw-result-005-batch.txt';
  const composer = document.querySelector('form')!;
  const tile = document.createElement('gem-attachment');
  composer.append(tile);
  const ready = () => attachmentsReady([name]);
  tile.innerHTML =
    '<span class="gem-attachment-extension-label">TXT</span><span class="gem-attachment-text">dw-result-005-batch</span>';
  expect(ready()).toBe(true);
  tile.innerHTML =
    '<span class="gem-attachment-extension-label">TXT</span><span class="gem-attachment-text">dw-result-005-batch-extra</span>';
  expect(ready()).toBe(false);
  tile.innerHTML =
    '<span class="gem-attachment-extension-label">PDF</span><span class="gem-attachment-text">dw-result-005-batch</span>';
  expect(ready()).toBe(false);
  tile.innerHTML =
    '<span class="gem-attachment-extension-label">TXT</span><span class="gem-attachment-text">dw-result-005-batch</span><progress></progress>';
  expect(ready()).toBe(false);
  tile.lastElementChild!.remove();
  tile.dataset.state = 'failed';
  expect(ready()).toBe(false);
  delete tile.dataset.state;
  document.body.append(document.createElement('user-query'));
  document.querySelector('user-query')!.append(tile);
  expect(ready()).toBe(false);
});

it('prioritizes visible Lumi stop over send and ignores hidden remnants', () => {
  document.body.insertAdjacentHTML(
    'beforeend',
    '<model-response></model-response><button><mat-icon fonticon="stop"></mat-icon></button><mat-icon fonticon="arrow_upward"></mat-icon>',
  );
  const turn = document.querySelector('model-response')!;
  expect(hostBusy()).toBe(true);
  document.querySelector('mat-icon')!.parentElement!.style.opacity = '0';
  expect(hostBusy()).toBe(false);
});

it('coalesces multi-call results, waits while hostBusy, and falls back to insertText when attachFile fails', async () => {
  const { useUIStore } = await import('../../pages/content/src/stores/ui.store');
  const { useAdapterStore } = await import('../../pages/content/src/stores/adapter.store');
  const { AutomationService } = await import('../../pages/content/src/services/automation.service');

  const attachedFiles: string[] = [];
  const insertedTexts: string[] = [];
  let submitCount = 0;
  let allowAttach = true;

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
        name: 'GeminiAdapter',
        attachFile: async (file: File) => {
          if (!allowAttach) return false;
          attachedFiles.push(file.name);
          return true;
        },
        insertText: async (text: string) => {
          insertedTexts.push(text);
          return true;
        },
        submitForm: async () => {
          submitCount++;
          return true;
        },
      },
    }),
  } as any);

  const service = AutomationService.getInstance();
  service.cleanup();
  await service.initialize();
  const { armAutomationSession } = await import('../../pages/content/src/services/automation-batch');
  armAutomationSession();

  try {
    // Hold submit while host stop button is visible
    const stopBtn = document.createElement('button');
    stopBtn.innerHTML = '<mat-icon fonticon="stop"></mat-icon>';
    document.body.append(stopBtn);

    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '1', result: '<function_result call_id="1">r1</function_result>' },
      }),
    );
    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '2', result: '<function_result call_id="2">r2</function_result>' },
      }),
    );

    await vi.advanceTimersByTimeAsync(2500);
    expect(attachedFiles).toEqual(['dw-result-001-mcp.txt', 'dw-result-002-mcp.txt']);
    expect(submitCount).toBe(0);

    // Release host stop button -> coalesced single submit fires
    stopBtn.remove();
    await vi.advanceTimersByTimeAsync(2000);
    expect(submitCount).toBe(1);

    const previousTurn = service.machine.activeTurn!;
    expect(previousTurn.deliveryStage).toBe('submitted');

    // When attachFile fails, AutomationService falls back to insertText and still submits
    allowAttach = false;
    document.dispatchEvent(
      new CustomEvent('mcp:tool-execution-complete', {
        detail: { callId: '3', result: '<function_result call_id="3">fallback text</function_result>' },
      }),
    );
    await vi.advanceTimersByTimeAsync(3000);
    expect(insertedTexts.some(t => t.includes('fallback text'))).toBe(true);
    expect(submitCount).toBe(2);
    expect(previousTurn.outcome).toBe('review_needed');
    expect(service.machine.activeTurn).not.toBe(previousTurn);
  } finally {
    service.cleanup();
  }
});
