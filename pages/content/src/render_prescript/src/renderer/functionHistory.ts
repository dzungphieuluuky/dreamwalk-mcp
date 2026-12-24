import { getCallErrorCode, type CallErrorCode } from '../../../../../../packages/core-protocol/src/call-error';
import { ToolResultError } from '../../../types/mcp';
import { cardTrace, record } from '../../../services/diagnostics';
import { activeAutomationBatch, armAutomationSession, isAutomationArmed } from '../../../services/automation-batch';
/**
 * Function history component for displaying previously executed functions
 * This module provides functionality to display and re-execute previously run functions
 * Using URL-based storage to prevent race conditions and isolate function executions by URL
 */

import type { ExecutedFunction } from '../mcpexecute/storage';
import {
  formatExecutionTime,
  getExecutedFunctionsForCurrentUrl,
  storeExecutedFunction,
  getPreviousExecution,
} from '../mcpexecute/storage';
import { displayResult } from './components';
import { openTraceViewer, renderLifecyclePill } from './cardTransparency';
import { onDelegatedClick } from './delegatedEvents';
import { createLogger } from '@extension/shared/lib/logger';

// Add type declaration for global mcpClient access

const logger = createLogger('FunctionHistory');

export interface ExecutionStatusItem {
  callId: string;
  status: 'none' | 'dispatched' | 'succeeded' | 'tool_error' | 'unknown';
  unknownReason?: string;
  mutatingRepeat: boolean;
  mutatingUnknown: boolean;
}

export function describeCallError(error: unknown): {
  message: string;
  control: string;
  code?: CallErrorCode;
} {
  const text = error instanceof Error ? error.message : String(error);
  if (error instanceof ToolResultError) return { message: text, control: '', code: 'tool_result_error' };

  const code = getCallErrorCode(error);
  if (code) {
    let message = text;
    if (code === 'connection_error') {
      message = 'Connection to server failed. Please try reconnecting.';
    } else if (code === 'timeout') {
      message = 'Tool call timed out; it may still have run on the server. Check results before retrying.';
    }
    return { message, control: text, code };
  }

  let message = text;
  if (text.includes('CONNECTION_ERROR') || text.includes('RECONNECT_ERROR')) {
    message = 'Connection to server failed. Please try reconnecting.';
  } else if (text.includes('SERVER_ERROR')) {
    message = 'Server error occurred. Please check server status.';
  } else if (text.includes('not connected') || text.includes('connection')) {
    message = 'Connection lost. Please check your MCP server connection.';
  } else if (/timed? ?out/i.test(text)) {
    message = 'Tool call timed out; it may still have run on the server. Check results before retrying.';
  } else if (text.includes('server unavailable') || text.includes('SERVER_UNAVAILABLE')) {
    message = 'MCP server is unavailable. Please check the server status.';
  }
  return { message, control: text };
}

export const isDuplicateCompletedError = (msg: string): boolean => /Already executed:/i.test(msg);
export const isDuplicateUnknownError = (msg: string): boolean =>
  /Execution outcome unknown:|Previous execution outcome is unknown/i.test(msg);
export const isDuplicateRepeatError = (msg: string): boolean => /Repeated model command blocked/i.test(msg);

export const showLedgerBanner = (
  fnBlock: Element | null | undefined,
  kind: 'completed' | 'warning',
  text: string,
): void => {
  if (!fnBlock) return;
  let banner = fnBlock.querySelector<HTMLDivElement>(':scope > .ledger-banner');
  if (!banner) {
    banner = document.createElement('div');
    banner.setAttribute('role', 'note');
    const results = fnBlock.querySelector(':scope > .function-results-panel:not(.xml-results-panel)');
    if (results) fnBlock.insertBefore(banner, results);
    else fnBlock.appendChild(banner);
  }
  banner.className = `ledger-banner ledger-banner--${kind}`;
  banner.textContent = '';
  const textEl = document.createElement('span');
  textEl.className = 'ledger-banner-text';
  textEl.textContent = `${kind === 'warning' ? '⚠ ' : '✓ '}${text}`;
  banner.appendChild(textEl);
  if (kind === 'warning') {
    const traceBtn = document.createElement('button');
    traceBtn.type = 'button';
    traceBtn.className = 'dw-action-btn dw-action-btn--secondary ledger-trace-button';
    traceBtn.textContent = 'Open Trace';
    onDelegatedClick(traceBtn, ev => {
      ev.stopPropagation();
      void openTraceViewer();
    });
    banner.appendChild(traceBtn);
  }
};

