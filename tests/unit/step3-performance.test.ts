// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eventBus } from '../../pages/content/src/events/event-bus';

const mockCreateRoot = vi.hoisted(() =>
  vi.fn(() => ({
    render: vi.fn(),
    unmount: vi.fn(),
  })),
);

const mockPeekPersistedState = vi.hoisted(() => vi.fn<() => string | null>(() => null));
const mockSetSidebarVisibility = vi.hoisted(() => vi.fn());

vi.mock('react-dom/client', () => ({
  createRoot: mockCreateRoot,
}));

vi.mock('@src/utils/helpers', () => ({
  logMessage: vi.fn(),
}));

vi.mock('@src/utils/shadowDom', () => ({
  injectShadowDomCSS: vi.fn(async () => {}),
  debugShadowDomStyling: vi.fn(),
  applyDarkMode: vi.fn(),
  applyLightMode: vi.fn(),
  injectTailwindToShadowDom: vi.fn(async () => {}),
}));

vi.mock('@src/components/sidebar/styles/sidebar.css', () => ({}));

vi.mock('@src/stores/chromeStateStorage', () => ({
  peekPersistedState: mockPeekPersistedState,
  chromeStateStorage: {
    getItem: vi.fn(async () => null),
    setItem: vi.fn(async () => {}),
    removeItem: vi.fn(async () => {}),
  },
}));

vi.mock('@src/stores/ui.store', () => ({
  initialUserPreferences: {
    isMinimized: false,
    isPushMode: false,
    sidebarWidth: 320,
    autoExecute: false,
    autoInsert: false,
    autoSubmit: false,
  },
  useUIStore: {
    getState: () => ({
      setSidebarVisibility: mockSetSidebarVisibility,
    }),
  },
}));

vi.mock('../../pages/content/src/components/sidebar/Sidebar', () => ({
  default: () => React.createElement('div', { 'data-testid': 'mock-sidebar' }, 'sidebar'),
}));

function readRepoFile(relPath: string): string {
  return readFileSync(resolve(process.cwd(), relPath), 'utf8');
}

beforeEach(() => {
  document.body.innerHTML = '';
  mockCreateRoot.mockClear();
  mockPeekPersistedState.mockReset();
  mockPeekPersistedState.mockReturnValue(null);
  mockSetSidebarVisibility.mockReset();
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (window as any).mcpAdapter;
  delete (window as any).mcpClient;
  delete (window as any).pluginRegistry;
  delete (window as any).activeSidebarManager;
  delete (window as any).navigation;
});

