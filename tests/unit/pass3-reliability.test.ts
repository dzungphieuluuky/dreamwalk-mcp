// @vitest-environment jsdom
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as mcpClientIndex from '../../chrome-extension/src/mcpclient/index';
import { LEGACY, ProtocolError } from '../../packages/core-protocol/src/client';
import { SseTransport } from '../../packages/core-protocol/src/sse-transport';
import { MCPPopover, type MCPToggleState } from '../../pages/content/src/components/mcpPopover/mcpPopover';
import { GeminiAdapter } from '../../pages/content/src/plugins/adapters/site-profiles';
import type { PluginContext } from '../../pages/content/src/plugins/adapter-controller';
import {
  clearAllStreamTimers,
  progressiveUpdateTimer,
  startProgressiveUpdates,
} from '../../pages/content/src/render_prescript/src/observer/streamObserver';
import { AutomationService } from '../../pages/content/src/services/automation.service';
import { useAdapterStore } from '../../pages/content/src/stores/appState';
import { initialUserPreferences, useUIStore } from '../../pages/content/src/stores/appState';

// Mock mcp-client singleton to prevent ContextBridge initialization and background intervals at import time.
vi.mock('../../pages/content/src/core/runtime-bridge', () => ({
  mcpClient: {
    getConnectionStatus: () => 'disconnected',
    isConnected: () => false,
    on: vi.fn(() => () => {}),
    off: vi.fn(),
    connect: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    refreshTools: vi.fn(async () => []),
  },
}));

// Controllable intercept for react-dom/client createRoot so MCPPopover tests still use the real createRoot.
const rootMock = vi.hoisted(() => ({
  intercept: false,
  createRootSpy: vi.fn(),
  renderSpy: vi.fn(),
  unmountSpy: vi.fn(),
}));

vi.mock('react-dom/client', async () => {
  const actual = await vi.importActual<typeof import('react-dom/client')>('react-dom/client');
  return {
    ...actual,
    createRoot: (...args: Parameters<typeof actual.createRoot>) => {
      if (rootMock.intercept) {
        rootMock.createRootSpy(...args);
        return {
          render: rootMock.renderSpy,
          unmount: rootMock.unmountSpy,
        } as unknown as Root;
      }
      return actual.createRoot(...args);
    },
  };
});

function makeToggleStateManager(initial: Partial<MCPToggleState> = {}) {
  const state: MCPToggleState = {
    mcpEnabled: true,
    autoInsert: false,
    autoSubmit: false,
    autoExecute: false,
    ...initial,
  };
  return {
    getState: () => ({ ...state }),
    setMCPEnabled: (enabled: boolean) => {
      state.mcpEnabled = enabled;
    },
    setAutoInsert: (enabled: boolean) => {
      state.autoInsert = enabled;
    },
    setAutoSubmit: (enabled: boolean) => {
      state.autoSubmit = enabled;
    },
    setAutoExecute: (enabled: boolean) => {
      state.autoExecute = enabled;
    },
    updateUI: vi.fn(),
  };
}

function makeFakePluginContext(): PluginContext {
  const listeners = new Map<string, Set<(...args: any[]) => void>>();
  return {
    eventBus: {
      emit: vi.fn((event, data) => {
        listeners.get(event)?.forEach(cb => cb(data));
      }),
      on: vi.fn((event, cb) => {
        let set = listeners.get(event);
        if (!set) {
          set = new Set();
          listeners.set(event, set);
        }
        set.add(cb);
        return () => set!.delete(cb);
      }),
      once: vi.fn(() => () => {}),
      off: vi.fn((event, cb) => {
        listeners.get(event)?.delete(cb);
      }),
    },
    stores: {
      connection: {} as any,
      tool: {} as any,
      ui: useUIStore,
      adapter: useAdapterStore,
    },
    utils: {} as PluginContext['utils'],
    chrome: (globalThis as any).chrome,
    logger: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
  };
}

function createControllableSseStream() {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
    cancel() {
      closed = true;
    },
  });
  return {
    stream,
    pushEvent(event: string, data: string) {
      if (closed) return;
      controller.enqueue(encoder.encode(`event: ${event}\ndata: ${data}\n\n`));
    },
    close() {
      if (closed) return;
      closed = true;
      controller.close();
    },
  };
}

