import type { StateStorage } from 'zustand/middleware';

/**
 * Extension-private persistence backed by chrome.storage.local.
 *
 * Replaces host-origin localStorage for zustand stores and ad-hoc keys:
 * anything in localStorage is readable/writable by page scripts, which let
 * a visited site poison persisted preferences (autoExecute/autoSubmit/
 * mcpEnabled, tool 'always' grants, execution-dedupe records).
 *
 * Writes are debounced per key (sidebar-width drags etc. would otherwise
 * spam chrome.storage). An in-memory mirror gives synchronous peek access
 * for legacy sync readers. When chrome.storage is unavailable (tests,
 * non-extension contexts) the mirror is the storage — never localStorage.
 * First read of a key migrates any legacy localStorage value, then removes it.
 */

const memory = new Map<string, string>();
const writeTimers = new Map<string, ReturnType<typeof setTimeout>>();
const pendingWrites = new Set<string>();
const WRITE_DEBOUNCE_MS = 150;

export function chromeStorageAvailable(): boolean {
  try {
    return typeof chrome !== 'undefined' && !!chrome.storage?.local;
  } catch {
    return false;
  }
}

function scheduleChromeWrite(key: string, value: string): void {
  pendingWrites.add(key);
  if (!chromeStorageAvailable()) {
    pendingWrites.delete(key);
    return;
  }
  clearTimeout(writeTimers.get(key));
  writeTimers.set(
    key,
    setTimeout(() => {
      writeTimers.delete(key);
      void chrome.storage.local
        .set({ [key]: value })
        .catch(() => {})
        .finally(() => {
          if (!writeTimers.has(key)) pendingWrites.delete(key);
        });
    }, WRITE_DEBOUNCE_MS),
  );
}

/** Migrate a legacy localStorage value into chrome.storage exactly once. */
async function migrateLegacyValue(key: string): Promise<string | null> {
  try {
    const legacy = localStorage.getItem(key);
    if (legacy === null) return null;
    localStorage.removeItem(key);
    memory.set(key, legacy);
    if (chromeStorageAvailable()) void chrome.storage.local.set({ [key]: legacy }).catch(() => {});
    return legacy;
  } catch {
    return null;
  }
}

async function readRawValue(key: string): Promise<string | null> {
  // A debounced write that hasn't landed yet is newer than chrome's copy.
  if (pendingWrites.has(key)) return memory.get(key) ?? null;
  if (!chromeStorageAvailable()) return memory.get(key) ?? (await migrateLegacyValue(key));
  const result = await chrome.storage.local.get(key);
  const raw = result?.[key];
  if (typeof raw === 'string') {
    memory.set(key, raw);
    return raw;
  }
  if (raw !== undefined && raw !== null) {
    const serialized = JSON.stringify(raw);
    memory.set(key, serialized);
    return serialized;
  }
  return migrateLegacyValue(key);
}

export const chromeStateStorage: StateStorage = {
  getItem: async (name: string): Promise<string | null> => readRawValue(name),
  setItem: async (name: string, value: string): Promise<void> => {
    memory.set(name, value);
    scheduleChromeWrite(name, value);
  },
  removeItem: async (name: string): Promise<void> => {
    memory.delete(name);
    pendingWrites.delete(name);
    clearTimeout(writeTimers.get(name));
    writeTimers.delete(name);
    if (chromeStorageAvailable()) await chrome.storage.local.remove(name);
  },
};

/** Synchronous peek at the in-memory mirror (null until hydrated/written). */
export function peekPersistedState(name: string): string | null {
  return memory.get(name) ?? null;
}

/** Fire-and-forget hydration so sync peeks see persisted values ASAP. */
export function primePersistedState(keys: string[]): void {
  for (const key of keys) void readRawValue(key).catch(() => {});
}

/** Load a JSON value from chrome storage (legacy localStorage migrated). */
export async function loadChromeJson<T>(key: string): Promise<T | undefined> {
  const raw = await readRawValue(key);
  if (raw === null) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

/** Persist a JSON value (debounced chrome write + immediate memory mirror). */
export function saveChromeJson(key: string, value: unknown): void {
  const serialized = JSON.stringify(value);
  memory.set(key, serialized);
  scheduleChromeWrite(key, serialized);
}

/** Remove a key everywhere (memory mirror + chrome storage). */
export async function removeChromeValue(key: string): Promise<void> {
  await chromeStateStorage.removeItem(key);
}
