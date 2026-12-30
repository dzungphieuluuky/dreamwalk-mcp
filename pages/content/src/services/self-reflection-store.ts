import { normalizeConversationKey } from '../../../../packages/core-automation/src/conversation-scope';
import { MAX_SELF_REFLECTIONS, mergeSelfReflections } from '../../../../packages/core-parser/src/self-reflection';

const STORAGE_KEY = 'dreamwalk_self_reflections_v1';
const MAX_STORED_CONVERSATIONS = 50;

interface ReflectionEntry {
  rules: string[];
  updatedAt: number;
}

type ReflectionStoreMap = Record<string, ReflectionEntry>;

let cache: ReflectionStoreMap = {};
let hydratePromise: Promise<void> | null = null;
let isHydrated = false;
let dirtyBeforeHydrate = false;
let storageListener: ((changes: Record<string, chrome.storage.StorageChange>, areaName: string) => void) | null = null;
const listeners = new Set<() => void>();

function parseStoreMap(rawMap: unknown): ReflectionStoreMap {
  const next: ReflectionStoreMap = {};
  if (rawMap && typeof rawMap === 'object' && !Array.isArray(rawMap)) {
    for (const [key, rawEntry] of Object.entries(rawMap as Record<string, unknown>)) {
      const parsed = parseEntry(rawEntry);
      if (parsed) next[key] = parsed;
    }
  }
  return pruneStore(next);
}

function storeMapsEqual(a: ReflectionStoreMap, b: ReflectionStoreMap): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    const entryA = a[key];
    const entryB = b[key];
    if (!entryB || entryA.rules.length !== entryB.rules.length) return false;
    for (let i = 0; i < entryA.rules.length; i++) {
      if (entryA.rules[i] !== entryB.rules[i]) return false;
    }
  }
  return true;
}

function ensureStorageSyncListener(): void {
  if (storageListener) return;
  try {
    const onChanged = (globalThis as { chrome?: typeof chrome }).chrome?.storage?.onChanged;
    if (typeof onChanged?.addListener !== 'function') return;
    storageListener = (changes, areaName) => {
      if (areaName !== 'local' || !(STORAGE_KEY in changes)) return;
      const nextCache = parseStoreMap(changes[STORAGE_KEY]?.newValue);
      if (storeMapsEqual(cache, nextCache)) {
        isHydrated = true;
        dirtyBeforeHydrate = false;
        return;
      }
      cache = nextCache;
      isHydrated = true;
      dirtyBeforeHydrate = false;
      notify();
    };
    onChanged.addListener(storageListener);
  } catch {
    // Ignore environments where chrome.storage.onChanged is unavailable or throws.
  }
}

function resolveKey(conversationKey?: string): string {
  return conversationKey !== undefined ? conversationKey : normalizeConversationKey(globalThis.location?.href ?? '');
}

function notify(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      // Ignore subscriber errors so store updates stay consistent.
    }
  }
}

function pruneStore(store: ReflectionStoreMap): ReflectionStoreMap {
  const entries = Object.entries(store).filter(([, entry]) => entry.rules.length > 0);
  if (entries.length <= MAX_STORED_CONVERSATIONS) return Object.fromEntries(entries);
  entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  return Object.fromEntries(entries.slice(0, MAX_STORED_CONVERSATIONS));
}

function persist(): void {
  if (!isHydrated) {
    dirtyBeforeHydrate = true;
    void hydrateSelfReflections();
    return;
  }
  try {
    const local = (globalThis as { chrome?: typeof chrome }).chrome?.storage?.local;
    if (typeof local?.set !== 'function') return;
    cache = pruneStore(cache);
    void Promise.resolve(local.set({ [STORAGE_KEY]: cache })).catch(() => {});
  } catch {
    // Ignore storage errors in restricted contexts.
  }
}