describe('Pillar 1 — delegatedEvents & card handlers', () => {
  it('registers only ONE document-level click listener and ONE scroll listener across many elements', async () => {
    const { onDelegatedClick, onDelegatedScroll, getDelegatedListenerStatus } =
      await import('../../pages/content/src/render_prescript/src/renderer/delegatedEvents');
    const addSpy = vi.spyOn(document, 'addEventListener');
    const before = getDelegatedListenerStatus();

    const elements = Array.from({ length: 20 }, () => {
      const el = document.createElement('button');
      document.body.appendChild(el);
      onDelegatedClick(el, () => {});
      onDelegatedScroll(el, () => {});
      return el;
    });

    expect(elements).toHaveLength(20);
    const clickAdds = addSpy.mock.calls.filter(([type]) => type === 'click');
    const scrollAdds = addSpy.mock.calls.filter(([type]) => type === 'scroll');
    expect(clickAdds.length).toBeLessThanOrEqual(before.clickAttached ? 0 : 1);
    expect(scrollAdds.length).toBeLessThanOrEqual(before.scrollAttached ? 0 : 1);
    expect(getDelegatedListenerStatus()).toEqual({ clickAttached: true, scrollAttached: true });
  });

  it('invokes click handler with exact original MouseEvent preserving isTrusted', async () => {
    const { onDelegatedClick } = await import('../../pages/content/src/render_prescript/src/renderer/delegatedEvents');
    const btn = document.createElement('button');
    document.body.appendChild(btn);

    let received: MouseEvent | undefined;
    onDelegatedClick(btn, ev => {
      received = ev;
    });

    const dispatched = new MouseEvent('click', { bubbles: true, cancelable: true });
    btn.dispatchEvent(dispatched);

    expect(received).toBe(dispatched);
    expect(received?.isTrusted).toBe(false);
  });

  it('respects stopPropagation and stopImmediatePropagation without mutating MouseEvent.prototype', async () => {
    const { onDelegatedClick } = await import('../../pages/content/src/render_prescript/src/renderer/delegatedEvents');
    const protoStop = MouseEvent.prototype.stopPropagation;
    const protoStopImmediate = MouseEvent.prototype.stopImmediatePropagation;

    const header = document.createElement('div');
    header.className = 'function-block-header';
    const buttons = document.createElement('div');
    buttons.className = 'function-buttons';
    const childBtn = document.createElement('button');
    buttons.appendChild(childBtn);
    header.appendChild(buttons);
    document.body.appendChild(header);

    const headerSpy = vi.fn();
    onDelegatedClick(header, headerSpy);
    onDelegatedClick(buttons, e => {
      e.stopPropagation();
    });

    const ev1 = new MouseEvent('click', { bubbles: true });
    childBtn.dispatchEvent(ev1);
    expect(headerSpy).not.toHaveBeenCalled();
    expect(Object.prototype.hasOwnProperty.call(ev1, 'stopPropagation')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(ev1, 'stopImmediatePropagation')).toBe(false);
    expect(MouseEvent.prototype.stopPropagation).toBe(protoStop);
    expect(MouseEvent.prototype.stopImmediatePropagation).toBe(protoStopImmediate);

    // Also verify stopImmediatePropagation stops parent walk cleanly
    onDelegatedClick(childBtn, e => {
      e.stopImmediatePropagation();
    });
    const ev2 = new MouseEvent('click', { bubbles: true });
    childBtn.dispatchEvent(ev2);
    expect(headerSpy).not.toHaveBeenCalled();
    expect(Object.prototype.hasOwnProperty.call(ev2, 'stopImmediatePropagation')).toBe(false);
    expect(MouseEvent.prototype.stopImmediatePropagation).toBe(protoStopImmediate);
  });

  it('resolves non-Element targets (e.g. text nodes) via parentElement', async () => {
    const { onDelegatedClick } = await import('../../pages/content/src/render_prescript/src/renderer/delegatedEvents');
    const btn = document.createElement('button');
    const text = document.createTextNode('Click me');
    btn.appendChild(text);
    document.body.appendChild(btn);

    const handler = vi.fn();
    onDelegatedClick(btn, handler);

    text.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('invokes onDelegatedScroll for the exact scrolled element only (O(1) target lookup)', async () => {
    const { onDelegatedScroll } = await import('../../pages/content/src/render_prescript/src/renderer/delegatedEvents');
    const parent = document.createElement('div');
    const child = document.createElement('div');
    parent.appendChild(child);
    document.body.appendChild(parent);

    const parentScroll = vi.fn();
    const childScroll = vi.fn();
    onDelegatedScroll(parent, parentScroll);
    onDelegatedScroll(child, childScroll);

    const scrollEvent = new Event('scroll', { bubbles: false });
    child.dispatchEvent(scrollEvent);

    expect(childScroll).toHaveBeenCalledTimes(1);
    expect(childScroll).toHaveBeenCalledWith(scrollEvent);
    expect(parentScroll).not.toHaveBeenCalled();
  });

  it('addRawXmlToggle, addExecuteButton, and displayResult attach no inline onclick handlers while remaining interactive', async () => {
    const { addRawXmlToggle, addExecuteButton, displayResult } =
      await import('../../pages/content/src/render_prescript/src/renderer/components');

    const fnBlock = document.createElement('div');
    fnBlock.className = 'function-block';
    fnBlock.setAttribute('data-block-id', 'delegated-card-1');
    const buttons = document.createElement('div');
    buttons.className = 'function-buttons';
    fnBlock.appendChild(buttons);
    document.body.appendChild(fnBlock);

    const rawCall = [
      '{"type":"function_call_start","name":"sample.echo","call_id":42}',
      '{"type":"parameter","key":"message","value":"hi"}',
      '{"type":"function_call_end","call_id":42}',
    ].join('\n');

    const callTool = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'echoed hi' }] });
    (window as any).mcpClient = { isReady: () => true, callTool };

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const insertText = vi.fn().mockResolvedValue(true);
    (window as any).mcpAdapter = {
      capabilities: ['text-insertion'],
      insertText,
    };

    addRawXmlToggle(buttons, rawCall);
    addExecuteButton(buttons, rawCall);

    const rawBtn = buttons.querySelector<HTMLButtonElement>('.raw-toggle')!;
    const execBtn = buttons.querySelector<HTMLButtonElement>('.execute-button')!;
    expect(rawBtn.onclick).toBeNull();
    expect(execBtn.onclick).toBeNull();

    // Raw toggle still works
    rawBtn.click();
    expect(rawBtn.getAttribute('aria-expanded')).toBe('true');

    // Execute button still works (armed session for untrusted jsdom click)
    const { armAutomationSession } = await import('../../pages/content/src/services/automation-batch');
    armAutomationSession();
    execBtn.click();
    await vi.waitFor(() => {
      expect(callTool).toHaveBeenCalledTimes(1);
    });

    // Display result buttons have no inline onclick and remain interactive
    const resultsPanel = document.createElement('div');
    resultsPanel.className = 'function-results-panel';
    resultsPanel.setAttribute('data-call-id', '42');
    resultsPanel.setAttribute('data-function-name', 'sample.echo');
    const loading = document.createElement('div');
    document.body.appendChild(resultsPanel);

    displayResult(resultsPanel, loading, true, { content: [{ type: 'text', text: 'hello delegated' }] }, 5, false);

    const copyBtn = resultsPanel.querySelector<HTMLButtonElement>('.result-copy-button')!;
    const resultToggleBtn = resultsPanel.querySelector<HTMLButtonElement>('.result-toggle')!;
    const resultHeader = resultsPanel.querySelector<HTMLDivElement>('.result-header')!;
    const insertBtn = document.querySelector<HTMLButtonElement>('.insert-result-button')!;

    expect(copyBtn.onclick).toBeNull();
    expect(resultToggleBtn.onclick).toBeNull();
    expect(resultHeader.onclick).toBeNull();
    expect(insertBtn.onclick).toBeNull();

    copyBtn.click();
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith('hello delegated'));

    insertBtn.click();
    await vi.waitFor(() => expect(insertText).toHaveBeenCalledTimes(1));
  });
});

