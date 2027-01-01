// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { attachmentsReady, uploadToInput } from '../../packages/host-adapters/src/result-attachments';
import { hostBusy } from '../../pages/content/src/services/automation-batch';

const capturedDiagEvents = vi.hoisted(() => [] as Array<{ reason: string; meta?: Record<string, unknown> }>);
vi.mock('../../pages/content/src/services/diagnostics', async importOriginal => {
  const actual = await importOriginal<typeof import('../../pages/content/src/services/diagnostics')>();
  return {
    ...actual,
    record: (...args: Parameters<typeof actual.record>) => {
      const event = actual.record(...args);
      if (event) capturedDiagEvents.push(event);
      return event;
    },
  };
});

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
  const { useAppState } = await import('../../pages/content/src/stores/appState');
  const { AutomationService } = await import('../../pages/content/src/services/automation.service');

  const attachedFiles: string[] = [];
  const insertedTexts: string[] = [];
  let submitCount = 0;
  let allowAttach = true;

  vi.spyOn(useAppState, 'subscribe').mockReturnValue(() => {});
  vi.spyOn(useAppState, 'getState').mockReturnValue({
    preferences: {
      autoExecute: true,
      autoInsert: true,
      autoSubmit: true,
      autoExecuteDelay: 0,
      autoInsertDelay: 0,
      autoSubmitDelay: 0,
      autoDiscovery: true,
    },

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
    expect(previousTurn.outcome).toBe('completed');
    expect(service.machine.activeTurn).not.toBe(previousTurn);
  } finally {
    service.cleanup();
  }
});

function makeHealthReport(submitBroken: boolean, composerBroken = false) {
  const cap = (capability: 'composer' | 'attachment' | 'submit', broken: boolean) => ({
    capability,
    status: broken ? 'broken' : 'healthy',
    reason: broken ? 'selector_missing' : 'ok',
    message: broken ? `${capability} missing` : 'ok',
    recovery: broken ? 'Fix selector' : '',
  });
  return {
    version: 1,
    adapterName: 'GeminiAdapter',
    checkedAt: Date.now(),
    restriction: 'none',
    overall: submitBroken || composerBroken ? 'broken' : 'healthy',
    capabilities: {
      composer: cap('composer', composerBroken),
      attachment: cap('attachment', false),
      submit: cap('submit', submitBroken),
    },
    effectiveAutomation: {
      allowAutoInsert: !composerBroken,
      allowAutoAttach: !composerBroken,
      allowAutoSubmit: !submitBroken,
      allowManualRun: !composerBroken,
    },
    summary: submitBroken || composerBroken ? 'Broken' : 'Healthy',
    recovery: '',
  };
}

function setupStagedChipScenario(opts: {
  sendAppearsOnFlush: boolean;
  inputChips: typeof import('../../pages/content/src/services/input-chips').inputChips;
}) {
  let submitCalls = 0;
  let sendVisible = false;

  const form = document.querySelector('form')!;
  const editor = form.querySelector<HTMLElement>('.ql-editor')!;
  const sendBtn = form.querySelector<HTMLButtonElement>('.send-button')!;
  sendBtn.remove();

  const adapter: any = {
    name: 'GeminiAdapter',
    getChipAnchors: () => ({
      container: form,
      input: editor,
      submitButtonSelector: 'button.send-button',
    }),
    hasPendingChips: () => opts.inputChips.hasPendingChips(adapter),
    attachFile: async () => false,
    insertText: async (text: string, options?: { source?: string }) => {
      if (opts.inputChips.tryCapture(adapter, text, options as any)) return true;
      editor.textContent = text;
      if (opts.sendAppearsOnFlush) {
        sendVisible = true;
        form.append(sendBtn);
      }
      return true;
    },
    submitForm: async () => {
      submitCalls++;
      await opts.inputChips.flushBeforeSubmit(adapter);
      if (!sendVisible) return false;
      editor.textContent = '';
      sendBtn.remove();
      sendVisible = false;
      return true;
    },
  };

  const events: Array<{ reason: string; meta?: Record<string, unknown> }> = capturedDiagEvents;
  events.length = 0;
  vi.stubGlobal('chrome', {
    runtime: {
      sendMessage: vi.fn(() => Promise.resolve()),
    },
    storage: {
      local: {
        get: vi.fn(async () => ({})),
        set: vi.fn(async () => {}),
      },
    },
  });

  return {
    adapter,
    editor,
    form,
    events,
    getSubmitCalls: () => submitCalls,
    recheckAdapterHealth: () => makeHealthReport(!sendVisible, false),
  };
}

