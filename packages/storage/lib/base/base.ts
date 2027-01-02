import type { BaseStorage, StorageConfig, ValueOrUpdate } from './types.js';
import { SessionAccessLevelEnum, StorageEnum } from './enums.js';

// Guard globalThis.chrome so tailwindcss/node contexts don't throw ReferenceError.
const chrome = globalThis.chrome;

const updateCache = async <D>(valueOrUpdate: ValueOrUpdate<D>, cache: D | null): Promise<D> =>
  typeof valueOrUpdate === 'function' ? (valueOrUpdate as (prev: D) => D | Promise<D>)(cache as D) : valueOrUpdate;

let globalSessionAccessLevelFlag: StorageConfig['sessionAccessForContentScripts'] = false;

function checkStoragePermission(storageEnum: StorageEnum): void {
  if (!chrome) return;
  if (chrome.storage[storageEnum] === undefined) {
    throw new Error(`Check your storage permission in manifest.json: ${storageEnum} is not defined`);
  }
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export function createStorage<D = string>(key: string, fallback: D, config?: StorageConfig<D>): BaseStorage<D> {
  let cache: D | null = null;
  let listeners: Array<() => void> = [];

  const storageEnum = config?.storageEnum ?? StorageEnum.Local;
  const liveUpdate = config?.liveUpdate ?? false;
  const serialize = config?.serialization?.serialize ?? ((v: D) => v);
  const deserialize = config?.serialization?.deserialize ?? (v => v as D);

  if (
    !globalSessionAccessLevelFlag &&
    storageEnum === StorageEnum.Session &&
    config?.sessionAccessForContentScripts === true
  ) {
    checkStoragePermission(storageEnum);
    chrome?.storage[storageEnum]
      .setAccessLevel({ accessLevel: SessionAccessLevelEnum.ExtensionPagesAndContentScripts })
      .catch(error => {
        console.warn(error);
        console.warn('Please call setAccessLevel into different context, like a background script.');
      });
    globalSessionAccessLevelFlag = true;
  }

  const mergeWithFallback = (stored: D | undefined | null): D => {
    if (stored === undefined || stored === null) return fallback;
    if (isPlainObject(fallback)) {
      if (!isPlainObject(stored)) return { ...fallback };
      const merged: Record<string, unknown> = { ...fallback };
      for (const [k, v] of Object.entries(stored)) {
        const def = (fallback as Record<string, unknown>)[k];
        if (v === undefined) continue;
        // Heal wrong-typed fields back to defaults (e.g. non-array domainDenylist).
        if (Array.isArray(def) && !Array.isArray(v)) continue;
        if (isPlainObject(def) && !isPlainObject(v)) continue;
        if (
          def !== undefined &&
          def !== null &&
          !Array.isArray(def) &&
          typeof def !== 'object' &&
          typeof v !== typeof def
        ) {
          continue;
        }
        merged[k] = v;
      }
      return merged as D;
    }
    if (Array.isArray(fallback) && !Array.isArray(stored)) return [...fallback] as D;
    return stored;
  };

  let writeChain: Promise<void> = Promise.resolve();
  let lastEmittedJson: string | undefined;
  const emitChange = () => {
    try {
      lastEmittedJson = JSON.stringify(cache);
    } catch {
      lastEmittedJson = undefined;
    }
    listeners.forEach(listener => listener());
  };

  const get = async (): Promise<D> => {
    checkStoragePermission(storageEnum);
    const value = await chrome?.storage[storageEnum].get([key]);
    return value ? mergeWithFallback(deserialize(value[key] as string)) : fallback;
  };

  const set = async (valueOrUpdate: ValueOrUpdate<D>) => {
    const run = async () => {
      const execWrite = async () => {
        // Read fresh inside the lock so concurrent writers do not clobber from a stale cache.
        cache = await updateCache(valueOrUpdate, await get());
        await chrome?.storage[storageEnum].set({ [key]: serialize(cache) });
        emitChange();
      };
      // Serialize writes across extension contexts on the same origin via Web Locks.
      const locks =
        typeof navigator !== 'undefined' ? (navigator as Navigator & { locks?: LockManager }).locks : undefined;
      if (locks && typeof locks.request === 'function') {
        await locks.request(`ext-storage:${storageEnum}:${key}`, execWrite);
      } else {
        await execWrite();
      }
    };
    const next = writeChain.then(run, run);
    writeChain = next.catch(() => {});
    return next;
  };

  const subscribe = (listener: () => void) => {
    listeners = [...listeners, listener];
    return () => {
      listeners = listeners.filter(l => l !== listener);
    };
  };

  const getSnapshot = () => cache;

  get()
    .then(data => {
      cache = data;
      emitChange();
    })
    .catch(() => {});

  if (liveUpdate) {
    chrome?.storage[storageEnum].onChanged.addListener(
      async (changes: { [key: string]: chrome.storage.StorageChange }) => {
        if (changes[key] === undefined) return;
        const nextValue = mergeWithFallback(deserialize(changes[key].newValue as string));
        if (cache === nextValue) return;
        try {
          if (lastEmittedJson !== undefined && JSON.stringify(nextValue) === lastEmittedJson) {
            cache = nextValue;
            return;
          }
        } catch {
          // Fall through to emit on non-serializable custom values.
        }
        cache = await updateCache(nextValue, cache);
        emitChange();
      },
    );
  }

  return { get, set, getSnapshot, subscribe };
}
