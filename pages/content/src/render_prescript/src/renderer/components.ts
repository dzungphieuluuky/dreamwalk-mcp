import { cardTrace, record, completion, type Context } from '../../../services/diagnostics';
import { ToolResultError } from '../../../types/mcp';
import { resultFilename } from '../../../services/result-filename';
import {
  automationBatch,
  automationMachine,
  isAutomationArmed,
  opaqueCallKey,
} from '../../../services/automation-batch';
import { attachmentReceipt, codingNudge, markNudged, turnNudge, type Nudge } from '../../../services/result-trailer';
import { diagnoseDrift } from '../../../../../../packages/core-parser/src/drift-detector';
import { CONFIG } from '../core/config';
import { scheduleWork } from '../utils/index';
import { storeExecutedFunction, generateContentSignature } from '../mcpexecute/storage';
import {
  armManualInteraction,
  checkMcpClientReady,
  handleDuplicateLedgerError,
  invokeToolCall,
} from './executionRunner';
import {
  armUnknownConfirm,
  checkAndDisplayFunctionHistory,
  clearLedgerBanner,
  createHistoryPanel,
  describeCallError,
  isDuplicateCompletedError,
  isDuplicateRepeatError,
  isDuplicateUnknownError,
  resetUnknownConfirm,
  showLedgerBanner,
  updateHistoryPanel,
} from './functionHistory';
import { hasLiteralCommand, reassembleSplitEnvelopeBlock } from '../parser/literalCommand';
import {
  jsonBlockText,
  normalizeJSONLines,
  literalError,
  extractJSONFunctionInfo,
  extractJSONParameters,
  extractCleanContent,
} from '../parser/jsonFunctionParser';
import { extractParameters } from '../parser/parameterParser';
import { extractInvokeInfo, readTagAttribute } from '../parser/functionParser';
import { onDelegatedClick } from './delegatedEvents';
import { clearStalledIndicator } from '../observer/stalledStreamHandler';
import {
  clearActionStrip,
  clearCardCountdown,
  formatLifecycleStatus,
  isAdapterControlError,
  openTraceViewer,
  registerCardCallKey,
  renderLifecyclePill,
  showActionStrip,
} from './cardTransparency';
import { useAdapterStore } from '../../../stores/adapter.store';
import { useToolStore } from '../../../stores/tool.store';
import { resolveToolName } from '../../../stores/toolEnablement';
import { createLogger } from '@extension/shared/lib/logger';

const logger = createLogger('AdapterAccess');
export const executeActions = new WeakMap<HTMLButtonElement, () => Promise<void>>();

const SHOW_ELEMENT = 1;
const SHOW_TEXT = 4;
const FILTER_ACCEPT = 1;
const FILTER_REJECT = 2;
const FILTER_SKIP = 3;

function extractTurnTextWithoutCards(turnElement: Element): string {
  if (typeof document.createTreeWalker !== 'function') {
    const clone = turnElement.cloneNode(true) as Element;
    clone.querySelectorAll('.function-block').forEach(b => b.remove());
    return clone.textContent ?? '';
  }
  const walker = document.createTreeWalker(turnElement, SHOW_ELEMENT | SHOW_TEXT, {
    acceptNode(node: Node): number {
      if (node.nodeType === 1) {
        return (node as Element).classList.contains('function-block') ? FILTER_REJECT : FILTER_SKIP;
      }
      return node.nodeType === 3 ? FILTER_ACCEPT : FILTER_SKIP;
    },
  });
  const parts: string[] = [];
  let current = walker.nextNode();
  while (current) {
    if (current.nodeValue) parts.push(current.nodeValue);
    current = walker.nextNode();
  }
  return parts.join('');
}

declare global {
  interface Window {
    mcpAdapter?: any;
    getCurrentAdapter?: () => any;
    mcpClient?: any;
    pluginRegistry?: any;
  }
}

function getCurrentAdapter(): any {
  try {
    const plugin = (window as any).pluginRegistry?.getActivePlugin?.();
    if (plugin?.capabilities?.length) return plugin;
  } catch (error) {
    logger.error('[AdapterAccess] Error getting plugin adapter:', error);
  }
  try {
    return window.mcpAdapter || window.getCurrentAdapter?.() || null;
  } catch {
    return null;
  }
}

function adapterSupportsCapability(capability: string): boolean {
  const adapter = getCurrentAdapter();
  if (!adapter) return false;
  if (Array.isArray(adapter.capabilities)) return adapter.capabilities.includes(capability);
  if (capability === 'text-insertion' || capability === 'dom-manipulation')
    return typeof adapter.insertText === 'function';
  if (capability === 'form-submission') return typeof adapter.submitForm === 'function';
  if (capability === 'file-attachment')
    return typeof adapter.attachFile === 'function' && adapter.supportsFileUpload?.() === true;
  return false;
}