it('flushes staged inline-fallback chip on failed tool call when Send only mounts after editor receives text', async () => {
  const { useAppState } = await import('../../pages/content/src/stores/appState');
  const { AutomationService } = await import('../../pages/content/src/services/automation.service');
  const { armAutomationSession } = await import('../../pages/content/src/services/automation-batch');
  const { deliveries } = await import('../../pages/content/src/services/diagnostics');
  const { inputChips } = await import('../../pages/content/src/services/input-chips');

  const scenario = setupStagedChipScenario({ sendAppearsOnFlush: true, inputChips });
  vi.spyOn(useAppState, 'subscribe').mockReturnValue(() => {});
  vi.spyOn(useAppState, 'getState').mockReturnValue({
    preferences: {
      autoExecute: true,
      autoInsert: true,
      autoSubmit: true,
      autoExecuteDelay: 0,
      autoInsertDelay: 0,
      autoSubmitDelay: 0,
      autoDiscovery: true,
    },
    lastAdapterError: null,
    recheckAdapterHealth: scenario.recheckAdapterHealth,
    addNotification: vi.fn(),
    getActiveAdapter: () => ({ status: 'active', plugin: scenario.adapter }),
  } as any);

  const service = AutomationService.getInstance();
  service.cleanup();
  inputChips.teardown();
  await service.initialize();
  armAutomationSession();

  try {
    const detail = {
      callId: 'err-1',
      functionName: 'sample.fail',
      isError: true,
      result: '<function_result call_id="err-1">TOOL_ERROR: Fixture rejected</function_result>',
    };
    deliveries.set(detail, {
      turnId: 'turn-err-1',
      callId: 'err-1',
      adapter: 'Gemini',
      connection: 'connected',
      autoExecute: true,
      autoInsert: true,
      autoSubmit: true,
    });
    document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail }));
    await vi.advanceTimersByTimeAsync(3500);

    expect(scenario.getSubmitCalls()).toBe(1);
    expect(scenario.events.some(e => e.reason === 'selectorBroken')).toBe(false);
    const insertedEvent = scenario.events.find(e => e.reason === 'inserted');
    expect(insertedEvent).toBeDefined();
    expect(insertedEvent?.meta?.deliveryMode).toBe('inline_fallback');
    expect(insertedEvent?.meta?.subReason).not.toBe('inline_blocked');
  } finally {
    inputChips.teardown();
    service.cleanup();
  }
});

it('fails with selector_broken and records selectorBroken when Send stays absent after flushing staged chip', async () => {
  const { useAppState } = await import('../../pages/content/src/stores/appState');
  const { AutomationService } = await import('../../pages/content/src/services/automation.service');
  const { armAutomationSession } = await import('../../pages/content/src/services/automation-batch');
  const { deliveries } = await import('../../pages/content/src/services/diagnostics');
  const { inputChips } = await import('../../pages/content/src/services/input-chips');

  const scenario = setupStagedChipScenario({ sendAppearsOnFlush: false, inputChips });
  vi.spyOn(useAppState, 'subscribe').mockReturnValue(() => {});
  vi.spyOn(useAppState, 'getState').mockReturnValue({
    preferences: {
      autoExecute: true,
      autoInsert: true,
      autoSubmit: true,
      autoExecuteDelay: 0,
      autoInsertDelay: 0,
      autoSubmitDelay: 0,
      autoDiscovery: true,
    },
    lastAdapterError: null,
    recheckAdapterHealth: scenario.recheckAdapterHealth,
    addNotification: vi.fn(),
    getActiveAdapter: () => ({ status: 'active', plugin: scenario.adapter }),
  } as any);

  const service = AutomationService.getInstance();
  service.cleanup();
  inputChips.teardown();
  await service.initialize();
  armAutomationSession();

  try {
    const detail = {
      callId: 'err-2',
      functionName: 'sample.fail',
      isError: true,
      result: '<function_result call_id="err-2">TOOL_ERROR: still no send</function_result>',
    };
    deliveries.set(detail, {
      turnId: 'turn-err-2',
      callId: 'err-2',
      adapter: 'Gemini',
      connection: 'connected',
      autoExecute: true,
      autoInsert: true,
      autoSubmit: true,
    });
    document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail }));
    await vi.advanceTimersByTimeAsync(3500);

    expect(scenario.getSubmitCalls()).toBe(1);
    expect(service.machine.activeTurn?.outcome).toBe('failed');
    expect(service.machine.activeTurn?.reason).toBe('selector_broken');
    const brokenEvent = scenario.events.find(e => e.reason === 'selectorBroken');
    expect(brokenEvent).toBeDefined();
    expect(brokenEvent?.meta?.control).toBe('send');
  } finally {
    inputChips.teardown();
    service.cleanup();
  }
});

