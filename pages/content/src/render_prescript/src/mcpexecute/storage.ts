/**
 * Storage functionality for executed functions
 * This module provides utilities to store and retrieve information about executed functions
 * URL-based storage implementation with race condition prevention
 */

// Define the interface for stored function execution data
import { createLogger } from '@extension/shared/lib/logger';
import { normalizeConversationKey } from '../../../../../../packages/core-automation/src/conversation-scope';
import { loadChromeJson, saveChromeJson } from '../../../stores/chromeStateStorage';

const logger = createLogger('STORAGE_KEY');

export interface ExecutedFunction {
  functionName: string; // Name of the executed function
  callId: string; // Unique ID for the function call
  contentSignature: string; // Hash or signature of the function content
  executedAt: number; // Timestamp when the function was executed
  params: Record<string, any>; // Parameters used in the function call
  paramsOmitted?: true; // Set when params were too large to persist (dropped on store)
}

// Define the URL-based storage structure
interface URLBasedFunctionHistory {
  [url: string]: Record<string, ExecutedFunction>; // Key is functionName:callId:contentSignature
}

// Storage key for the executed functions
const STORAGE_KEY = 'mcp_url_based_function_history';

// Cleanup / growth-limiting knobs (single source of truth)
const CLEANUP = {
  TTL_MS: 14 * 24 * 60 * 60 * 1000, // entries older than 14 days
  MAX_ENTRIES_PER_URL: 50,
  MAX_ENTRIES_TOTAL: 500,
  MAX_TOTAL_BYTES: 512 * 1024, // serialized blob cap
  MAX_ENTRY_BYTES: 64 * 1024, // single record cap → params omitted
  PERIODIC_MS: 10 * 60 * 1000, // re-prune while page stays open
} as const;

// Memoized blob so completed renders don't re-parse the whole thing every time.
let memo: URLBasedFunctionHistory | null = null;

// History persists in chrome.storage (extension-private): host-page scripts
// could otherwise forge/clear dedupe records in localStorage. Sync readers
// use the memo; hydration is async, fail-closed to empty until loaded, and
// a write landing before hydration wins over the loaded snapshot.
let hydratePromise: Promise<URLBasedFunctionHistory> | null = null;
let hydratedOnce = false;

const mergeURLHistory = (
  base: URLBasedFunctionHistory | null | undefined,
  overlay: URLBasedFunctionHistory | null | undefined,
): URLBasedFunctionHistory => {
  const merged: URLBasedFunctionHistory = {};
  for (const [url, bucket] of Object.entries(base ?? {})) {
    if (bucket && typeof bucket === 'object') merged[url] = { ...bucket };
  }
  for (const [url, bucket] of Object.entries(overlay ?? {})) {
    if (bucket && typeof bucket === 'object') merged[url] = { ...(merged[url] ?? {}), ...bucket };
  }
  return merged;
};

