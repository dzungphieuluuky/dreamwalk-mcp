import { cardTrace, record, completion, type Context } from '../../../services/diagnostics';
import { ToolResultError } from '../../../types/mcp';
import { resultFilename } from '../../../services/result-filename';
import {
  automationBatch,
  automationMachine,
  confirmPromotedSession,
  isAutomationArmed,
  opaqueCallKey,
} from '../../../services/automation-batch';
import { attachmentReceipt, codingNudge, markNudged, turnNudge, type Nudge } from '../../../services/result-trailer';
import { diagnoseDrift } from '../../../../../../packages/core-parser/src/drift-detector';
import { isRecoveryEligibleErrorCode } from '../../../../../../packages/core-parser/src/self-reflection';
import { coerceToolArgs } from '../../../../../../packages/core-protocol/src/tool-args';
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
  emitToolErrorCompletion,
  isDuplicateCompletedError,
  isDuplicateRepeatError,
  isDuplicateUnknownError,
  resetUnknownConfirm,
  showLedgerBanner,
  updateHistoryPanel,
} from './functionHistory';
import { hasLiteralCommand, reassembleSplitEnvelopeBlock } from '../parser/literalCommand';
import { canonicalCommandSignature, isLiteralCommandStale } from './commandStaleness';
import {
  jsonBlockText,
  normalizeJSONLines,
  literalError,
  extractJSONFunctionInfo,
  extractJSONParameters,
} from '../parser/jsonFunctionParser';
import { onDelegatedClick } from './delegatedEvents';
import { clearStalledIndicator } from '../observer/stalledStreamHandler';
import {
  clearActionStrip,
  clearCardCountdown,
  formatLifecycleStatus,
  isAdapterControlError,
  registerCardCallKey,
  renderLifecyclePill,
  showActionStrip,
} from './cardTransparency';
import { useAppState } from '../../../stores/appState';
import { resolveToolName } from '../../../stores/toolEnablement';
import { supportsHashline } from '../../../../../../packages/core-protocol/src/schema-sanitizer';
import { toolCapability, toolParts } from '../../../../../../packages/core-protocol/src/tool-identity';
import { testSummary } from '../../../services/result-markdown';
import { validateHashlineEditBoundary } from '../../../services/result-markdown';
import { createLogger } from '@extension/shared/lib/logger';