export const clearLedgerBanner = (fnBlock: Element | null | undefined): void => {
  fnBlock?.querySelector(':scope > .ledger-banner')?.remove();
};

export const setButtonLabel = (btn: HTMLButtonElement, label: string): void => {
  const span = btn.querySelector('span');
  if (span) span.textContent = label;
  else btn.textContent = label;
};

export const armUnknownConfirm = (
  btn: HTMLButtonElement,
  fnBlock: Element | null | undefined,
  liveRegion?: HTMLElement | null,
): void => {
  btn.dataset.confirmUnknown = 'true';
  setButtonLabel(btn, 'Confirm rerun');
  showLedgerBanner(fnBlock, 'warning', 'Outcome unknown — check side effects, click Confirm rerun to run again');
  if (liveRegion) liveRegion.textContent = 'Outcome unknown. Check side effects, click Confirm rerun to run again.';
};

export const resetUnknownConfirm = (btn: HTMLButtonElement, label: string): void => {
  delete btn.dataset.confirmUnknown;
  setButtonLabel(btn, label);
};

export async function queryExecutionStatus(
  calls: Array<{ callId: string; toolName: string; args: Record<string, unknown> }>,
): Promise<ExecutionStatusItem[] | null> {
  if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage || !calls.length) return null;
  try {
    const resp = await chrome.runtime.sendMessage({
      type: 'mcp:get-execution-status',
      payload: { scopeUrl: location.href, calls },
    });
    const statuses = resp?.payload?.statuses ?? resp?.statuses;
    return Array.isArray(statuses) ? (statuses as ExecutionStatusItem[]) : null;
  } catch {
    return null;
  }
}

declare global {
  interface Window {
    mcpClient?: any;
  }
}

/**
 * Create a history panel for previously executed functions
 *
 * @param blockDiv Function block div container
 * @param callId Unique ID for the function call
 * @param contentSignature Content signature for the function call
 * @returns The created history panel element
 */
export const createHistoryPanel = (
  blockDiv: HTMLDivElement,
  callId: string,
  contentSignature: string,
): HTMLDivElement => {
  // First, remove any existing history panels to ensure we only have one
  const existingPanels = blockDiv.querySelectorAll('.function-history-panel');
  existingPanels.forEach(panel => panel.remove());

  // Also check if we're in a function-buttons container and need to clean up the parent block
  if (blockDiv.classList.contains('function-buttons')) {
    const parentBlock = blockDiv.closest('.function-block');
    if (parentBlock) {
      const parentPanels = parentBlock.querySelectorAll('.function-history-panel');
      parentPanels.forEach(panel => panel.remove());
    }
  }

  // Create history panel
  const historyPanel = document.createElement('div');
  historyPanel.className = 'function-history-panel';
  historyPanel.style.display = 'none';

  // Add to block div
  if (blockDiv.classList.contains('function-buttons')) {
    // If we're in a button container, add historyPanel to the parent
    const parentBlock = blockDiv.closest('.function-block');
    if (parentBlock) {
      parentBlock.appendChild(historyPanel);
    } else {
      blockDiv.appendChild(historyPanel);
    }
  } else {
    blockDiv.appendChild(historyPanel);
  }

  return historyPanel;
};

/**
 * Update the history panel with execution data
 *
 * @param historyPanel History panel element
 * @param executionData Execution data to display
 * @param mcpClient MCP client for re-executing functions (new architecture)
 */