function raceWithTimeout<T>(
  promise: Promise<T>,
  ms: number,
): Promise<{ kind: 'resolved'; value: T } | { kind: 'rejected'; error: unknown } | { kind: 'timeout' }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.then(
      value => ({ kind: 'resolved' as const, value }),
      error => ({ kind: 'rejected' as const, error }),
    ),
    new Promise<{ kind: 'timeout' }>(resolveTimer => {
      timer = setTimeout(() => resolveTimer({ kind: 'timeout' }), ms);
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function stubBrowserGlobals() {
  const origChrome = (globalThis as any).chrome;
  const hasOrigChrome = 'chrome' in globalThis;
  const origMatchMedia = window.matchMedia;

  (globalThis as any).chrome = {
    runtime: {
      id: 'test-extension-id',
      lastError: undefined,
      getURL: (p: string) => `chrome-extension://test/${p}`,
      sendMessage: vi.fn((_msg: unknown, cb?: (res: unknown) => void) => cb?.({ success: true })),
      onMessage: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
      },
    },
    storage: {
      local: {
        get: vi.fn(async () => ({})),
        set: vi.fn(async () => {}),
      },
      onChanged: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
      },
    },
  };

  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });

  return () => {
    if (hasOrigChrome) (globalThis as any).chrome = origChrome;
    else delete (globalThis as any).chrome;
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      configurable: true,
      value: origMatchMedia,
    });
  };
}

describe('1. MCPPopover 10 ms click-outside timer leak', () => {
  let restoreGlobals: () => void;
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    rootMock.intercept = false;
    restoreGlobals = stubBrowserGlobals();
    useUIStore.setState({ preferences: { ...initialUserPreferences } });
    document.body.innerHTML = '';
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    vi.useRealTimers();
    vi.restoreAllMocks();
    restoreGlobals();
    document.body.innerHTML = '';
  });

  function trackMousedownListeners() {
    const active = new Set<EventListenerOrEventListenerObject>();
    const addEvents: EventListenerOrEventListenerObject[] = [];
    const origAdd = document.addEventListener.bind(document);
    const origRemove = document.removeEventListener.bind(document);

    const addSpy = vi.spyOn(document, 'addEventListener').mockImplementation((type, listener, options) => {
      if (type === 'mousedown' && listener) {
        active.add(listener);
        addEvents.push(listener);
      }
      return origAdd(type, listener, options);
    });
    const removeSpy = vi.spyOn(document, 'removeEventListener').mockImplementation((type, listener, options) => {
      if (type === 'mousedown' && listener) {
        active.delete(listener);
      }
      return origRemove(type, listener, options);
    });

    return { active, addEvents, addSpy, removeSpy };
  }

  it('does not attach a leaked mousedown listener after unmounting before 10 ms elapses', () => {
    vi.useFakeTimers();
    const tracker = trackMousedownListeners();

    act(() => {
      root.render(
        React.createElement(MCPPopover, {
          toggleStateManager: makeToggleStateManager(),
          adapterName: 'TestAdapter',
        }),
      );
    });

    const toggleButton = container.querySelector<HTMLButtonElement>('.mcp-main-button');
    expect(toggleButton).not.toBeNull();

    // Open popover (arms the 10 ms timer)
    act(() => {
      toggleButton!.click();
    });

    // Unmount before 10 ms elapses
    vi.advanceTimersByTime(5);
    act(() => {
      root.unmount();
    });
    // Recreate root for afterEach cleanup safety
    root = createRoot(container);

    const addsBeforeAdvance = tracker.addEvents.length;
    vi.advanceTimersByTime(50);

    expect(tracker.addEvents.length).toBe(addsBeforeAdvance);
    expect(tracker.active.size).toBe(0);
  });

  it('does not attach a leaked mousedown listener after closing before 10 ms elapses', () => {
    vi.useFakeTimers();
    const tracker = trackMousedownListeners();

    act(() => {
      root.render(
        React.createElement(MCPPopover, {
          toggleStateManager: makeToggleStateManager(),
          adapterName: 'TestAdapter',
        }),
      );
    });

    const toggleButton = container.querySelector<HTMLButtonElement>('.mcp-main-button');
    expect(toggleButton).not.toBeNull();

    // Open then immediately close before 10 ms elapses
    act(() => {
      toggleButton!.click();
    });
    vi.advanceTimersByTime(5);
    act(() => {
      toggleButton!.click();
    });

    const addsBeforeAdvance = tracker.addEvents.length;
    vi.advanceTimersByTime(50);

    expect(tracker.addEvents.length).toBe(addsBeforeAdvance);
    expect(tracker.active.size).toBe(0);
  });
});

