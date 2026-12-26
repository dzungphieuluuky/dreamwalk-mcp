// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  chromeStateStorage,
  loadChromeJson,
  peekPersistedState,
  saveChromeJson,
  subscribeChromeStorageKey,
} from '../../pages/content/src/stores/chromeStateStorage';

const backing = new Map<string, unknown>();
type ChangeListener = (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area: string) => void;
let changeListeners: ChangeListener[] = [];

function emitStorageChange(changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area = 'local') {
  for (const listener of changeListeners) listener(changes, area);
}

beforeEach(() => {
  backing.clear();
  changeListeners = [];
  localStorage.clear();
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

  it('rehydrates useUIStore on external onChanged without clobbering newer prefs on subsequent action', async () => {
    const { useUIStore } = await import('../../pages/content/src/stores/ui.store');
    const setSpy = vi.spyOn((globalThis as any).chrome.storage.local, 'set');

    // Start with automation flags enabled in this tab and flush pending writes
    useUIStore.getState().setMCPEnabled(true);
    useUIStore.getState().updatePreferences({ autoExecute: true, autoSubmit: true });
    window.dispatchEvent(new Event('pagehide'));
    await Promise.resolve();
    await Promise.resolve();
    setSpy.mockClear();

    // Simulate another tab disabling autoExecute, autoSubmit, and mcpEnabled
    const otherTabPayload = JSON.stringify({
      state: {
        sidebar: useUIStore.getState().sidebar,
        preferences: {
          ...useUIStore.getState().preferences,
          autoExecute: false,
          autoSubmit: false,
        },
        theme: useUIStore.getState().theme,
        mcpEnabled: false,
      },
      version: 0,
    });
    backing.set('dreamwalk-ui-store', otherTabPayload);
    emitStorageChange({ 'dreamwalk-ui-store': { newValue: otherTabPayload } }, 'local');

    // Wait for async rehydrate()
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(useUIStore.getState().preferences.autoExecute).toBe(false);
    expect(useUIStore.getState().preferences.autoSubmit).toBe(false);
    expect(useUIStore.getState().mcpEnabled).toBe(false);
    // Rehydration must not echo back to chrome.storage.local
    window.dispatchEvent(new Event('pagehide'));
    expect(setSpy).not.toHaveBeenCalled();

    // Subsequent unrelated UI action must persist the rehydrated false values
    useUIStore.getState().resizeSidebar(400);
    window.dispatchEvent(new Event('pagehide'));
    await Promise.resolve();

    const persisted = JSON.parse(backing.get('dreamwalk-ui-store') as string);
    expect(persisted.state.sidebar.width).toBe(400);
    expect(persisted.state.preferences.autoExecute).toBe(false);
    expect(persisted.state.preferences.autoSubmit).toBe(false);
    expect(persisted.state.mcpEnabled).toBe(false);
  });
});
