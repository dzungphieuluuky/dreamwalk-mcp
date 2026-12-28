// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://www.google.com/search?q=fixture&udm=50"}
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const renderedCards = new Map<string, HTMLElement>();
  let blockSeq = 0;
  let hydrated = true;
  let adapterRef: any = null;
  let appInitImpl: () => Promise<void> = async () => {};
  let disarmImpl: () => void = () => {};

  const renderFunctionCall = vi.fn((source: Element, _state: unknown, allowAuto?: boolean) => {
    const id = `mock-block-${++blockSeq}`;
    (source as HTMLElement).dataset.blockId = id;
    const card = document.createElement('div');
    card.className = 'function-block';
    card.dataset.blockId = id;
    card.dataset.allowAuto = String(Boolean(allowAuto));
    (card as any)._mcpSource = source;
    const warning = document.createElement('div');
    warning.className = 'literal-error';
    card.appendChild(warning);
    renderedCards.set(id, card);
    return true;
  });

  return {
    renderedCards,
    renderFunctionCall,
    getHydrated: () => hydrated,
    setHydrated: (v: boolean) => {
      hydrated = v;
    },
    getAdapter: () => adapterRef,
    setAdapter: (a: any) => {
      adapterRef = a;
    },
    setAppInitImpl: (fn: () => Promise<void>) => {
      appInitImpl = fn;
    },
    setDisarmImpl: (fn: () => void) => {
      disarmImpl = fn;
    },
    applicationInit: vi.fn(async () => {
      await appInitImpl();
    }),
    applicationCleanup: vi.fn(async () => {}),
    initializeAllServices: vi.fn(async () => {}),
    cleanupAllServices: vi.fn(async () => {
      disarmImpl();
    }),
    waitForExecutionHistory: vi.fn(async () => {}),
    getExecutedFunctionsForCurrentUrl: vi.fn(() => []),
    mcpClient: {
      initialize: vi.fn(),
      cleanup: vi.fn(),
      isReady: vi.fn(() => true),
      callTool: vi.fn(async () => 'ok'),
      resolveToolName: vi.fn((name: string) => name),
    },
    pluginRegistry: {
      getActivePlugin: vi.fn(() => adapterRef),
    },
    startThemeMonitoring: vi.fn(),
    stopThemeMonitoring: vi.fn(),
    destroyAllCardHosts: vi.fn(),
    cardStyle: vi.fn(),
    cancelTurn: vi.fn(),
  };
});

vi.mock('../../packages/ui-cards/src/card-host', () => ({
  cardStyle: mocks.cardStyle,
  createCardHost: vi.fn(),
  getCardHost: vi.fn(),
  getCardHostByElement: vi.fn(),
  getAllCardHosts: vi.fn(() => []),
  destroyCardHost: vi.fn(),
  destroyAllCardHosts: mocks.destroyAllCardHosts,
}));

vi.mock('../../pages/content/src/core/index', () => ({
  applicationInit: mocks.applicationInit,
  applicationCleanup: mocks.applicationCleanup,
}));

vi.mock('../../pages/content/src/core/runtime-bridge', () => ({
  runtimeBridge: mocks.mcpClient,
  contextBridge: mocks.mcpClient,
  mcpClient: mocks.mcpClient,
}));

vi.mock('../../pages/content/src/plugins/adapter-controller', async importOriginal => {
  const actual = await importOriginal<typeof import('../../pages/content/src/plugins/adapter-controller')>();
  return {
    ...actual,
    adapterController: mocks.pluginRegistry,
    pluginRegistry: mocks.pluginRegistry,
  };
});

vi.mock('../../pages/content/src/services', () => ({
  initializeAllServices: mocks.initializeAllServices,
  cleanupAllServices: mocks.cleanupAllServices,
}));

vi.mock('../../pages/content/src/services/automation.service', () => ({
  automationService: {
    cancelTurn: mocks.cancelTurn,
  },
}));

vi.mock('../../pages/content/src/render_prescript/src/renderer', () => ({
  renderFunctionCall: mocks.renderFunctionCall,
  renderedFunctionBlocks: mocks.renderedCards,
  styles: '',
}));

