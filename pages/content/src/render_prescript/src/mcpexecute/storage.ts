import { createLogger } from '@extension/shared/lib/logger';
import {
  canPromoteConversation,
  normalizeConversationKey,
} from '../../../../../../packages/core-automation/src/conversation-scope';
import { loadChromeJson, saveChromeJson } from '../../../stores/chromeStateStorage';

const logger = createLogger('STORAGE_KEY');

export interface ExecutedFunction {
  functionName: string;
  callId: string;
  contentSignature: string;
  executedAt: number;
  params: Record<string, any>;
  paramsOmitted?: true;
}
interface URLBasedFunctionHistory {
  [url: string]: Record<string, ExecutedFunction>;
}

const STORAGE_KEY = 'mcp_url_based_function_history';
const CLEANUP = {
  TTL_MS: 14 * 24 * 60 * 60 * 1000,
  MAX_ENTRIES_PER_URL: 50,
  MAX_ENTRIES_TOTAL: 500,
  MAX_TOTAL_BYTES: 512 * 1024,
  MAX_ENTRY_BYTES: 64 * 1024,
  PERIODIC_MS: 10 * 60 * 1000,
} as const;

// Memoized extension-private chrome.storage snapshot (pre-hydration writes win on merge).
let memo: URLBasedFunctionHistory | null = null;
let hydratePromise: Promise<URLBasedFunctionHistory> | null = null;
let hydratedOnce = false;
let pendingPreHydrationFlush = false;
let cleanupScheduled = false;
let cleanupTimer: ReturnType<typeof setInterval> | null = null;

export const promoteExecutedFunctionScope = (fromUrl: string, toUrl: string): void => {
  if (!canPromoteConversation(fromUrl, toUrl)) return;
  const storage = getURLBasedStorage();
  const fromKey = normalizeConversationKey(fromUrl);
  const toKey = normalizeConversationKey(toUrl);
  const bucket = storage[fromKey];
  if (!bucket || fromKey === toKey) return;
  storage[toKey] = { ...bucket, ...(storage[toKey] ?? {}) };
  delete storage[fromKey];
  writeURLBasedStorage(storage);
};

const getURLBasedStorage = (): URLBasedFunctionHistory => (memo ??= {});
const generateExecutionKey = (fn: string, callId: string, sig: string): string => `${fn}:${callId}:${sig}`;
const getBucket = (url = window.location.href): Record<string, ExecutedFunction> | undefined => {
  const storage = getURLBasedStorage();
  return storage[normalizeConversationKey(url)] ?? storage[url];
};

const mergeURLHistory = (
  base: URLBasedFunctionHistory | null | undefined,
  overlay: URLBasedFunctionHistory | null | undefined,
): URLBasedFunctionHistory => {
  const merged: URLBasedFunctionHistory = {};
  for (const src of [base, overlay]) {
    for (const [url, bucket] of Object.entries(src ?? {})) {
      if (bucket && typeof bucket === 'object') merged[url] = { ...(merged[url] ?? {}), ...bucket };
    }
  }
  return merged;
};

const parseStorageChangeValue = (raw: unknown): URLBasedFunctionHistory | null => {
  if (raw == null) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? (parsed as URLBasedFunctionHistory) : null;
    } catch {
      return null;
    }
  }
  return typeof raw === 'object' ? (raw as URLBasedFunctionHistory) : null;
};

function hydrateExecutionHistory(): Promise<URLBasedFunctionHistory> {
  hydratePromise ??= (async () => {
    try {
      const loaded = await loadChromeJson<URLBasedFunctionHistory>(STORAGE_KEY);
      memo = mergeURLHistory(loaded, memo);
      hydratedOnce = true;
      if (pendingPreHydrationFlush) {
        pendingPreHydrationFlush = false;
        persistStorageWithRetry(memo);
      }
      return memo;
    } catch (err) {
      hydratePromise = null;
      throw err;
    }
  })();
  return hydratePromise;
}