const parseStorageChangeValue = (raw: unknown): URLBasedFunctionHistory | null => {
  if (raw === undefined || raw === null) return {};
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

let pendingPreHydrationFlush = false;

function hydrateExecutionHistory(): Promise<URLBasedFunctionHistory> {
  hydratePromise ??= (async () => {
    try {
      const loaded = await loadChromeJson<URLBasedFunctionHistory>(STORAGE_KEY);
      // Deep-merge per-URL under any writes that landed before hydration completed.
      memo = mergeURLHistory(loaded, memo);
      hydratedOnce = true;
      if (pendingPreHydrationFlush) {
        pendingPreHydrationFlush = false;
        persistStorageWithRetry(memo);
      }
      return memo;
    } catch (err) {
      // Do not permanently cache a failed load as empty history; allow retry on next wait.
      hydratePromise = null;
      throw err;
    }
  })();
  return hydratePromise;
}

if (globalThis.location?.hostname !== 'www.google.com') void hydrateExecutionHistory().catch(() => {});

export const isExecutionHistoryHydrated = (): boolean => hydratedOnce;

/** Resolves once the initial execution-history hydration from chrome.storage has completed. */
export const waitForExecutionHistory = (): Promise<void> =>
  hydrateExecutionHistory().then(
    () => undefined,
    () => undefined,
  );

// Sync the memo without nulling it out (avoids self-invalidation dedupe gap).
if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[STORAGE_KEY]) {
      const parsed = parseStorageChangeValue(changes[STORAGE_KEY].newValue);
      if (parsed !== null) {
        memo = parsed;
        hydratedOnce = true;
      } else {
        hydratePromise = null;
        void hydrateExecutionHistory().catch(() => {});
      }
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

// Single write path: persist + keep the memo in sync.
const writeURLBasedStorage = (storage: URLBasedFunctionHistory, allowPruneRetry = true): void => {
  memo = storage;
  if (!hydratedOnce) {
    pendingPreHydrationFlush = true;
    void hydrateExecutionHistory().catch(() => {});
    return;
  }
  persistStorageWithRetry(storage, allowPruneRetry);
};

/**
 * Store information about an executed function with race condition prevention
 *
 * @param functionName Name of the executed function
 * @param callId Unique ID for the function call
 * @param params Parameters used in the function call
 * @param contentSignature Hash or signature of the function content
 * @returns The stored function data
 */
export const storeExecutedFunction = (
  functionName: string,
  callId: string,
  params: Record<string, any>,
  contentSignature: string,
  url = window.location.href,
): ExecutedFunction => {
  // Create the execution record
  let executionRecord: ExecutedFunction = {
    functionName,
    callId,
    contentSignature,
    executedAt: Date.now(),
    params,
  };

  // Cap a single record: if the params blow past the per-entry budget, drop them.
  // Dedupe still works (key is name:callId:signature); only re-execute loses its args.
  if (JSON.stringify(executionRecord).length > CLEANUP.MAX_ENTRY_BYTES) {
    executionRecord = { ...executionRecord, params: {}, paramsOmitted: true };
  }

  // Create a unique key for this function execution
  const executionKey = generateExecutionKey(functionName, callId, contentSignature);
  const scopeKey = normalizeConversationKey(url);

  // Use transaction pattern to prevent race conditions
  const storage = getURLBasedStorage();

  // Ensure this normalized URL scope exists in storage
  if (!storage[scopeKey]) {
    storage[scopeKey] = {};
  }

  // Add/update the execution record
  storage[scopeKey][executionKey] = executionRecord;

  // Save back; on quota errors, prune once (which frees space) and retry.
  try {
    writeURLBasedStorage(storage);
  } catch (error) {
    logger.warn('Storage write failed, pruning and retrying once:', error);
    try {
      pruneFunctionHistory();
      const pruned = getURLBasedStorage();
      if (!pruned[scopeKey]) pruned[scopeKey] = {};
      pruned[scopeKey][executionKey] = executionRecord;
      writeURLBasedStorage(pruned);
    } catch (retryError) {
      logger.error('Failed to store executed function after prune+retry:', retryError);
    }
  }

  return executionRecord;
};

/**
 * Prune the function history in place: drop expired entries, cap per-URL and
 * global entry counts, and cap the serialized blob size (oldest-first eviction).
 * Exported so cleanup scheduling can call it directly.
 */
export const pruneFunctionHistory = (): void => {
  if (memo === null) {
    void hydrateExecutionHistory().catch(() => {});
    return;
  }
  const storage = memo;

  let changed = false;
  const cutoff = Date.now() - CLEANUP.TTL_MS;

  // 1. TTL sweep + drop empty buckets.
  for (const url of Object.keys(storage)) {
    const bucket = storage[url];
    for (const key of Object.keys(bucket)) {
      if (bucket[key].executedAt < cutoff) {
        delete bucket[key];
        changed = true;
      }
    }
    if (Object.keys(bucket).length === 0) {
      delete storage[url];
      changed = true;
    }
  }

  // 2. Per-bucket cap: keep newest MAX_ENTRIES_PER_URL.
  for (const url of Object.keys(storage)) {
    const bucket = storage[url];
    const keys = Object.keys(bucket);
    if (keys.length > CLEANUP.MAX_ENTRIES_PER_URL) {
      const survivors = keys
        .sort((a, b) => bucket[b].executedAt - bucket[a].executedAt)
        .slice(0, CLEANUP.MAX_ENTRIES_PER_URL);
      const kept: Record<string, ExecutedFunction> = {};
      for (const k of survivors) kept[k] = bucket[k];
      storage[url] = kept;
      changed = true;
    }
  }

  // Flatten to a single oldest-first list for global eviction passes.
  const flatten = () => {
    const flat: { url: string; key: string; entry: ExecutedFunction }[] = [];
    for (const url of Object.keys(storage)) {
      for (const key of Object.keys(storage[url])) {
        flat.push({ url, key, entry: storage[url][key] });
      }
    }
    flat.sort((a, b) => a.entry.executedAt - b.entry.executedAt); // oldest first
    return flat;
  };

  const evict = ({ url, key }: { url: string; key: string }) => {
    delete storage[url][key];
    if (Object.keys(storage[url]).length === 0) delete storage[url];
    changed = true;
  };

  // 3. Global entry cap.
  let flat = flatten();
  while (flat.length > CLEANUP.MAX_ENTRIES_TOTAL) {
    evict(flat.shift()!);
  }

  // 4. Serialized byte cap.
  if (JSON.stringify(storage).length > CLEANUP.MAX_TOTAL_BYTES) {
    flat = flat.length ? flat : flatten();
    while (flat.length > 0 && JSON.stringify(storage).length > CLEANUP.MAX_TOTAL_BYTES) {
      evict(flat.shift()!);
    }
  }

  if (changed) {
    try {
      writeURLBasedStorage(storage);
    } catch (error) {
      logger.error('Failed to write pruned function history:', error);
      memo = storage; // keep the in-memory view consistent even if persist failed
    }
  }
};

/**
 * Run storage cleanup: prune now, sweep the legacy chrome.storage key, and
 * schedule periodic re-prune once. Idempotent — safe to call on every init.
 */
let cleanupScheduled = false;
let cleanupTimer: ReturnType<typeof setInterval> | null = null;
export const stopPeriodicHistoryCleanup = (): void => {
  if (cleanupTimer !== null) {
    clearInterval(cleanupTimer);
    cleanupTimer = null;
  }
  cleanupScheduled = false;
};
export const runStorageCleanup = (): void => {
  pruneFunctionHistory();

  // Legacy sweep: the old mcp_executed_tools key is dead code now.
  try {
    chrome?.storage?.local?.remove?.('mcp_executed_tools');
  } catch {
    // chrome.storage may be unavailable; nothing to clean up then.
  }

  if (!cleanupScheduled) {
    cleanupScheduled = true;
    cleanupTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden === true) return;
      pruneFunctionHistory();
    }, CLEANUP.PERIODIC_MS);
  }
};