export const updateHistoryPanel = (
  historyPanel: HTMLDivElement,
  executionData: ExecutedFunction,
  mcpClient: any,
): void => {
  // Clear existing content
  historyPanel.innerHTML = '';

  // Create header
  const header = document.createElement('div');
  header.className = 'function-history-header';
  header.textContent = 'Execution History';
  historyPanel.appendChild(header);

  // Create execution info
  const executionInfo = document.createElement('div');
  executionInfo.className = 'function-execution-info';

  // Format the execution time
  const executionTime = formatExecutionTime(executionData.executedAt);

  executionInfo.textContent = `Last run ${executionTime}`;
  historyPanel.appendChild(executionInfo);

  // Create re-execute button
  const reExecuteBtn = document.createElement('button');
  reExecuteBtn.className = 'function-reexecute-button';
  reExecuteBtn.textContent = 'Run again';

  // Params were too large to persist — re-execute can't reconstruct the args.
  if (executionData.paramsOmitted) {
    reExecuteBtn.disabled = true;
    reExecuteBtn.title = 'Parameters too large to store — re-run from the function block above';
  }

  // Handle re-execution with async mcpClient
  onDelegatedClick(reExecuteBtn, async (ev?: MouseEvent) => {
    if (reExecuteBtn.disabled) return;
    const batch = activeAutomationBatch();
    if (location.hostname === 'www.google.com' && !batch?.validTurn) return;
    const isAutomated = !(ev && ev.isTrusted);
    if (isAutomated && !isAutomationArmed()) return;
    const fnBlock = historyPanel.closest('.function-block') as HTMLElement | null;
    const confirmUnknown = !isAutomated && reExecuteBtn.dataset.confirmUnknown === 'true';

    if (!isAutomated && fnBlock?.dataset.ledgerStatus === 'unknown' && !confirmUnknown) {
      armUnknownConfirm(reExecuteBtn, fnBlock);
      return;
    }

    // Create results panel if it doesn't exist
    let resultsPanel = historyPanel.parentElement?.querySelector(
      `.function-results-panel[data-call-id="${executionData.callId}"]`,
    ) as HTMLDivElement;

    // overflow
    if (resultsPanel) {
      resultsPanel.style.overflow = 'auto';
      resultsPanel.style.maxHeight = '200px';
    }

    if (!resultsPanel) {
      resultsPanel = document.createElement('div');
      resultsPanel.className = 'function-results-panel';
      resultsPanel.setAttribute('data-call-id', executionData.callId);
      resultsPanel.setAttribute('data-function-name', executionData.functionName);
      resultsPanel.style.display = 'block';
      historyPanel.parentElement?.appendChild(resultsPanel);
    } else {
      resultsPanel.style.display = 'block';
      resultsPanel.innerHTML = '';
    }

    // Create loading indicator
    const loadingIndicator = document.createElement('div');
    loadingIndicator.className = 'function-results-loading';
    loadingIndicator.textContent = 'Executing...';
    resultsPanel.appendChild(loadingIndicator);

    const trace = cardTrace(fnBlock, isAutomated ? 'automatic' : 'rerun');
    fnBlock?.classList.remove('exec-success', 'exec-error');
    fnBlock?.classList.add('exec-running');
    const t0 = performance.now();

    try {
      if (!mcpClient) {
        record(trace, 'offline');
        fnBlock?.classList.replace('exec-running', 'exec-error');
        displayResult(resultsPanel, loadingIndicator, false, 'Error: mcpClient not found');
        return;
      }

      // Check if mcpClient is ready
      if (!mcpClient.isReady || !mcpClient.isReady()) {
        record(trace, 'offline');
        fnBlock?.classList.replace('exec-running', 'exec-error');
        displayResult(resultsPanel, loadingIndicator, false, 'Error: MCP client not ready');
        return;
      }

      logger.debug(`Re-executing function ${executionData.functionName}`);
      if (!isAutomated) {
        armAutomationSession();
      }

      try {
        const toolName = isAutomated
          ? executionData.functionName
          : (mcpClient.resolveToolName?.(executionData.functionName, trace) ?? executionData.functionName);
        let manualApprovalToken: string | undefined;
        if (!isAutomated && typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
          try {
            const minted = await chrome.runtime.sendMessage({
              type: 'mcp:mint-manual-approval',
              payload: {
                toolName,
                args: executionData.params,
                mode: 'rerun',
                ...(confirmUnknown ? { confirmUnknown: true } : {}),
              },
            });
            if (minted?.ok && typeof minted.token === 'string') {
              manualApprovalToken = minted.token;
            }
          } catch {
            // Fall through without token
          }
        }
        if (batch?.validTurn && !batch.current) {
          record(trace, 'navigation');
          return;
        }
        if (confirmUnknown) resetUnknownConfirm(reExecuteBtn, 'Run again');
        const result = await mcpClient.callTool(toolName, executionData.params, executionData.callId, {
          automated: isAutomated,
          trace,
          manualApprovalToken,
          executionMode: isAutomated ? 'automatic' : 'rerun',
          ...(confirmUnknown ? { confirmUnknown: true } : {}),
        });

        if (fnBlock) {
          fnBlock.dataset.ledgerStatus = 'succeeded';
          clearLedgerBanner(fnBlock);
          fnBlock.classList.replace('exec-running', 'exec-success');
          renderLifecyclePill(fnBlock, { tone: 'success', label: 'Completed' });
        }
        displayResult(
          resultsPanel,
          loadingIndicator,
          true,
          result,
          performance.now() - t0,
          batch?.current ?? true,
          executionData.params,
          trace,
        );
        record(trace, batch?.current === false ? 'navigation' : 'processed');

        // Update the execution record with new timestamp
        // Always use the current URL context when storing execution data
        const updatedExecutionData = storeExecutedFunction(
          executionData.functionName,
          executionData.callId,
          executionData.params,
          executionData.contentSignature,
          batch?.url,
        );

        // Update the history panel with the new timestamp
        updateHistoryPanel(historyPanel, updatedExecutionData, mcpClient);
      } catch (toolError: any) {
        const { message: errorMessage, control, code } = describeCallError(toolError);
        if (code === 'duplicate_unknown' || (!code && isDuplicateUnknownError(control))) {
          if (fnBlock) {
            fnBlock.dataset.ledgerStatus = 'unknown';
            fnBlock.classList.remove('exec-running');
          }
          if (!isAutomated) armUnknownConfirm(reExecuteBtn, fnBlock);
          else showLedgerBanner(fnBlock, 'warning', 'Outcome unknown — check side effects before rerunning');
          resultsPanel.style.display = 'none';
          return;
        }
        if (code === 'duplicate_completed' || (!code && isDuplicateCompletedError(control))) {
          if (fnBlock) {
            fnBlock.dataset.ledgerStatus = 'succeeded';
            fnBlock.classList.remove('exec-running');
          }
          showLedgerBanner(fnBlock, 'completed', 'Already executed — use Run again to rerun');
          resultsPanel.style.display = 'none';
          return;
        }

        if (fnBlock) {
          if (toolError instanceof ToolResultError) fnBlock.dataset.ledgerStatus = 'tool_error';
          renderLifecyclePill(fnBlock, { tone: 'error', label: 'Failed' });
        }
        fnBlock?.classList.replace('exec-running', 'exec-error');
        displayResult(resultsPanel, loadingIndicator, false, errorMessage, performance.now() - t0);
      }
    } catch (error: any) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error('Re-execute error:', error);

      fnBlock?.classList.replace('exec-running', 'exec-error');
      displayResult(resultsPanel, loadingIndicator, false, `Unexpected error: ${errorMessage}`, performance.now() - t0);
    }
  });

  historyPanel.appendChild(reExecuteBtn);

  // Show the panel
  historyPanel.style.display = 'block';
};