describe('2. GeminiAdapter React root unmount & async mount race', () => {
  let restoreGlobals: () => void;
  let adapter: InstanceType<typeof GeminiAdapter>;

  beforeEach(async () => {
    restoreGlobals = stubBrowserGlobals();
    rootMock.intercept = true;
    rootMock.createRootSpy.mockClear();
    rootMock.renderSpy.mockClear();
    rootMock.unmountSpy.mockClear();

    document.body.innerHTML =
      '<div class="leading-actions-wrapper"><button type="button">A</button><button type="button">B</button></div>';

    adapter = new GeminiAdapter();
    await adapter.initialize(makeFakePluginContext());
  });

  afterEach(async () => {
    await adapter.cleanup().catch(() => {});
    rootMock.intercept = false;
    vi.restoreAllMocks();
    restoreGlobals();
    document.body.innerHTML = '';
  });

  async function flushPromises(ticks = 6) {
    for (let i = 0; i < ticks; i++) {
      await Promise.resolve();
    }
    await new Promise(r => setTimeout(r, 0));
  }

  it('unmounts the created React root and removes #mcp-popover-container on deactivate()', async () => {
    await adapter.activate();
    adapter.injectMCPPopoverManually();
    await flushPromises();

    expect(document.getElementById('mcp-popover-container')).not.toBeNull();
    expect(rootMock.createRootSpy).toHaveBeenCalledTimes(1);
    expect(rootMock.unmountSpy).toHaveBeenCalledTimes(0);

    await adapter.deactivate();

    expect(rootMock.unmountSpy).toHaveBeenCalledTimes(1);
    expect(document.getElementById('mcp-popover-container')).toBeNull();
  });

  it('does not call createRoot when deactivate() runs before dynamic import resolves', async () => {
    await adapter.activate();
    adapter.injectMCPPopoverManually();
    expect(document.getElementById('mcp-popover-container')).not.toBeNull();

    // Deactivate before the dynamic import() promise chain resolves
    await adapter.deactivate();
    await flushPromises();

    expect(document.getElementById('mcp-popover-container')).toBeNull();
    expect(rootMock.createRootSpy).not.toHaveBeenCalled();
  });
});

describe('3. streamObserver.ts progressiveUpdateTimer teardown', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    clearAllStreamTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    clearAllStreamTimers();
    document.body.innerHTML = '';
  });

  it('clears progressiveUpdateTimer on clearAllStreamTimers() and stops further interval ticks', () => {
    vi.useFakeTimers();

    const large = document.createElement('div');
    large.className = 'large-content';
    document.body.appendChild(large);

    const querySpy = vi.spyOn(document, 'querySelector');

    startProgressiveUpdates();
    expect(progressiveUpdateTimer).not.toBeNull();

    clearAllStreamTimers();
    expect(progressiveUpdateTimer).toBeNull();

    querySpy.mockClear();
    vi.advanceTimersByTime(1_000);

    const largeContentPolls = querySpy.mock.calls.filter(([sel]) => sel === '.large-content');
    expect(largeContentPolls).toHaveLength(0);
  });
});