const MAX_INSERT_LENGTH = 39000;
const MAX_RESULT_DISPLAY_CHARS = 20000;
const formatDuration = (ms: number): string => (ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`);
const WEBSITE_NAME_FOR_MAX_INSERT_LENGTH_CHECK = ['perplexity'];
const websiteName = window.location.hostname
  .toLowerCase()
  .replace(/^www\./i, '')
  .split('.')[0];

const CDATA_REGEX = /<!\[CDATA\[([\s\S]*?)\]\]>/;
const NUMBER_REGEX = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const BOOLEAN_REGEX = /^(true|false)$/i;

const ICONS = {
  CODE: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M9.4 16.6L4.8 12l4.6-4.6L8 6l-6 6 6 6 1.4-1.4zm5.2 0l4.6-4.6-4.6-4.6L16 6l6 6-6 6-1.4-1.4z" fill="currentColor"/></svg>',
  PLAY: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M8 5v14l11-7z" fill="currentColor"/></svg>',
  INSERT:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M16 12l-7-7v4H2v6h7v4l7-7z" fill="currentColor"/></svg>',
  ATTACH:
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><rect x="4" y="2" width="16" height="20" rx="2" fill="none" stroke="currentColor" stroke-width="2"/><path d="M8 6h8M8 10h8M8 14h4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
  SPINNER:
    '<svg width="16" height="16" viewBox="0 0 50 50"><circle cx="25" cy="25" r="20" fill="none" stroke="currentColor" stroke-width="5" stroke-linecap="round" stroke-dasharray="31.4 31.4" transform="rotate(-90 25 25)"><animateTransform attributeName="transform" type="rotate" from="0 25 25" to="360 25 25" dur="0.8s" repeatCount="indefinite"/></circle></svg>',
  CHEVRON:
    '<svg class="result-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M8 10l4 4 4-4" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};

const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  opts: {
    className?: string;
    textContent?: string;
    innerHTML?: string;
    styles?: Record<string, string>;
    attributes?: Record<string, string>;
  } = {},
): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (opts.className) node.className = opts.className;
  if (opts.textContent) node.textContent = opts.textContent;
  if (opts.innerHTML) node.innerHTML = opts.innerHTML;
  if (opts.styles) Object.assign(node.style, opts.styles);
  if (opts.attributes) {
    for (const [k, v] of Object.entries(opts.attributes)) node.setAttribute(k, v);
  }
  return node;
};

export const addRawXmlToggle = (blockDiv: HTMLDivElement, rawContent: string): void => {
  const blockId = blockDiv.getAttribute('data-block-id');
  const originalPre = blockId ? document.querySelector(`div[data-block-id="${blockId}"]`) : null;
  const cleanRaw = extractCleanContent(originalPre?.textContent?.trim() || rawContent);
  const targetParent = blockDiv.classList.contains('function-buttons')
    ? blockDiv.closest('.function-block') || blockDiv
    : blockDiv;

  if (blockDiv.querySelector('.raw-toggle')) {
    const existingPre = targetParent.querySelector<HTMLPreElement>('.xml-results-panel pre');
    if (existingPre && existingPre.textContent !== cleanRaw) {
      existingPre.textContent = cleanRaw;
    }
    return;
  }

  const rawXmlContainer = el('div', {
    className: 'function-results-panel xml-results-panel',
    styles: { display: 'none', marginTop: '12px', marginBottom: '4px' },
  });
  rawXmlContainer.appendChild(
    el('pre', {
      textContent: cleanRaw,
      styles: {
        whiteSpace: 'pre-wrap',
        margin: '0',
        padding: '12px',
        fontFamily: 'inherit',
        fontSize: '13px',
        lineHeight: '1.5',
      },
    }),
  );
  const toggleBtn = el('button', {
    className: 'raw-toggle',
    innerHTML: `${ICONS.CODE}<span>View raw</span>`,
    styles: { display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px' },
    attributes: { type: 'button', 'aria-expanded': 'false' },
  });
  const textSpan = toggleBtn.querySelector('span')!;
  let isVisible = false;
  onDelegatedClick(toggleBtn, () => {
    isVisible = !isVisible;
    toggleBtn.setAttribute('aria-expanded', String(isVisible));
    requestAnimationFrame(() => {
      rawXmlContainer.style.display = isVisible ? 'block' : 'none';
      textSpan.textContent = isVisible ? 'Hide raw' : 'View raw';
    });
  });

  blockDiv.appendChild(toggleBtn);
  targetParent.appendChild(rawXmlContainer);
};

export const addExecuteButton = (blockDiv: HTMLDivElement, rawContent: string): void => {
  if (blockDiv.querySelector('.execute-button')) return;

  const isJSON =
    rawContent.includes('@@DW_CALL') || (rawContent.includes('"type"') && rawContent.includes('function_call'));
  const functionName = extractFunctionName(rawContent);
  if (!functionName) return;

  const toolStoreState = useToolStore.getState();
  let resolvedToolName = functionName;
  try {
    resolvedToolName = resolveToolName(functionName, toolStoreState.availableTools);
  } catch {
    // Ambiguous name: fall back to direct lookup without throwing during render
  }
  const matchedTool = toolStoreState.availableTools.find(t => t.name === resolvedToolName || t.name === functionName);
  const parameters = isJSON
    ? extractJSONParameters(rawContent)
    : extractFunctionParameters(rawContent, matchedTool?.input_schema);
  const cardId =
    blockDiv.getAttribute('data-block-id') ||
    blockDiv.closest('.function-block')?.getAttribute('data-block-id') ||
    null;
  const callId = isJSON
    ? extractJSONFunctionInfo(rawContent).callId || cardId || 'call-' + crypto.randomUUID()
    : extractInvokeInfo(rawContent).callId || stableCallIdFallback(functionName, rawContent);
  const contentSignature = generateContentSignature(functionName, parameters);

  const executeButton = el('button', {
    className: 'execute-button',
    innerHTML: `${ICONS.PLAY}<span>Run</span>`,
    styles: { display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px', marginLeft: '0' },
    attributes: { type: 'button' },
  });
  const resultsPanel = el('div', {
    className: 'function-results-panel collapsed',
    styles: { display: 'none', overflow: 'hidden' },
    attributes: { 'data-call-id': callId, 'data-function-name': functionName },
  });
  const loadingIndicator = el('div', { className: 'function-results-loading', textContent: 'Running…' });
  const liveRegion = el('div', {
    attributes: { role: 'status', 'aria-atomic': 'true' },
    styles: {
      position: 'absolute',
      width: '1px',
      height: '1px',
      overflow: 'hidden',
      clip: 'rect(0 0 0 0)',
      whiteSpace: 'nowrap',
    },
  });
  const buttonText = executeButton.querySelector('span')!;

  const execute = async (ev?: Event) => {
    if (executeButton.disabled) return;
    const isAutomated = !(ev && ev.isTrusted);
    if (isAutomated && !isAutomationArmed()) return;
    const batch = automationBatch();
    if (location.hostname === 'www.google.com' && !batch.validTurn) return;
    const fnBlock = blockDiv.closest('.function-block') as HTMLElement | null;
    const confirmUnknown = !isAutomated && executeButton.dataset.confirmUnknown === 'true';
    if (!isAutomated && fnBlock?.dataset.ledgerStatus === 'unknown' && !confirmUnknown) {
      armUnknownConfirm(executeButton, fnBlock, liveRegion);
      return;
    }

    const trace = cardTrace(fnBlock, isAutomated ? 'automatic' : confirmUnknown ? 'rerun' : 'manual');
    batch.trace = trace;
    const request = batch.googleRequest;
    if (request && !request.canDispatch(callId, isAutomated)) {
      record(trace, 'skipped');
      return;
    }
    batch.pending++;
    executeButton.disabled = true;
    executeButton.setAttribute('aria-busy', 'true');
    buttonText.style.display = 'none';

    const setStatus = (s: 'running' | 'success' | 'error') => {
      if (s !== 'running') liveRegion.textContent = `${functionName} ${s === 'success' ? 'finished' : 'failed'}`;
      if (!fnBlock) return;
      fnBlock.classList.remove('exec-running', 'exec-success', 'exec-error');
      fnBlock.classList.add(`exec-${s}`);
    };
    const buildActionButtons = (msg: string) => {
      const actions: Array<{ label: string; kind?: 'primary' | 'secondary'; onClick: () => void }> = [];
      if (isAdapterControlError(msg)) {
        actions.push({
          label: 'Re-check page controls',
          kind: 'primary',
          onClick: () => {
            useAdapterStore.getState().recheckAdapterHealth?.();
          },
        });
      }
      actions.push({
        label: 'Open Trace',
        kind: 'secondary',
        onClick: () => {
          void openTraceViewer();
        },
      });
      return actions;
    };

    const callKey = opaqueCallKey(callId);
    if (fnBlock) {
      clearStalledIndicator(cardId ?? callId, fnBlock);
      clearCardCountdown(fnBlock);
      clearActionStrip(fnBlock);
      registerCardCallKey(fnBlock, callKey);
      renderLifecyclePill(fnBlock, { tone: 'info', label: 'Running' });
    }
    setStatus('running');
    const t0 = performance.now();
    let elapsedTimer: number | undefined;
    const stopElapsedTimer = () => {
      if (elapsedTimer !== undefined) {
        window.clearInterval(elapsedTimer);
        elapsedTimer = undefined;
      }
    };
    if (fnBlock) {
      elapsedTimer = window.setInterval(() => {
        const secs = ((performance.now() - t0) / 1000).toFixed(1);
        renderLifecyclePill(fnBlock, { tone: 'info', label: `Running (${secs}s)` });
      }, 500);
    }

    const spinner = el('span', {
      className: 'execute-spinner',
      innerHTML: ICONS.SPINNER,
      styles: { display: 'inline-flex', marginLeft: '8px' },
    });
    executeButton.appendChild(spinner);
    resultsPanel.style.display = 'none';
    resultsPanel.textContent = '';

    const resetButton = () => {
      executeButton.disabled = false;
      executeButton.removeAttribute('aria-busy');
      buttonText.style.display = '';
      spinner.remove();
    };

    try {
      const mcpClient = (window as any).mcpClient;
      const offlineMsg = checkMcpClientReady(mcpClient, trace);
      if (offlineMsg) {
        stopElapsedTimer();
        resetButton();
        setStatus('error');
        if (fnBlock) {
          renderLifecyclePill(
            fnBlock,
            formatLifecycleStatus({ stage: 'executed', outcome: 'failed', reason: offlineMsg }),
          );
          showActionStrip(fnBlock, { tone: 'error', message: offlineMsg, actions: buildActionButtons(offlineMsg) });
        }
        displayResult(resultsPanel, loadingIndicator, false, offlineMsg);
        resultsPanel.style.display = 'block';
        return;
      }

      resultsPanel.style.display = 'block';
      resultsPanel.textContent = '';
      if (!isAutomated) {
        armManualInteraction(request);
      }
      loadingIndicator.style.display = '';
      resultsPanel.appendChild(loadingIndicator);

      try {
        const invoked = await invokeToolCall({
          mcpClient,
          functionName,
          parameters,
          callId,
          isAutomated,
          mode: confirmUnknown ? 'rerun' : 'manual',
          confirmUnknown,
          trace,
          isStale: () => {
            if (hasLiteralCommand(rawContent)) {
              const source = fnBlock?._mcpSource;
              const blockId = fnBlock?.dataset.blockId;
              const base = source?.isConnected ? jsonBlockText(source) : '';
              const siblingsAlive =
                !fnBlock?._mcpMergedSiblings || fnBlock._mcpMergedSiblings.every(el => el.isConnected);
              const current =
                source?.isConnected && fnBlock?.dataset.splitReassembled === 'true' && blockId && siblingsAlive
                  ? (reassembleSplitEnvelopeBlock(source, base, blockId)?.stitched ?? '')
                  : base;
              if (
                !hasLiteralCommand(current) ||
                literalError(current) ||
                normalizeJSONLines(current).join('\n') !== normalizeJSONLines(rawContent).join('\n')
              ) {
                stopElapsedTimer();
                resetButton();
                setStatus('error');
                if (fnBlock) {
                  const changedMsg = 'Command changed. Request a fresh call.';
                  renderLifecyclePill(
                    fnBlock,
                    formatLifecycleStatus({ stage: 'validated', outcome: 'blocked', reason: changedMsg }),
                  );
                  showActionStrip(fnBlock, {
                    tone: 'warning',
                    message: changedMsg,
                    actions: buildActionButtons(changedMsg),
                  });
                }
                record(trace, 'invalid');
                displayResult(resultsPanel, loadingIndicator, false, 'Command changed. Request a fresh call.');
                return true;
              }
            }
            if (batch.validTurn && !batch.current) {
              stopElapsedTimer();
              resetButton();
              fnBlock?.classList.remove('exec-running');
              if (fnBlock) {
                renderLifecyclePill(
                  fnBlock,
                  formatLifecycleStatus({ stage: 'approved', outcome: 'cancelled', reason: 'navigation' }),
                );
              }
              resultsPanel.style.display = 'none';
              record(trace, 'navigation');
              return true;
            }
            return false;
          },
          beforeCall: () => {
            automationMachine.registerCall(callKey, 'detected');
            if (!isAutomated) automationMachine.reopenSkippedCall(callKey);
            automationMachine.advanceCallTo(callKey, 'approved');
            if (request) {
              const turn = fnBlock?.closest('[data-container-id="main-col"]');
              if (turn) request.reviewed.add(turn);
              request.calls.set(callId, 'pending');
            }
            if (confirmUnknown) resetUnknownConfirm(executeButton, 'Run');
            return true;
          },
        });
        if (invoked.stale) return;
        const result = invoked.result;
        stopElapsedTimer();
        resetButton();
        if (!batch.current || batch.signal.aborted) {
          fnBlock?.classList.remove('exec-running');
          if (fnBlock) {
            const cancelReason = batch.signal.reason === 'navigation' || !batch.current ? 'navigation' : 'user_abort';
            renderLifecyclePill(
              fnBlock,
              formatLifecycleStatus({ stage: 'executed', outcome: 'cancelled', reason: cancelReason }),
            );
          }
          resultsPanel.style.display = 'none';
          record(trace, batch.signal.reason === 'navigation' || !batch.current ? 'navigation' : 'cancelled');
          return;
        }
        automationMachine.advanceCallTo(callKey, 'executed');
        if (request) {
          request.calls.set(callId, 'finished');
          if (batch.current) request.correction = undefined;
        }
        if (fnBlock) {
          fnBlock.dataset.ledgerStatus = 'succeeded';
          clearLedgerBanner(fnBlock);
        }
        const elapsedMs = performance.now() - t0;
        const elapsedSec = (elapsedMs / 1000).toFixed(1);
        setStatus('success');
        const processing = performance.now();
        displayResult(resultsPanel, loadingIndicator, true, result, elapsedMs, batch.current, parameters, trace);
        automationMachine.advanceCallTo(callKey, 'processed');
        if (fnBlock) {
          renderLifecyclePill(fnBlock, { tone: 'success', label: `Completed (${elapsedSec}s)` });
        }
        record(trace, batch.current ? 'processed' : 'navigation', processing);

        const executionData = storeExecutedFunction(functionName, callId, parameters, contentSignature, batch.url);
        const historyPanel = (blockDiv.querySelector('.function-history-panel') ||
          createHistoryPanel(blockDiv, callId, contentSignature)) as HTMLDivElement;
        updateHistoryPanel(historyPanel, executionData, mcpClient);
      } catch (toolError: any) {
        stopElapsedTimer();
        resetButton();
        const { message: errorMessage, control, code } = describeCallError(toolError);
        if (fnBlock && toolError instanceof ToolResultError) fnBlock.dataset.ledgerStatus = 'tool_error';
        if (
          handleDuplicateLedgerError(
            { control, code },
            {
              fnBlock,
              button: executeButton,
              liveRegion,
              resultsPanel,
              isAutomated,
              isDuplicateCompleted: isDuplicateCompletedError,
              isDuplicateUnknown: isDuplicateUnknownError,
              showBanner: showLedgerBanner,
              armConfirm: armUnknownConfirm,
              onCompleted: () => {
                if (!fnBlock) return;
                renderLifecyclePill(fnBlock, { tone: 'success', label: 'Completed' });
                showActionStrip(fnBlock, {
                  tone: 'info',
                  message: 'Already executed — use Run again to rerun.',
                  actions: buildActionButtons(control),
                });
                if (!fnBlock.classList.contains('exec-success')) {
                  resultsPanel.style.display = 'none';
                }
              },
              onUnknown: () => {
                if (!fnBlock) return;
                renderLifecyclePill(fnBlock, formatLifecycleStatus({ stage: 'executed', outcome: 'review_needed' }));
                showActionStrip(fnBlock, {
                  tone: 'warning',
                  message: 'Outcome unknown — inspect trace before rerunning.',
                  actions: buildActionButtons(control),
                });
              },
            },
          )
        ) {
          return;
        }
        const isRepeatBlocked = code === 'duplicate_repeat' || (!code && isDuplicateRepeatError(control));
        if (isRepeatBlocked) {
          if (fnBlock) {
            renderLifecyclePill(
              fnBlock,
              formatLifecycleStatus({ stage: 'validated', outcome: 'blocked', reason: 'guardrail_denied' }),
            );
            showActionStrip(fnBlock, {
              tone: 'warning',
              message: 'Repeated model command blocked — requires manual approval.',
              actions: buildActionButtons(control),
            });
          }
        }
        setStatus('error');
        const isApprovalBlocked =
          code === 'approval_required' ||
          code === 'policy_denied' ||
          (!code && /requires manual approval|guardrail/i.test(control));
        if (fnBlock && !isRepeatBlocked) {
          renderLifecyclePill(
            fnBlock,
            formatLifecycleStatus({
              stage: 'executed',
              outcome: isApprovalBlocked ? 'blocked' : 'failed',
              reason: isApprovalBlocked ? 'guardrail_denied' : errorMessage,
            }),
          );
          showActionStrip(fnBlock, {
            tone: isApprovalBlocked ? 'warning' : 'error',
            message: errorMessage,
            actions: buildActionButtons(control),
          });
        }
        displayResult(resultsPanel, loadingIndicator, false, errorMessage, performance.now() - t0);

        if (
          request &&
          isAutomated &&
          (code === 'approval_required' || (!code && control.includes('requires manual approval')))
        ) {
          request.calls.set(callId, 'approval');
          if (request.correction) return;
        }
        if (!batch.current) return;
        automationMachine.advanceCallTo(callKey, 'processed');
        completion(
          {
            callId,
            functionName,
            filePath: !isApprovalBlocked && !isRepeatBlocked ? extractTargetPath(parameters) : undefined,
            isError: true,
            nudge:
              toolError instanceof ToolResultError
                ? codingNudge(functionName, parameters, true, toolError.errorCode)
                : undefined,
            fileName: resultFilename(functionName, callId, parameters, true),
            result: `<function_result call_id="${callId}">\nERROR: ${errorMessage}\n</function_result>`,
          },
          trace,
        );
      }
    } finally {
      stopElapsedTimer();
      batch.pending--;
    }
  };

  executeActions.set(executeButton, execute);
  onDelegatedClick(executeButton, execute);

  blockDiv.append(executeButton, liveRegion);
  const targetParent = blockDiv.classList.contains('function-buttons')
    ? blockDiv.closest('.function-block') || blockDiv
    : blockDiv;
  targetParent.appendChild(resultsPanel);
  checkAndDisplayFunctionHistory(blockDiv, functionName, callId, contentSignature);
};

export function stableCallIdFallback(functionName: string, rawContent: string): string {
  const input = `${functionName}\0${rawContent}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `call-${(hash >>> 0).toString(16)}`;
}