/**
 * Generate a unique key for function execution tracking
 */
const generateExecutionKey = (functionName: string, callId: string, contentSignature: string): string => {
  return `${functionName}:${callId}:${contentSignature}`;
};

/**
 * Get URL-based storage data
 *
 * @returns URL-based function history storage
 */
const getURLBasedStorage = (): URLBasedFunctionHistory => (memo ??= {});

/**
 * Get all stored executed functions (legacy interface for backward compatibility)
 *
 * @returns Array of executed function records with URL included
 */
export const getExecutedFunctions = (): (ExecutedFunction & { url: string })[] => {
  try {
    const storage = getURLBasedStorage();
    const result: (ExecutedFunction & { url: string })[] = [];

    // Convert URL-based structure to flat array
    Object.entries(storage).forEach(([url, functions]) => {
      Object.values(functions).forEach(func => {
        result.push({
          ...func,
          url,
        });
      });
    });

    return result;
  } catch (error) {
    logger.error('Failed to retrieve executed functions:', error);
    return [];
  }
};

/**
 * Get executed functions for the current URL
 *
 * @returns Array of executed function records for the current URL
 */
export const getExecutedFunctionsForCurrentUrl = (): ExecutedFunction[] => {
  const currentUrl = window.location.href;
  const scopeKey = normalizeConversationKey(currentUrl);
  const storage = getURLBasedStorage();
  const bucket = storage[scopeKey] ?? storage[currentUrl];

  if (!bucket) {
    return [];
  }

  return Object.values(bucket);
};