if (globalThis.location?.hostname !== 'www.google.com') void hydrateExecutionHistory().catch(() => {});

export const isExecutionHistoryHydrated = (): boolean => hydratedOnce;
export const waitForExecutionHistory = (): Promise<void> =>
  hydrateExecutionHistory().then(
    () => undefined,
    () => undefined,
  );

if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes[STORAGE_KEY]) return;
    const parsed = parseStorageChangeValue(changes[STORAGE_KEY].newValue);
    if (parsed !== null) {
      if (pendingPreHydrationFlush) {
        memo = mergeURLHistory(parsed, memo);
        hydratedOnce = true;
        pendingPreHydrationFlush = false;
        persistStorageWithRetry(memo);
      } else {
        memo = parsed;
        hydratedOnce = true;
      }
    } else {
      hydratePromise = null;
      void hydrateExecutionHistory().catch(() => {});
    }
  });
}

const persistStorageWithRetry = (storage: URLBasedFunctionHistory, allowPruneRetry = true): void => {
  Promise.resolve()
    .then(() => saveChromeJson(STORAGE_KEY, storage))
    .catch(error => {
      if (!allowPruneRetry) {
        logger.error('Failed to store executed function after prune+retry:', error);
        return;
      }
      logger.warn('Storage write failed asynchronously, pruning and retrying once:', error);
      try {
        pruneFunctionHistory();
        persistStorageWithRetry(getURLBasedStorage(), false);
      } catch (retryError) {
        logger.error('Failed to store executed function after prune+retry:', retryError);
      }
    });
};

const writeURLBasedStorage = (storage: URLBasedFunctionHistory, allowPruneRetry = true): void => {
  memo = storage;
  if (!hydratedOnce) {
    pendingPreHydrationFlush = true;
    void hydrateExecutionHistory().catch(() => {});
    return;
  }
  persistStorageWithRetry(storage, allowPruneRetry);
};

export const storeExecutedFunction = (
  functionName: string,
  callId: string,
  params: Record<string, any>,
  contentSignature: string,
  url = window.location.href,
): ExecutedFunction => {
  let record: ExecutedFunction = { functionName, callId, contentSignature, executedAt: Date.now(), params };
  let omitParams = false;
  try {
    omitParams = JSON.stringify(record).length > CLEANUP.MAX_ENTRY_BYTES;
  } catch {
    omitParams = true;
  }
  if (omitParams) {
    record = { ...record, params: {}, paramsOmitted: true };
  }
  const key = generateExecutionKey(functionName, callId, contentSignature);
  const scopeKey = normalizeConversationKey(url);
  const writeTo = (target: URLBasedFunctionHistory) => {
    (target[scopeKey] ??= {})[key] = record;
    writeURLBasedStorage(target);
  };
  try {
    writeTo(getURLBasedStorage());
  } catch (error) {
    logger.warn('Storage write failed, pruning and retrying once:', error);
    try {
      pruneFunctionHistory();
      writeTo(getURLBasedStorage());
    } catch (retryError) {
      logger.error('Failed to store executed function after prune+retry:', retryError);
    }
  }
  return record;
};

