// Declare global window properties for TypeScript
import { createLogger } from '@extension/shared/lib/logger';

const logger = createLogger('streamingObservers');

declare global {
  interface Window {
    _isProcessing?: boolean;
    _stalledStreams?: Set<string>;
    _stalledStreamRetryCount?: Map<string, number>;
    _updateQueue?: Map<string, HTMLElement>;
    _processUpdateQueue?: () => void;
  }
}

// Import required functions
import { CONFIG } from '../core/config';
import { renderFunctionCall } from '../renderer/index';
import { scheduleWork } from '../utils/index';
import { detectSplitLiteralBlock, isJSONFunctionStreaming } from '../parser/jsonFunctionParser';
import { hostBusy } from '../../../services/automation-batch';
import { getCardHost } from '../../../../../../packages/ui-cards/src/card-host';

// Maps to store observers and state for streaming content
export const streamingObservers = new Map<string, MutationObserver>();
export const streamingTimers = new Map<string, ReturnType<typeof setInterval>>();
export const streamingLastUpdated = new Map<string, number>(); // blockId -> timestamp
export const updateQueue = new Map<string, HTMLElement>(); // Store target elements (pre, code, etc.)

// Consolidated watchdog state: a single shared 1-second interval checks all active blocks.
const activeWatchdogs = new Map<string, () => void>();
let sharedWatchdogTimer: ReturnType<typeof setInterval> | null = null;

// Consolidated mutation registry: when the document MutationObserver is active,
// monitored nodes register here instead of spawning per-block MutationObservers.
const monitoredNodes = new Map<string, { node: HTMLElement; onMutation: (mutations?: MutationRecord[]) => void }>();

let directMonitoringActiveCheck: () => boolean = () => false;

export const setDirectMonitoringActiveCheck = (check: () => boolean): void => {
  directMonitoringActiveCheck = check;
};

export const notifyMonitoredMutation = (blockId: string, mutations?: MutationRecord[]): void => {
  monitoredNodes.get(blockId)?.onMutation(mutations);
};

const ensureSharedWatchdog = (): ReturnType<typeof setInterval> => {
  if (sharedWatchdogTimer === null) {
    sharedWatchdogTimer = setInterval(() => {
      for (const [id, check] of Array.from(activeWatchdogs.entries())) {
        if (!activeWatchdogs.has(id)) continue;
        check();
      }
      if (activeWatchdogs.size === 0 && sharedWatchdogTimer !== null) {
        clearInterval(sharedWatchdogTimer);
        sharedWatchdogTimer = null;
      }
    }, 1000);
  }
  return sharedWatchdogTimer;
};

export const clearStreamTimer = (blockId: string): void => {
  const timer = streamingTimers.get(blockId);
  if (timer !== undefined && timer !== sharedWatchdogTimer) {
    clearInterval(timer);
  }
  activeWatchdogs.delete(blockId);
  streamingTimers.delete(blockId);
  if (activeWatchdogs.size === 0 && sharedWatchdogTimer !== null) {
    clearInterval(sharedWatchdogTimer);
    sharedWatchdogTimer = null;
  }
};

export const clearAllStreamTimers = (): void => {
  streamingTimers.forEach(timer => {
    if (timer !== sharedWatchdogTimer) clearInterval(timer);
  });
  activeWatchdogs.clear();
  streamingTimers.clear();
  if (sharedWatchdogTimer !== null) {
    clearInterval(sharedWatchdogTimer);
    sharedWatchdogTimer = null;
  }
  if (progressiveUpdateTimer !== null) {
    clearInterval(progressiveUpdateTimer);
    progressiveUpdateTimer = null;
  }
};

// A flag to indicate if updates are currently being processed
const isProcessing = false;

// Flag to detect abrupt ending of streams
export const abruptlyEndedStreams = new Set<string>();

// Map to track which blocks have completed streaming
export const completedStreams = new Map<string, boolean>();