vi.mock('../../pages/content/src/render_prescript/src/utils/themeDetector', () => ({
  startThemeMonitoring: mocks.startThemeMonitoring,
  stopThemeMonitoring: mocks.stopThemeMonitoring,
}));

vi.mock('../../pages/content/src/render_prescript/src/mcpexecute/storage', async importOriginal => {
  const actual =
    await importOriginal<typeof import('../../pages/content/src/render_prescript/src/mcpexecute/storage')>();
  return {
    ...actual,
    waitForExecutionHistory: mocks.waitForExecutionHistory,
    isExecutionHistoryHydrated: () => mocks.getHydrated(),
    getExecutedFunctionsForCurrentUrl: mocks.getExecutedFunctionsForCurrentUrl,
  };
});

import { watchGoogleMode } from '../../pages/content/src/google-mode';
import { GoogleRequest } from '../../pages/content/src/google-request';
import { GoogleAIModeAdapter } from '../../pages/content/src/plugins/adapters/google-ai-mode.adapter';
import {
  armAutomationSession,
  automationBatch,
  disarmAutomationSession,
  isAutomationArmed,
  retireAutomationBatch,
} from '../../pages/content/src/services/automation-batch';
import { addExecuteButton } from '../../pages/content/src/render_prescript/src/renderer/components';
import { updateHistoryPanel } from '../../pages/content/src/render_prescript/src/renderer/functionHistory';

mocks.setDisarmImpl(disarmAutomationSession);

type RecordedListener = {
  target: EventTarget;
  type: string;
  listener: EventListenerOrEventListenerObject;
  options?: boolean | AddEventListenerOptions;
};

let recordedListeners: RecordedListener[] = [];
let activeDispose: (() => void) | undefined;
let navTarget: EventTarget;
let navType: 'navigate' | 'reload' | 'back_forward' = 'navigate';
let sendMessageMock: ReturnType<typeof vi.fn>;
let origCheckVisibility: typeof Element.prototype.checkVisibility | undefined;

let trustNextEvent = false;
const listenerWrapMap = new WeakMap<EventListenerOrEventListenerObject, EventListenerOrEventListenerObject>();