it('fails immediately with selector_broken without calling submitForm when composer has a user draft and Send is absent', async () => {
  const { useAppState } = await import('../../pages/content/src/stores/appState');
  const { AutomationService } = await import('../../pages/content/src/services/automation.service');
  const { armAutomationSession } = await import('../../pages/content/src/services/automation-batch');
  const { deliveries } = await import('../../pages/content/src/services/diagnostics');
  const { inputChips } = await import('../../pages/content/src/services/input-chips');

  const scenario = setupStagedChipScenario({ sendAppearsOnFlush: true, inputChips });
  scenario.editor.textContent = 'user draft text';

  vi.spyOn(useAppState, 'subscribe').mockReturnValue(() => {});
  vi.spyOn(useAppState, 'getState').mockReturnValue({
    preferences: {
      autoExecute: true,
      autoInsert: true,
      autoSubmit: true,
      autoExecuteDelay: 0,
      autoInsertDelay: 0,
      autoSubmitDelay: 0,
      autoDiscovery: true,
    },
    lastAdapterError: null,
    recheckAdapterHealth: scenario.recheckAdapterHealth,
    addNotification: vi.fn(),
    getActiveAdapter: () => ({ status: 'active', plugin: scenario.adapter }),
  } as any);

  const service = AutomationService.getInstance();
  service.cleanup();
  inputChips.teardown();
  await service.initialize();
  armAutomationSession();

  try {
    const detail = {
      callId: 'err-3',
      functionName: 'sample.fail',
      isError: true,
      result: '<function_result call_id="err-3">TOOL_ERROR: draft present</function_result>',
    };
    deliveries.set(detail, {
      turnId: 'turn-err-3',
      callId: 'err-3',
      adapter: 'Gemini',
      connection: 'connected',
      autoExecute: true,
      autoInsert: true,
      autoSubmit: true,
    });
    document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail }));
    await vi.advanceTimersByTimeAsync(3500);

    expect(scenario.getSubmitCalls()).toBe(0);
    expect(scenario.editor.textContent).toBe('user draft text');
    expect(service.machine.activeTurn?.outcome).toBe('failed');
    expect(service.machine.activeTurn?.reason).toBe('selector_broken');
    const brokenEvent = scenario.events.find(e => e.reason === 'selectorBroken');
    expect(brokenEvent).toBeDefined();
    expect(brokenEvent?.meta?.control).toBe('send');
  } finally {
    inputChips.teardown();
    service.cleanup();
  }
});

function setupGeminiAdapterSubmitHarness(html: string) {
  const originalCheckVisibility = Object.getOwnPropertyDescriptor(Element.prototype, 'checkVisibility');
  Object.defineProperty(Element.prototype, 'checkVisibility', {
    configurable: true,
    writable: true,
    value: () => true,
  });

  vi.stubGlobal('chrome', {
    runtime: {
      sendMessage: vi.fn(async () => undefined),
      getURL: vi.fn((p: string) => p),
    },
    storage: {
      local: {
        get: vi.fn(async () => ({})),
        set: vi.fn(async () => undefined),
      },
    },
  });

  document.body.innerHTML = html;
  const editor = document.querySelector<HTMLElement>('[contenteditable="true"]')!;
  Object.defineProperty(editor, 'innerText', {
    configurable: true,
    get: () => editor.textContent ?? '',
    set: (v: string) => {
      editor.textContent = v;
    },
  });

  const sendBtn = document.querySelector<HTMLButtonElement>('[data-test-id="send-button"]')!;
  const clicks = vi.fn();
  sendBtn.addEventListener('click', clicks);

  const restore = () => {
    if (originalCheckVisibility) {
      Object.defineProperty(Element.prototype, 'checkVisibility', originalCheckVisibility);
    } else {
      delete (Element.prototype as { checkVisibility?: unknown }).checkVisibility;
    }
  };

  return { editor, sendBtn, clicks, restore };
}