function parseEntry(raw: unknown): ReflectionEntry | null {
  if (Array.isArray(raw)) {
    const rules = mergeSelfReflections(
      [],
      raw.filter((v): v is string => typeof v === 'string'),
      MAX_SELF_REFLECTIONS,
    );
    return rules.length > 0 ? { rules, updatedAt: 0 } : null;
  }
  if (raw && typeof raw === 'object' && Array.isArray((raw as { rules?: unknown }).rules)) {
    const obj = raw as { rules: unknown[]; updatedAt?: unknown };
    const rules = mergeSelfReflections(
      [],
      obj.rules.filter((v): v is string => typeof v === 'string'),
      MAX_SELF_REFLECTIONS,
    );
    return rules.length > 0 ? { rules, updatedAt: typeof obj.updatedAt === 'number' ? obj.updatedAt : 0 } : null;
  }
  return null;
}

export function getSelfReflections(conversationKey?: string): string[] {
  const entry = cache[resolveKey(conversationKey)];
  return entry ? [...entry.rules] : [];
}

export function addSelfReflections(incoming: readonly string[], conversationKey?: string): string[] {
  ensureStorageSyncListener();
  if (!incoming.length) return getSelfReflections(conversationKey);
  const key = resolveKey(conversationKey);
  const existing = cache[key]?.rules ?? [];
  const merged = mergeSelfReflections(existing, incoming, MAX_SELF_REFLECTIONS);
  const changed = merged.length !== existing.length || merged.some((rule, index) => rule !== existing[index]);
  if (!changed) return [...merged];
  cache[key] = { rules: merged, updatedAt: Date.now() };
  persist();
  notify();
  return [...merged];
}

export function clearSelfReflections(conversationKey?: string): void {
  ensureStorageSyncListener();
  const key = resolveKey(conversationKey);
  if (!cache[key]) return;
  delete cache[key];
  persist();
  notify();
}

export function promoteSelfReflectionsConversation(fromKey: string, toKey: string): void {
  ensureStorageSyncListener();
  if (!fromKey || !toKey || fromKey === toKey) return;
  const fromEntry = cache[fromKey];
  if (!fromEntry || fromEntry.rules.length === 0) return;
  const existingTo = cache[toKey]?.rules ?? [];
  const merged = mergeSelfReflections(existingTo, fromEntry.rules, MAX_SELF_REFLECTIONS);
  delete cache[fromKey];
  cache[toKey] = { rules: merged, updatedAt: Date.now() };
  persist();
  notify();
}

export async function hydrateSelfReflections(): Promise<void> {
  ensureStorageSyncListener();
  if (hydratePromise) return hydratePromise;
  hydratePromise = (async () => {
    try {
      const local = (globalThis as { chrome?: typeof chrome }).chrome?.storage?.local;
      if (typeof local?.get !== 'function') {
        isHydrated = true;
        return;
      }
      const result = await local.get(STORAGE_KEY);
      const rawMap = result?.[STORAGE_KEY];
      let changed = false;
      if (rawMap && typeof rawMap === 'object' && !Array.isArray(rawMap)) {
        for (const [key, rawEntry] of Object.entries(rawMap as Record<string, unknown>)) {
          const persisted = parseEntry(rawEntry);
          if (!persisted) continue;
          const current = cache[key];
          if (!current) {
            cache[key] = persisted;
            changed = true;
          } else {
            const merged = mergeSelfReflections(persisted.rules, current.rules, MAX_SELF_REFLECTIONS);
            const differs =
              merged.length !== current.rules.length || merged.some((rule, i) => rule !== current.rules[i]);
            if (differs) {
              cache[key] = { rules: merged, updatedAt: Math.max(persisted.updatedAt, current.updatedAt) };
              changed = true;
            }
          }
        }
      }
      isHydrated = true;
      if (changed || dirtyBeforeHydrate) {
        dirtyBeforeHydrate = false;
        persist();
      }
      if (changed) notify();
    } catch {
      isHydrated = true;
      // Ignore storage read errors.
    }
  })();
  return hydratePromise;
}

export function subscribeSelfReflections(listener: () => void): () => void {
  ensureStorageSyncListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetSelfReflectionStoreForTests(): void {
  if (storageListener) {
    try {
      const onChanged = (globalThis as { chrome?: typeof chrome }).chrome?.storage?.onChanged;
      onChanged?.removeListener?.(storageListener);
    } catch {
      // Ignore listener cleanup errors in restricted contexts.
    }
    storageListener = null;
  }
  cache = {};
  hydratePromise = null;
  isHydrated = false;
  dirtyBeforeHydrate = false;
  listeners.clear();
}