const extractFunctionName = (rawContent: string): string | null => {
  if (
    rawContent.includes('@@DW_CALL') ||
    (rawContent.includes('"type"') && rawContent.includes('function_call_start'))
  ) {
    return extractJSONFunctionInfo(rawContent).functionName;
  }
  return extractInvokeInfo(rawContent).name;
};

export const extractFunctionParameters = (
  rawContent: string,
  inputSchema?: Record<string, any>,
): Record<string, any> => {
  const parameters: Record<string, any> = {};
  const firstInvokeMatch = /<invoke\b[^>]*>([\s\S]*?)<\/invoke>/.exec(rawContent);
  const scope = firstInvokeMatch ? firstInvokeMatch[1] : rawContent;

  const typeByName = new Map<string, string>();
  const openTagRegex = /<parameter\s+([^>]+)>/gi;
  let openMatch;
  while ((openMatch = openTagRegex.exec(scope)) !== null) {
    const pName = readTagAttribute(openMatch[1], 'name');
    const pType = readTagAttribute(openMatch[1], 'type');
    if (pName && pType) typeByName.set(pName, pType.toLowerCase());
  }

  for (const param of extractParameters(scope)) {
    if (!param.isComplete || param.isIncompleteTag) continue;
    const name = param.name;
    const explicitType = typeByName.get(name)?.toLowerCase();
    const schemaType =
      typeof inputSchema?.properties?.[name]?.type === 'string'
        ? inputSchema.properties[name].type.toLowerCase()
        : undefined;
    const forceString = explicitType === 'string' || (!explicitType && schemaType === 'string');

    let value: any = param.value;
    if (typeof value === 'string') {
      if (forceString) {
        const cdataMatch = CDATA_REGEX.exec(value);
        if (cdataMatch) value = cdataMatch[1];
      } else {
        value = value.trim();
        const cdataMatch = CDATA_REGEX.exec(value);
        if (cdataMatch) value = cdataMatch[1].trim();

        if (explicitType === 'json') {
          try {
            value = JSON.parse(value);
          } catch (e) {
            logger.warn(`Failed to parse JSON for parameter '${name}'.`, e);
          }
        } else if (explicitType === 'number') {
          const num = parseFloat(value);
          if (!isNaN(num)) value = num;
        } else if (explicitType === 'boolean') {
          value = value.toLowerCase() === 'true';
        } else if (NUMBER_REGEX.test(value)) {
          value = parseFloat(value);
        } else if (BOOLEAN_REGEX.test(value)) {
          value = value.toLowerCase() === 'true';
        } else if ((value.startsWith('{') && value.endsWith('}')) || (value.startsWith('[') && value.endsWith(']'))) {
          try {
            value = JSON.parse(value);
          } catch {
            if (CONFIG.debug) logger.debug(`Keeping string for ${name}`);
          }
        }
      }
    }
    parameters[name] = value;
  }
  return parameters;
};