/**
 * Check for previously executed functions and update the UI accordingly
 *
 * @param blockDiv Function block div container
 * @param functionName Name of the function
 * @param callId Unique ID for the function call
 * @param contentSignature Content signature for the function
 */
export const checkAndDisplayFunctionHistory = (
  blockDiv: HTMLDivElement,
  functionName: string,
  callId: string,
  contentSignature: string,
): void => {
  // Get executed functions for the current URL
  const executedFunctions = getExecutedFunctionsForCurrentUrl();

  // Find matching executions - direct lookup from localStorage to prevent race conditions
  const exactMatch = getPreviousExecution(functionName, callId, contentSignature);
  const matchingExecutions = exactMatch ? [exactMatch] : [];

  // Fallback to filter method if exact match not found
  if (!exactMatch) {
    const filteredMatches = executedFunctions.filter(
      func =>
        func.functionName === functionName && func.callId === callId && func.contentSignature === contentSignature,
    );
    filteredMatches.forEach(match => matchingExecutions.push(match));
  }

  if (matchingExecutions.length > 0) {
    // Sort by execution time (newest first) and take only the latest
    const latestExecution = matchingExecutions.sort((a, b) => b.executedAt - a.executedAt)[0];

    // Create history panel (this will remove any existing panels)
    const historyPanel = createHistoryPanel(blockDiv, callId, contentSignature);

    // Access the global mcpClient instead of mcpHandler
    const mcpClient = (window as any).mcpClient;

    // Update the panel with the latest execution data
    updateHistoryPanel(historyPanel, latestExecution, mcpClient);

    // Log that we're showing only the latest execution
    logger.debug(
      `Showing only the latest execution from ${matchingExecutions.length} matches for function ${functionName}`,
    );
  }
};