/**
 * Get executed functions for a specific URL
 *
 * @param url The URL to get functions for
 * @returns Array of executed function records for the specified URL
 */
export const getExecutedFunctionsForUrl = (url: string): ExecutedFunction[] => {
  const scopeKey = normalizeConversationKey(url);
  const storage = getURLBasedStorage();
  const bucket = storage[scopeKey] ?? storage[url];

  if (!bucket) {
    return [];
  }

  return Object.values(bucket);
};

/**
 * Check if a function has been previously executed
 *
 * @param functionName Name of the function
 * @param callId Unique ID for the function call
 * @param contentSignature Hash or signature of the function content
 * @returns The executed function record if found, null otherwise
 */
export const getPreviousExecution = (
  functionName: string,
  callId: string,
  contentSignature: string,
): ExecutedFunction | null => {
  const currentUrl = window.location.href;
  const scopeKey = normalizeConversationKey(currentUrl);
  const storage = getURLBasedStorage();
  const bucket = storage[scopeKey] ?? storage[currentUrl];

  if (!bucket) {
    return null;
  }

  // Generate the execution key
  const executionKey = generateExecutionKey(functionName, callId, contentSignature);

  // Direct lookup by key
  return bucket[executionKey] || null;
};

/**
 * Check if a function has been previously executed (backward compatibility version)
 *
 * @param callId Unique ID for the function call
 * @param contentSignature Hash or signature of the function content
 * @returns The executed function record if found, null otherwise
 */
export const getPreviousExecutionLegacy = (callId: string, contentSignature: string): ExecutedFunction | null => {
  const currentUrl = window.location.href;
  const scopeKey = normalizeConversationKey(currentUrl);
  const storage = getURLBasedStorage();
  const bucket = storage[scopeKey] ?? storage[currentUrl];

  if (!bucket) {
    return null;
  }

  // Find by callId and contentSignature
  const functionEntry = Object.entries(bucket).find(
    ([_, func]) => func.callId === callId && func.contentSignature === contentSignature,
  );

  return functionEntry ? functionEntry[1] : null;
};

/**
 * Generate a content signature for a function call
 *
 * @param functionName Name of the function
 * @param params Parameters of the function call
 * @returns A string signature representing the function call
 */
export const generateContentSignature = (functionName: string, params: Record<string, any>): string => {
  // Create a simple hash of the function name and parameters
  try {
    // Sort keys of params for deterministic stringification
    const sortedParams: Record<string, any> = {};
    Object.keys(params)
      .sort()
      .forEach(key => {
        sortedParams[key] = params[key];
      });

    const content = JSON.stringify({ name: functionName, params: sortedParams });
    // Simple hash function for the content
    let hash = 0;
    for (let i = 0; i < content.length; i++) {
      const char = content.charCodeAt(i);
      hash = (hash << 5) - hash + char;
      hash = hash & hash; // Convert to 32bit integer
    }
    return hash.toString(16);
  } catch (error) {
    logger.error('Failed to generate content signature:', error);
    // Fallback to timestamp if hashing fails
    return Date.now().toString(16);
  }
};

/**
 * Format a timestamp to a human-readable date string
 *
 * @param timestamp Timestamp in milliseconds
 * @returns Formatted date string
 */
export const formatExecutionTime = (timestamp: number): string => {
  try {
    const date = new Date(timestamp);
    return date.toLocaleString();
  } catch (error) {
    return 'Unknown date';
  }
};
