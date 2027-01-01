import { getCallErrorCode, type CallErrorCode } from '../../../../../../packages/core-protocol/src/call-error';
import type { RecoveryFailureKind } from '../../../../../../packages/core-parser/src/self-reflection';
import { ToolResultError } from '../../../types/mcp';
import { cardTrace, completion, record, type Context } from '../../../services/diagnostics';
import { resultFilename } from '../../../services/result-filename';
import { codingNudge } from '../../../services/result-trailer';
import { activeAutomationBatch, isAutomationArmed } from '../../../services/automation-batch';
import {
  armManualInteraction,
  checkMcpClientReady,
  handleDuplicateLedgerError,
  invokeToolCall,
} from './executionRunner';
import {
  formatExecutionTime,
  getExecutedFunctionsForCurrentUrl,
  getPreviousExecution,
  storeExecutedFunction,
  type ExecutedFunction,
} from '../mcpexecute/storage';
import { displayResult } from './components';
import { openTraceViewer, renderLifecyclePill } from './cardTransparency';
import { onDelegatedClick } from './delegatedEvents';
import { createLogger } from '@extension/shared/lib/logger';

const logger = createLogger('FunctionHistory');

export interface ExecutionStatusItem {
  callId: string;
  status: 'none' | 'dispatched' | 'succeeded' | 'tool_error' | 'unknown';
  unknownReason?: string;
  mutatingRepeat: boolean;
  mutatingUnknown: boolean;
}

const mk = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] => {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
};

const TIMEOUT_MSG = 'Tool call timed out; it may still have run on the server. Check results before retrying.';
const CONN_FAIL_MSG = 'Connection to server failed. Please try reconnecting.';

export function emitToolErrorCompletion(opts: {
  callId: string;
  functionName: string;
  parameters: Record<string, unknown>;
  errorMessage: string;
  toolError: unknown;
  omitFilePath?: boolean;
  errorCode?: string;
  isAutomated?: boolean;
  recoveryEligible?: boolean;
  recoveryKind?: RecoveryFailureKind;
  trace?: Context;
}): void {
  const rawPath = opts.parameters?.path ?? opts.parameters?.file_path;
  const filePath = !opts.omitFilePath && typeof rawPath === 'string' && rawPath.trim() ? rawPath.trim() : undefined;
  completion(
    {
      callId: opts.callId,
      functionName: opts.functionName,
      filePath,
      isError: true,
      errorCode: opts.errorCode,
      isAutomated: opts.isAutomated,
      recoveryEligible: opts.recoveryEligible,
      recoveryKind: opts.recoveryKind,
      nudge:
        opts.toolError instanceof ToolResultError
          ? codingNudge(opts.functionName, opts.parameters, true, opts.toolError.errorCode)
          : undefined,
      fileName: resultFilename(opts.functionName, opts.callId, opts.parameters, true),
      result: `<function_result call_id="${opts.callId}">\nERROR: ${opts.errorMessage}\n</function_result>`,
    },
    opts.trace,
  );
}

export function describeCallError(error: unknown): { message: string; control: string; code?: CallErrorCode } {
  const text = error instanceof Error ? error.message : String(error);
  if (error instanceof ToolResultError) return { message: text, control: '', code: 'tool_result_error' };
  const code = getCallErrorCode(error);
  if (code) {
    return {
      message: code === 'connection_error' ? CONN_FAIL_MSG : code === 'timeout' ? TIMEOUT_MSG : text,
      control: text,
      code,
    };
  }
  let message = text;
  if (text.includes('CONNECTION_ERROR') || text.includes('RECONNECT_ERROR')) message = CONN_FAIL_MSG;
  else if (text.includes('SERVER_ERROR')) message = 'Server error occurred. Please check server status.';
  else if (text.includes('not connected') || text.includes('connection'))
    message = 'Connection lost. Please check your MCP server connection.';
  else if (/timed? ?out/i.test(text)) message = TIMEOUT_MSG;
  else if (text.includes('server unavailable') || text.includes('SERVER_UNAVAILABLE'))
    message = 'MCP server is unavailable. Please check the server status.';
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
    banner = mk('div');
    banner.setAttribute('role', 'note');
    const results = fnBlock.querySelector(':scope > .function-results-panel:not(.xml-results-panel)');
    if (results) fnBlock.insertBefore(banner, results);
    else fnBlock.appendChild(banner);
  }
  banner.className = `ledger-banner ledger-banner--${kind}`;
  banner.textContent = '';
  banner.appendChild(mk('span', 'ledger-banner-text', `${kind === 'warning' ? '⚠ ' : '✓ '}${text}`));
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

