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
 * Legacy host localStorage values are intentionally ignored and never
 * migrated into extension storage.
 */

const LEGACY_KEY_ALIASES: Record<string, string> = {
  'dreamwalk-ui-store': 'mcp-super-assistant-ui-store',
  'dreamwalk-app-store': 'mcp-super-assistant-app-store',
  'dreamwalk.expandedToolGroups': 'mcpSuperAssistant.expandedToolGroups',
};

const memory = new Map<string, string>();
const writeTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; flush: () => void }>();
const pendingWrites = new Set<string>();
const writeGenerations = new Map<string, number>();
const failedWrites = new Map<string, string>();
const keyListeners = new Map<string, Set<(newValue: string | null) => void>>();
const attachedOnChanged = new WeakSet<object>();
const WRITE_DEBOUNCE_MS = 150;

function nextGeneration(key: string): number {
  const next = (writeGenerations.get(key) ?? 0) + 1;
  writeGenerations.set(key, next);
  return next;
}

function serializeStorageValue(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  return typeof raw === 'string' ? raw : JSON.stringify(raw);
}

function handleStorageChange(changes: Record<string, chrome.storage.StorageChange>, area: string): void {
  if (area !== 'local') return;
  for (const [key, change] of Object.entries(changes)) {
    // Ignore external updates only while a local write is actively debouncing or in-flight.
    // Once a flush has failed (failedWrites.has(key) with no armed timer), an authoritative
    // external write supersedes the failed local value instead of leaving this tab permanently deaf.
    if (pendingWrites.has(key) && !(failedWrites.has(key) && !writeTimers.has(key))) continue;
    if (failedWrites.has(key)) {
      failedWrites.delete(key);
      pendingWrites.delete(key);
      nextGeneration(key);
    }
    const serialized = serializeStorageValue(change.newValue);
    if (serialized === (memory.get(key) ?? null)) continue;
    if (serialized === null) {
      memory.delete(key);
    } else {
      memory.set(key, serialized);
    }
    const listeners = keyListeners.get(key);
    if (listeners) {
      for (const listener of listeners) listener(serialized);
    }
  }
}

function ensureOnChangedListener(): void {
  try {
    const onChanged = typeof chrome !== 'undefined' ? chrome.storage?.onChanged : undefined;
    if (!onChanged || typeof onChanged.addListener !== 'function') return;
    if (attachedOnChanged.has(onChanged)) return;
    attachedOnChanged.add(onChanged);
    onChanged.addListener(handleStorageChange);
  } catch {
    // Ignore environments where chrome.storage.onChanged is unavailable or throws.
  }
}

/** Subscribe to external chrome.storage.local changes for a specific key. */
export function subscribeChromeStorageKey(key: string, listener: (newValue: string | null) => void): () => void {
  ensureOnChangedListener();
  let listeners = keyListeners.get(key);
  if (!listeners) {
    listeners = new Set();
    keyListeners.set(key, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = keyListeners.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) keyListeners.delete(key);
  };
}

export function chromeStorageAvailable(): boolean {
  try {
    return typeof chrome !== 'undefined' && !!chrome.storage?.local;
  } catch {
    return false;
  }
}

async function persistKey(key: string, value: string, generation: number): Promise<void> {
  if (!chromeStorageAvailable()) {
    if (writeGenerations.get(key) === generation && !writeTimers.has(key)) {
      pendingWrites.delete(key);
      failedWrites.delete(key);
    }
    return;
  }
  try {
    await chrome.storage.local.set({ [key]: value });
  } catch (error) {
    console.warn(`[chromeStateStorage] Failed to persist "${key}":`, error);
    if (writeGenerations.get(key) === generation) {
      failedWrites.set(key, value);
    }
    return;
  }
  if (writeGenerations.get(key) !== generation || writeTimers.has(key)) return;
  failedWrites.delete(key);
  pendingWrites.delete(key);
  if (!chromeStorageAvailable() || typeof chrome.storage.local.get !== 'function') return;
  let result: Record<string, unknown> | undefined;
  try {
    result = await chrome.storage.local.get(key);
  } catch (error) {
    console.warn(`[chromeStateStorage] Failed to reconcile "${key}":`, error);
    return;
  }
  if (writeGenerations.get(key) !== generation || writeTimers.has(key) || pendingWrites.has(key)) return;
  const diskValue = serializeStorageValue(result?.[key]);
  if (diskValue !== value && diskValue !== (memory.get(key) ?? null)) {
    if (diskValue === null) {
      memory.delete(key);
    } else {
      memory.set(key, diskValue);
    }
    const listeners = keyListeners.get(key);
    if (listeners) {
      for (const listener of listeners) listener(diskValue);
    }
  }
}