const flashButton = (
  btn: HTMLButtonElement,
  icon: string,
  label: string,
  cls: string,
  restoreLabel: string,
  disable = false,
) => {
  btn.innerHTML = `${icon}<span>${label}</span>`;
  btn.classList.add(cls);
  btn.disabled = disable;
  setTimeout(() => {
    btn.innerHTML = `${icon}<span>${restoreLabel}</span>`;
    btn.classList.remove(cls);
    btn.disabled = false;
  }, 2000);
};

const dispatchCompletion = (detail: Record<string, any>) => {
  scheduleWork(() => document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail })));
};

const insertConfirmationText = async (adapter: any, text: string): Promise<boolean> => {
  if (typeof adapter.insertText === 'function') {
    try {
      if (await adapter.insertText(text)) return true;
    } catch {
      /* fall through */
    }
  }
  if (typeof adapter.insertTextIntoInput === 'function') {
    try {
      return (await adapter.insertTextIntoInput(text)) !== false;
    } catch {
      return false;
    }
  }
  return false;
};

const attachResultAsFile = async (
  adapter: any,
  fileName: string,
  rawResultText: string,
  button: HTMLButtonElement,
  isError: boolean,
  kind?: Nudge,
): Promise<{ success: boolean; message: string | null }> => {
  const restoreLabel = button.classList.contains('insert-result-button') ? 'Insert' : 'Attach File';
  if (!adapter) {
    flashButton(button, ICONS.ATTACH, 'No Adapter', 'attach-error', restoreLabel);
    return { success: false, message: null };
  }
  if (!adapterSupportsCapability('file-attachment') || typeof adapter.attachFile !== 'function') {
    flashButton(button, ICONS.ATTACH, 'Attach Not Supported', 'attach-error', restoreLabel);
    return { success: false, message: null };
  }

  const file = new File([rawResultText], fileName, { type: 'text/plain' });
  button.innerHTML = `${ICONS.ATTACH}<span>Attaching...</span>`;
  button.disabled = true;

  try {
    const ok = await adapter.attachFile(file);
    if (!ok) {
      flashButton(button, ICONS.ATTACH, 'Failed', 'attach-error', restoreLabel, true);
      return { success: false, message: null };
    }
    flashButton(button, ICONS.ATTACH, 'Attached!', 'attach-success', restoreLabel, true);
    if (adapter.name === 'google-ai-mode-adapter') return { success: true, message: null };
    const turn = automationMachine.activeTurn;
    const nudge = turnNudge(turn, kind);
    const confirmationText = attachmentReceipt(fileName, isError, undefined, true, nudge);
    if ((await insertConfirmationText(adapter, confirmationText)) && nudge) markNudged(turn);
    dispatchCompletion({
      file,
      result: confirmationText,
      isFileAttachment: true,
      fileName,
      confirmationText,
      skipAutoInsertCheck: true,
    });
    return { success: true, message: confirmationText };
  } catch (e) {
    logger.error('File attachment error:', e);
    flashButton(button, ICONS.ATTACH, 'Failed', 'attach-error', restoreLabel, true);
    return { success: false, message: null };
  }
};

