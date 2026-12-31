// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const STORAGE_KEY = 'mcp_url_based_function_history';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('mcpexecute storage hardening', () => {
  it('merges pending pre-hydration writes when chrome.storage.onChanged fires before hydrate resolves', async () => {
    const getDeferred = createDeferred<Record<string, unknown>>();
    const listeners: Array<(changes: Record<string, { newValue?: unknown }>, area: string) => void> = [];
    const setMock = vi.fn(async (_items: Record<string, unknown>) => {});

    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn(() => getDeferred.promise),
          set: setMock,
          remove: vi.fn(async () => {}),
        },
        onChanged: {
          addListener: (fn: (changes: Record<string, { newValue?: unknown }>, area: string) => void) => {
            listeners.push(fn);
          },
          removeListener: vi.fn(),
        },
      },
    });

    const mod = await import('../../pages/content/src/render_prescript/src/mcpexecute/storage');
    const url = 'https://chatgpt.com/c/local-prehydrate';
    mod.storeExecutedFunction('demo.local', 'c1', { ok: true }, 'sig-local', url);

    const remoteUrl = 'https://chatgpt.com/c/remote-tab';
    const remotePayload = {
      [remoteUrl]: {
        'demo.remote:c2:sig-remote': {
          functionName: 'demo.remote',
          callId: 'c2',
          contentSignature: 'sig-remote',
          executedAt: Date.now(),
          params: {},
        },
      },
    };
    for (const listener of listeners) {
      listener({ [STORAGE_KEY]: { newValue: JSON.stringify(remotePayload) } }, 'local');
    }

    getDeferred.resolve({});
    await mod.waitForExecutionHistory();
    await vi.advanceTimersByTimeAsync(200);

    expect(mod.getExecutedFunctionsForUrl(url)).toHaveLength(1);
    expect(mod.getExecutedFunctionsForUrl(remoteUrl)).toHaveLength(1);
    expect(setMock).toHaveBeenCalled();
    const lastSaved = JSON.parse(String(setMock.mock.calls.at(-1)?.[0]?.[STORAGE_KEY] ?? '{}'));
    expect(lastSaved[url]).toBeDefined();
    expect(lastSaved[remoteUrl]).toBeDefined();
  });

  it('omits params instead of throwing uncaught when params are circular', async () => {
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn(async () => ({})),
          set: vi.fn(async () => {}),
          remove: vi.fn(async () => {}),
        },
        onChanged: {
          addListener: vi.fn(),
          removeListener: vi.fn(),
        },
      },
    });

    const mod = await import('../../pages/content/src/render_prescript/src/mcpexecute/storage');
    await mod.waitForExecutionHistory();

    const circular: Record<string, unknown> = { a: 1 };
    circular.self = circular;
    const stored = mod.storeExecutedFunction('demo.circ', 'c-circ', circular, 'sig-circ', 'https://chatgpt.com/c/circ');
    expect(stored.paramsOmitted).toBe(true);
    expect(stored.params).toEqual({});
  });

  it('stops the history timer on service teardown and restarts it once on reinitialization', async () => {
    const { runStorageCleanup } = await import('../../pages/content/src/render_prescript/src/mcpexecute/storage');
    const { cleanupAllServices } = await import('../../pages/content/src/services');
    const baseline = vi.getTimerCount();
    runStorageCleanup();
    expect(vi.getTimerCount()).toBe(baseline + 1);
    await cleanupAllServices();
    expect(vi.getTimerCount()).toBe(baseline);
    runStorageCleanup();
    runStorageCleanup();
    expect(vi.getTimerCount()).toBe(baseline + 1);
    await cleanupAllServices();
    expect(vi.getTimerCount()).toBe(baseline);
  });

  it('prunes oversized history without re-stringifying the entire storage map on every eviction', async () => {
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn(async () => ({})),
          set: vi.fn(async () => {}),
          remove: vi.fn(async () => {}),
        },
        onChanged: {
          addListener: vi.fn(),
          removeListener: vi.fn(),
        },
      },
    });

    const mod = await import('../../pages/content/src/render_prescript/src/mcpexecute/storage');
    await mod.waitForExecutionHistory();

    const bigPayload = 'x'.repeat(40_000);
    for (let i = 0; i < 20; i++) {
      mod.storeExecutedFunction(
        'demo.big',
        `c-${i}`,
        { data: bigPayload },
        `sig-${i}`,
        `https://chatgpt.com/c/big-${i}`,
      );
    }

    const origStringify = JSON.stringify;
    let fullMapStringifies = 0;
    const spy = vi.spyOn(JSON, 'stringify').mockImplementation(((value: unknown, ...rest: unknown[]) => {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const keys = Object.keys(value as Record<string, unknown>);
        if (keys.filter(k => k.startsWith('https://chatgpt.com/c/big-')).length >= 2) {
          fullMapStringifies++;
        }
      }
      return (origStringify as (...args: unknown[]) => string)(value, ...rest);
    }) as typeof JSON.stringify);

    try {
      mod.pruneFunctionHistory();
    } finally {
      spy.mockRestore();
    }

    expect(fullMapStringifies).toBeLessThanOrEqual(2);
    expect(mod.getExecutedFunctionsForUrl('https://chatgpt.com/c/big-0')).toHaveLength(0);
    expect(mod.getExecutedFunctionsForUrl('https://chatgpt.com/c/big-19')).toHaveLength(1);
  });
});