function scheduleChromeWrite(key: string, value: string): void {
  if (keyListeners.size > 0) ensureOnChangedListener();
  const generation = nextGeneration(key);
  failedWrites.delete(key);
  pendingWrites.add(key);
  clearTimeout(writeTimers.get(key)?.timer);
  if (!chromeStorageAvailable()) {
    writeTimers.delete(key);
    pendingWrites.delete(key);
    return;
  }
  const flush = () => {
    writeTimers.delete(key);
    void persistKey(key, value, generation);
  };
  writeTimers.set(key, { timer: setTimeout(flush, WRITE_DEBOUNCE_MS), flush });
}

// A reload can discard the debounce timer immediately after a toggle changes.
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    const flushedKeys = new Set<string>();
    for (const [key, { timer, flush }] of Array.from(writeTimers.entries())) {
      clearTimeout(timer);
      flushedKeys.add(key);
      flush();
    }
    for (const [key, value] of Array.from(failedWrites.entries())) {
      if (flushedKeys.has(key) || writeTimers.has(key)) continue;
      void persistKey(key, value, nextGeneration(key));
    }
  });
}

async function readRawValue(key: string): Promise<string | null> {
  if (keyListeners.size > 0) ensureOnChangedListener();
  // A debounced write that hasn't landed yet is newer than chrome's copy.
  if (pendingWrites.has(key)) return memory.get(key) ?? null;
  if (!chromeStorageAvailable()) return memory.get(key) ?? null;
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
  const legacyKey = LEGACY_KEY_ALIASES[key];
  if (legacyKey) {
    const legacyResult = await chrome.storage.local.get(legacyKey);
    const legacyRaw = legacyResult?.[legacyKey];
    if (legacyRaw !== undefined && legacyRaw !== null) {
      const serialized = typeof legacyRaw === 'string' ? legacyRaw : JSON.stringify(legacyRaw);
      memory.set(key, serialized);
      void chrome.storage.local
        .set({ [key]: serialized })
        .then(() => chrome.storage.local.remove(legacyKey))
        .catch(() => {});
      return serialized;
    }
  }
  return null;
}

export const chromeStateStorage: StateStorage = {
  getItem: async (name: string): Promise<string | null> => readRawValue(name),
  setItem: async (name: string, value: string): Promise<void> => {
    memory.set(name, value);
    scheduleChromeWrite(name, value);
  },
  removeItem: async (name: string): Promise<void> => {
    const legacyKey = LEGACY_KEY_ALIASES[name];
    nextGeneration(name);
    memory.delete(name);
    pendingWrites.delete(name);
    failedWrites.delete(name);
    clearTimeout(writeTimers.get(name)?.timer);
    writeTimers.delete(name);
    if (legacyKey) {
      nextGeneration(legacyKey);
      memory.delete(legacyKey);
      pendingWrites.delete(legacyKey);
      failedWrites.delete(legacyKey);
      clearTimeout(writeTimers.get(legacyKey)?.timer);
      writeTimers.delete(legacyKey);
    }
    if (chromeStorageAvailable()) {
      await chrome.storage.local.remove(legacyKey ? [name, legacyKey] : name);
    }
  },
};

/** Synchronous peek at the in-memory mirror (null until hydrated/written). */
export function peekPersistedState(name: string): string | null {
  const legacyKey = LEGACY_KEY_ALIASES[name];
  return memory.get(name) ?? (legacyKey ? memory.get(legacyKey) : undefined) ?? null;
}

/** Fire-and-forget hydration so sync peeks see persisted values ASAP. */
export function primePersistedState(keys: string[]): void {
  for (const key of keys) void readRawValue(key).catch(() => {});
}

/** Load a JSON value from chrome storage (never reads host localStorage). */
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

/** Persist a JSON value immediately (cancels any pending debounce timer + updates memory mirror). */
export async function saveChromeJsonImmediate(key: string, value: unknown): Promise<void> {
  const serialized = JSON.stringify(value);
  memory.set(key, serialized);
  const generation = nextGeneration(key);
  failedWrites.delete(key);
  const pending = writeTimers.get(key);
  if (pending) {
    clearTimeout(pending.timer);
    writeTimers.delete(key);
  }
  if (!chromeStorageAvailable()) {
    pendingWrites.delete(key);
    return;
  }
  pendingWrites.add(key);
  await persistKey(key, serialized, generation);
}

/** Remove a key everywhere (memory mirror + chrome storage). */
export async function removeChromeValue(key: string): Promise<void> {
  await chromeStateStorage.removeItem(key);
}
