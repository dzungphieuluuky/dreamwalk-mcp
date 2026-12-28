import { CONFIG } from '../core/config';
import { renderFunctionResult, processedResultElements } from '../renderer/functionResult';
import { createLogger } from '@extension/shared/lib/logger';
import {
  isDirectMonitoringActive,
  setFunctionResultObserverCallback,
  startDirectMonitoring,
  stopDirectMonitoring,
} from './mutationObserver';

// State for processing and observers

const logger = createLogger('FunctionResultObserver');

const isProcessing = false;
let isMonitoringFunctionResults = false;

/**
 * Process all function results in the document
 * @returns Number of processed function results
 */
export const processFunctionResults = (): number => {
  if (!CONFIG.function_result_selector || CONFIG.function_result_selector.length === 0) {
    return 0;
  }

  return checkForUnprocessedFunctionResults();
};

/**
 * Check for unprocessed function results in the document
 * @returns Number of processed function results
 */
export const checkForUnprocessedFunctionResults = (): number => {
  if (!CONFIG.function_result_selector || CONFIG.function_result_selector.length === 0) {
    return 0;
  }

  const targetElements = getTargetElements();
  let processedCount = 0;

  // Process each target element
  for (const element of targetElements) {
    if (!processedResultElements.has(element)) {
      const isProcessingRef = { current: isProcessing };
      const success = renderFunctionResult(element, isProcessingRef);
      if (success) {
        processedCount++;
      }
    }
  }

  if (CONFIG.debug && processedCount > 0) {
    logger.debug(`Processed ${processedCount} function results`);
  }

  return processedCount;
};

let cachedResultSelectorsRef: readonly string[] | null = null;
let cachedResultSelectorString = '';
let cachedResultSelectorsLen = -1;

const getJoinedResultSelector = (): string => {
  const list = CONFIG.function_result_selector;
  if (!list || list.length === 0) return '';
  if (cachedResultSelectorsRef !== list || cachedResultSelectorsLen !== list.length) {
    cachedResultSelectorsRef = list;
    cachedResultSelectorsLen = list.length;
    cachedResultSelectorString = list.join(',');
  }
  return cachedResultSelectorString;
};

const processResultElement = (element: HTMLElement): boolean => {
  if (processedResultElements.has(element)) return false;
  const isProcessingRef = { current: isProcessing };
  return renderFunctionResult(element, isProcessingRef);
};

/**
 * Get all elements in the document that might contain function results
 */
const getTargetElements = (): HTMLElement[] => {
  const joined = getJoinedResultSelector();
  if (!joined) return [];

  const seen = new Set<HTMLElement>();
  try {
    const matches = document.querySelectorAll(joined);
    for (const match of matches) {
      if (match instanceof HTMLElement) seen.add(match);
    }
    return Array.from(seen);
  } catch (e) {
    logger.error(`Invalid joined selector: ${joined}`, e);
  }

  for (const selector of CONFIG.function_result_selector ?? []) {
    try {
      const matches = document.querySelectorAll(selector);
      for (const match of matches) {
        if (match instanceof HTMLElement) seen.add(match);
      }
    } catch (err) {
      logger.error(`Invalid selector: ${selector}`, err);
    }
  }
  return Array.from(seen);
};

/**
 * Inspect only added or mutated nodes for unprocessed function results.
 */
export const checkAddedNodesForResults = (nodes: Iterable<Node>): number => {
  const joined = getJoinedResultSelector();
  if (!joined) return 0;

  const candidates = new Set<HTMLElement>();
  for (const node of nodes) {
    const el =
      node.nodeType === Node.ELEMENT_NODE
        ? (node as HTMLElement)
        : node.parentElement instanceof HTMLElement
          ? node.parentElement
          : null;
    if (!el) continue;

    try {
      if (el.matches(joined)) {
        candidates.add(el);
      } else {
        const closestMatch = el.closest(joined);
        if (closestMatch instanceof HTMLElement) candidates.add(closestMatch);
      }
      const nested = el.querySelectorAll(joined);
      for (const match of nested) {
        if (match instanceof HTMLElement) candidates.add(match);
      }
    } catch {
      for (const selector of CONFIG.function_result_selector ?? []) {
        try {
          if (el.matches(selector)) candidates.add(el);
          const nested = el.querySelectorAll(selector);
          for (const match of nested) {
            if (match instanceof HTMLElement) candidates.add(match);
          }
        } catch {
          // Ignore invalid individual selector
        }
      }
    }
  }

  let processedCount = 0;
  for (const element of candidates) {
    if (processResultElement(element)) {
      processedCount++;
    }
  }

  if (CONFIG.debug && processedCount > 0) {
    logger.debug(`Processed ${processedCount} incremental function results`);
  }
  return processedCount;
};

/**
 * Inspect mutations forwarded from the shared MutationObserver for function results
 */
const handleFunctionResultMutations = (mutations: MutationRecord[]): void => {
  const changedNodes: Node[] = [];

  for (const mutation of mutations) {
    if (mutation.type === 'childList') {
      for (const node of Array.from(mutation.addedNodes)) {
        changedNodes.push(node);
      }
    } else if (mutation.type === 'characterData') {
      changedNodes.push(mutation.target);
    }
  }

  if (changedNodes.length > 0) {
    checkAddedNodesForResults(changedNodes);
  }
};

/**
 * Start direct monitoring of content for function results using the shared observer
 */
export const startFunctionResultMonitoring = (): void => {
  if (!CONFIG.function_result_selector || CONFIG.function_result_selector.length === 0) {
    if (CONFIG.debug) {
      logger.debug('Function result monitoring disabled: no selectors configured');
    }
    return;
  }

  if (CONFIG.debug) {
    logger.debug('Starting function result monitoring');
  }

  // Initial processing
  processFunctionResults();

  isMonitoringFunctionResults = true;
  setFunctionResultObserverCallback(handleFunctionResultMutations);

  if (!isDirectMonitoringActive()) {
    startDirectMonitoring();
  }

  if (CONFIG.debug) {
    logger.debug('Function result monitoring started');
  }
};

/**
 * Stop direct monitoring of content for function results
 */
export const stopFunctionResultMonitoring = (): void => {
  if (!isMonitoringFunctionResults) {
    return;
  }

  isMonitoringFunctionResults = false;
  setFunctionResultObserverCallback(null);

  if (!CONFIG.enableDirectMonitoring && isDirectMonitoringActive()) {
    stopDirectMonitoring();
  }

  if (CONFIG.debug) {
    logger.debug('Function result monitoring stopped');
  }
};

/**
 * Initialize the observer for function results
 */
export const initializeFunctionResultObserver = (): void => {
  if (!CONFIG.function_result_selector || CONFIG.function_result_selector.length === 0) {
    if (CONFIG.debug) {
      logger.debug('Function result observer not initialized: no selectors configured');
    }
    return;
  }

  startFunctionResultMonitoring();
};
