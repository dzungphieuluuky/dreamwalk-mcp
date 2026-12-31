// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  chromeStateStorage,
  loadChromeJson,
  peekPersistedState,
  saveChromeJson,
  saveChromeJsonImmediate,
  subscribeChromeStorageKey,
} from '../../pages/content/src/stores/chromeStateStorage';

const backing = new Map<string, unknown>();
type ChangeListener = (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area: string) => void;
let changeListeners: ChangeListener[] = [];

function emitStorageChange(changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area = 'local') {
  for (const listener of changeListeners) listener(changes, area);
}

function ensureLocalStorage(): Storage {
  const existing = (globalThis as { localStorage?: Storage }).localStorage;
  if (existing && typeof existing.clear === 'function') return existing;
  const store = new Map<string, string>();
  const mem: Storage = {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (k: string) => store.get(k) ?? null,
    key: (i: number) => Array.from(store.keys())[i] ?? null,
    removeItem: (k: string) => {
      store.delete(k);
    },
    setItem: (k: string, v: string) => {
      store.set(k, String(v));
    },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: mem, configurable: true });
  return mem;
}

beforeEach(() => {
  backing.clear();
  changeListeners = [];
  ensureLocalStorage().clear();
  (globalThis as any).chrome = {
    storage: {
      local: {
        get: async (key: string) => (backing.has(key) ? { [key]: backing.get(key) } : {}),
        set: async (items: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(items)) backing.set(k, v);
        },
        remove: async (key: string | string[]) => {
          for (const k of Array.isArray(key) ? key : [key]) backing.delete(k);
        },
      },
      onChanged: {
        addListener: (listener: ChangeListener) => {
          changeListeners.push(listener);
        },
      },
    },
  };
});

afterEach(() => {
  delete (globalThis as any).chrome;
});