export const pruneFunctionHistory = (): void => {
  if (memo === null) {
    void hydrateExecutionHistory().catch(() => {});
    return;
  }
  const storage = memo;
  const cutoff = Date.now() - CLEANUP.TTL_MS;
  let changed = false;

  for (const url of Object.keys(storage)) {
    const bucket = storage[url];
    for (const key of Object.keys(bucket)) {
      if (bucket[key].executedAt < cutoff) {
        delete bucket[key];
        changed = true;
      }
    }
    const keys = Object.keys(bucket);
    if (keys.length === 0) {
      delete storage[url];
      changed = true;
    } else if (keys.length > CLEANUP.MAX_ENTRIES_PER_URL) {
      const kept: Record<string, ExecutedFunction> = {};
      for (const k of keys
        .sort((a, b) => bucket[b].executedAt - bucket[a].executedAt)
        .slice(0, CLEANUP.MAX_ENTRIES_PER_URL)) {
        kept[k] = bucket[k];
      }
      storage[url] = kept;
      changed = true;
    }
  }

  const flat = Object.entries(storage)
    .flatMap(([url, bucket]) =>
      Object.entries(bucket).map(([key, entry]) => ({ url, key, executedAt: entry.executedAt })),
    )
    .sort((a, b) => a.executedAt - b.executedAt);

  const evict = ({ url, key }: { url: string; key: string }): number => {
    let delta = JSON.stringify(key).length + JSON.stringify(storage[url][key]).length + 1;
    delete storage[url][key];
    if (Object.keys(storage[url]).length === 0) {
      delta += JSON.stringify(url).length + 3;
      delete storage[url];
    } else {
      delta += 1;
    }
    changed = true;
    return delta;
  };
  let idx = 0;
  while (flat.length - idx > CLEANUP.MAX_ENTRIES_TOTAL) evict(flat[idx++]!);
  if (idx < flat.length) {
    let totalBytes = JSON.stringify(storage).length;
    while (idx < flat.length && totalBytes > CLEANUP.MAX_TOTAL_BYTES) {
      totalBytes -= evict(flat[idx++]!);
    }
  }

  if (changed) {
    try {
      writeURLBasedStorage(storage);
    } catch (error) {
      logger.error('Failed to write pruned function history:', error);
      memo = storage;
    }
  }
};

export const stopPeriodicHistoryCleanup = (): void => {
  if (cleanupTimer !== null) {
    clearInterval(cleanupTimer);
    cleanupTimer = null;
  }
  cleanupScheduled = false;
};

export const runStorageCleanup = (): void => {
  pruneFunctionHistory();
  try {
    chrome?.storage?.local?.remove?.('mcp_executed_tools');
  } catch {
    /* chrome.storage may be unavailable */
  }
  if (!cleanupScheduled) {
    cleanupScheduled = true;
    cleanupTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden === true) return;
      pruneFunctionHistory();
    }, CLEANUP.PERIODIC_MS);
  }
};

export const getExecutedFunctions = (): (ExecutedFunction & { url: string })[] => {
  try {
    return Object.entries(getURLBasedStorage()).flatMap(([url, fns]) =>
      Object.values(fns).map(func => ({ ...func, url })),
    );
  } catch (error) {
    logger.error('Failed to retrieve executed functions:', error);
    return [];
  }
};

export const getExecutedFunctionsForUrl = (url: string): ExecutedFunction[] => Object.values(getBucket(url) ?? {});
export const getExecutedFunctionsForCurrentUrl = (): ExecutedFunction[] =>
  getExecutedFunctionsForUrl(window.location.href);
export const getPreviousExecution = (
  functionName: string,
  callId: string,
  contentSignature: string,
): ExecutedFunction | null => getBucket()?.[generateExecutionKey(functionName, callId, contentSignature)] || null;
export const getPreviousExecutionLegacy = (callId: string, contentSignature: string): ExecutedFunction | null => {
  const bucket = getBucket();
  return bucket
    ? (Object.values(bucket).find(f => f.callId === callId && f.contentSignature === contentSignature) ?? null)
    : null;
};

export const generateContentSignature = (functionName: string, params: Record<string, any>): string => {
  try {
    const sortedParams: Record<string, any> = {};
    for (const key of Object.keys(params).sort()) sortedParams[key] = params[key];
    const content = JSON.stringify({ name: functionName, params: sortedParams });
    let hash = 0;
    for (let i = 0; i < content.length; i++) hash = ((hash << 5) - hash + content.charCodeAt(i)) & ~0;
    return hash.toString(16);
  } catch (error) {
    logger.error('Failed to generate content signature:', error);
    return Date.now().toString(16);
  }
};

export const formatExecutionTime = (timestamp: number): string => {
  try {
    return new Date(timestamp).toLocaleString();
  } catch {
    return 'Unknown date';
  }
};