export const createHistoryPanel = (
  blockDiv: HTMLDivElement,
  _callId: string,
  _contentSignature: string,
): HTMLDivElement => {
  const target = blockDiv.classList.contains('function-buttons')
    ? (blockDiv.closest('.function-block') ?? blockDiv)
    : blockDiv;
  blockDiv.querySelectorAll('.function-history-panel').forEach(p => p.remove());
  if (target !== blockDiv) target.querySelectorAll('.function-history-panel').forEach(p => p.remove());
  const historyPanel = mk('div', 'function-history-panel');
  historyPanel.style.display = 'none';
  target.appendChild(historyPanel);
  return historyPanel;
};

export const updateHistoryPanel = (
  historyPanel: HTMLDivElement,
  executionData: ExecutedFunction,
  mcpClient: any,
): void => {
  historyPanel.innerHTML = '';
  const reExecuteBtn = mk('button', 'function-reexecute-button', 'Run again');
  if (executionData.paramsOmitted) {
    reExecuteBtn.disabled = true;
    reExecuteBtn.title = 'Parameters too large to store — re-run from the function block above';
  }
  historyPanel.append(
    mk('div', 'function-history-header', 'Execution History'),
    mk('div', 'function-execution-info', `Last run ${formatExecutionTime(executionData.executedAt)}`),
    reExecuteBtn,
  );
  historyPanel.style.display = 'block';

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

    let resultsPanel = historyPanel.parentElement?.querySelector<HTMLDivElement>(
      `.function-results-panel[data-call-id="${executionData.callId}"]`,
    );
    if (resultsPanel) {
      Object.assign(resultsPanel.style, { overflow: 'auto', maxHeight: '200px', display: 'block' });
      resultsPanel.innerHTML = '';
    } else {
      resultsPanel = mk('div', 'function-results-panel');
      resultsPanel.setAttribute('data-call-id', executionData.callId);
      resultsPanel.setAttribute('data-function-name', executionData.functionName);
      resultsPanel.style.display = 'block';
      historyPanel.parentElement?.appendChild(resultsPanel);
    }

    const loadingIndicator = mk('div', 'function-results-loading', 'Executing...');
    resultsPanel.appendChild(loadingIndicator);
    const trace = cardTrace(fnBlock, isAutomated ? 'automatic' : 'rerun');
    fnBlock?.classList.remove('exec-success', 'exec-error');
    fnBlock?.classList.add('exec-running');
    const t0 = performance.now();

    try {
      const offlineMsg = checkMcpClientReady(mcpClient, trace);
      if (offlineMsg) {
        fnBlock?.classList.replace('exec-running', 'exec-error');
        displayResult(resultsPanel, loadingIndicator, false, offlineMsg);
        return;
      }
      logger.debug(`Re-executing function ${executionData.functionName}`);
      if (!isAutomated) {
        const src = fnBlock?._mcpSource;
        const anchor = src?.dataset?.dwVirtual === 'true' ? src.parentElement : (src ?? fnBlock);
        armManualInteraction(activeAutomationBatch()?.googleRequest, anchor);
      }

      try {
        const invoked = await invokeToolCall({
          mcpClient,
          functionName: executionData.functionName,
          parameters: executionData.params,
          callId: executionData.callId,
          isAutomated,
          mode: 'rerun',
          confirmUnknown,
          trace,
          signal: batch?.signal,
          isStale: () => {
            if (batch?.validTurn && !batch.current) {
              record(trace, 'navigation');
              return true;
            }
            return false;
          },
          beforeCall: () => {
            if (confirmUnknown) resetUnknownConfirm(reExecuteBtn, 'Run again');
            return true;
          },
        });
        if (invoked.stale) return;
        if (fnBlock) {
          fnBlock.dataset.ledgerStatus = 'succeeded';
          fnBlock.toggleAttribute(
            'data-job-started',
            invoked.toolName === 'dreamwalk.sh' && !!invoked.result?.structuredContent?.job_id,
          );
          clearLedgerBanner(fnBlock);
          fnBlock.classList.replace('exec-running', 'exec-success');
          renderLifecyclePill(fnBlock, { tone: 'success', label: 'Completed' });
        }
        displayResult(
          resultsPanel,
          loadingIndicator,
          true,
          invoked.result,
          performance.now() - t0,
          batch?.current ?? true,
          executionData.params,
          trace,
        );
        record(trace, batch?.current === false ? 'navigation' : 'processed');
        const updated = storeExecutedFunction(
          executionData.functionName,
          executionData.callId,
          executionData.params,
          executionData.contentSignature,
          batch?.url,
        );
        updateHistoryPanel(historyPanel, updated, mcpClient);
      } catch (toolError: any) {
        const { message: errorMessage, control, code } = describeCallError(toolError);
        const handled = handleDuplicateLedgerError(
          { control, code },
          {
            fnBlock,
            button: reExecuteBtn,
            resultsPanel,
            isAutomated,
            isDuplicateCompleted: isDuplicateCompletedError,
            isDuplicateUnknown: isDuplicateUnknownError,
            showBanner: showLedgerBanner,
            armConfirm: armUnknownConfirm,
            onCompleted: () => {
              resultsPanel!.style.display = 'none';
            },
          },
        );
        if (handled) return;
        if (fnBlock) {
          if (toolError instanceof ToolResultError) fnBlock.dataset.ledgerStatus = 'tool_error';
          renderLifecyclePill(fnBlock, { tone: 'error', label: 'Failed' });
        }
        fnBlock?.classList.replace('exec-running', 'exec-error');
        displayResult(resultsPanel, loadingIndicator, false, errorMessage, performance.now() - t0);
        if (batch?.current === false || !resultsPanel.isConnected) return;
        const isRepeatBlocked = code === 'duplicate_repeat' || (!code && isDuplicateRepeatError(control));
        const isApprovalBlocked =
          code === 'approval_required' ||
          code === 'policy_denied' ||
          (!code && /requires manual approval|guardrail/i.test(control));
        emitToolErrorCompletion({
          callId: executionData.callId,
          functionName: executionData.functionName,
          parameters: executionData.params,
          errorMessage,
          toolError,
          omitFilePath: isApprovalBlocked || isRepeatBlocked,
          errorCode: code,
          isAutomated,
          recoveryEligible: !(isApprovalBlocked || isRepeatBlocked),
          recoveryKind: toolError instanceof ToolResultError ? 'tool_error' : 'exec_error',
          trace,
        });
      }
    } catch (error: any) {
      logger.error('Re-execute error:', error);
      fnBlock?.classList.replace('exec-running', 'exec-error');
      displayResult(
        resultsPanel,
        loadingIndicator,
        false,
        `Unexpected error: ${error instanceof Error ? error.message : String(error)}`,
        performance.now() - t0,
      );
    }
  });
};

export const checkAndDisplayFunctionHistory = (
  blockDiv: HTMLDivElement,
  functionName: string,
  callId: string,
  contentSignature: string,
): void => {
  const exactMatch = getPreviousExecution(functionName, callId, contentSignature);
  const matches = exactMatch
    ? [exactMatch]
    : getExecutedFunctionsForCurrentUrl().filter(
        f => f.functionName === functionName && f.callId === callId && f.contentSignature === contentSignature,
      );
  if (matches.length === 0) return;
  const latest = matches.sort((a, b) => b.executedAt - a.executedAt)[0];
  updateHistoryPanel(createHistoryPanel(blockDiv, callId, contentSignature), latest, (window as any).mcpClient);
  logger.debug(`Showing only the latest execution from ${matches.length} matches for function ${functionName}`);
};