describe('chromeStateStorage', () => {
  it('round-trips zustand blobs through chrome.storage, never localStorage', async () => {
    await chromeStateStorage.setItem('ui-key', '{"state":1}');
    expect(peekPersistedState('ui-key')).toBe('{"state":1}');
    expect(await chromeStateStorage.getItem('ui-key')).toBe('{"state":1}');
    expect(localStorage.getItem('ui-key')).toBeNull();
  });

  it('flushes the latest pending settings on pagehide without reviving removed keys', async () => {
    await chromeStateStorage.setItem('toggles', 'off');
    await chromeStateStorage.setItem('toggles', 'on');
    await chromeStateStorage.setItem('removed', 'value');
    await chromeStateStorage.removeItem('removed');
    window.dispatchEvent(new Event('pagehide'));
    expect(backing.get('toggles')).toBe('on');
    expect(backing.has('removed')).toBe(false);
  });

  it('ignores host-page localStorage values instead of migrating them', async () => {
    localStorage.setItem('legacy-key', '{"poisoned":true}');
    expect(await chromeStateStorage.getItem('legacy-key')).toBeNull();
    expect(await loadChromeJson('legacy-key')).toBeUndefined();
    expect(backing.has('legacy-key')).toBe(false);
    expect(peekPersistedState('legacy-key')).toBeNull();
    expect(localStorage.getItem('legacy-key')).toBe('{"poisoned":true}');
  });

  it('loadChromeJson/saveChromeJson round-trip objects', async () => {
    saveChromeJson('delays', { autoSubmitDelay: 5 });
    expect(peekPersistedState('delays')).toBe('{"autoSubmitDelay":5}');
    expect(await loadChromeJson('delays')).toEqual({ autoSubmitDelay: 5 });
  });

  it('removeItem clears chrome backing and mirror', async () => {
    await chromeStateStorage.setItem('k', 'v');
    await chromeStateStorage.removeItem('k');
    expect(peekPersistedState('k')).toBeNull();
    expect(backing.has('k')).toBe(false);
  });

  it('migrates legacy chrome.storage key once and prefers the new key when both exist', async () => {
    backing.set('mcp-super-assistant-ui-store', '{"state":{"legacy":true}}');
    expect(await chromeStateStorage.getItem('dreamwalk-ui-store')).toBe('{"state":{"legacy":true}}');
    await Promise.resolve();
    await Promise.resolve();
    expect(backing.get('dreamwalk-ui-store')).toBe('{"state":{"legacy":true}}');
    expect(backing.has('mcp-super-assistant-ui-store')).toBe(false);

    backing.set('mcp-super-assistant-ui-store', '{"state":{"legacy":true}}');
    backing.set('dreamwalk-ui-store', '{"state":{"current":true}}');
    expect(await chromeStateStorage.getItem('dreamwalk-ui-store')).toBe('{"state":{"current":true}}');
  });

  it('never migrates legacy storage key from host-page localStorage', async () => {
    localStorage.setItem('mcp-super-assistant-app-store', '{"poisoned":true}');
    expect(await chromeStateStorage.getItem('dreamwalk-app-store')).toBeNull();
    expect(backing.has('dreamwalk-app-store')).toBe(false);
    expect(backing.has('mcp-super-assistant-app-store')).toBe(false);
  });

  it('notifies subscribers on external local changes and updates mirror', () => {
    const listener = vi.fn();
    const unsub = subscribeChromeStorageKey('ext-key', listener);

    emitStorageChange({ 'ext-key': { newValue: { a: 1 } } }, 'sync');
    expect(listener).not.toHaveBeenCalled();
    expect(peekPersistedState('ext-key')).toBeNull();

    emitStorageChange({ 'ext-key': { newValue: { a: 1 } } }, 'local');
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith('{"a":1}');
    expect(peekPersistedState('ext-key')).toBe('{"a":1}');

    emitStorageChange({ 'ext-key': { newValue: undefined } }, 'local');
    expect(listener).toHaveBeenCalledTimes(2);
    expect(listener).toHaveBeenCalledWith(null);
    expect(peekPersistedState('ext-key')).toBeNull();

    unsub();
    emitStorageChange({ 'ext-key': { newValue: 'after-unsub' } }, 'local');
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('ignores own-write echoes and pending local writes on onChanged', async () => {
    const listener = vi.fn();
    const unsub = subscribeChromeStorageKey('echo-key', listener);

    // Pending local write should ignore stale external notification
    await chromeStateStorage.setItem('echo-key', 'local-newer');
    emitStorageChange({ 'echo-key': { newValue: 'external-stale' } }, 'local');
    expect(listener).not.toHaveBeenCalled();
    expect(peekPersistedState('echo-key')).toBe('local-newer');

    // Flush the write, then emit echo of the exact same value
    window.dispatchEvent(new Event('pagehide'));
    await Promise.resolve();
    await Promise.resolve();
    emitStorageChange({ 'echo-key': { newValue: 'local-newer' } }, 'local');
    expect(listener).not.toHaveBeenCalled();

    // A genuinely different external value after write completes should notify
    emitStorageChange({ 'echo-key': { newValue: 'external-newer' } }, 'local');
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith('external-newer');
    expect(peekPersistedState('echo-key')).toBe('external-newer');

    unsub();
  });

  it('tolerates minimal chrome.storage.onChanged mocks missing addListener', () => {
    (globalThis as any).chrome.storage.onChanged = {};
    const listener = vi.fn();
    expect(() => {
      const unsub = subscribeChromeStorageKey('no-listener-key', listener);
      unsub();
    }).not.toThrow();
  });

  it('rehydrates useAppState on external onChanged without clobbering newer prefs on subsequent action', async () => {
    const { useAppState } = await import('../../pages/content/src/stores/appState');
    const setSpy = vi.spyOn((globalThis as any).chrome.storage.local, 'set');

    // Start with automation flags enabled in this tab and flush pending writes
    useAppState.getState().setMCPEnabled(true);
    useAppState.getState().updatePreferences({ autoExecute: true, autoSubmit: true });
    window.dispatchEvent(new Event('pagehide'));
    await Promise.resolve();
    await Promise.resolve();
    setSpy.mockClear();

    // Simulate another tab disabling autoExecute, autoSubmit, and mcpEnabled
    const otherTabPayload = JSON.stringify({
      state: {
        sidebar: useAppState.getState().sidebar,
        preferences: {
          ...useAppState.getState().preferences,
          autoExecute: false,
          autoSubmit: false,
        },
        theme: useAppState.getState().theme,
        mcpEnabled: false,
      },
      version: 0,
    });
    backing.set('dreamwalk-ui-store', otherTabPayload);
    emitStorageChange({ 'dreamwalk-ui-store': { newValue: otherTabPayload } }, 'local');

    // Wait for async rehydrate()
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(useAppState.getState().preferences.autoExecute).toBe(false);
    expect(useAppState.getState().preferences.autoSubmit).toBe(false);
    expect(useAppState.getState().mcpEnabled).toBe(false);
    // Rehydration must not echo back to chrome.storage.local
    window.dispatchEvent(new Event('pagehide'));
    expect(setSpy).not.toHaveBeenCalled();

    // Subsequent unrelated UI action must persist the rehydrated false values
    useAppState.getState().resizeSidebar(400);
    window.dispatchEvent(new Event('pagehide'));
    await Promise.resolve();

    const persisted = JSON.parse(backing.get('dreamwalk-ui-store') as string);
    expect(persisted.state.sidebar.width).toBe(400);
    expect(persisted.state.preferences.autoExecute).toBe(false);
    expect(persisted.state.preferences.autoSubmit).toBe(false);
    expect(persisted.state.mcpEnabled).toBe(false);
  });

  it('logs failed debounced set, keeps key pending, retries on pagehide, and clears after success', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const originalSet = (globalThis as any).chrome.storage.local.set;
    let shouldFail = true;
    const setSpy = vi.fn(async (items: Record<string, unknown>) => {
      if (shouldFail) throw new Error('quota exceeded');
      return originalSet(items);
    });
    (globalThis as any).chrome.storage.local.set = setSpy;

    backing.set('retry-key', 'stale-disk');
    await chromeStateStorage.setItem('retry-key', 'fresh-memory');
    window.dispatchEvent(new Event('pagehide'));
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('retry-key'), expect.any(Error));
    // Keeps pending in-memory value instead of reverting to stale disk
    expect(await chromeStateStorage.getItem('retry-key')).toBe('fresh-memory');
    expect(backing.get('retry-key')).toBe('stale-disk');

    // Retry succeeds on subsequent pagehide and clears pending state
    shouldFail = false;
    window.dispatchEvent(new Event('pagehide'));
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(setSpy).toHaveBeenCalledTimes(2);
    expect(backing.get('retry-key')).toBe('fresh-memory');

    // Pending state is cleared so external storage changes take effect again
    backing.set('retry-key', 'external-after-retry');
    expect(await chromeStateStorage.getItem('retry-key')).toBe('external-after-retry');
    warnSpy.mockRestore();
  });

  it('logs failed saveChromeJsonImmediate, keeps pending value, and retries on pagehide until success', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const originalSet = (globalThis as any).chrome.storage.local.set;
    let shouldFail = true;
    const setSpy = vi.fn(async (items: Record<string, unknown>) => {
      if (shouldFail) throw new Error('transient write error');
      return originalSet(items);
    });
    (globalThis as any).chrome.storage.local.set = setSpy;

    backing.set('imm-key', JSON.stringify({ step: 0 }));
    await saveChromeJsonImmediate('imm-key', { step: 1 });

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('imm-key'), expect.any(Error));
    expect(await chromeStateStorage.getItem('imm-key')).toBe('{"step":1}');
    expect(backing.get('imm-key')).toBe('{"step":0}');

    shouldFail = false;
    window.dispatchEvent(new Event('pagehide'));
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(setSpy).toHaveBeenCalledTimes(2);
    expect(backing.get('imm-key')).toBe('{"step":1}');

    backing.set('imm-key', '{"step":2}');
    expect(await chromeStateStorage.getItem('imm-key')).toBe('{"step":2}');
    warnSpy.mockRestore();
  });

  it('reconciles concurrent external writes on post-flush read without spurious matching notifications', async () => {
    const listener = vi.fn();
    const unsub = subscribeChromeStorageKey('race-key', listener);
    const originalSet = (globalThis as any).chrome.storage.local.set;

    // Case 1: disk matches flushed value -> no notification
    await saveChromeJsonImmediate('race-key', { from: 'tab-a' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(listener).not.toHaveBeenCalled();
    expect(peekPersistedState('race-key')).toBe('{"from":"tab-a"}');

    // Case 2: Tab B overwrites disk concurrently before post-flush get()
    (globalThis as any).chrome.storage.local.set = async (items: Record<string, unknown>) => {
      await originalSet(items);
      backing.set('race-key', '{"from":"tab-b"}');
    };
    await saveChromeJsonImmediate('race-key', { from: 'tab-a-2' });
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(peekPersistedState('race-key')).toBe('{"from":"tab-b"}');
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith('{"from":"tab-b"}');
    unsub();
  });

  it('defaults to adaptive delivery and preserves valid saved modes', async () => {
    const { initialUserPreferences, useAppState } = await import('../../pages/content/src/stores/appState');
    expect(initialUserPreferences.resultDelivery).toBe('adaptive');
    const merge = useAppState.persist.getOptions().merge!;
    const current = useAppState.getState();
    for (const mode of ['attachment', 'inline', 'adaptive']) {
      expect(merge({ preferences: { resultDelivery: mode } }, current).preferences.resultDelivery).toBe(mode);
    }
    for (const preferences of [{}, { resultDelivery: 'invalid' }, { resultDelivery: null }]) {
      expect(merge({ preferences }, current).preferences.resultDelivery).toBe('adaptive');
    }
  });

  describe('initializeAllStores', () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it('resolves immediately when useAppState.persist.hasHydrated() is already true', async () => {
      const { initializeAllStores, useAppState } = await import('../../pages/content/src/stores/appState');
      vi.spyOn(useAppState.persist, 'hasHydrated').mockReturnValue(true);
      const onFinishSpy = vi.spyOn(useAppState.persist, 'onFinishHydration');

      await initializeAllStores();

      expect(onFinishSpy).not.toHaveBeenCalled();
    });

    it('awaits onFinishHydration when not hydrated and resolves as soon as it fires', async () => {
      vi.useFakeTimers();
      const { initializeAllStores, useAppState } = await import('../../pages/content/src/stores/appState');
      let hydrated = false;
      let finishCb: (() => void) | undefined;
      const unsubscribe = vi.fn();

      vi.spyOn(useAppState.persist, 'hasHydrated').mockImplementation(() => hydrated);
      vi.spyOn(useAppState.persist, 'onFinishHydration').mockImplementation(cb => {
        finishCb = () => cb(useAppState.getState());
        return unsubscribe;
      });

      let resolved = false;
      const initPromise = initializeAllStores().then(() => {
        resolved = true;
      });

      await Promise.resolve();
      expect(resolved).toBe(false);
      expect(finishCb).toBeDefined();

      hydrated = true;
      finishCb!();
      await initPromise;

      expect(resolved).toBe(true);
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    });

    it('resolves via 1500ms fallback timer and unsubscribes when hydration never finishes', async () => {
      vi.useFakeTimers();
      const { initializeAllStores, useAppState } = await import('../../pages/content/src/stores/appState');
      const unsubscribe = vi.fn();

      vi.spyOn(useAppState.persist, 'hasHydrated').mockReturnValue(false);
      vi.spyOn(useAppState.persist, 'onFinishHydration').mockImplementation(() => unsubscribe);

      let resolved = false;
      const initPromise = initializeAllStores().then(() => {
        resolved = true;
      });

      await vi.advanceTimersByTimeAsync(1499);
      expect(resolved).toBe(false);
      expect(unsubscribe).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      await initPromise;

      expect(resolved).toBe(true);
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    });
  });

  describe('guardedUiStorage pre-hydration clobber guard', () => {
    afterEach(() => {
      vi.resetModules();
      vi.restoreAllMocks();
    });

    it('skips persist writes for pre-hydration and post-hydration non-UI updates, but persists UI updates', async () => {
      vi.resetModules();
      const persistedPayload = JSON.stringify({
        state: {
          sidebar: { width: 320, position: 'left', isVisible: true, isMinimized: false },
          preferences: {
            autoInsert: true,
            autoExecute: true,
            autoSubmit: true,
          },
          theme: 'host',
          mcpEnabled: true,
        },
        version: 0,
      });
      backing.set('dreamwalk-ui-store', persistedPayload);

      let resolveGet: (value: unknown) => void = () => {};
      const pendingGet = new Promise(resolve => {
        resolveGet = resolve;
      });
      const setSpy = vi.fn(async (items: Record<string, unknown>) => {
        for (const [k, v] of Object.entries(items)) backing.set(k, v);
      });
      (globalThis as any).chrome.runtime = {
        sendMessage: vi.fn(async () => ({ enabled: ['echo'] })),
      };
      (globalThis as any).chrome.storage.local.get = vi.fn(() => pendingGet);
      (globalThis as any).chrome.storage.local.set = setSpy;

      const { useAppState } = await import('../../pages/content/src/stores/appState');
      const hydrated = new Promise<void>(resolve => useAppState.persist.onFinishHydration(() => resolve()));

      // Pre-hydration non-UI writes must not write defaults or clobber persisted storage.
      useAppState.getState().setBridgeValid(true, null);
      useAppState.getState().setStatus('connecting');
      window.dispatchEvent(new Event('pagehide'));
      await Promise.resolve();
      await Promise.resolve();

      expect(setSpy).not.toHaveBeenCalled();
      expect(JSON.parse(backing.get('dreamwalk-ui-store') as string).state.sidebar.isVisible).toBe(true);
      expect(JSON.parse(backing.get('dreamwalk-ui-store') as string).state.preferences).toMatchObject({
        autoInsert: true,
        autoExecute: true,
        autoSubmit: true,
      });

      // Resolve async hydration and verify persisted values land intact.
      resolveGet({ 'dreamwalk-ui-store': persistedPayload });
      await hydrated;
      expect(useAppState.getState().sidebar.isVisible).toBe(true);
      expect(useAppState.getState().preferences.autoInsert).toBe(true);
      expect(useAppState.getState().preferences.autoExecute).toBe(true);
      expect(useAppState.getState().preferences.autoSubmit).toBe(true);
      expect(setSpy).not.toHaveBeenCalled();

      // Post-hydration non-UI updates must also not trigger chrome.storage.local.set.
      useAppState.getState().setHeartbeat(12345);
      useAppState.getState().setAvailableTools([{ name: 'echo', description: 'Echo', inputSchema: {} } as any]);
      window.dispatchEvent(new Event('pagehide'));
      await Promise.resolve();
      await Promise.resolve();
      expect(setSpy).not.toHaveBeenCalled();

      // Genuine UI updates must persist to chrome.storage.local.set.
      useAppState.getState().updatePreferences({ autoSubmit: false });
      useAppState.getState().resizeSidebar(420);
      window.dispatchEvent(new Event('pagehide'));
      await Promise.resolve();
      await Promise.resolve();

      expect(setSpy).toHaveBeenCalled();
      const finalPersisted = JSON.parse(backing.get('dreamwalk-ui-store') as string);
      expect(finalPersisted.state.sidebar.width).toBe(420);
      expect(finalPersisted.state.sidebar.isVisible).toBe(true);
      expect(finalPersisted.state.preferences.autoInsert).toBe(true);
      expect(finalPersisted.state.preferences.autoExecute).toBe(true);
      expect(finalPersisted.state.preferences.autoSubmit).toBe(false);
    });
  });
});