describe('4. AutomationService navApiListener timer teardown & coalescing', () => {
  let service: AutomationService;
  let capturedListeners: Map<string, Set<() => void>>;
  let origNavigation: unknown;
  let hasOrigNavigation: boolean;

  beforeEach(() => {
    vi.useFakeTimers();
    hasOrigNavigation = 'navigation' in window;
    origNavigation = (window as any).navigation;
    capturedListeners = new Map();

    Object.defineProperty(window, 'navigation', {
      configurable: true,
      writable: true,
      value: {
        addEventListener: vi.fn((type: string, cb: () => void) => {
          let set = capturedListeners.get(type);
          if (!set) {
            set = new Set();
            capturedListeners.set(type, set);
          }
          set.add(cb);
        }),
        removeEventListener: vi.fn((type: string, cb: () => void) => {
          capturedListeners.get(type)?.delete(cb);
        }),
      },
    });

    service = AutomationService.getInstance();
    service.cleanup();
  });

  afterEach(() => {
    service.cleanup();
    if (hasOrigNavigation) {
      Object.defineProperty(window, 'navigation', {
        configurable: true,
        writable: true,
        value: origNavigation,
      });
    } else {
      delete (window as any).navigation;
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function emitNav(event: 'navigate' | 'navigatesuccess') {
    capturedListeners.get(event)?.forEach(cb => cb());
  }

  it('cancels the pending deferred navigation tick when cleanup() runs before setTimeout(0) fires', async () => {
    await service.initialize();
    const checkSpy = vi.spyOn(service as any, 'checkConversation');
    checkSpy.mockClear();

    expect(capturedListeners.get('navigate')?.size).toBeGreaterThan(0);
    emitNav('navigate');

    // Clean up BEFORE the deferred setTimeout(..., 0) runs
    service.cleanup();

    vi.advanceTimersByTime(50);
    expect(checkSpy).not.toHaveBeenCalled();
  });

  it('coalesces rapid duplicate navigate + navigatesuccess events into a single deferred tick', async () => {
    await service.initialize();
    const checkSpy = vi.spyOn(service as any, 'checkConversation');
    checkSpy.mockClear();

    emitNav('navigate');
    emitNav('navigatesuccess');

    vi.advanceTimersByTime(50);
    expect(checkSpy).toHaveBeenCalledTimes(1);
  });
});

describe('5. SseTransport POST abort on timeout and close()', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function setupHungPostFetch() {
    const sse = createControllableSseStream();
    let postSignal: AbortSignal | null | undefined;
    let postAborted = false;
    let postStarted!: () => void;
    const postStartedPromise = new Promise<void>(r => {
      postStarted = r;
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input: string | URL, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        if (method === 'GET') {
          queueMicrotask(() => sse.pushEvent('endpoint', '/message'));
          return new Response(sse.stream, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          });
        }

        postSignal = init?.signal;
        if (postSignal) {
          if (postSignal.aborted) {
            postAborted = true;
            throw new DOMException('The operation was aborted.', 'AbortError');
          }
          postSignal.addEventListener('abort', () => {
            postAborted = true;
          });
        }
        postStarted();

        return new Promise<Response>((_resolve, reject) => {
          postSignal?.addEventListener('abort', () => {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
          });
        });
      }),
    );

    return {
      sse,
      postStartedPromise,
      getPostSignal: () => postSignal,
      isPostAborted: () => postAborted,
    };
  }

  it('aborts hung POST and rejects with ProtocolError(-32001) on requestTimeoutMs', async () => {
    const mock = setupHungPostFetch();
    const transport = new SseTransport('http://127.0.0.1:4100/sse', {
      connectTimeoutMs: 1_000,
      requestTimeoutMs: 80,
    });

    try {
      await transport.connect();
      const outcome = await raceWithTimeout(
        transport.exchange({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, LEGACY),
        250,
      );

      expect(outcome.kind).toBe('rejected');
      if (outcome.kind === 'rejected') {
        expect(outcome.error).toBeInstanceOf(ProtocolError);
        expect((outcome.error as ProtocolError).code).toBe(-32001);
      }
      expect(mock.getPostSignal()?.aborted).toBe(true);
      expect(mock.isPostAborted()).toBe(true);
    } finally {
      await transport.close();
      mock.sse.close();
    }
  });

  it('aborts hung notification POST (id: undefined) and rejects with ProtocolError(-32001) on requestTimeoutMs', async () => {
    const mock = setupHungPostFetch();
    const transport = new SseTransport('http://127.0.0.1:4100/sse', {
      connectTimeoutMs: 1_000,
      requestTimeoutMs: 80,
    });

    try {
      await transport.connect();
      const outcome = await raceWithTimeout(
        transport.exchange({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }, LEGACY),
        250,
      );

      expect(outcome.kind).toBe('rejected');
      if (outcome.kind === 'rejected') {
        expect(outcome.error).toBeInstanceOf(ProtocolError);
        expect((outcome.error as ProtocolError).code).toBe(-32001);
      }
      expect(mock.getPostSignal()?.aborted).toBe(true);
      expect(mock.isPostAborted()).toBe(true);
    } finally {
      await transport.close();
      mock.sse.close();
    }
  });

  it('aborts in-flight hung POST and rejects with ProtocolError("Connection closed") on close()', async () => {
    const mock = setupHungPostFetch();
    const transport = new SseTransport('http://127.0.0.1:4100/sse', {
      connectTimeoutMs: 1_000,
      requestTimeoutMs: 5_000,
    });

    try {
      await transport.connect();
      const exchangePromise = transport.exchange({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, LEGACY);
      await mock.postStartedPromise;

      const closeTimer = setTimeout(() => {
        void transport.close();
      }, 20);

      try {
        const outcome = await raceWithTimeout(exchangePromise, 250);
        expect(outcome.kind).toBe('rejected');
        if (outcome.kind === 'rejected') {
          expect(outcome.error).toBeInstanceOf(ProtocolError);
          expect((outcome.error as ProtocolError).message).toMatch(/Connection closed/i);
        }
        expect(mock.getPostSignal()?.aborted).toBe(true);
        expect(mock.isPostAborted()).toBe(true);
      } finally {
        clearTimeout(closeTimer);
      }
    } finally {
      await transport.close();
      mock.sse.close();
    }
  });
});

describe('6. builtin-tools.mjs module split & export contract', () => {
  it('splits edit-match.mjs and search.mjs out as valid ESM modules', async () => {
    const editMatchPath = resolve('scripts/proxy/edit-match.mjs');
    const searchPath = resolve('scripts/proxy/search.mjs');

    expect(existsSync(editMatchPath), 'scripts/proxy/edit-match.mjs should exist').toBe(true);
    expect(existsSync(searchPath), 'scripts/proxy/search.mjs should exist').toBe(true);

    const editMatchMod = await import(pathToFileURL(editMatchPath).href);
    const searchMod = await import(pathToFileURL(searchPath).href);
    expect(Object.keys(editMatchMod).length).toBeGreaterThan(0);
    expect(Object.keys(searchMod).length).toBeGreaterThan(0);
  });

  it('preserves exact public exports of scripts/proxy/builtin-tools.mjs', async () => {
    const mod = await import(pathToFileURL(resolve('scripts/proxy/builtin-tools.mjs')).href);
    expect(Object.keys(mod).sort()).toEqual([
      'BUILTIN_TOOLS',
      'DEFAULT_READ_MAX_LINES',
      'DEFAULT_SEARCH_MAX_RESULTS',
      'MAX_SEARCH_RESULTS',
      'executeBuiltinTool',
      'sanitizeShellEnv',
    ]);
  });

  it('shrinks scripts/proxy/builtin-tools.mjs strictly below 1,200 lines', () => {
    const src = readFileSync(resolve('scripts/proxy/builtin-tools.mjs'), 'utf8');
    const lineCount = src.trimEnd().split(/\r?\n/).length;
    expect(lineCount).toBeLessThan(1200);
  });
});

describe('7. Dead code removal', () => {
  const deadFiles = [
    'pages/content/src/utils/storage.ts',
    'pages/content/src/types/architecture.ts',
    'packages/shared/src/types/toolCall.ts',
    'packages/core-automation/src/trace-bus.ts',
    'chrome-extension/src/mcpclient/config/defaults.ts',
  ];

  it.each(deadFiles)('removes dead file %s', relPath => {
    expect(existsSync(resolve(relPath))).toBe(false);
  });

  it('removes 6 dead legacy wrappers from chrome-extension/src/mcpclient/index.ts while preserving active helpers', () => {
    const exportedKeys = new Set(Object.keys(mcpClientIndex));
    const removedExports = [
      'callToolWithSSE',
      'getPrimitivesWithSSE',
      'runWithSSE',
      'connectWithWebSocket',
      'callToolWithWebSocket',
      'getPrimitivesWithWebSocket',
    ];
    for (const name of removedExports) {
      expect(exportedKeys.has(name), `${name} should no longer be exported`).toBe(false);
    }

    expect(typeof mcpClientIndex.resetMcpConnectionStateForRecovery).toBe('function');
    expect(typeof mcpClientIndex.abortMcpConnection).toBe('function');
  });
});
