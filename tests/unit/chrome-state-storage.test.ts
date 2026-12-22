// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  chromeStateStorage,
  loadChromeJson,
  peekPersistedState,
  saveChromeJson,
} from '../../pages/content/src/stores/chromeStateStorage';

const backing = new Map<string, unknown>();

beforeEach(() => {
  backing.clear();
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
      onChanged: { addListener: () => {} },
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
});