function wrapListenerForTrust(listener: EventListenerOrEventListenerObject): EventListenerOrEventListenerObject {
  const existing = listenerWrapMap.get(listener);
  if (existing) return existing;
  const wrapped: EventListener = ev => {
    const passed = trustNextEvent
      ? new Proxy(ev, {
          get(target, prop) {
            if (prop === 'isTrusted') return true;
            const value = Reflect.get(target, prop, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        })
      : ev;
    if (typeof listener === 'function') listener(passed);
    else listener.handleEvent(passed);
  };
  listenerWrapMap.set(listener, wrapped);
  return wrapped;
}

const origAddEventListener = EventTarget.prototype.addEventListener;
const origRemoveEventListener = EventTarget.prototype.removeEventListener;
EventTarget.prototype.addEventListener = function (type, listener, options) {
  if (!listener) return origAddEventListener.call(this, type, listener, options);
  return origAddEventListener.call(this, type, wrapListenerForTrust(listener), options);
};
EventTarget.prototype.removeEventListener = function (type, listener, options) {
  if (!listener) return origRemoveEventListener.call(this, type, listener, options);
  return origRemoveEventListener.call(this, type, listenerWrapMap.get(listener) ?? listener, options);
};

function dispatchTrusted(target: EventTarget, event: Event): boolean {
  trustNextEvent = true;
  try {
    return target.dispatchEvent(event);
  } finally {
    trustNextEvent = false;
  }
}

function mountComposer(): {
  composer: HTMLDivElement;
  input: HTMLTextAreaElement;
  send: HTMLButtonElement;
} {
  document.querySelector('.esoFne')?.remove();
  const composer = document.createElement('div');
  composer.className = 'esoFne';
  const input = document.createElement('textarea');
  input.className = 'ITIRGe';
  input.placeholder = 'Ask anything';
  const plus = document.createElement('button');
  plus.className = 'uMMzHc';
  plus.setAttribute('aria-haspopup', 'menu');
  plus.setAttribute('aria-label', 'Add files, tools, and select a model');
  const send = document.createElement('button');
  send.dataset.xid = 'input-plate-send-button';
  send.setAttribute('aria-label', 'Send');
  composer.append(input, plus, send);
  document.body.appendChild(composer);
  return { composer, input, send };
}

function appendReply(callId: number, message = `msg-${callId}`, complete = true): HTMLPreElement {
  const main = document.querySelector('main') || document.body.appendChild(document.createElement('main'));
  const turn = document.createElement('div');
  turn.dataset.containerId = 'main-col';
  const container = document.createElement('div');
  container.className = 'aiModeUiCodeBlock__Container';
  container.setAttribute('data-complete', String(complete));
  const pre = document.createElement('pre');
  const code = document.createElement('code');
  code.textContent = [
    `{"type":"function_call_start","name":"sample.echo","call_id":${callId}}`,
    `{"type":"parameter","key":"message","value":${JSON.stringify(message)}}`,
    `{"type":"function_call_end","call_id":${callId}}`,
  ].join('\n');
  pre.appendChild(code);
  container.appendChild(pre);
  turn.appendChild(container);
  main.appendChild(turn);
  return pre;
}

function navigateTo(nextUrl: string, mode: 'replace' | 'push' = 'replace') {
  if (mode === 'push') history.pushState({}, '', nextUrl);
  else history.replaceState({}, '', nextUrl);
  navTarget.dispatchEvent(new Event('currententrychange'));
}

async function flush(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

function startWatcher() {
  const originals = new Map<EventTarget, typeof EventTarget.prototype.addEventListener>();
  const targets: EventTarget[] = [window, document, navTarget];
  for (const target of targets) {
    const orig = target.addEventListener.bind(target);
    originals.set(target, orig);
    target.addEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | AddEventListenerOptions,
    ) => {
      if (listener) recordedListeners.push({ target, type, listener, options });
      return orig(type, listener, options);
    }) as typeof EventTarget.prototype.addEventListener;
  }
  let maybeDispose: unknown;
  try {
    maybeDispose = watchGoogleMode();
  } finally {
    for (const [target, orig] of originals.entries()) {
      target.addEventListener = orig;
    }
  }
  if (typeof maybeDispose === 'function') {
    activeDispose = maybeDispose as () => void;
  }
}

describe('Google AI Mode auto-execute lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    recordedListeners = [];
    activeDispose = undefined;
    navType = 'navigate';
    mocks.setHydrated(true);
    mocks.setAppInitImpl(async () => {});
    mocks.renderedCards.clear();
    mocks.renderFunctionCall.mockClear();
    mocks.applicationInit.mockClear();
    mocks.applicationCleanup.mockClear();
    mocks.initializeAllServices.mockClear();
    mocks.cleanupAllServices.mockClear();
    mocks.waitForExecutionHistory.mockClear();
    mocks.getExecutedFunctionsForCurrentUrl.mockClear();
    mocks.mcpClient.initialize.mockClear();
    mocks.mcpClient.cleanup.mockClear();
    mocks.mcpClient.callTool.mockClear();
    mocks.startThemeMonitoring.mockClear();
    mocks.stopThemeMonitoring.mockClear();
    mocks.destroyAllCardHosts.mockClear();
    mocks.cardStyle.mockClear();
    mocks.cancelTurn.mockClear();
    disarmAutomationSession();
    retireAutomationBatch();
    document.body.replaceChildren();
    history.replaceState({}, '', 'https://www.google.com/search?q=fixture&udm=50&mstk=A');

    origCheckVisibility = Element.prototype.checkVisibility;
    Element.prototype.checkVisibility = function () {
      if (!this.isConnected) return false;
      if (this instanceof HTMLElement && (this.hidden || this.style.display === 'none')) return false;
      return true;
    };

    navTarget = new EventTarget();
    Object.defineProperty(window, 'navigation', {
      value: navTarget,
      configurable: true,
      writable: true,
    });

    vi.spyOn(performance, 'getEntriesByType').mockImplementation((type: string) => {
      if (type === 'navigation') return [{ type: navType } as PerformanceNavigationTiming];
      return [];
    });

    sendMessageMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: sendMessageMock,
        lastError: undefined,
      },
    });

    const adapter = new GoogleAIModeAdapter();
    adapter.mount = vi.fn();
    (adapter as any).requestCorrection = vi.fn(async () => true);
    mocks.setAdapter(adapter);
  });

  afterEach(() => {
    try {
      activeDispose?.();
    } catch {
      // ignore teardown errors
    }
    window.dispatchEvent(new Event('pagehide'));
    for (const { target, type, listener, options } of recordedListeners) {
      target.removeEventListener(type, listener, options);
    }
    recordedListeners = [];
    activeDispose = undefined;
    disarmAutomationSession();
    retireAutomationBatch();
    document.body.replaceChildren();
    if (origCheckVisibility) Element.prototype.checkVisibility = origCheckVisibility;
    else delete (Element.prototype as { checkVisibility?: unknown }).checkVisibility;
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('passes allowAuto=true on unarmed fresh page and allowAuto=false on reload', async () => {
    // Fresh unarmed page: allowAuto should be true so functionBlock renders "Paused · Click Run" instead of "Ready".
    mountComposer();
    startWatcher();
    await flush(50);

    appendReply(1, 'fresh-unarmed');
    await flush(400);

    expect(isAutomationArmed()).toBe(false);
    expect(mocks.renderFunctionCall).toHaveBeenCalled();
    expect(mocks.renderFunctionCall.mock.calls.at(-1)?.[2]).toBe(true);

    // Tear down and test reloaded page.
    window.dispatchEvent(new Event('pagehide'));
    for (const { target, type, listener, options } of recordedListeners) {
      target.removeEventListener(type, listener, options);
    }
    recordedListeners = [];
    document.body.replaceChildren();
    mocks.renderFunctionCall.mockClear();

    navType = 'reload';
    mountComposer();
    startWatcher();
    await flush(50);

    appendReply(2, 'reloaded-block');
    await flush(400);

    expect(mocks.renderFunctionCall).toHaveBeenCalled();
    expect(mocks.renderFunctionCall.mock.calls.at(-1)?.[2]).toBe(false);
  });

  it('keeps armed without teardown on same-conversation query/hash update without composer remount', async () => {
    mountComposer();
    armAutomationSession(location.href);
    startWatcher();
    await flush(50);
    mocks.cleanupAllServices.mockClear();

    navigateTo('https://www.google.com/search?q=fixture&udm=50&mstk=B&csuir=1#top');
    await flush(50);

    expect(mocks.cleanupAllServices).not.toHaveBeenCalled();
    expect(isAutomationArmed()).toBe(true);

    appendReply(10, 'same-conv-no-remount');
    await flush(400);

    expect(automationBatch().googleRequest?.navigated).toBe(false);
    expect(mocks.renderFunctionCall).toHaveBeenCalled();
    expect(mocks.renderFunctionCall.mock.calls.at(-1)?.[2]).toBe(true);
  });

  it('preserves armed state and navigated=false across same-conversation query update with composer remount', async () => {
    mountComposer();
    armAutomationSession(location.href);
    startWatcher();
    await flush(50);
    mocks.cleanupAllServices.mockClear();

    history.replaceState({}, '', 'https://www.google.com/search?q=fixture&udm=50&mstk=B');
    mountComposer();
    navTarget.dispatchEvent(new Event('currententrychange'));
    await flush(50);

    expect(mocks.cleanupAllServices).toHaveBeenCalledTimes(1);
    expect(isAutomationArmed()).toBe(true);

    appendReply(11, 'same-conv-remount');
    await flush(400);

    expect(automationBatch().googleRequest?.navigated).toBe(false);
    expect(mocks.renderFunctionCall).toHaveBeenCalled();
    expect(mocks.renderFunctionCall.mock.calls.at(-1)?.[2]).toBe(true);
  });

  it('completes initialization and mounts observeAnswers when mstk changes during async applicationInit', async () => {
    let resolveInit!: () => void;
    mocks.setAppInitImpl(
      () =>
        new Promise<void>(resolve => {
          resolveInit = resolve;
        }),
    );

    mountComposer();
    armAutomationSession(location.href);
    startWatcher();
    await flush(0);

    // URL changes mstk while applicationInit is still pending.
    navigateTo('https://www.google.com/search?q=fixture&udm=50&mstk=ASYNC_TOKEN');
    resolveInit();
    await flush(50);

    expect(isAutomationArmed()).toBe(true);

    appendReply(12, 'after-async-init');
    await flush(400);

    expect(mocks.renderFunctionCall).toHaveBeenCalled();
    expect(mocks.renderFunctionCall.mock.calls.at(-1)?.[2]).toBe(true);
  });

  it.each(['https://www.google.com/webhp?udm=50', 'https://www.google.com/search?udm=50&aep=11'])(
    'promotes ephemeral %s -> concrete search without teardown and sends promote message',
    async startUrl => {
      history.replaceState({}, '', startUrl);
      mountComposer();
      armAutomationSession(startUrl);
      startWatcher();
      await flush(50);
      mocks.cleanupAllServices.mockClear();
      sendMessageMock.mockClear();

      navigateTo('https://www.google.com/search?q=first&udm=50&mstk=A');
      await flush(50);

      expect(mocks.cleanupAllServices).not.toHaveBeenCalled();
      expect(isAutomationArmed()).toBe(true);
      expect(sendMessageMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'mcp:promote-execution-scope',
        }),
      );
    },
  );

  it.each(['click', 'enter'] as const)(
    'preserves armed state and resets request on trusted follow-up prompt (%s) when Google updates q=',
    async via => {
      history.replaceState({}, '', 'https://www.google.com/search?q=first&udm=50&mstk=A');
      const { input, send } = mountComposer();
      armAutomationSession(location.href);
      startWatcher();
      await flush(50);

      const priorReply = appendReply(20, 'prior-turn');
      await flush(400);
      expect(mocks.renderFunctionCall).toHaveBeenCalled();
      const priorText = priorReply.textContent;
      mocks.renderFunctionCall.mockClear();

      input.value = 'go for 5867';
      if (via === 'click') {
        dispatchTrusted(send, new MouseEvent('click', { bubbles: true, cancelable: true }));
      } else {
        dispatchTrusted(input, new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      }
      input.value = '';
      navigateTo('https://www.google.com/search?q=go+for+5867&udm=50&mstk=B', 'push');
      await flush(50);

      expect(isAutomationArmed()).toBe(true);

      // Re-displaying the prior turn text must stay manual (in history).
      appendReply(20, 'prior-turn');
      expect(document.querySelector('[data-container-id="main-col"] pre')?.textContent).toBe(priorText);
      await flush(400);
      expect(mocks.renderFunctionCall.mock.calls.at(-1)?.[2]).toBe(false);
      mocks.renderFunctionCall.mockClear();

      // Fresh follow-up reply must render with allowAuto=true and navigated=false.
      appendReply(21, 'followup-turn');
      await flush(400);
      expect(automationBatch().googleRequest?.navigated).toBe(false);
      expect(mocks.renderFunctionCall.mock.calls.at(-1)?.[2]).toBe(true);
    },
  );

  describe('negative security cases', () => {
    it('disarms and sets navigated=true on unprompted q change', async () => {
      history.replaceState({}, '', 'https://www.google.com/search?q=first&udm=50');
      mountComposer();
      armAutomationSession(location.href);
      startWatcher();
      await flush(50);

      navigateTo('https://www.google.com/search?q=other&udm=50', 'push');
      await flush(50);

      expect(isAutomationArmed()).toBe(false);
      appendReply(30, 'after-unprompted-nav');
      await flush(400);
      expect(automationBatch().googleRequest?.navigated).toBe(true);
    });

    it('keeps unarmed tab disarmed after a trusted follow-up prompt', async () => {
      history.replaceState({}, '', 'https://www.google.com/search?q=first&udm=50');
      const { input, send } = mountComposer();
      startWatcher();
      await flush(50);

      input.value = 'follow up while disarmed';
      dispatchTrusted(send, new MouseEvent('click', { bubbles: true, cancelable: true }));
      input.value = '';
      navigateTo('https://www.google.com/search?q=follow+up+while+disarmed&udm=50', 'push');
      await flush(50);

      expect(isAutomationArmed()).toBe(false);
    });

    it('clears pending follow-up on trusted user input after ignored Enter so subsequent q change disarms', async () => {
      history.replaceState({}, '', 'https://www.google.com/search?q=first&udm=50');
      const { input } = mountComposer();
      armAutomationSession(location.href);
      startWatcher();
      await flush(50);

      input.value = 'ignored enter draft';
      dispatchTrusted(input, new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      // Trusted edit interrupts/clears pending follow-up.
      input.value = 'changed draft';
      dispatchTrusted(input, new Event('input', { bubbles: true }));

      navigateTo('https://www.google.com/search?q=other&udm=50', 'push');
      await flush(50);

      expect(isAutomationArmed()).toBe(false);
    });

    it('clears pending follow-up, marks request.restored=true, and disarms on popstate', async () => {
      history.replaceState({}, '', 'https://www.google.com/search?q=first&udm=50');
      const { input, send } = mountComposer();
      armAutomationSession(location.href);
      startWatcher();
      await flush(50);

      input.value = 'prompt before back';
      dispatchTrusted(send, new MouseEvent('click', { bubbles: true, cancelable: true }));
      history.replaceState({}, '', 'https://www.google.com/search?q=other&udm=50');
      window.dispatchEvent(new PopStateEvent('popstate'));
      await flush(50);

      expect(isAutomationArmed()).toBe(false);
      appendReply(31, 'after-popstate');
      await flush(400);
      expect(automationBatch().googleRequest?.restored).toBe(true);
    });
  });

  it('does not swallow an unrendered fresh reply into history on composer remount within 350ms debounce', async () => {
    mountComposer();
    armAutomationSession(location.href);
    startWatcher();
    await flush(50);

    // First turn completes and renders (>350ms) so it enters rendered history.
    appendReply(40, 'already-rendered');
    await flush(400);
    expect(mocks.renderFunctionCall.mock.calls.at(-1)?.[2]).toBe(true);
    mocks.renderFunctionCall.mockClear();

    // Second turn becomes complete, then composer remounts after 50ms (before 350ms debounce fires).
    appendReply(41, 'fresh-unrendered');
    await flush(50);
    mountComposer();
    await flush(500);

    expect(mocks.renderFunctionCall).toHaveBeenCalled();
    expect(mocks.renderFunctionCall.mock.calls.at(-1)?.[2]).toBe(true);
  });

  it('clears batch.googleRequest.restored on manual Run click and manual history rerun', async () => {
    const batch = automationBatch();
    batch.validTurn = () => true;
    batch.googleRequest = new GoogleRequest(true);
    (window as any).mcpClient = mocks.mcpClient;

    // Manual Run in components.ts
    const fnBlock1 = document.createElement('div');
    fnBlock1.className = 'function-block';
    const btnWrap = document.createElement('div');
    btnWrap.className = 'function-buttons';
    fnBlock1.appendChild(btnWrap);
    document.body.appendChild(fnBlock1);

    const raw = [
      '{"type":"function_call_start","name":"sample.echo","call_id":50}',
      '{"type":"parameter","key":"message","value":"hi"}',
      '{"type":"function_call_end","call_id":50}',
    ].join('\n');
    addExecuteButton(btnWrap, raw);

    const runBtn = btnWrap.querySelector<HTMLButtonElement>('.execute-button')!;
    dispatchTrusted(runBtn, new MouseEvent('click', { bubbles: true, cancelable: true }));
    await flush(0);

    expect(isAutomationArmed()).toBe(true);
    expect(batch.googleRequest.restored).toBe(false);

    // Manual rerun in functionHistory.ts
    disarmAutomationSession();
    batch.googleRequest = new GoogleRequest(true);

    const fnBlock2 = document.createElement('div');
    fnBlock2.className = 'function-block';
    const historyPanel = document.createElement('div');
    historyPanel.className = 'function-history-panel';
    fnBlock2.appendChild(historyPanel);
    document.body.appendChild(fnBlock2);

    updateHistoryPanel(
      historyPanel,
      {
        functionName: 'sample.echo',
        callId: '51',
        params: { message: 'again' },
        contentSignature: 'sig-51',
        executedAt: Date.now(),
      },
      mocks.mcpClient,
    );

    const rerunBtn = historyPanel.querySelector<HTMLButtonElement>('.function-reexecute-button')!;
    dispatchTrusted(rerunBtn, new MouseEvent('click', { bubbles: true, cancelable: true }));
    await flush(0);

    expect(isAutomationArmed()).toBe(true);
    expect(batch.googleRequest.restored).toBe(false);
  });
});