describe('Pillar 2 — Lazy-mounted Sidebar', () => {
  async function freshSidebarManager() {
    vi.resetModules();
    const { SidebarManager } = await import('../../pages/content/src/components/sidebar/SidebarManager');
    const mgr = SidebarManager.getInstance('chatgpt');
    mgr.destroy();
    return SidebarManager.getInstance('chatgpt');
  }

  it('does NOT call initialize() or mount a React root when showWithToolOutputs() runs with default isVisible: false', async () => {
    vi.useFakeTimers();
    mockPeekPersistedState.mockReturnValue(null); // default: mcpEnabled=true, no stored sidebar state -> isVisible=false
    const mgr = await freshSidebarManager();
    const initSpy = vi.spyOn(mgr, 'initialize');

    mgr.showWithToolOutputs();
    await vi.advanceTimersByTimeAsync(700);

    expect(initSpy).not.toHaveBeenCalled();
    expect(mockCreateRoot).not.toHaveBeenCalled();
    expect(mgr.getShadowHost()).toBeNull();
    expect(mgr.getIsVisible()).toBe(false);
    expect(mgr.getIsInitialized()).toBe(true);
    mgr.destroy();
  });

  it('hide() before show() (when shadowHost is null) is a safe no-op', async () => {
    vi.useFakeTimers();
    const mgr = await freshSidebarManager();

    expect(() => mgr.hide()).not.toThrow();
    await vi.advanceTimersByTimeAsync(300);

    expect(mgr.getShadowHost()).toBeNull();
    expect(mockCreateRoot).not.toHaveBeenCalled();
    mgr.destroy();
  });

  it('show() initializes, mounts React root, and sets visible; hide() unmounts root after 200ms while keeping shadowHost hidden', async () => {
    vi.useFakeTimers();
    const mgr = await freshSidebarManager();

    await mgr.show(false);
    await vi.advanceTimersByTimeAsync(80);

    const host = mgr.getShadowHost();
    expect(host).not.toBeNull();
    expect(host!.style.display).toBe('block');
    expect(mockCreateRoot).toHaveBeenCalledTimes(1);
    const firstRoot = mockCreateRoot.mock.results[0]!.value;
    expect(firstRoot.render).toHaveBeenCalled();
    expect((mgr as any).root).not.toBeNull();

    await mgr.hide();
    // Before 200ms fade-out completes, still fading out
    await vi.advanceTimersByTimeAsync(100);
    expect(mgr.getIsVisible()).toBe(false);

    // After 200ms fade-out completes, root is unmounted and host is hidden
    await vi.advanceTimersByTimeAsync(150);
    expect(firstRoot.unmount).toHaveBeenCalledTimes(1);
    expect((mgr as any).root).toBeNull();
    expect(host!.style.display).toBe('none');
    expect(mgr.getShadowHost()).toBe(host);
    mgr.destroy();
  });

  it('rapid hide() followed by show() within 200ms cancels pending unmount and renders without lastRenderTime throttling', async () => {
    vi.useFakeTimers();
    const mgr = await freshSidebarManager();

    await mgr.show(false);
    await vi.advanceTimersByTimeAsync(80);
    const firstRoot = mockCreateRoot.mock.results[0]!.value;
    const renderCountBefore = firstRoot.render.mock.calls.length;
    expect(renderCountBefore).toBeGreaterThanOrEqual(1);

    // Hide then immediately show within 200ms (and within 100ms throttle window)
    await mgr.hide();
    await vi.advanceTimersByTimeAsync(30);
    await mgr.show(false);
    await vi.advanceTimersByTimeAsync(300);

    expect(mgr.getIsVisible()).toBe(true);
    expect(mgr.getShadowHost()!.style.display).toBe('block');
    expect(firstRoot.unmount).not.toHaveBeenCalled();
    expect((mgr as any).root).not.toBeNull();
    expect(firstRoot.render.mock.calls.length).toBeGreaterThan(renderCountBefore);
    mgr.destroy();
  });
});

