import { CONFIG } from '../core/config';
import { debounce } from '../utils/index';
import { renderFunctionCall, renderedFunctionBlocks, processedElements } from '../renderer/index';
import {
  monitorNode,
  notifyMonitoredMutation,
  setDirectMonitoringActiveCheck,
  streamingObservers,
  clearStreamTimer,
  clearAllStreamTimers,
  updateQueue,
  streamingLastUpdated,
  startProgressiveUpdates,
} from './streamObserver';
import { streamingContentLengths } from '../parser/index';
import {
  clearStalledIndicator,
  preExistingIncompleteBlocks,
  startStalledStreamDetection,
  stopStalledStreamDetection,
} from './stalledStreamHandler';
import { createLogger } from '@extension/shared/lib/logger';
import { subscribeDomHub } from '../../../core/dom-hub';

// State for processing and observers
let isProcessing = false;
let unsubscribeFunctionCalls: (() => void) | null = null;
let updateThrottleTimer: ReturnType<typeof setTimeout> | null = null;
let functionResultMutationCallback: ((mutations: MutationRecord[]) => void) | null = null;

export const setFunctionResultObserverCallback = (cb: ((mutations: MutationRecord[]) => void) | null): void => {
  functionResultMutationCallback = cb;
};

export const isDirectMonitoringActive = (): boolean => unsubscribeFunctionCalls !== null;

setDirectMonitoringActiveCheck(isDirectMonitoringActive);

const logger = createLogger('MutationObserver');

// Extend window type
declare global {
  interface Window {
    _isProcessing?: boolean;
    _updateQueue?: Map<string, HTMLElement>;
    _stalledStreams?: Set<string>;
    _stalledStreamRetryCount?: Map<string, number>;
    _processUpdateQueue?: () => void;
    preExistingIncompleteBlocks?: Set<string>;
  }
}

const cleanupBlockState = (blockId: string): void => {
  clearStreamTimer(blockId);
  const observer = streamingObservers.get(blockId);
  if (observer) {
    observer.disconnect();
    streamingObservers.delete(blockId);
  }
  renderedFunctionBlocks.delete(blockId);
  // Also drop per-segment cards (multi-call blocks render blockId-s1, blockId-s2, …).
  Array.from(renderedFunctionBlocks.keys())
    .filter(k => k.startsWith(`${blockId}-s`))
    .forEach(k => renderedFunctionBlocks.delete(k));
  streamingLastUpdated.delete(blockId);
  clearStalledIndicator(blockId);
  // Clean up keys starting with blockId- from streamingContentLengths
  Array.from(streamingContentLengths.keys())
    .filter(key => key.startsWith(`${blockId}-`))
    .forEach(key => streamingContentLengths.delete(key));
};

/**
 * Process queued updates with stabilization for smoothness
 */
export const processUpdateQueue = (): void => {
  if (isProcessing) return;

  const snapshot = Array.from(updateQueue.entries());
  updateQueue.clear();

  const validUpdates = new Map<string, HTMLElement>();
  for (const [blockId, node] of snapshot) {
    if (document.body.contains(node)) {
      validUpdates.set(blockId, node);
      streamingLastUpdated.set(blockId, Date.now());
      clearStalledIndicator(blockId);
    } else {
      if (CONFIG.debug) logger.debug(`Node for block ${blockId} removed, skipping update and cleaning up.`);
      cleanupBlockState(blockId);
    }
  }

  if (validUpdates.size === 0) return;

  isProcessing = true;
  window._isProcessing = true;

  try {
    validUpdates.forEach((node, blockId) => {
      if (CONFIG.debug) logger.debug(`Processing update for block: ${blockId}`);
      renderFunctionCall(node as HTMLPreElement, { current: isProcessing });
    });

    const hasLargeStreaming = Array.from(streamingContentLengths.values()).some(
      length => length > CONFIG.largeContentThreshold,
    );

    if (hasLargeStreaming) {
      startProgressiveUpdates();
    }
  } catch (e) {
    logger.error('Error processing update queue:', e);
  } finally {
    isProcessing = false;
    window._isProcessing = false;
    if (updateQueue.size > 0) {
      queueMicrotask(processUpdateQueue);
    }
  }
};