function extractTargetPath(args?: Record<string, unknown>): string | undefined {
  const raw = args?.path ?? args?.file_path;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

export const displayResult = (
  resultsPanel: HTMLDivElement,
  loadingIndicator: HTMLDivElement,
  success: boolean,
  result: any,
  durationMs?: number,
  deliver = true,
  parameters?: Record<string, unknown>,
  trace?: Context,
): void => {
  const callId = resultsPanel.getAttribute('data-call-id') || '';
  const functionName = resultsPanel.getAttribute('data-function-name') || '';

  if (loadingIndicator.parentNode === resultsPanel) resultsPanel.removeChild(loadingIndicator);
  resultsPanel
    .querySelectorAll('.function-result-success, .function-result-error, .result-header')
    .forEach(n => n.remove());
  if (resultsPanel.nextElementSibling?.classList.contains('insert-button-container'))
    resultsPanel.nextElementSibling.remove();
  loadingIndicator.style.display = 'none';
  resultsPanel.classList.add('collapsed');

  const makeSummaryHeader = (
    ok: boolean,
    copyText: string,
    charCount: number,
    errorInline?: string,
  ): HTMLDivElement => {
    const header = el('div', { className: 'result-header' });
    const left = el('span', { className: 'result-header-left' });
    left.append(
      el('span', { className: `result-status-dot ${ok ? 'ok' : 'err'}` }),
      el('span', { className: 'result-label', textContent: ok ? 'Result' : 'Error' }),
    );
    if (callId) left.appendChild(el('span', { className: 'result-callid', textContent: `#${callId}` }));
    if (!ok && errorInline)
      left.appendChild(el('span', { className: 'result-error-inline', textContent: errorInline }));
    const meta = [
      `${charCount.toLocaleString()} chars`,
      ...(typeof durationMs === 'number' ? [formatDuration(durationMs)] : []),
    ];
    left.appendChild(el('span', { className: 'result-meta', textContent: meta.join(' · ') }));

    const right = el('span', { className: 'result-header-right' });
    const copyBtn = el('button', {
      className: 'result-copy-button',
      textContent: 'Copy',
      attributes: { title: 'Copy result to clipboard', type: 'button' },
    });
    onDelegatedClick(copyBtn, async e => {
      e.stopPropagation();
      try {
        await navigator.clipboard.writeText(copyText);
        copyBtn.textContent = 'Copied';
      } catch {
        copyBtn.textContent = 'Failed';
      }
      setTimeout(() => (copyBtn.textContent = 'Copy'), 1500);
    });
    const toggleBtn = el('button', {
      className: 'result-toggle',
      innerHTML: ICONS.CHEVRON,
      attributes: { title: 'Show details', type: 'button' },
    });
    const toggle = (e: Event) => {
      e.stopPropagation();
      toggleBtn.title = resultsPanel.classList.toggle('collapsed') ? 'Show details' : 'Hide details';
    };
    onDelegatedClick(toggleBtn, toggle);
    onDelegatedClick(header, toggle);
    right.append(copyBtn, toggleBtn);
    header.append(left, right);
    return header;
  };

  if (!success) {
    const errorMessage = typeof result === 'string' ? result : result?.message || 'An unknown error occurred';
    const inline = errorMessage.length > 120 ? errorMessage.slice(0, 120) + '…' : errorMessage;
    resultsPanel.append(
      makeSummaryHeader(false, errorMessage, errorMessage.length, inline),
      el('div', { className: 'function-result-error', textContent: errorMessage }),
    );
    return;
  }

  const isError = result?.isError === true;
  const errorCode =
    isError && typeof result?.structuredContent?.code === 'string' ? result.structuredContent.code : undefined;
  const kind = codingNudge(functionName, parameters, isError, errorCode);
  const fileName = resultFilename(functionName, callId, parameters, isError);
  let rawResultText = '';
  if (typeof result === 'object' && result !== null) {
    const textParts = Array.isArray(result.content)
      ? result.content.filter((i: any) => i.type === 'text' && i.text).map((i: any) => i.text)
      : [];
    rawResultText = textParts.length > 0 ? textParts.join('\n') : JSON.stringify(result, null, 2);
  } else {
    rawResultText = String(result);
  }

  let displayText = rawResultText;
  const trimmed = rawResultText.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      displayText = JSON.stringify(JSON.parse(trimmed), null, 2);
    } catch {
      /* keep as-is */
    }
  }

  const resultContent = el('div', { className: 'function-result-success' });
  const isTruncated = displayText.length > MAX_RESULT_DISPLAY_CHARS;
  const pre = el('pre', {
    className: 'result-pre',
    textContent: isTruncated ? displayText.slice(0, MAX_RESULT_DISPLAY_CHARS) : displayText,
  });
  resultContent.appendChild(pre);
  if (isTruncated) {
    const showAll = el('button', {
      className: 'result-show-all',
      textContent: `Show all (${displayText.length.toLocaleString()} chars)`,
      attributes: { type: 'button' },
    });
    onDelegatedClick(showAll, () => {
      pre.textContent = displayText;
      showAll.remove();
    });
    resultContent.appendChild(showAll);
  }
  resultsPanel.append(makeSummaryHeader(true, rawResultText, displayText.length), resultContent);

  const buttonContainer = el('div', {
    className: 'function-buttons insert-button-container',
    styles: { display: 'flex', justifyContent: 'flex-end', marginTop: '10px', marginBottom: '10px' },
  });
  const insertButton = el('button', {
    className: 'insert-result-button',
    innerHTML: `${ICONS.INSERT}<span>Insert</span>`,
    styles: { display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px' },
    attributes: { 'data-result-id': `result-${callId}-${Date.now()}` },
  });

  onDelegatedClick(insertButton, async () => {
    const adapter = getCurrentAdapter();
    if (!adapter) return flashButton(insertButton, ICONS.INSERT, 'Failed (No Adapter)', 'insert-error', 'Insert');
    if (!adapterSupportsCapability('text-insertion'))
      return flashButton(insertButton, ICONS.INSERT, 'Not Supported', 'insert-error', 'Insert');

    const wrapperText = `<function_result call_id="${callId}">\n${rawResultText}\n</function_result>`;
    if (rawResultText.length > MAX_INSERT_LENGTH && WEBSITE_NAME_FOR_MAX_INSERT_LENGTH_CHECK.includes(websiteName)) {
      await attachResultAsFile(adapter, fileName, wrapperText, insertButton, isError, kind);
      return;
    }
    const turn = automationMachine.activeTurn;
    const nudge = turnNudge(turn, kind);
    const text = nudge ? wrapperText + '\n' + nudge : wrapperText;
    const markInserted = () => {
      if (nudge) markNudged(turn);
      flashButton(insertButton, ICONS.INSERT, 'Inserted!', 'insert-success', 'Insert', true);
      dispatchCompletion({ result: text, isFileAttachment: false, fileName: '', skipAutoInsertCheck: true });
    };
    if (typeof adapter.insertText === 'function') {
      try {
        if (await adapter.insertText(text)) return markInserted();
      } catch (err) {
        logger.error('Adapter insertText failed:', err);
      }
    }
    if (typeof adapter.insertTextIntoInput === 'function') {
      try {
        if ((await adapter.insertTextIntoInput(text)) !== false) return markInserted();
      } catch (err) {
        logger.error('Adapter insertTextIntoInput failed:', err);
      }
    }
    const failure = adapter.name === 'google-ai-mode-adapter' ? 'Check length or attach file' : 'Failed';
    flashButton(insertButton, ICONS.INSERT, failure, 'insert-error', 'Insert');
  });

  buttonContainer.appendChild(insertButton);
  if (getCurrentAdapter() && adapterSupportsCapability('file-attachment')) {
    const attachButton = el('button', {
      className: 'attach-file-button',
      innerHTML: `${ICONS.ATTACH}<span>Attach File</span>`,
      styles: { display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px' },
      attributes: { 'data-result-id': `attach-${callId}-${Date.now()}` },
    });
    onDelegatedClick(attachButton, async () => {
      await attachResultAsFile(getCurrentAdapter(), fileName, rawResultText, attachButton, isError, kind);
    });
    buttonContainer.appendChild(attachButton);
  }
  resultsPanel.parentNode?.insertBefore(buttonContainer, resultsPanel.nextSibling);

  if (!deliver) return;
  const wrappedResult = `<function_result call_id="${callId}">\n${rawResultText}\n</function_result>`;
  const turnElement = resultsPanel.closest(
    'model-response, [data-role="assistant"], [data-message-author-role="assistant"]',
  );
  let diagnosis: string | undefined;
  if (turnElement) {
    diagnosis = diagnoseDrift(extractTurnTextWithoutCards(turnElement)) ?? undefined;
  }
  completion(
    {
      callId,
      functionName,
      filePath: extractTargetPath(parameters),
      fileName,
      result: wrappedResult,
      isError,
      nudge: kind,
      diagnosis,
    },
    trace,
  );
};
