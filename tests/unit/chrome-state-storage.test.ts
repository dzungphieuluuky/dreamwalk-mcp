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
        remove: async (key: string) => {
          backing.delete(key);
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
});