// Expose shared state to window
if (typeof window !== 'undefined') {
  window._isProcessing = isProcessing;
  window._updateQueue = updateQueue;
  window._stalledStreams = window._stalledStreams || new Set<string>();
  window._stalledStreamRetryCount = window._stalledStreamRetryCount || new Map<string, number>();
  window.preExistingIncompleteBlocks = preExistingIncompleteBlocks;
  window._processUpdateQueue = processUpdateQueue;
}

/**
 * Process all function calls in the document
 */
export const processFunctionCalls = (): number => {
  const processedCount = checkForUnprocessedFunctionCalls();
  return processedCount;
};

// element -> textContent at which renderFunctionCall last declined it (not a tool call).
const nonToolText = new WeakMap<Element, string>();

/**
 * Check for unprocessed function calls in the document
 */
export const checkForUnprocessedFunctionCalls = (): number => {
  let processedCount = 0;

  // Sites that swap a code block's element after hydration (ChatGPT renders a placeholder, then the
  // final data-code-block node) leave the first card behind with no source; the new node gets its own
  // card below, so drop cards whose source is gone. Multi-call cards use `${blockId}-s${i}`.
  document.querySelectorAll<HTMLElement>('.function-block[data-block-id^="block-"]').forEach(card => {
    // Fast path: the card's own source is still attached. Only fall back to the document-wide
    // query (O(DOM) per card) when it isn't, e.g. the site replaced it with a same-id node.
    if (card._mcpSource?.isConnected) return;
    const cardId = card.getAttribute('data-block-id')!;
    const sourceId = cardId.replace(/-s\d+$/, '');
    if (!document.querySelector(`[data-block-id="${sourceId}"]:not(.function-block)`)) {
      card.remove();
      renderedFunctionBlocks.delete(cardId);
      cleanupBlockState(sourceId);
    }
  });

  // Get all pre/code elements in the document that might contain function calls
  const getTargetElements = (): HTMLElement[] => {
    const elements: HTMLElement[] = [];
    for (const selector of CONFIG.targetSelectors) {
      const found = document.querySelectorAll<HTMLElement>(selector);
      elements.push(...Array.from(found));
    }
    return elements;
  };

  // Process each target element
  const elements = getTargetElements();
  for (const element of elements) {
    if (
      !processedElements.has(element) &&
      !element.closest('.function-block') &&
      !element.closest('[data-dw-merged-into]')
    ) {
      // Ordinary code blocks never enter processedElements; skip re-parsing them until their text changes.
      const text = element.textContent ?? '';
      if (nonToolText.get(element) === text) continue;

      const result = renderFunctionCall(element as HTMLPreElement, { current: false });
      if (result) {
        processedCount++;
        const resolvedBlockId =
          element.getAttribute('data-block-id') || `block-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
        monitorNode(element, resolvedBlockId);
      } else if (!processedElements.has(element) && !hasCallPattern(text)) {
        nonToolText.set(element, text);
      }
    }
  }

  return processedCount;
};

// XML or (lenient, possibly partial/streaming) JSON function-call text. textContent is read once by
// the caller; the regex avoids trim() copying large subtrees' text.
const hasCallPattern = (text: string, allowArray = false): boolean =>
  text.includes('<function_calls>') ||
  text.includes('<invoke') ||
  text.includes('@@DW_CALL') ||
  (text.includes('"type"') && (text.includes('function_call') || text.includes('parameter'))) ||
  (text.length < 50 && (allowArray ? /^\s*[{[]/ : /^\s*\{/).test(text));

/**
 * Start direct monitoring of content for function calls
 */
export const startDirectMonitoring = (): void => {
  if (!CONFIG.enableDirectMonitoring && !functionResultMutationCallback) return;

  // Start with a clean slate
  stopDirectMonitoring();

  if (CONFIG.enableDirectMonitoring) {
    // Process any existing function calls
    processFunctionCalls();

    // Set up stalled stream detection
    startStalledStreamDetection();
  }

  // Define a function to observe DOM changes and process new function calls
  const handleDomChanges = debounce(() => {
    if (!isProcessing) {
      const processedCount = checkForUnprocessedFunctionCalls();
      if (processedCount > 0 && CONFIG.debug) {
        logger.debug(`Processed ${processedCount} new function blocks`);
      }
    }
  }, CONFIG.updateThrottle);

  // Subscribe to the shared document-level DomMutationHub
  unsubscribeFunctionCalls = subscribeDomHub(
    ({ records: mutations }) => {
      if (CONFIG.enableDirectMonitoring) {
        const targetSel = CONFIG.targetSelectors;
        const targetSelJoined = targetSel.join(',');
        const streamSel = CONFIG.streamingContainerSelectors;
        const streamSelJoined = streamSel.join(',');
        let shouldProcess = false;
        let potentialFunctionCall = false;
        const mutatedBlocks = new Set<string>();

        for (const mutation of mutations) {
          // Route mutations inside monitored nodes directly to their block handler instead of
          // spawning per-block MutationObservers or triggering a full-document rescan.
          const t: Node = mutation.target;
          const el = t.nodeType === Node.ELEMENT_NODE ? (t as Element) : t.parentElement;
          const monitored = el?.closest('[data-monitored-node]');
          if (monitored) {
            const blockId = monitored.getAttribute('data-monitored-node');
            if (blockId) mutatedBlocks.add(blockId);
            continue;
          }
          if (shouldProcess) continue;
          if (el?.closest('.function-block')) continue;

          // Check if any added nodes might contain function calls
          if (mutation.type === 'childList' && mutation.addedNodes.length > 0) {
            for (const node of Array.from(mutation.addedNodes)) {
              if (node.nodeType === Node.ELEMENT_NODE) {
                const element = node as Element;
                if (element.classList.contains('function-block')) continue; // our own card

                // Cheapest checks first; querySelector stops at the first match (querySelectorAll walked all).
                if (
                  targetSel.some(sel => element.matches(sel)) ||
                  element.querySelector(targetSelJoined) ||
                  streamSel.some(sel => element.matches(sel)) ||
                  element.querySelector(streamSelJoined) ||
                  hasCallPattern(element.textContent || '')
                ) {
                  potentialFunctionCall = true;
                  shouldProcess = true;
                  break;
                }
              } else if (node.nodeType === Node.TEXT_NODE && hasCallPattern(node.textContent || '')) {
                potentialFunctionCall = true;
                shouldProcess = true;
                break;
              }
            }
          } else if (mutation.type === 'characterData' && hasCallPattern(mutation.target.textContent || '', true)) {
            potentialFunctionCall = true;
            shouldProcess = true;
          }
        }

        for (const blockId of mutatedBlocks) {
          notifyMonitoredMutation(blockId);
        }

        if (shouldProcess) {
          if (potentialFunctionCall && CONFIG.debug) {
            logger.debug('Potential function call detected, processing DOM changes');
          }
          // MutationObserver callbacks run before the next paint: rendering here (not after a
          // debounce) swaps raw call text for the card before it is ever painted. Already-rendered
          // blocks are skipped above, so this only scans until a new block gets its card.
          if (!isProcessing) checkForUnprocessedFunctionCalls();
          else handleDomChanges();
        }
      }

      functionResultMutationCallback?.(mutations);
    },
    { types: ['childList', 'characterData'] },
  );
  if (CONFIG.debug) logger.debug('Direct monitoring started for function calls');
};

/**
 * Stop direct monitoring of content for function calls
 */
export const stopDirectMonitoring = (): void => {
  // Unsubscribe from the shared mutation hub
  if (unsubscribeFunctionCalls) {
    unsubscribeFunctionCalls();
    unsubscribeFunctionCalls = null;
  }

  // Clear all per-block periodic checker timers
  clearAllStreamTimers();

  // Disconnect all streaming observers
  streamingObservers.forEach(observer => observer.disconnect());
  streamingObservers.clear();

  // Clear the streaming update timer
  if (updateThrottleTimer) {
    clearTimeout(updateThrottleTimer);
    updateThrottleTimer = null;
  }

  // Stop stalled stream detection
  stopStalledStreamDetection();

  if (CONFIG.debug) logger.debug('Direct monitoring stopped for function calls');
};

/**
 * Initialize the observer for function calls
 */
export const initializeObserver = (): void => {
  if (CONFIG.enableDirectMonitoring) {
    startDirectMonitoring();
  }
};