describe('Pillar 3 — Eliminate idle setInterval polling', () => {
  it('PerformanceMonitor does not call setInterval when enableRuntimeMonitoring is false, and cleans up when true', async () => {
    vi.useFakeTimers();
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    const clearSpy = vi.spyOn(globalThis, 'clearInterval');
    const { PerformanceMonitor } = await import('../../pages/content/src/core/performance');

    const prevMemory = (performance as any).memory;
    Object.defineProperty(performance, 'memory', {
      configurable: true,
      value: { usedJSHeapSize: 100, totalJSHeapSize: 200, jsHeapSizeLimit: 1000 },
    });

    try {
      const prodMonitor = new PerformanceMonitor();
      prodMonitor.initialize(eventBus, { enableRuntimeMonitoring: false } as any);
      expect(intervalSpy).not.toHaveBeenCalled();

      expect(prodMonitor.time('sync-op', () => 42)).toBe(42);
      prodMonitor.mark('m1');
      prodMonitor.mark('m2');
      expect(prodMonitor.measure('diff', 'm1', 'm2')).not.toBeNull();
      expect(prodMonitor.getStats().measurements.length).toBeGreaterThanOrEqual(3);
      expect(() => prodMonitor.cleanup()).not.toThrow();

      const devMonitor = new PerformanceMonitor();
      devMonitor.initialize(eventBus, { enableRuntimeMonitoring: true } as any);
      expect(intervalSpy).toHaveBeenCalledTimes(1);
      devMonitor.cleanup();
      expect(clearSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (prevMemory === undefined) {
        delete (performance as any).memory;
      } else {
        Object.defineProperty(performance, 'memory', { configurable: true, value: prevMemory });
      }
    }
  });

  it('ContextBridge uses throttled visibilitychange/focus listeners instead of a 30s setInterval', async () => {
    vi.useFakeTimers();
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    const docAddSpy = vi.spyOn(document, 'addEventListener');
    const docRemoveSpy = vi.spyOn(document, 'removeEventListener');
    const winAddSpy = vi.spyOn(window, 'addEventListener');
    const winRemoveSpy = vi.spyOn(window, 'removeEventListener');

    const runtimeIdGetter = vi.fn(() => 'ext-id');
    const chromeRuntime: Record<string, any> = {
      getManifest: vi.fn(),
      onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
      sendMessage: vi.fn(),
    };
    Object.defineProperty(chromeRuntime, 'id', { configurable: true, get: runtimeIdGetter });
    vi.stubGlobal('chrome', { runtime: chromeRuntime });

    const { ContextBridge } = await import('../../pages/content/src/core/context-bridge');
    const bridge = new ContextBridge();
    bridge.initialize();

    expect(intervalSpy).not.toHaveBeenCalled();
    expect(docAddSpy).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
    expect(winAddSpy).toHaveBeenCalledWith('focus', expect.any(Function));

    const callsAfterInit = runtimeIdGetter.mock.calls.length;
    // Within throttle window -> no extra health check
    window.dispatchEvent(new Event('focus'));
    expect(runtimeIdGetter.mock.calls.length).toBe(callsAfterInit);

    // After HEALTH_CHECK_INTERVAL (30s) -> focus triggers check
    await vi.advanceTimersByTimeAsync(30_000);
    window.dispatchEvent(new Event('focus'));
    expect(runtimeIdGetter.mock.calls.length).toBeGreaterThan(callsAfterInit);

    const callsAfterFocus = runtimeIdGetter.mock.calls.length;
    // Hidden visibilitychange does NOT trigger check even after 30s
    await vi.advanceTimersByTimeAsync(30_000);
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(runtimeIdGetter.mock.calls.length).toBe(callsAfterFocus);

    // Visible visibilitychange DOES trigger check
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(runtimeIdGetter.mock.calls.length).toBeGreaterThan(callsAfterFocus);

    bridge.cleanup();
    expect(docRemoveSpy).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
    expect(winRemoveSpy).toHaveBeenCalledWith('focus', expect.any(Function));
  });

  it('McpClient skips mcp:heartbeat while document.hidden is true and sends immediately when visible again', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('chrome', {
      runtime: {
        id: 'ext-id',
        getManifest: vi.fn(),
        onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
        sendMessage: vi.fn(),
      },
    });
    const { contextBridge } = await import('../../pages/content/src/core/context-bridge');
    const sendSpy = vi.spyOn(contextBridge, 'sendMessage').mockResolvedValue({});
    const { mcpClient } = await import('../../pages/content/src/core/mcp-client');

    (mcpClient as any).stopHeartbeat();
    sendSpy.mockClear();

    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    (mcpClient as any).startHeartbeat();

    await vi.advanceTimersByTimeAsync(30_000);
    expect(sendSpy.mock.calls.filter(([, type]) => type === 'mcp:heartbeat')).toHaveLength(0);

    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    document.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();
    expect(sendSpy.mock.calls.filter(([, type]) => type === 'mcp:heartbeat')).toHaveLength(1);

    (mcpClient as any).stopHeartbeat();
    sendSpy.mockClear();
    document.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();
    expect(sendSpy.mock.calls.filter(([, type]) => type === 'mcp:heartbeat')).toHaveLength(0);
  });

  it('GeminiAdapter uses popstate/hashchange/navigation listeners instead of setInterval and cleans them up', async () => {
    vi.useFakeTimers();
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    const navTarget = new EventTarget();
    (window as any).navigation = navTarget;

    const { GeminiAdapter } = await import('../../pages/content/src/plugins/adapters/gemini.adapter');
    const adapter = new GeminiAdapter();
    const onPageChanged = vi.fn();
    adapter.onPageChanged = onPageChanged;

    const ctx = {
      eventBus,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      utils: {},
    } as any;

    await adapter.initialize(ctx);
    expect(intervalSpy).not.toHaveBeenCalled();

    window.history.pushState({}, '', '/app/chat-1');
    window.dispatchEvent(new PopStateEvent('popstate'));
    expect(onPageChanged).toHaveBeenCalledTimes(1);

    window.history.pushState({}, '', '/app/chat-2#section');
    window.dispatchEvent(new Event('hashchange'));
    expect(onPageChanged).toHaveBeenCalledTimes(2);

    window.history.pushState({}, '', '/app/chat-3');
    navTarget.dispatchEvent(new Event('navigatesuccess'));
    expect(onPageChanged).toHaveBeenCalledTimes(3);

    await adapter.cleanup();
    window.history.pushState({}, '', '/app/chat-4');
    window.dispatchEvent(new PopStateEvent('popstate'));
    window.dispatchEvent(new Event('hashchange'));
    navTarget.dispatchEvent(new Event('navigatesuccess'));
    expect(onPageChanged).toHaveBeenCalledTimes(3);
  });

  it('static check: mcpPopover uses useUIStore without polling and index.ts gates scopeWatchTimer to ephemeral paths', () => {
    const popoverSrc = readRepoFile('pages/content/src/components/mcpPopover/mcpPopover.tsx');
    expect(popoverSrc).not.toMatch(/setInterval\s*\(\s*checkSidebarVisibility/);
    expect(popoverSrc).toContain('useUIStore');

    const indexSrc = readRepoFile('pages/content/src/index.ts');
    expect(indexSrc).not.toMatch(
      /const\s+scopeWatchTimer\s*=\s*window\.setInterval\s*\(\s*checkScopePromotion\s*,\s*500\s*\)/,
    );
  });
});

describe('Pillar 4 — Conditional Zustand withDevtools middleware', () => {
  it('returns the exact same initializer reference when disabled and wraps via devtools when enabled', async () => {
    const { isDevtoolsEnabled, withDevtools } = await import('../../pages/content/src/stores/withDevtools');
    expect(isDevtoolsEnabled(false)).toBe(false);
    expect(isDevtoolsEnabled(true)).toBe(true);

    const initializer = (set: any) => ({ count: 0, inc: () => set((s: any) => ({ count: s.count + 1 })) });
    expect(withDevtools(initializer, { name: 'TestStore' }, false)).toBe(initializer);
    expect(withDevtools(initializer, { name: 'TestStore' }, true)).not.toBe(initializer);
  });

  it('static check: all 6 content stores use withDevtools and do not call raw devtools(', () => {
    const stores = [
      'pages/content/src/stores/ui.store.ts',
      'pages/content/src/stores/app.store.ts',
      'pages/content/src/stores/adapter.store.ts',
      'pages/content/src/stores/connection.store.ts',
      'pages/content/src/stores/tool.store.ts',
      'pages/content/src/stores/config.store.ts',
    ];
    for (const file of stores) {
      const src = readRepoFile(file);
      expect(src, `${file} should use withDevtools`).toContain('withDevtools(');
      expect(src, `${file} should not call raw devtools(`).not.toMatch(/(?<!with)devtools\s*\(/);
    }
  });
});