const resolveVerifiedHashlineEditBoundary = (functionName: string, result: any, rawResultText: string) => {
  if (!result || typeof result !== 'object' || result.isError === true) return undefined;
  const state = useAppState.getState();
  const tools = state.availableTools;
  if (!Array.isArray(tools) || tools.length === 0) return undefined;
  let resolvedName: string;
  try {
    resolvedName = resolveToolName(functionName, tools);
  } catch {
    return undefined;
  }
  const tool = tools.find(t => t.name === resolvedName);
  if (!tool) return undefined;
  const provider = tool.providerId ?? toolParts(tool).provider;
  if (provider !== 'dreamwalk' || toolCapability(tool.name, tool.providerId) !== 'edit' || !supportsHashline(tool)) {
    return undefined;
  }
  const last = state.lastCompletedExecution;
  const verifiedRecord =
    (last && last.status === 'success' && last.toolName === resolvedName && last.result === result) ||
    Object.values(state.toolExecutions ?? {}).some(
      ex => ex && ex.status === 'success' && ex.toolName === resolvedName && ex.result === result,
    );
  if (!verifiedRecord) return undefined;
  return validateHashlineEditBoundary(rawResultText, result.structuredContent);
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
const logger = createLogger('AdapterAccess');
export const executeActions = new WeakMap<HTMLButtonElement, () => Promise<void>>();

declare global {
  interface Window {
    mcpAdapter?: any;
    getCurrentAdapter?: () => any;
    mcpClient?: any;
    pluginRegistry?: any;
  }
}

const MAX_INSERT_LENGTH = 39000;
const MAX_RESULT_DISPLAY_CHARS = 20000;
const WEBSITE_NAME_FOR_MAX_INSERT_LENGTH_CHECK = ['perplexity'];
const websiteName = window.location.hostname
  .toLowerCase()
  .replace(/^www\./i, '')
  .split('.')[0];
const formatDuration = (ms: number): string => (ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`);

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
  if (opts.attributes) for (const [k, v] of Object.entries(opts.attributes)) node.setAttribute(k, v);
  return node;
};

const iconBtn = (
  className: string,
  icon: string,
  label: string,
  attributes?: Record<string, string>,
  extraStyles?: Record<string, string>,
) =>
  el('button', {
    className,
    innerHTML: `${icon}<span>${label}</span>`,
    attributes,
    styles: { display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px', ...extraStyles },
  });

function extractTurnTextWithoutCards(turnElement: Element): string {
  if (typeof document.createTreeWalker !== 'function') {
    const clone = turnElement.cloneNode(true) as Element;
    clone.querySelectorAll('.function-block').forEach(b => b.remove());
    return clone.textContent ?? '';
  }
  const walker = document.createTreeWalker(turnElement, 5, {
    acceptNode: node =>
      node.nodeType === 1
        ? (node as Element).classList.contains('function-block')
          ? 2
          : 3
        : node.nodeType === 3
          ? 1
          : 3,
  });
  const parts: string[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) if (n.nodeValue) parts.push(n.nodeValue);
  return parts.join('');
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

const callAdapterInsert = async (adapter: any, text: string, logErrors = false): Promise<boolean> => {
  if (typeof adapter.insertText === 'function') {
    try {
      if (await adapter.insertText(text)) return true;
    } catch (err) {
      if (logErrors) logger.error('Adapter insertText failed:', err);
    }
  }
  if (typeof adapter.insertTextIntoInput === 'function') {
    try {
      return (await adapter.insertTextIntoInput(text)) !== false;
    } catch (err) {
      if (logErrors) logger.error('Adapter insertTextIntoInput failed:', err);
    }
  }
  return false;
};

const extractFunctionName = (rawContent: string): string | null => extractJSONFunctionInfo(rawContent).functionName;

const extractTargetPath = (args?: Record<string, unknown>): string | undefined => {
  const raw = args?.path ?? args?.file_path;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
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

const dispatchCompletion = (detail: Record<string, any>) =>
  scheduleWork(() => document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail })));

const targetCardParent = (blockDiv: HTMLDivElement): Element =>
  blockDiv.classList.contains('function-buttons') ? blockDiv.closest('.function-block') || blockDiv : blockDiv;

export const addRawXmlToggle = (blockDiv: HTMLDivElement, rawContent: string): void => {
  const blockId = blockDiv.getAttribute('data-block-id');
  const originalPre = blockId ? document.querySelector(`div[data-block-id="${blockId}"]`) : null;
  const cleanRaw = originalPre?.textContent?.trim() || rawContent;
  const targetParent = targetCardParent(blockDiv);

  if (blockDiv.querySelector('.raw-toggle')) {
    const existingPre = targetParent.querySelector<HTMLPreElement>('.xml-results-panel pre');
    if (existingPre && existingPre.textContent !== cleanRaw) existingPre.textContent = cleanRaw;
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
  const toggleBtn = iconBtn('raw-toggle', ICONS.CODE, 'View raw', { type: 'button', 'aria-expanded': 'false' });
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
  const functionName = extractFunctionName(rawContent);
  if (!functionName) return;

  const tools = useAppState.getState().availableTools;
  let resolvedToolName = functionName;
  try {
    resolvedToolName = resolveToolName(functionName, tools);
  } catch {
    /* fall back to direct lookup */
  }
  const matchedTool = tools.find(t => t.name === resolvedToolName || t.name === functionName);
  const rawParameters = extractJSONParameters(rawContent);
  const parameters = matchedTool ? coerceToolArgs(matchedTool, rawParameters) : rawParameters;
  const cardId =
    blockDiv.getAttribute('data-block-id') ||
    blockDiv.closest('.function-block')?.getAttribute('data-block-id') ||
    null;
  const callId = extractJSONFunctionInfo(rawContent).callId || cardId || stableCallIdFallback(functionName, rawContent);
  const contentSignature = generateContentSignature(functionName, parameters);

  const executeButton = iconBtn('execute-button', ICONS.PLAY, 'Run', { type: 'button' }, { marginLeft: '0' });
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
      if (fnBlock) {
        fnBlock.classList.remove('exec-running', 'exec-success', 'exec-error');
        fnBlock.classList.add(`exec-${s}`);
      }
    };
    const buildActionButtons = (msg: string) => [
      ...(isAdapterControlError(msg)
        ? [
            {
              label: 'Re-check page controls',
              kind: 'primary' as const,
              onClick: () => useAppState.getState().recheckAdapterHealth?.(),
            },
          ]
        : []),
    ];
    const showStatusStrip = (
      tone: 'warning' | 'error' | 'info',
      message: string,
      pill: Parameters<typeof renderLifecyclePill>[1],
      control = message,
    ) => {
      if (!fnBlock) return;
      renderLifecyclePill(fnBlock, pill);
      showActionStrip(fnBlock, { tone, message, actions: buildActionButtons(control) });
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
    let elapsedTimer = fnBlock
      ? window.setInterval(
          () =>
            renderLifecyclePill(fnBlock, {
              tone: 'info',
              label: `Running (${((performance.now() - t0) / 1000).toFixed(1)}s)`,
            }),
          500,
        )
      : undefined;
    const stopElapsedTimer = () => {
      if (elapsedTimer !== undefined) {
        window.clearInterval(elapsedTimer);
        elapsedTimer = undefined;
      }
    };
    const spinner = el('span', {
      className: 'execute-spinner',
      innerHTML: ICONS.SPINNER,
      styles: { display: 'inline-flex', marginLeft: '8px' },
    });
    executeButton.appendChild(spinner);
    resultsPanel.style.display = 'none';
    resultsPanel.textContent = '';

    const stopAndReset = () => {
      stopElapsedTimer();
      executeButton.disabled = false;
      executeButton.removeAttribute('aria-busy');
      buttonText.style.display = '';
      spinner.remove();
    };

    try {
      const mcpClient = (window as any).mcpClient;
      const offlineMsg = checkMcpClientReady(mcpClient, trace);
      if (offlineMsg) {
        stopAndReset();
        setStatus('error');
        showStatusStrip(
          'error',
          offlineMsg,
          formatLifecycleStatus({ stage: 'executed', outcome: 'failed', reason: offlineMsg }),
        );
        displayResult(resultsPanel, loadingIndicator, false, offlineMsg);
        resultsPanel.style.display = 'block';
        return;
      }
      resultsPanel.style.display = 'block';
      resultsPanel.textContent = '';
      if (!isAutomated) {
        const src = fnBlock?._mcpSource;
        const anchor = src?.dataset?.dwVirtual === 'true' ? src.parentElement : (src ?? fnBlock);
        armManualInteraction(request, anchor);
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
              let source = fnBlock?._mcpSource;
              const blockId = fnBlock?.dataset.blockId;
              if (source && !source.isConnected && fnBlock) {
                const rawSig = canonicalCommandSignature(rawContent);
                const turnRoot = fnBlock.closest(
                  '[data-testid="assistant-message"], [data-message-author-role="assistant"], [data-turn-role="Model"], ms-chat-turn, model-response, [data-role="assistant"], .assistant-message, .ai-message',
                );
                if (rawSig && turnRoot) {
                  for (const pre of turnRoot.querySelectorAll('pre')) {
                    if (canonicalCommandSignature(jsonBlockText(pre)) === rawSig) {
                      source = pre;
                      fnBlock._mcpSource = pre;
                      break;
                    }
                  }
                }
              }
              const sourceConnected = Boolean(source?.isConnected);
              const base = sourceConnected && source ? jsonBlockText(source) : '';
              const siblingsAlive =
                !fnBlock?._mcpMergedSiblings || fnBlock._mcpMergedSiblings.every(n => n.isConnected);
              const current =
                sourceConnected && source && fnBlock?.dataset.splitReassembled === 'true' && blockId && siblingsAlive
                  ? (reassembleSplitEnvelopeBlock(source, base, blockId)?.stitched ?? '')
                  : base;
              if (isLiteralCommandStale(current, rawContent, sourceConnected)) {
                const msg = 'Command changed. Request a fresh call.';
                stopAndReset();
                setStatus('error');
                showStatusStrip(
                  'warning',
                  msg,
                  formatLifecycleStatus({ stage: 'validated', outcome: 'blocked', reason: msg }),
                );
                record(trace, 'invalid');
                displayResult(resultsPanel, loadingIndicator, false, msg);
                return true;
              }
            }
            if (batch.validTurn && !batch.current) {
              stopAndReset();
              fnBlock?.classList.remove('exec-running');
              if (fnBlock)
                renderLifecyclePill(
                  fnBlock,
                  formatLifecycleStatus({ stage: 'approved', outcome: 'cancelled', reason: 'navigation' }),
                );
              resultsPanel.style.display = 'none';
              record(trace, 'navigation');
              return true;
            }
            return false;
          },
          beforeCall: () => {
            if (isAutomated) confirmPromotedSession();
            automationMachine.registerCall(callKey, 'detected');
            if (!isAutomated) automationMachine.reopenSkippedCall(callKey);
            automationMachine.advanceCallTo(callKey, 'approved');
            if (request) {
              const root = fnBlock?.getRootNode();
              const turn = (root instanceof ShadowRoot ? root.host : fnBlock)?.closest(
                '[data-container-id="main-col"]',
              );
              if (turn) request.reviewed.add(turn);
              request.calls.set(callId, 'pending');
            }
            if (confirmUnknown) resetUnknownConfirm(executeButton, 'Run');
            return true;
          },
        });
        if (invoked.stale) return;
        stopAndReset();

        if (!batch.current || batch.signal.aborted) {
          fnBlock?.classList.remove('exec-running');
          const reason = batch.signal.reason === 'navigation' || !batch.current ? 'navigation' : 'user_abort';
          if (fnBlock)
            renderLifecyclePill(fnBlock, formatLifecycleStatus({ stage: 'executed', outcome: 'cancelled', reason }));
          resultsPanel.style.display = 'none';
          record(trace, reason === 'navigation' ? 'navigation' : 'cancelled');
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
        setStatus('success');
        const processing = performance.now();
        displayResult(
          resultsPanel,
          loadingIndicator,
          true,
          invoked.result,
          elapsedMs,
          batch.current,
          parameters,
          trace,
        );
        automationMachine.advanceCallTo(callKey, 'processed');
        if (fnBlock)
          renderLifecyclePill(fnBlock, { tone: 'success', label: `Completed (${(elapsedMs / 1000).toFixed(1)}s)` });
        record(trace, batch.current ? 'processed' : 'navigation', processing);

        const executionData = storeExecutedFunction(functionName, callId, parameters, contentSignature, batch.url);
        const historyPanel = (blockDiv.querySelector('.function-history-panel') ||
          createHistoryPanel(blockDiv, callId, contentSignature)) as HTMLDivElement;
        updateHistoryPanel(historyPanel, executionData, mcpClient);
      } catch (toolError: any) {
        stopAndReset();
        const { message: errorMessage, control, code } = describeCallError(toolError);
        if (fnBlock && toolError instanceof ToolResultError) fnBlock.dataset.ledgerStatus = 'tool_error';
        const handled = handleDuplicateLedgerError(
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
              showStatusStrip(
                'info',
                'Already executed — use Run again to rerun.',
                { tone: 'success', label: 'Completed' },
                control,
              );
              if (fnBlock && !fnBlock.classList.contains('exec-success')) resultsPanel.style.display = 'none';
            },
            onUnknown: () =>
              showStatusStrip(
                'warning',
                'Outcome unknown — inspect trace before rerunning.',
                { tone: 'warning', label: 'Unknown outcome' },
                control,
              ),
          },
        );
        if (handled) {
          if (isAutomated && batch.current) {
            const isDupCompleted = code === 'duplicate_completed' || (!code && isDuplicateCompletedError(control));
            const dupKind = isDupCompleted ? 'duplicate_completed' : 'duplicate_unknown';
            automationMachine.advanceCallTo(callKey, 'processed');
            emitToolErrorCompletion({
              callId,
              functionName,
              parameters,
              errorMessage:
                errorMessage ||
                (dupKind === 'duplicate_completed'
                  ? 'Tool call was already executed.'
                  : 'Previous execution outcome is unknown.'),
              toolError,
              omitFilePath: true,
              errorCode: dupKind,
              isAutomated: true,
              recoveryEligible: true,
              recoveryKind: dupKind,
              trace,
            });
          }
          return;
        }

        const isRepeatBlocked = code === 'duplicate_repeat' || (!code && isDuplicateRepeatError(control));
        const isApprovalBlocked =
          code === 'approval_required' ||
          code === 'policy_denied' ||
          (!code && /requires manual approval|guardrail/i.test(control));
        setStatus('error');
        showStatusStrip(
          isRepeatBlocked || isApprovalBlocked ? 'warning' : 'error',
          isRepeatBlocked ? 'Repeated model command blocked — requires manual approval.' : errorMessage,
          formatLifecycleStatus({
            stage: isRepeatBlocked ? 'validated' : 'executed',
            outcome: isRepeatBlocked || isApprovalBlocked ? 'blocked' : 'failed',
            reason: isRepeatBlocked || isApprovalBlocked ? 'guardrail_denied' : errorMessage,
          }),
          control,
        );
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
        emitToolErrorCompletion({
          callId,
          functionName,
          parameters,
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
    } finally {
      stopElapsedTimer();
      batch.pending--;
    }
  };

  executeActions.set(executeButton, execute);
  onDelegatedClick(executeButton, execute);
  blockDiv.append(executeButton, liveRegion);
  targetCardParent(blockDiv).appendChild(resultsPanel);
  checkAndDisplayFunctionHistory(blockDiv, functionName, callId, contentSignature);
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
    if (!(await adapter.attachFile(file))) {
      flashButton(button, ICONS.ATTACH, 'Failed', 'attach-error', restoreLabel, true);
      return { success: false, message: null };
    }
    flashButton(button, ICONS.ATTACH, 'Attached!', 'attach-success', restoreLabel, true);
    if (adapter.name === 'google-ai-mode-adapter') return { success: true, message: null };
    const turn = automationMachine.activeTurn;
    const nudge = turnNudge(turn, kind);
    const confirmationText = attachmentReceipt(fileName, isError, undefined, true, nudge);
    if ((await callAdapterInsert(adapter, confirmationText)) && nudge) markNudged(turn);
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

const baseName = (filePath: string): string => filePath.split(/[\\/]/).filter(Boolean).pop() || filePath;

export function formatResultScent(
  functionName: string,
  parameters?: Record<string, unknown>,
  rawText = '',
  structuredContent?: unknown,
): string | null {
  const cap = toolCapability(functionName);
  const target = extractTargetPath(parameters);

  if (cap === 'edit') {
    if (structuredContent && typeof structuredContent === 'object' && !Array.isArray(structuredContent)) {
      const sc = structuredContent as Record<string, unknown>;
      if (sc.mode === 'undo' && typeof sc.path === 'string') return `Restored ${baseName(sc.path)}`;
      if (
        sc.mode === 'hashline' &&
        typeof sc.path === 'string' &&
        sc.path &&
        typeof sc.added === 'number' &&
        typeof sc.removed === 'number'
      ) {
        return `Edited ${baseName(sc.path)} (+${sc.added}/-${sc.removed})`;
      }
    }
    return target ? `Edited ${baseName(target)}` : null;
  }

  if (cap === 'read') {
    if (!target) return null;
    const headerRange = /^\[[^\r\n]+ · lines (\d+-\d+) of \d+\]/.exec(rawText)?.[1];
    const argRange =
      typeof parameters?.start === 'number' && typeof parameters?.end === 'number'
        ? `${parameters.start}-${parameters.end}`
        : undefined;
    const range = headerRange ?? argRange;
    return `Read ${baseName(target)}${range ? `:${range}` : ''}`;
  }

  if (cap === 'search') {
    const rawQuery = typeof parameters?.query === 'string' ? parameters.query.trim() : '';
    if (!rawQuery) return null;
    const query = rawQuery.length > 24 ? `${rawQuery.slice(0, 23)}…` : rawQuery;
    const count = /^\[search\b[^\n]*·\s*(\d+)(?:\s+of\s+\d+)?\s+match(?:es)?/m.exec(rawText)?.[1];
    return count !== undefined
      ? `Search "${query}" (${count} ${count === '1' ? 'match' : 'matches'})`
      : `Search "${query}"`;
  }

  return testSummary(rawText);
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
    labelOverride?: string,
  ): HTMLDivElement => {
    const header = el('div', { className: 'result-header' });
    const left = el('span', { className: 'result-header-left' });
    left.append(
      el('span', { className: `result-status-dot ${ok ? 'ok' : 'err'}` }),
      el('span', { className: 'result-label', textContent: ok ? (labelOverride ?? 'Result') : 'Error' }),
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
    resultsPanel.append(
      makeSummaryHeader(
        false,
        errorMessage,
        errorMessage.length,
        errorMessage.length > 120 ? errorMessage.slice(0, 120) + '…' : errorMessage,
      ),
      el('div', { className: 'function-result-error', textContent: errorMessage }),
    );
    return;
  }

  const isError = result?.isError === true;
  const errorCode =
    isError && typeof result?.structuredContent?.code === 'string' ? result.structuredContent.code : undefined;
  const kind = codingNudge(functionName, parameters, isError, errorCode);
  const fileName = resultFilename(functionName, callId, parameters, isError);
  const textParts =
    typeof result === 'object' && result !== null && Array.isArray(result.content)
      ? result.content.filter((i: any) => i.type === 'text' && i.text).map((i: any) => i.text)
      : [];
  const rawResultText =
    typeof result === 'object' && result !== null
      ? textParts.length > 0
        ? textParts.join('\n')
        : JSON.stringify(result, null, 2)
      : String(result);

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
  const scent = isError
    ? undefined
    : (formatResultScent(functionName, parameters, rawResultText, result?.structuredContent) ?? undefined);
  resultsPanel.append(makeSummaryHeader(true, rawResultText, displayText.length, undefined, scent), resultContent);

  const buttonContainer = el('div', {
    className: 'function-buttons insert-button-container',
    styles: { display: 'flex', justifyContent: 'flex-end', marginTop: '10px', marginBottom: '10px' },
  });
  const insertButton = iconBtn('insert-result-button', ICONS.INSERT, 'Insert', {
    'data-result-id': `result-${callId}-${Date.now()}`,
  });
  const wrappedResult = `<function_result call_id="${callId}">\n${rawResultText}\n</function_result>`;

  onDelegatedClick(insertButton, async () => {
    const adapter = getCurrentAdapter();
    if (!adapter) return flashButton(insertButton, ICONS.INSERT, 'Failed (No Adapter)', 'insert-error', 'Insert');
    if (!adapterSupportsCapability('text-insertion'))
      return flashButton(insertButton, ICONS.INSERT, 'Not Supported', 'insert-error', 'Insert');
    if (rawResultText.length > MAX_INSERT_LENGTH && WEBSITE_NAME_FOR_MAX_INSERT_LENGTH_CHECK.includes(websiteName)) {
      await attachResultAsFile(adapter, fileName, wrappedResult, insertButton, isError, kind);
      return;
    }
    const turn = automationMachine.activeTurn;
    const nudge = turnNudge(turn, kind);
    const text = nudge ? `${wrappedResult}\n${nudge}` : wrappedResult;
    if (await callAdapterInsert(adapter, text, true)) {
      if (nudge) markNudged(turn);
      flashButton(insertButton, ICONS.INSERT, 'Inserted!', 'insert-success', 'Insert', true);
      dispatchCompletion({ result: text, isFileAttachment: false, fileName: '', skipAutoInsertCheck: true });
      return;
    }
    flashButton(
      insertButton,
      ICONS.INSERT,
      adapter.name === 'google-ai-mode-adapter' ? 'Check length or attach file' : 'Failed',
      'insert-error',
      'Insert',
    );
  });

  buttonContainer.appendChild(insertButton);
  if (getCurrentAdapter() && adapterSupportsCapability('file-attachment')) {
    const attachButton = iconBtn('attach-file-button', ICONS.ATTACH, 'Attach File', {
      'data-result-id': `attach-${callId}-${Date.now()}`,
    });
    onDelegatedClick(attachButton, async () => {
      await attachResultAsFile(getCurrentAdapter(), fileName, rawResultText, attachButton, isError, kind);
    });
    buttonContainer.appendChild(attachButton);
  }
  resultsPanel.parentNode?.insertBefore(buttonContainer, resultsPanel.nextSibling);

  if (!deliver) return;
  const panelRoot = resultsPanel.getRootNode();
  const turnElement = (panelRoot instanceof ShadowRoot ? panelRoot.host : resultsPanel).closest(
    'model-response, [data-role="assistant"], [data-message-author-role="assistant"]',
  );
  const editSummaryBoundary = isError
    ? undefined
    : resolveVerifiedHashlineEditBoundary(functionName, result, rawResultText);
  completion(
    {
      callId,
      functionName,
      filePath: extractTargetPath(parameters),
      fileName,
      result: wrappedResult,
      isError,
      errorCode,
      ...(isError
        ? { recoveryEligible: isRecoveryEligibleErrorCode(errorCode), recoveryKind: 'tool_error' as const }
        : {}),
      ...(editSummaryBoundary ? { editSummaryBoundary } : {}),
      nudge: kind,
      diagnosis: turnElement ? (diagnoseDrift(extractTurnTextWithoutCards(turnElement)) ?? undefined) : undefined,
    },
    trace,
  );
};