it('GeminiAdapter.submitForm({ automatic: true }) submits capped inline fallback referencing an unattached dw-result filename', async () => {
  const { useAppState } = await import('../../pages/content/src/stores/appState');
  const { GeminiAdapter } = await import('../../pages/content/src/plugins/adapters/site-profiles');
  const { inputChips } = await import('../../pages/content/src/services/input-chips');

  const harness = setupGeminiAdapterSubmitHarness(
    '<form><input type="file" multiple><div class="ql-editor textarea new-input-ui" contenteditable="true" role="textbox"></div><button type="button" data-test-id="send-button" aria-label="Send message">Send</button></form>',
  );
  harness.editor.textContent =
    'ERROR: command failed\n_Output truncated. File: dw-result-105-FAILED-dreamwalk-sh.txt._';

  vi.spyOn(useAppState, 'getState').mockReturnValue({
    mcpEnabled: true,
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

  const adapter = new GeminiAdapter();
  await adapter.initialize({} as any);
  await adapter.activate();

  try {
    expect(adapter.getStatus()).toBe('active');
    const submitted = await adapter.submitForm({ automatic: true });
    expect(submitted).toBe(true);
    expect(harness.clicks).toHaveBeenCalledTimes(1);
  } finally {
    await adapter.cleanup();
    inputChips.teardown();
    harness.restore();
  }
});

it('GeminiAdapter.submitForm({ automatic: true }) still blocks submit when a confirmed attachment preview tile is removed', async () => {
  const { useAppState } = await import('../../pages/content/src/stores/appState');
  const { GeminiAdapter } = await import('../../pages/content/src/plugins/adapters/site-profiles');
  const { inputChips } = await import('../../pages/content/src/services/input-chips');

  const fileName = 'dw-result-106-FAILED-sample-fail.txt';
  const harness = setupGeminiAdapterSubmitHarness(
    '<form><div class="previews"></div><input type="file" multiple><div data-test-id="prompt-input" contenteditable="true" role="textbox"></div><button type="button" data-test-id="send-button" aria-label="Send message">Send</button></form>',
  );
  const picker = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(picker, 'files', { writable: true, value: [] });
  picker.addEventListener('change', () => {
    const preview = document.createElement('div');
    preview.className = 'file-preview';
    preview.setAttribute('title', fileName);
    preview.textContent = fileName;
    document.querySelector('.previews')!.append(preview);
  });

  vi.spyOn(useAppState, 'getState').mockReturnValue({
    mcpEnabled: true,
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

  const adapter = new GeminiAdapter();
  await adapter.initialize({} as any);
  await adapter.activate();

  try {
    expect(adapter.getStatus()).toBe('active');
    const attached = await adapter.attachFile(new File(['FAILED'], fileName, { type: 'text/plain' }));
    expect(attached).toBe(true);

    // User removes the confirmed attachment tile and clears the picker before submit.
    document.querySelector('.previews')!.replaceChildren();
    picker.files = [] as unknown as FileList;
    harness.editor.textContent = `Attached ${fileName}`;

    const submitted = await adapter.submitForm({ automatic: true });
    expect(submitted).toBe(false);
    expect(harness.clicks).not.toHaveBeenCalled();
  } finally {
    await adapter.cleanup();
    inputChips.teardown();
    harness.restore();
  }
});

it('GeminiAdapter.getChipAnchors() returns the visible .ql-editor host instead of inner <p> or hidden earlier editor', async () => {
  const { useAppState } = await import('../../pages/content/src/stores/appState');
  const { GeminiAdapter } = await import('../../pages/content/src/plugins/adapters/site-profiles');
  const { inputChips } = await import('../../pages/content/src/services/input-chips');

  const originalCheckVisibility = Object.getOwnPropertyDescriptor(Element.prototype, 'checkVisibility');
  Object.defineProperty(Element.prototype, 'checkVisibility', {
    configurable: true,
    writable: true,
    value(this: Element) {
      return !this.closest('[style*="display:none"]');
    },
  });

  vi.stubGlobal('chrome', {
    runtime: {
      sendMessage: vi.fn(async () => undefined),
      getURL: vi.fn((p: string) => p),
    },
    storage: {
      local: {
        get: vi.fn(async () => ({})),
        set: vi.fn(async () => undefined),
      },
    },
  });

  document.body.innerHTML =
    '<div style="display:none"><div class="ql-editor textarea new-input-ui" contenteditable="true"><p><br></p></div></div>' +
    '<form class="text-input-field">' +
    '<div class="ql-editor textarea new-input-ui" contenteditable="true" role="textbox"><p>user prompt</p></div>' +
    '<button type="button" class="send-button">Send</button>' +
    '</form>';

  const visibleEditor = document.querySelector<HTMLElement>('form .ql-editor')!;

  vi.spyOn(useAppState, 'getState').mockReturnValue({
    mcpEnabled: true,
    preferences: {
      autoExecute: true,
      autoInsert: true,
      autoSubmit: false,
      autoExecuteDelay: 0,
      autoInsertDelay: 0,
      autoSubmitDelay: 0,
      autoDiscovery: true,
    },
  } as any);

  const adapter = new GeminiAdapter();
  await adapter.initialize({} as any);
  await adapter.activate();

  try {
    const anchors = adapter.getChipAnchors();
    expect(anchors?.input).toBe(visibleEditor);
    expect(anchors?.input.contains(visibleEditor)).toBe(true);
  } finally {
    await adapter.cleanup();
    inputChips.teardown();
    if (originalCheckVisibility) {
      Object.defineProperty(Element.prototype, 'checkVisibility', originalCheckVisibility);
    } else {
      delete (Element.prototype as { checkVisibility?: unknown }).checkVisibility;
    }
  }
});

it('GeminiAdapter.findSubmitButton and getChipAnchors().isSubmitTarget match localized ligature Send and reject stop, mic, and outside buttons', async () => {
  const { useAppState } = await import('../../pages/content/src/stores/appState');
  const { GeminiAdapter, SITE_PROFILES } = await import('../../pages/content/src/plugins/adapters/site-profiles');
  const { inputChips } = await import('../../pages/content/src/services/input-chips');

  const originalCheckVisibility = Object.getOwnPropertyDescriptor(Element.prototype, 'checkVisibility');
  Object.defineProperty(Element.prototype, 'checkVisibility', {
    configurable: true,
    writable: true,
    value: () => true,
  });

  vi.stubGlobal('chrome', {
    runtime: {
      sendMessage: vi.fn(async () => undefined),
      getURL: vi.fn((p: string) => p),
    },
    storage: {
      local: {
        get: vi.fn(async () => ({})),
        set: vi.fn(async () => undefined),
      },
    },
  });

  document.body.innerHTML =
    '<div class="input-area-container">' +
    '<div class="text-input-field">' +
    '<div class="ql-editor textarea new-input-ui" contenteditable="true" role="textbox"><p>prompt</p></div>' +
    '<button type="button" class="stop-candidate" aria-label="Dừng"><mat-icon>stop</mat-icon></button>' +
    '<button type="button" class="mic-candidate" aria-label="Mic"><mat-icon>mic</mat-icon></button>' +
    '<button type="button" class="mdc-icon-button submit" aria-label="Gửi tin nhắn"><mat-icon>send</mat-icon></button>' +
    '</div>' +
    '</div>' +
    '<button type="button" class="outside-send" aria-label="Gửi tin nhắn"><mat-icon>send</mat-icon></button>';

  const stopBtn = document.querySelector<HTMLButtonElement>('.stop-candidate')!;
  const micBtn = document.querySelector<HTMLButtonElement>('.mic-candidate')!;
  const submitBtn = document.querySelector<HTMLButtonElement>('.submit')!;
  const outsideBtn = document.querySelector<HTMLButtonElement>('.outside-send')!;

  vi.spyOn(useAppState, 'getState').mockReturnValue({
    mcpEnabled: true,
    preferences: {
      autoExecute: true,
      autoInsert: true,
      autoSubmit: false,
      autoExecuteDelay: 0,
      autoInsertDelay: 0,
      autoSubmitDelay: 0,
      autoDiscovery: true,
    },
  } as any);

  const adapter = new GeminiAdapter();
  await adapter.initialize({} as any);
  await adapter.activate();

  try {
    expect.soft(SITE_PROFILES.gemini.findSubmitButton!(document)).toBe(submitBtn);

    const anchors = adapter.getChipAnchors();
    const isSubmitTarget = (anchors as { isSubmitTarget?: (target: Element) => boolean } | null)?.isSubmitTarget;
    expect.soft(typeof isSubmitTarget).toBe('function');

    if (typeof isSubmitTarget === 'function') {
      expect(isSubmitTarget(submitBtn)).toBe(true);
      expect(isSubmitTarget(submitBtn.querySelector('mat-icon')!)).toBe(true);
      expect(isSubmitTarget(stopBtn)).toBe(false);
      expect(isSubmitTarget(stopBtn.querySelector('mat-icon')!)).toBe(false);
      expect(isSubmitTarget(micBtn)).toBe(false);
      expect(isSubmitTarget(micBtn.querySelector('mat-icon')!)).toBe(false);
      expect(isSubmitTarget(outsideBtn)).toBe(false);
      expect(isSubmitTarget(outsideBtn.querySelector('mat-icon')!)).toBe(false);

      const editor = document.querySelector('.ql-editor')!;
      const area = document.createElement('div');
      area.className = 'input-area';
      editor.before(area);
      area.append(editor);
      expect.soft(SITE_PROFILES.gemini.findSubmitButton!(document)).toBe(submitBtn);
      expect.soft(isSubmitTarget(submitBtn)).toBe(true);

      area.replaceWith(editor);
      submitBtn.disabled = true;
      submitBtn.insertAdjacentHTML(
        'afterend',
        '<gem-icon-button aria-label="Send message"><button type="button">↑</button></gem-icon-button>',
      );
      const arrow = document.querySelector<HTMLButtonElement>('gem-icon-button button')!;
      expect.soft(SITE_PROFILES.gemini.findSubmitButton!(document)).toBe(arrow);
      expect.soft(isSubmitTarget(arrow)).toBe(true);
      arrow.setAttribute('aria-label', 'Microphone');
      expect.soft(SITE_PROFILES.gemini.findSubmitButton!(document)).toBeNull();
      arrow.removeAttribute('aria-label');
      arrow.parentElement!.setAttribute('aria-disabled', 'true');
      expect.soft(SITE_PROFILES.gemini.findSubmitButton!(document)).toBeNull();
      expect.soft(isSubmitTarget(arrow)).toBe(false);

      submitBtn.remove();
      stopBtn.remove();
      micBtn.remove();
      arrow.closest('gem-icon-button')?.remove();
      const field = document.querySelector('.text-input-field')!;
      field.insertAdjacentHTML(
        'beforeend',
        '<div class="send-button-container">' +
          '<button type="button" class="model-selector" aria-haspopup="menu" aria-label="Model selector, current model Neon"><span>Neon</span><mat-icon fonticon="expand_more">expand_more</mat-icon></button>' +
          '<button type="button" aria-label="Microphone"><mat-icon fonticon="mic">mic</mat-icon></button>' +
          '<button type="button" class="mdc-icon-button mat-mdc-icon-button mat-mdc-button-base mat-badge-hidden" aria-label="Send message" aria-disabled="false"><span class="mat-mdc-button-persistent-ripple mdc-icon-button__ripple"></span><gem-icon><mat-icon role="img" data-mat-icon-name="arrow_upward" fonticon="arrow_upward"></mat-icon></gem-icon><span class="mat-mdc-button-touch-target"></span></button>' +
          '</div>',
      );
      const modelBtn = field.querySelector<HTMLButtonElement>('.model-selector')!;
      const realSend = field.querySelector<HTMLButtonElement>('.mat-mdc-icon-button')!;
      expect.soft(SITE_PROFILES.gemini.findSubmitButton!(document)).toBe(realSend);
      expect.soft(isSubmitTarget(realSend)).toBe(true);
      expect.soft(isSubmitTarget(modelBtn)).toBe(false);
      realSend.setAttribute('aria-disabled', 'true');
      expect.soft(SITE_PROFILES.gemini.findSubmitButton!(document)).toBeNull();
    }
  } finally {
    await adapter.cleanup();
    inputChips.teardown();
    if (originalCheckVisibility) {
      Object.defineProperty(Element.prototype, 'checkVisibility', originalCheckVisibility);
    } else {
      delete (Element.prototype as { checkVisibility?: unknown }).checkVisibility;
    }
  }
});
