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
import { getCardHost } from '../../../../../../packages/ui-cards/src/card-host';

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

let cachedTargetSelectorsRef: readonly string[] | null = null;
let cachedTargetSelectorJoined = '';
let cachedTargetSelectorsLen = -1;

const getJoinedTargetSelector = (): string => {
  const list = CONFIG.targetSelectors;
  if (!list || list.length === 0) return '';
  if (cachedTargetSelectorsRef !== list || cachedTargetSelectorsLen !== list.length) {
    cachedTargetSelectorsRef = list;
    cachedTargetSelectorsLen = list.length;
    cachedTargetSelectorJoined = list.join(',');
  }
  return cachedTargetSelectorJoined;
};

/**
 * Drop cards in renderedFunctionBlocks whose source node is detached and has no replacement.
 */
const pruneDetachedCards = (): void => {
  if (renderedFunctionBlocks.size === 0) return;
  for (const [cardId, card] of Array.from(renderedFunctionBlocks.entries())) {
    if (!(card instanceof HTMLElement)) {
      renderedFunctionBlocks.delete(cardId);
      continue;
    }
    if (card._mcpSource?.isConnected) continue;
    const sourceId = cardId.replace(/-s\d+$/, '');
    if (!card.isConnected || !document.querySelector(`[data-block-id="${sourceId}"]:not(.function-block)`)) {
      const cardHost = getCardHost(cardId);
      if (cardHost) cardHost.destroy();
      else card.remove();
      renderedFunctionBlocks.delete(cardId);
      cleanupBlockState(sourceId);
    }
  }
};

const processCandidateElement = (element: HTMLElement): boolean => {
  if (
    processedElements.has(element) ||
    element.closest('.function-block') ||
    element.closest('[data-dw-merged-into]')
  ) {
    return false;
  }
  const text = element.textContent ?? '';
  if (nonToolText.get(element) === text) return false;

  const result = renderFunctionCall(element as HTMLPreElement, { current: false });
  if (result) {
    const resolvedBlockId =
      element.getAttribute('data-block-id') || `block-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
    monitorNode(element, resolvedBlockId);
    return true;
  }
  if (!processedElements.has(element) && !hasCallPattern(text)) {
    nonToolText.set(element, text);
  }
  return false;
};

/**
 * Check only added or changed DOM candidates for unprocessed function calls (O(mutated nodes)).
 */
export const checkMutatedCandidates = (addedNodes: Iterable<Node>, changedTargets: Iterable<Node> = []): number => {
  const targetSelJoined = getJoinedTargetSelector();
  if (!targetSelJoined) return 0;

  const candidates = new Set<HTMLElement>();
  const collectFromNode = (node: Node): void => {
    const el =
      node.nodeType === Node.ELEMENT_NODE
        ? (node as HTMLElement)
        : node.parentElement instanceof HTMLElement
          ? node.parentElement
          : null;
    if (
      !el ||
      el.classList.contains('function-block') ||
      el.classList.contains('dw-card-host') ||
      el.closest('.function-block')
    )
      return;

    if (el.matches(targetSelJoined)) {
      candidates.add(el);
    } else {
      const ancestor = el.closest(targetSelJoined);
      if (ancestor instanceof HTMLElement) candidates.add(ancestor);
    }

    if (node.nodeType === Node.ELEMENT_NODE) {
      const nested = el.querySelectorAll<HTMLElement>(targetSelJoined);
      for (const match of nested) {
        candidates.add(match);
      }
    }
  };

  for (const node of addedNodes) collectFromNode(node);
  for (const node of changedTargets) collectFromNode(node);

  if (candidates.size === 0) return 0;

  let processedCount = 0;
  for (const element of candidates) {
    if (processCandidateElement(element)) {
      processedCount++;
    }
  }
  return processedCount;
};

/**
 * Check for unprocessed function calls in the document (used on initial load and explicit rescans).
 */
export const checkForUnprocessedFunctionCalls = (): number => {
  pruneDetachedCards();
  const targetSelJoined = getJoinedTargetSelector();
  if (!targetSelJoined) return 0;

  let processedCount = 0;
  const elements = document.querySelectorAll<HTMLElement>(targetSelJoined);
  for (const element of elements) {
    if (processCandidateElement(element)) {
      processedCount++;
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

  const pendingAdded = new Set<Node>();
  const pendingChanged = new Set<Node>();

  // Debounced fallback flush when mutations arrive while already processing
  const handleDomChanges = debounce(() => {
    if (isProcessing || (pendingAdded.size === 0 && pendingChanged.size === 0)) return;
    const added = Array.from(pendingAdded);
    const changed = Array.from(pendingChanged);
    pendingAdded.clear();
    pendingChanged.clear();
    const processedCount = checkMutatedCandidates(added, changed);
    if (processedCount > 0 && CONFIG.debug) {
      logger.debug(`Processed ${processedCount} new function blocks`);
    }
  }, CONFIG.updateThrottle);

  // Subscribe to the shared document-level DomMutationHub
  unsubscribeFunctionCalls = subscribeDomHub(
    ({ records: mutations }) => {
      if (CONFIG.enableDirectMonitoring) {
        const mutatedBlocks = new Set<string>();
        const addedNodes: Node[] = [];
        const changedTargets: Node[] = [];
        let hasRemoved = false;

        for (const mutation of mutations) {
          if (mutation.type === 'childList' && mutation.removedNodes.length > 0) {
            hasRemoved = true;
          }
          const t: Node = mutation.target;
          const el = t.nodeType === Node.ELEMENT_NODE ? (t as Element) : t.parentElement;
          const monitored = el?.closest('[data-monitored-node]');
          if (monitored) {
            const blockId = monitored.getAttribute('data-monitored-node');
            if (blockId) mutatedBlocks.add(blockId);
            continue;
          }
          if (el?.closest('.function-block')) continue;

          if (mutation.type === 'childList' && mutation.addedNodes.length > 0) {
            for (const node of Array.from(mutation.addedNodes)) {
              if (node.nodeType === Node.ELEMENT_NODE) {
                const element = node as Element;
                if (element.classList.contains('function-block') || element.classList.contains('dw-card-host'))
                  continue;
                addedNodes.push(element);
              } else if (node.nodeType === Node.TEXT_NODE) {
                changedTargets.push(node);
              }
            }
          } else if (mutation.type === 'characterData') {
            changedTargets.push(mutation.target);
          }
        }

        for (const blockId of mutatedBlocks) {
          notifyMonitoredMutation(blockId);
        }

        if (hasRemoved) {
          pruneDetachedCards();
        }

        if (addedNodes.length > 0 || changedTargets.length > 0) {
          if (!isProcessing) {
            checkMutatedCandidates(addedNodes, changedTargets);
          } else {
            for (const n of addedNodes) pendingAdded.add(n);
            for (const n of changedTargets) pendingChanged.add(n);
            handleDomChanges();
          }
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