const MAX_TRACKED_STREAMS = 200;

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit = MAX_TRACKED_STREAMS): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function addBounded<T>(set: Set<T>, value: T, limit = MAX_TRACKED_STREAMS): void {
  if (set.has(value)) set.delete(value);
  set.add(value);
  while (set.size > limit) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

export const recordCompletedStream = (blockId: string): void => {
  setBounded(completedStreams, blockId, true);
  clearStreamTimer(blockId);
  const observer = streamingObservers.get(blockId);
  if (observer) {
    observer.disconnect();
    streamingObservers.delete(blockId);
  }
  monitoredNodes.delete(blockId);
};

export const touchStreamUpdated = (blockId: string, timestamp = Date.now()): void => {
  setBounded(streamingLastUpdated, blockId, timestamp);
};

// Performance cache for pattern matching
const PATTERN_CACHE = {
  allFunctionPatterns: /(<function_calls>|<\/function_calls>|<invoke[^>]*>|<\/invoke>|<parameter[^>]*>|<\/parameter>)/g,
};

const pendingRenderBlocks = new Map<string, HTMLElement>();
let renderScheduled = false;

const flushPendingRenders = (): void => {
  renderScheduled = false;
  const pending = Array.from(pendingRenderBlocks.entries());
  pendingRenderBlocks.clear();
  for (const [blockId, target] of pending) {
    // Only render if not completed
    if (completedStreams.has(blockId)) continue;
    const targetQueue = window._updateQueue || updateQueue;
    targetQueue.set(blockId, target);
  }
  if (pending.length && typeof window !== 'undefined' && window._processUpdateQueue) {
    window._processUpdateQueue();
  }
};

const scheduleOptimizedRender = (blockId: string, target: HTMLElement): void => {
  pendingRenderBlocks.set(blockId, target);
  if (!renderScheduled) {
    renderScheduled = true;
    scheduleWork(flushPendingRenders);
  }
};

const hasUnclosedParameterTag = (text: string): boolean => {
  let openCount = 0;
  let idx = text.indexOf('<parameter');
  while (idx !== -1) {
    const next = text.charCodeAt(idx + 10);
    if (next === 32 || next === 9 || next === 10 || next === 13 || next === 47 || next === 62) {
      openCount++;
    }
    idx = text.indexOf('<parameter', idx + 10);
  }
  if (openCount === 0) return false;
  let closeCount = 0;
  idx = text.indexOf('</parameter>');
  while (idx !== -1) {
    closeCount++;
    if (closeCount >= openCount) return false;
    idx = text.indexOf('</parameter>', idx + 12);
  }
  return openCount > closeCount;
};

/**
 * Monitors a node for changes to detect streaming content updates
 *
 * @param node The HTML element to monitor
 * @param blockId ID of the function block
 */
export const monitorNode = (node: HTMLElement, blockId: string): void => {
  if (streamingObservers.has(blockId) || completedStreams.has(blockId)) return;

  const content = node.textContent?.substring(0, 100) || '';
  const isJSON = content.includes('"type"');

  if (CONFIG.debug) {
    logger.debug(
      `Setting up monitoring for block: ${blockId}, element: ${node.tagName}, format: ${isJSON ? 'JSON' : 'XML'}`,
    );
    logger.debug(`Content preview:`, content);
  }

  // Initialize the last updated timestamp
  touchStreamUpdated(blockId);

  // Set an attribute on the node for easier identification
  node.setAttribute('data-monitored-node', blockId);

  // Track consecutive inactive periods (no content changes)
  let inactivePeriods = 0;
  let lastContentLength = node.textContent?.length || 0;
  let lastEvaluatedLength = -1;
  let lastDetectedIncomplete = false;
  let cachedBlockEl: Element | null = null;
  const getFunctionBlock = (): Element | null => {
    if (!cachedBlockEl?.isConnected) {
      cachedBlockEl =
        getCardHost(blockId)?.card ?? document.querySelector(`.function-block[data-block-id="${blockId}"]`);
    }
    return cachedBlockEl;
  };

  // Clear any stale timer before registering a new periodic checker
  clearStreamTimer(blockId);

  // Register this block with the shared 1-second watchdog to detect abrupt endings
  const checkWatchdog = (): void => {
    // Stop checking completed blocks so watchdogs don't accumulate in long chats
    if (completedStreams.has(blockId)) {
      clearStreamTimer(blockId);
      return;
    }

    // If node is no longer in the DOM, clean up
    if (!document.body.contains(node)) {
      clearStreamTimer(blockId);
      return;
    }

    // Pause abrupt-end detection while the host is actively generating
    if (hostBusy()) {
      inactivePeriods = 0;
      lastContentLength = node.textContent?.length || 0;
      return;
    }

    const currentContent = node.textContent || '';
    if (detectSplitLiteralBlock(node, currentContent)) {
      let target: HTMLElement | null = node;
      while (target && !CONFIG.targetSelectors.some(selector => target!.matches(selector))) {
        target = target.parentElement;
      }
      renderFunctionCall((target ?? node) as HTMLPreElement, { current: false });
      inactivePeriods = 0;
      return;
    }
    const currentLength = currentContent.length;

    if (currentLength !== lastContentLength || currentLength !== lastEvaluatedLength) {
      // Check if content has incomplete tags (XML or JSON)
      const hasOpenFunctionCallsTag =
        currentContent.includes('<function_calls>') && !currentContent.includes('</function_calls>');
      const hasOpenInvokeTag = currentContent.includes('<invoke') && !currentContent.includes('</invoke>');
      const hasOpenParameterTags = hasUnclosedParameterTag(currentContent);

      const hasIncompleteJSON =
        (currentContent.includes('function_call_start') || currentContent.includes('@@DW_CALL')) &&
        isJSONFunctionStreaming(currentContent);

      // Check the current snapshot; a previously partial call can now be complete or invalid.
      lastDetectedIncomplete = hasOpenFunctionCallsTag || hasOpenInvokeTag || hasOpenParameterTags || hasIncompleteJSON;
      lastEvaluatedLength = currentLength;
    }

    // If the current incomplete content hasn't changed in 8 checks,
    // this might be an abruptly ended stream
    if (lastDetectedIncomplete && currentLength === lastContentLength) {
      inactivePeriods++;

      if (inactivePeriods >= 8) {
        // Signal this as stalled right away instead of waiting for timeout
        const functionBlock = getFunctionBlock();
        if (
          functionBlock &&
          !functionBlock.hasAttribute('data-split-fence') &&
          functionBlock.classList.contains('function-loading') &&
          !functionBlock.classList.contains('function-complete') &&
          !functionBlock.querySelector('.execute-button') &&
          !functionBlock.matches('.exec-running, .exec-success, .exec-error')
        ) {
          addBounded(abruptlyEndedStreams, blockId);

          // Use our custom event to trigger stalled stream handling
          const event = new CustomEvent('stream-abruptly-ended', {
            detail: { blockId, element: functionBlock },
          });
          document.dispatchEvent(event);

          if (CONFIG.debug) {
            logger.debug(`Detected abruptly ended stream for block ${blockId}`);
          }

          // Clear this watchdog now (keep observer/registration attached for late recovery)
          clearStreamTimer(blockId);
        }
      }
    } else {
      // Reset if content changed
      inactivePeriods = 0;
      lastContentLength = currentLength;
      abruptlyEndedStreams.delete(blockId);
    }
  };

  activeWatchdogs.set(blockId, checkWatchdog);
  const timer = ensureSharedWatchdog();
  streamingTimers.set(blockId, timer);

  const handleBlockMutation = (mutations?: MutationRecord[]): void => {
    const isProcessingFlag = window._isProcessing !== undefined ? window._isProcessing : isProcessing;
    if (isProcessingFlag) return;

    // Skip if this block is already complete to prevent thrashing
    if (completedStreams.has(blockId)) return;

    // Skip if block is currently transitioning to prevent conflicts
    const functionBlock = getFunctionBlock();
    if (functionBlock?.hasAttribute('data-completing')) return;

    let contentChanged = !mutations;
    let significantChange = false;
    let functionCallPattern = false;

    if (mutations) {
      if (CONFIG.debug) {
        logger.debug(`Mutation detected for blockId: ${blockId}, mutations: ${mutations.length}`);
      }

      for (const mutation of mutations) {
        if (mutation.type === 'characterData' || mutation.type === 'childList') {
          contentChanged = true;

          const targetNode = mutation.target;
          const textContent = targetNode.textContent || '';

          if (!functionCallPattern) {
            PATTERN_CACHE.allFunctionPatterns.lastIndex = 0;
            const hasXMLPattern = PATTERN_CACHE.allFunctionPatterns.test(textContent);
            const hasJSONPattern =
              textContent.includes('"type"') &&
              (textContent.includes('function_call') || textContent.includes('parameter'));
            functionCallPattern = hasXMLPattern || hasJSONPattern;
          }

          if (mutation.type === 'characterData') {
            significantChange = true;
          }

          if (mutation.type === 'childList' && (mutation.addedNodes.length > 0 || mutation.removedNodes.length > 0)) {
            significantChange = true;
          }
        }
      }
    } else if (CONFIG.debug) {
      logger.debug(`Mutation detected for blockId: ${blockId}`);
    }

    if (contentChanged) {
      // Reset the inactive periods counter since we've seen new content
      inactivePeriods = 0;
      lastContentLength = node.textContent?.length || 0;
      lastEvaluatedLength = -1;

      // Update the last updated timestamp when content changes
      touchStreamUpdated(blockId);

      // Remove from abruptly ended if it was previously marked
      if (abruptlyEndedStreams.has(blockId)) {
        abruptlyEndedStreams.delete(blockId);
      }

      // Find the nearest element that contains our monitored node
      let target = node;
      while (target && !CONFIG.targetSelectors.some(selector => target.matches(selector))) {
        target = target.parentElement as HTMLElement;
        if (!target) break;
      }

      if (target) {
        // Log significant changes if debugging is enabled
        if (CONFIG.debug && (significantChange || functionCallPattern)) {
          logger.debug(`Significant content change detected in block ${blockId}`, {
            significantChange,
            functionCallPattern,
          });
        }

        // Use optimized scheduling for better performance
        scheduleOptimizedRender(blockId, target);
      }
    }
  };

  if (directMonitoringActiveCheck()) {
    monitoredNodes.set(blockId, { node, onMutation: handleBlockMutation });
    const handle = {
      disconnect() {
        monitoredNodes.delete(blockId);
      },
    } as unknown as MutationObserver;
    streamingObservers.set(blockId, handle);
    return;
  }

  // Fallback per-node observer for standalone usage/tests when direct monitoring is not active.
  const observer = new MutationObserver(mutations => handleBlockMutation(mutations));
  observer.observe(node, {
    childList: true,
    characterData: true,
    subtree: true,
    attributes: false,
  });

  // Store the observer for later cleanup
  streamingObservers.set(blockId, observer);
};

/**
 * Check for streaming updates in all active blocks
 */
export const checkStreamingUpdates = (): void => {
  if (CONFIG.debug) {
    logger.debug('Checking streaming updates...');
  }
  const targetContainers = [];
  for (const selector of CONFIG.streamingContainerSelectors) {
    const containers = document.querySelectorAll<HTMLElement>(selector);
    targetContainers.push(...Array.from(containers));
  }

  // Find all elements in these containers
  for (const container of targetContainers) {
    for (const selector of CONFIG.targetSelectors) {
      const elements = container.querySelectorAll<HTMLElement>(selector);
      for (const element of elements) {
        const blockId = element.getAttribute('data-block-id');
        if (!blockId) continue;

        renderFunctionCall(element as HTMLPreElement, { current: false });
      }
    }
  }
};

/**
 * Start progressive updates for large streaming content
 */
export let progressiveUpdateTimer: ReturnType<typeof setInterval> | null = null;

/**
 * Start progressive updates for large streaming content
 */
export const startProgressiveUpdates = (): void => {
  if (progressiveUpdateTimer) {
    clearInterval(progressiveUpdateTimer);
  }

  progressiveUpdateTimer = setInterval(() => {
    if (!document.body.contains(document.querySelector('.large-content'))) {
      // No more large content visible, stop the timer
      clearInterval(progressiveUpdateTimer!);
      progressiveUpdateTimer = null;
      return;
    }

    checkStreamingUpdates();
  }, CONFIG.progressiveUpdateInterval);
};
