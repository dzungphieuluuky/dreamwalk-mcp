import { toolHints } from '../../../../../../chrome-extension/src/background/processCommand';
import { useToolStore } from '../../../stores/tool.store';
import { resolveToolName } from '../../../stores/toolEnablement';
import { cardTrace, record, type Context } from '../../../services/diagnostics';
import { autoRun } from '../../../../../../packages/core-rust/src';
import { waitForCondition } from '../../../../../../packages/core-automation/src/automation-machine';
import {
  automationBatch,
  automationMachine,
  cancelAutomation,
  hostBusy,
  isAutomationArmed,
  opaqueCallKey,
} from '../../../services/automation-batch';
import { announceUnrunnableBlock, type ParseErrorReason } from '../../../services/parse-error-announcer';

const parseErrorTimers = new Map<string, number>();
import {
  classifyCallRisk,
  clearActionStrip,
  clearCardCountdown,
  ensureLifecycleCardSync,
  formatLifecycleStatus,
  registerCardCallKey,
  renderLifecyclePill,
  renderRiskBadge,
  showActionStrip,
  showCardCountdown,
} from './cardTransparency';
import { CONFIG, getUserTurnSelector } from '../core/config';
import {
  containsFunctionCalls,
  extractLanguageTag,
  extractParameters,
  extractInvokeInfo,
  splitAntmlInvokeSegments,
} from '../parser/index';
import { addRawXmlToggle, addExecuteButton, executeActions, extractFunctionParameters } from './components';
import { clearStalledIndicator } from '../observer/stalledStreamHandler';
import { recordCompletedStream } from '../observer/streamObserver';
import { queryExecutionStatus, showLedgerBanner } from './functionHistory';
import { onDelegatedClick, onDelegatedScroll } from './delegatedEvents';
import { scheduleWork } from '../utils/index';
import { applyThemeClass } from '../utils/themeDetector';
import {
  getPreviousExecution,
  getPreviousExecutionLegacy,
  generateContentSignature,
  waitForExecutionHistory,
} from '../mcpexecute/storage';
import {
  extractJSONFunctionInfo,
  extractJSONParameters,
  splitJSONFunctionSegments,
  analyzeJSONSegment,
  jsonBlockText,
  extractSanitizedBlockText,
  literalError,
  hasFinalLiteralError,
  isJSONFunctionStreaming,
  detectSplitLiteralBlock,
  hasEnvelopeCall,
  reassembleSplitEnvelopeBlock,
} from '../parser/jsonFunctionParser';
import { createLogger } from '@extension/shared/lib/logger';
import { telemetry } from '../../../utils/telemetry';

const logger = createLogger('FunctionBlockRenderer');

const USER_MESSAGE_SELECTOR =
  getUserTurnSelector() ??
  [
    '[data-message-author-role="user"]',
    '[data-content-search-unit-key$=":user"]',
    '[data-testid="user-message"]',
    '[data-message-bubble="right"]',
    'user-query',
    '[data-turn-role="User"]',
    '[class*="UserMessage__"]',
    '[class*="group/user"]',
    'div._9663006',
  ].join(', ');
const isInUserMessage = (el: Element): boolean => !!el.closest(USER_MESSAGE_SELECTOR);

const getBlockText = (block: HTMLElement): string => extractSanitizedBlockText(block);

declare global {
  interface HTMLElement {
    _userHasScrolled?: boolean;
    _scrollRaf?: number;
    _scrollInitialized?: boolean;
    _scrollCleanup?: () => void;
    _scrollHandlersInitialized?: boolean;
    _mcpSource?: HTMLElement;
    _mcpMergedSiblings?: HTMLElement[];
    value?: string;
  }
}

const CHEVRON_SVG =
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M6 9L12 15L18 9" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const streamingPendingOps = new Map<string, () => void>();
let streamingUpdateScheduled = false;
const batchStreamingUpdate = (key: string, op: () => void): void => {
  streamingPendingOps.set(key, op);
  if (streamingUpdateScheduled) return;
  streamingUpdateScheduled = true;
  scheduleWork(() => {
    streamingUpdateScheduled = false;
    const ops = Array.from(streamingPendingOps.values());
    streamingPendingOps.clear();
    ops.forEach(fn => fn());
  });
};

function getAutomationState() {
  const s = (window as any).__mcpAutomationState;
  if (s) return { autoInsert: !!s.autoInsert, autoSubmit: !!s.autoSubmit, autoExecute: !!s.autoExecute };
  const l = (window as any).toggleState;
  return {
    autoInsert: l?.autoInsert === true,
    autoSubmit: l?.autoSubmit === true,
    autoExecute: l?.autoExecute === true,
  };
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

const parseXmlContent = (
  rawContent: string,
): { functionName: string; callId: string; parameters: Record<string, string> } => {
  const info = extractInvokeInfo(rawContent);
  const parameters: Record<string, string> = {};
  for (const p of extractParameters(rawContent)) {
    parameters[p.name] = (typeof p.value === 'string' ? p.value : JSON.stringify(p.value)).trim();
  }
  return { functionName: info.name || 'function', callId: info.callId || '', parameters };
};

export const processedElements = new WeakSet<HTMLElement>();
export const renderedFunctionBlocks = new Map<string, HTMLDivElement>();

export const pruneDetachedFunctionBlocks = (): number => {
  let pruned = 0;
  for (const [blockId, el] of renderedFunctionBlocks) {
    if (!el.isConnected) {
      (el as HTMLDivElement & { _mcpSource?: HTMLElement })._mcpSource = undefined;
      renderedFunctionBlocks.delete(blockId);
      pruned++;
    }
  }
  return pruned;
};

interface ExecutionTracker {
  attempts: Map<string, number>;
  executed: Set<string>;
  executedFunctions: Set<string>;
  isFunctionExecuted(callId: string, contentSignature: string, functionName?: string): boolean;
  markFunctionExecuted(callId: string, contentSignature: string, functionName?: string): void;
  unmarkFunctionExecuted(callId: string, contentSignature: string, functionName?: string): void;
  isBlockExecuted(blockId: string): boolean;
  markBlockExecuted(blockId: string): void;
  unmarkBlockExecuted(blockId: string): void;
  getAttempts(blockId: string): number;
  incrementAttempts(blockId: string): number;
  cleanupBlock(blockId: string): void;
}

export const executionTracker: ExecutionTracker = {
  attempts: new Map(),
  executed: new Set(),
  executedFunctions: new Set(),

  isFunctionExecuted(callId, contentSignature, functionName) {
    let fn = functionName;
    if (fn === undefined || fn === null) {
      for (const key of this.executedFunctions) {
        const parts = key.split(':');
        if (parts.length === 3 && parts[1] === callId && parts[2] === contentSignature) {
          fn = parts[0];
          break;
        }
      }
    }
    if (typeof fn === 'string') {
      return (
        this.executedFunctions.has(`${fn}:${callId}:${contentSignature}`) ||
        getPreviousExecution(fn, callId, contentSignature) !== null
      );
    }
    return (
      this.executedFunctions.has(`${callId}:${contentSignature}`) ||
      this.executedFunctions.has(`:${callId}:${contentSignature}`) ||
      getPreviousExecutionLegacy(callId, contentSignature) !== null
    );
  },
  markFunctionExecuted(callId, sig, fn) {
    this.executedFunctions.add(fn ? `${fn}:${callId}:${sig}` : `${callId}:${sig}`);
  },
  unmarkFunctionExecuted(callId, sig, fn) {
    this.executedFunctions.delete(fn ? `${fn}:${callId}:${sig}` : `${callId}:${sig}`);
  },
  isBlockExecuted(blockId) {
    return this.executed.has(blockId);
  },
  markBlockExecuted(blockId) {
    this.executed.add(blockId);
  },
  unmarkBlockExecuted(blockId) {
    this.executed.delete(blockId);
  },
  getAttempts(blockId) {
    return this.attempts.get(blockId) || 0;
  },
  incrementAttempts(blockId) {
    const n = this.getAttempts(blockId) + 1;
    this.attempts.set(blockId, n);
    return n;
  },
  cleanupBlock(blockId) {
    this.attempts.delete(blockId);
  },
};

const setExpanded = (blockDiv: HTMLDivElement, expand: boolean, auto = false): void => {
  const content = blockDiv.querySelector<HTMLDivElement>('.expandable-content');
  const btn = blockDiv.querySelector<HTMLButtonElement>('.expand-button');
  if (!content) return;
  blockDiv.classList.toggle('expanded', expand);
  blockDiv.classList.toggle('auto-expanded', expand && auto);
  if (expand) {
    content.style.display = 'block';
    content.style.maxHeight = 'none';
    content.style.opacity = '1';
    content.style.paddingTop = '12px';
    content.style.paddingBottom = '12px';
  } else {
    content.style.maxHeight = '0px';
    content.style.opacity = '0';
    content.style.paddingTop = '0';
    content.style.paddingBottom = '0';
    content.style.display = 'none';
  }
  const svg = btn?.querySelector('svg');
  if (svg) svg.style.transform = expand ? 'rotate(180deg)' : 'rotate(0deg)';
};

const applyLedgerStatusToCard = (
  card: HTMLElement | null | undefined,
  status: 'none' | 'dispatched' | 'succeeded' | 'tool_error' | 'unknown',
): void => {
  if (!card || card.classList.contains('exec-running')) return;
  if (status === 'tool_error') {
    card.dataset.ledgerStatus = status;
    card.classList.add('exec-error');
    renderLifecyclePill(card, { tone: 'error', label: 'Failed' });
    showLedgerBanner(card, 'warning', 'Already executed — the tool returned an error. Review before retrying.');
  } else if (status === 'succeeded') {
    card.dataset.ledgerStatus = status;
    showLedgerBanner(card, 'completed', 'Already executed — use Run again to rerun');
  } else if (status === 'unknown' || status === 'dispatched') {
    card.dataset.ledgerStatus = 'unknown';
    showLedgerBanner(card, 'warning', 'Outcome unknown — check side effects before rerunning');
  }
};

const hydrateCardLedgerStatus = async (
  card: HTMLElement,
  functionName: string,
  callId: string,
  contentSignature: string,
  args: Record<string, unknown>,
): Promise<void> => {
  const statuses = await queryExecutionStatus([{ callId, toolName: functionName, args }]);
  const entry = statuses?.[0];
  if (!entry || entry.status === 'none') return;
  executionTracker.markFunctionExecuted(callId, contentSignature, functionName);
  applyLedgerStatusToCard(card, entry.status);
};

const scheduleAutoExecution = (
  blockId: string,
  functionDetails: { functionName: string; callId: string; contentSignature: string; args: Record<string, unknown> },
  trace?: Context,
): void => {
  const batch = automationBatch();
  if (batch.pendingBlocks.has(blockId)) return;
  batch.pendingBlocks.add(blockId);
  batch.trace = trace;
  let attempted = false;
  const { functionName, callId, contentSignature, args } = functionDetails;
  const callKey = opaqueCallKey(callId);
  automationMachine.registerCall(callKey, 'detected');
  automationMachine.advanceCallTo(callKey, 'validated');
  const due = Date.now() + 500 + ((window as any).__mcpAutomationState?.autoExecuteDelay || 0) * 1000;
  let cancelledByUser = false;

  const findCard = (): HTMLElement | undefined => {
    const matches = Array.from(document.querySelectorAll<HTMLElement>('.function-block[data-call-signature]')).filter(
      card => {
        const panel = card.querySelector<HTMLElement>('.function-results-panel[data-call-id]');
        return (
          card.dataset.callSignature === contentSignature &&
          panel?.dataset.functionName === functionName &&
          (card.dataset.blockId === blockId || panel?.dataset.callId === String(callId)) &&
          !isInUserMessage(card._mcpSource || card)
        );
      },
    );
    return matches.find(el => el.dataset.blockId === blockId) ?? (matches.length === 1 ? matches[0] : undefined);
  };

  const handleCancel = () => {
    cancelledByUser = true;
    automationMachine.settleCall(callKey, 'cancelled', 'user_abort');
    cancelAutomation('user_abort');
    const card = findCard();
    if (card) {
      clearCardCountdown(card);
      renderLifecyclePill(
        card,
        formatLifecycleStatus({ stage: 'validated', outcome: 'cancelled', reason: 'user_abort' }),
      );
      showActionStrip(card, {
        tone: 'warning',
        message: 'Cancelled by user. Click Run to execute manually.',
        actions: [],
      });
    }
  };

  const initialCard = findCard();
  if (initialCard && due > Date.now()) {
    registerCardCallKey(initialCard, callKey);
    showCardCountdown(initialCard, {
      phase: 'execute',
      endsAt: due,
      totalMs: Math.max(1, due - Date.now()),
      onCancel: handleCancel,
    });
  }

  batch.pending++;
  batch.executions = batch.executions
    .then(async () => {
      if (cancelledByUser || !batch.current || batch.interrupted || batch.failed) return;
      await waitForExecutionHistory();
      if (due > Date.now()) {
        const delayCard = findCard();
        if (delayCard && !delayCard.querySelector(':scope > .dw-countdown-bar')) {
          showCardCountdown(delayCard, {
            phase: 'execute',
            endsAt: due,
            totalMs: Math.max(1, due - Date.now()),
            onCancel: handleCancel,
          });
        }
        const delayOutcome = await waitForCondition({
          check: () => cancelledByUser || !batch.current || batch.interrupted || batch.failed,
          timeoutMs: due - Date.now(),
          pollMs: 100,
          pauseWhileHidden: false,
          signal: batch.signal,
        });
        if (cancelledByUser || delayOutcome === 'aborted' || !batch.current || batch.interrupted || batch.failed)
          return;
      }
      let readyButton: HTMLButtonElement | null = null;
      let readyExecute: (() => Promise<void>) | undefined;
      let stopExecution = false;
      const canExecuteNow = () => {
        if (cancelledByUser || !batch.current || batch.interrupted || batch.failed) {
          stopExecution = true;
          return true;
        }
        if (!isAutomationArmed()) {
          stopExecution = true;
          automationMachine.settleCall(callKey, 'skipped', 'awaiting_manual_start');
          const pausedCard = findCard();
          if (pausedCard) {
            clearCardCountdown(pausedCard);
            renderLifecyclePill(
              pausedCard,
              formatLifecycleStatus({ stage: 'validated', outcome: 'skipped', reason: 'awaiting_manual_start' }),
            );
          }
          return true;
        }
        if (
          !autoRun(functionName, getAutomationState().autoExecute, (window as any).__mcpAutomationState?.autoDiscovery)
        ) {
          batch.failed = true;
          stopExecution = true;
          automationMachine.settleCall(callKey, 'blocked', 'auto_run_denied');
          const blockedCard = findCard();
          if (blockedCard) {
            clearCardCountdown(blockedCard);
            renderLifecyclePill(
              blockedCard,
              formatLifecycleStatus({ stage: 'validated', outcome: 'blocked', reason: 'auto_run_denied' }),
            );
          }
          return true;
        }
        const card = findCard();
        if (getPreviousExecution(functionName, callId, contentSignature)) {
          applyLedgerStatusToCard(card, 'succeeded');
          stopExecution = true;
          automationMachine.settleCall(callKey, 'skipped', 'already_executed');
          return true;
        }
        if (
          executionTracker.isFunctionExecuted(callId, contentSignature, functionName) ||
          executionTracker.isBlockExecuted(blockId)
        ) {
          stopExecution = true;
          return true;
        }
        const button = card?.querySelector<HTMLButtonElement>('.execute-button') ?? null;
        const execute = button ? executeActions.get(button) : undefined;
        if (card?.matches('.exec-running, .exec-success, .exec-error')) {
          stopExecution = true;
          return true;
        }
        if (
          button &&
          !button.disabled &&
          execute &&
          window.mcpClient?.isReady?.() &&
          (!batch.validTurn || !hostBusy())
        ) {
          readyButton = button;
          readyExecute = execute;
          return true;
        }
        if (
          card &&
          batch.validTurn &&
          hostBusy() &&
          !card.querySelector(':scope > .dw-countdown-bar[data-phase="waiting"]')
        ) {
          showCardCountdown(card, {
            phase: 'waiting',
            label: 'Waiting for reply…',
            onCancel: handleCancel,
          });
        }
        return false;
      };

      const waitOutcome = await waitForCondition({
        check: canExecuteNow,
        timeoutMs: 30_000,
        pollMs: 250,
        pauseWhileHidden: true,
        signal: batch.signal,
        observeTarget: document.body,
      });
      if (
        cancelledByUser ||
        waitOutcome === 'aborted' ||
        stopExecution ||
        !batch.current ||
        batch.interrupted ||
        batch.failed
      )
        return;

      if (waitOutcome === 'met' && readyButton && readyExecute) {
        const card = findCard();

        // Consult background execution ledger (works across restarts and on www.google.com).
        const statuses = await queryExecutionStatus([{ callId, toolName: functionName, args }]);
        const ledgerStatus = statuses?.[0]?.status;
        if (ledgerStatus && ledgerStatus !== 'none') {
          executionTracker.markFunctionExecuted(callId, contentSignature, functionName);
          executionTracker.markBlockExecuted(blockId);
          applyLedgerStatusToCard(card, ledgerStatus);
          automationMachine.settleCall(callKey, 'skipped', 'already_executed');
          return;
        }

        if (cancelledByUser || !batch.current || batch.interrupted || batch.failed) return;
        if (!isAutomationArmed()) {
          automationMachine.settleCall(callKey, 'skipped', 'awaiting_manual_start');
          if (card) {
            clearCardCountdown(card);
            renderLifecyclePill(
              card,
              formatLifecycleStatus({ stage: 'validated', outcome: 'skipped', reason: 'awaiting_manual_start' }),
            );
          }
          return;
        }
        if (card) clearCardCountdown(card);
        automationMachine.advanceCallTo(callKey, 'approved');
        executionTracker.markFunctionExecuted(callId, contentSignature, functionName);
        executionTracker.markBlockExecuted(blockId);
        telemetry('auto_execute');
        try {
          attempted = true;
          await readyExecute();
        } catch (execErr) {
          executionTracker.unmarkFunctionExecuted(callId, contentSignature, functionName);
          executionTracker.unmarkBlockExecuted(blockId);
          automationMachine.settleCall(callKey, 'failed', 'execute_error');
          throw execErr;
        }
        return;
      }
      if (batch.current) {
        if (!window.mcpClient?.isReady?.()) record(trace, 'offline');
        automationMachine.settleCall(callKey, 'failed', 'stage_timeout');
        record(trace, 'stageTimeout');
        throw Error('Tool card or MCP connection unavailable');
      }
    })
    .catch(error => {
      batch.failed = true;
      logger.error('Auto-execution stopped. Run the card manually.', error);
    })
    .finally(() => {
      const card = findCard();
      if (card) clearCardCountdown(card);
      if (!attempted && cancelledByUser && card) {
        renderLifecyclePill(
          card,
          formatLifecycleStatus({ stage: 'validated', outcome: 'cancelled', reason: 'user_abort' }),
        );
      } else if (!attempted && !batch.current && card && !card.matches('.exec-running, .exec-success, .exec-error')) {
        renderLifecyclePill(
          card,
          formatLifecycleStatus({ stage: 'validated', outcome: 'cancelled', reason: 'navigation' }),
        );
      }
      if (!attempted)
        record(trace, !batch.current ? 'navigation' : batch.interrupted || cancelledByUser ? 'cancelled' : 'skipped');
      batch.pendingBlocks.delete(blockId);
      batch.pending--;
      if (batch.current) executionTracker.cleanupBlock(blockId);
    });
};

const renderCard = (
  block: HTMLPreElement,
  cardId: string,
  _segment: number,
  cardContent: string,
  cardInfo: { functionName: string | null; callId: string | null; description: string | null; isComplete: boolean },
  isPreExistingIncomplete: boolean,
  format: 'json' | 'antml' | 'xml' = 'json',
  languageTag?: string,
  allowAuto = true,
): boolean => {
  const isComplete = cardInfo.isComplete;
  ensureLifecycleCardSync();
  let existingDiv = renderedFunctionBlocks.get(cardId);
  if (existingDiv && !existingDiv.isConnected) existingDiv = undefined;
  if (!existingDiv) {
    existingDiv = document.querySelector<HTMLDivElement>(`.function-block[data-block-id="${cardId}"]`) || undefined;
    if (existingDiv) renderedFunctionBlocks.set(cardId, existingDiv);
  }

  const isNewRender = !existingDiv;
  const prevComplete = existingDiv ? existingDiv.classList.contains('function-complete') : null;
  const rawContent = cardContent;
  const functionName = cardInfo.functionName || 'function';
  const callId = cardInfo.callId || cardId;
  const partialParameters: Record<string, any> =
    format === 'json'
      ? extractJSONParameters(rawContent)
      : format === 'xml'
        ? parseXmlContent(rawContent).parameters
        : Object.fromEntries(
            extractParameters(rawContent).map(p => [
              p.name,
              (typeof p.value === 'string' ? p.value : JSON.stringify(p.value)).trim(),
            ]),
          );

  const blockDiv = existingDiv || mk('div', 'function-block');
  if (isNewRender) {
    blockDiv.setAttribute('data-block-id', cardId);
    applyThemeClass(blockDiv);
    renderedFunctionBlocks.set(cardId, blockDiv);
    if (isComplete) blockDiv.classList.add('function-complete');
    else if (!isPreExistingIncomplete) blockDiv.classList.add('function-loading');
    if (languageTag) blockDiv.appendChild(mk('div', 'language-tag', languageTag));
  } else if (isComplete) {
    blockDiv.classList.remove('function-loading');
    blockDiv.classList.add('function-complete');
    blockDiv.querySelector('.spinner')?.remove();
    clearStalledIndicator(cardId, blockDiv);
    const baseId = cardId.replace(/-s\d+$/, '');
    if (baseId !== cardId) clearStalledIndicator(baseId);
  } else if (prevComplete === true && !isComplete && !blockDiv.classList.contains('function-complete')) {
    blockDiv.classList.remove('function-complete');
    blockDiv.classList.add('function-loading');
  }

  let header = blockDiv.querySelector<HTMLDivElement>(':scope > .function-name');
  if (!header) {
    header = mk('div', 'function-name');
    const left = mk('div', 'function-name-left');
    const nameRow = mk('div', 'function-name-row');
    if (!isComplete && !isPreExistingIncomplete) nameRow.appendChild(mk('div', 'spinner'));
    nameRow.appendChild(mk('span', 'function-name-text', functionName));
    left.appendChild(nameRow);
    const right = mk('div', 'function-name-right');
    if (callId) right.appendChild(mk('span', 'call-id', callId));
    const expandBtn = mk('button', 'expand-button');
    expandBtn.setAttribute('aria-label', 'Toggle function details');
    expandBtn.setAttribute('type', 'button');
    expandBtn.innerHTML = CHEVRON_SVG;
    right.appendChild(expandBtn);
    header.append(left, right);
    blockDiv.appendChild(header);

    const toggle = (e: Event) => {
      e.stopPropagation();
      setExpanded(blockDiv, !blockDiv.classList.contains('expanded'));
    };
    onDelegatedClick(expandBtn, toggle);
    onDelegatedClick(header, toggle);
  } else {
    const nameText = header.querySelector<HTMLSpanElement>('.function-name-text');
    if (nameText && nameText.textContent !== functionName) nameText.textContent = functionName;
    const callIdEl = header.querySelector<HTMLSpanElement>('.call-id');
    if (callIdEl && callId && callIdEl.textContent !== callId) callIdEl.textContent = callId;
  }

  if (cardInfo.description) {
    const left = header.querySelector<HTMLDivElement>('.function-name-left');
    if (left && !left.querySelector('.function-description')) {
      left.appendChild(mk('div', 'function-description', cardInfo.description));
    }
  }

  let expandableContent = blockDiv.querySelector<HTMLDivElement>(':scope > .expandable-content');
  if (!expandableContent) {
    expandableContent = mk('div', 'expandable-content');
    Object.assign(expandableContent.style, {
      display: 'none',
      maxHeight: '0px',
      opacity: '0',
      paddingTop: '0',
      paddingBottom: '0',
    });
    blockDiv.appendChild(expandableContent);
  }

  let paramsContainer = expandableContent.querySelector<HTMLDivElement>('.function-params');
  if (!paramsContainer) {
    paramsContainer = mk('div', 'function-params');
    Object.assign(paramsContainer.style, { display: 'flex', flexDirection: 'column', gap: '4px', width: '100%' });
    expandableContent.appendChild(paramsContainer);
  }

  for (const [paramName, extractedValue] of Object.entries(partialParameters)) {
    const isParamStreaming =
      format === 'xml'
        ? !rawContent.includes('</parameter>') ||
          rawContent.indexOf('</parameter>', rawContent.indexOf(`<parameter name="${paramName}"`)) === -1
        : !isComplete;
    if (isParamStreaming) {
      batchStreamingUpdate(`${cardId}-${paramName}`, () => {
        createOrUpdateParamElement(paramsContainer!, paramName, extractedValue, cardId, isNewRender, true);
      });
    } else {
      createOrUpdateParamElement(paramsContainer!, paramName, extractedValue, cardId, isNewRender, false);
    }
  }

  let completeParameters: Record<string, any> | null = null;
  let contentSignature: string | null = null;
  if (isComplete) {
    completeParameters = format === 'json' ? extractJSONParameters(rawContent) : extractFunctionParameters(rawContent);
    contentSignature = generateContentSignature(functionName, completeParameters);
    blockDiv.dataset.callSignature = contentSignature;
    if (blockDiv.classList.contains('auto-expanded')) {
      window.setTimeout(() => {
        if (blockDiv.classList.contains('auto-expanded')) setExpanded(blockDiv, false);
      }, 1500);
    }
  }

  if (isNewRender) {
    if (!block.parentNode) return false;
    block.parentNode.insertBefore(blockDiv, block);
    blockDiv._mcpSource = block;
    telemetry('card');
    block.style.display = 'none';
  }

  const trace = cardTrace(blockDiv);
  if (
    format === 'json' &&
    !isComplete &&
    !isJSONFunctionStreaming(rawContent) &&
    !blockDiv.classList.contains('function-complete')
  ) {
    record(trace, 'invalid');
  }
  const error = format === 'json' && literalError(rawContent);
  const splitFence =
    format === 'json' && !isComplete && !hostBusy() ? detectSplitLiteralBlock(block, rawContent) : null;
  let warning = blockDiv.querySelector<HTMLElement>('.literal-error');
  let parseErrorMessage = '';
  let parseErrorReason: ParseErrorReason | null = null;
  let parseErrorFinal = false;
  if (splitFence) {
    record(trace, 'invalid');
    blockDiv.classList.remove('function-loading');
    blockDiv.querySelector('.spinner')?.remove();
    clearStalledIndicator(cardId, blockDiv);
    blockDiv.dataset.splitFence = 'true';
    if (!warning) {
      warning = mk('div', 'literal-error');
      blockDiv.appendChild(warning);
    }
    warning.setAttribute('role', 'status');
    warning.dataset.splitFence = 'true';
    const lines = rawContent.trim().split(/\r?\n/);
    const lineCount = lines.length;
    const lastLine = (lines.at(-1) ?? '').trim().slice(0, 60);
    const expected = splitFence.delimiter ? `"${splitFence.delimiter}"` : 'closing delimiter';
    warning.textContent =
      splitFence.reason === 'tail-match'
        ? `Not runnable: block split at line ${lineCount} ("${lastLine}") before ${expected}. Retry with a tilde outer fence (~~~text / ~~~~text) or "encoding":"base64".`
        : `Not runnable: block ended at line ${lineCount} ("${lastLine}") before ${expected}. If split by an inner fence or truncated, retry with ~~~text / ~~~~text or "encoding":"base64".`;
    parseErrorMessage = warning.textContent;
    parseErrorReason = 'split_fence';
    parseErrorFinal = true;
  } else {
    delete blockDiv.dataset.splitFence;
    if (warning) delete warning.dataset.splitFence;
    if (error) {
      const finalError = hasFinalLiteralError(rawContent);
      if (finalError) {
        record(trace, 'invalid');
        blockDiv.classList.remove('function-loading');
        blockDiv.querySelector('.spinner')?.remove();
      }
      if (!warning) {
        warning = mk('div', 'literal-error');
        blockDiv.appendChild(warning);
      }
      warning.textContent = `Not runnable. ${error} ${finalError ? 'Resend the corrected block.' : 'If finished, resend the complete block.'}`;
      parseErrorMessage = warning.textContent;
      parseErrorReason = /header/i.test(String(error)) ? 'invalid_header' : 'invalid_jsonl';
      parseErrorFinal = finalError;
    } else {
      const hadWarning = Boolean(warning);
      warning?.remove();
      const pendingTimer = parseErrorTimers.get(cardId);
      if (pendingTimer !== undefined) {
        clearTimeout(pendingTimer);
        parseErrorTimers.delete(cardId);
      }
      if (hadWarning || pendingTimer !== undefined) {
        clearActionStrip(blockDiv);
      }
    }
  }
  if (parseErrorReason && parseErrorMessage) {
    const capturedMessage = parseErrorMessage;
    const capturedReason = parseErrorReason;
    showActionStrip(blockDiv, {
      tone: 'warning',
      message: 'Unrunnable tool call.',
      actions: [
        {
          label: 'Send error to chat',
          kind: 'secondary',
          onClick: () => {
            const res = announceUnrunnableBlock({
              cardId,
              message: capturedMessage,
              reason: capturedReason,
              callId: blockDiv.dataset.callId || undefined,
              force: true,
            });
            if (res.status === 'dispatched') {
              blockDiv.dataset.errorAnnounced = 'true';
              renderLifecyclePill(blockDiv, { tone: 'info', label: 'Error sent', detail: capturedMessage });
            }
          },
        },
      ],
    });
    const autoState = getAutomationState();
    const canAutoAnnounce =
      allowAuto &&
      !isInUserMessage(block) &&
      !hostBusy() &&
      (capturedReason === 'split_fence' || isComplete || parseErrorFinal) &&
      autoState.autoExecute &&
      autoState.autoInsert &&
      isAutomationArmed() &&
      blockDiv.dataset.errorAnnounced !== 'true';
    if (canAutoAnnounce && !parseErrorTimers.has(cardId)) {
      const timerId = window.setTimeout(() => {
        parseErrorTimers.delete(cardId);
        const latestState = getAutomationState();
        if (
          !blockDiv.isConnected ||
          hostBusy() ||
          isInUserMessage(block) ||
          blockDiv.dataset.errorAnnounced === 'true' ||
          !latestState.autoExecute ||
          !latestState.autoInsert ||
          !isAutomationArmed()
        ) {
          return;
        }
        const res = announceUnrunnableBlock({
          cardId,
          message: capturedMessage,
          reason: capturedReason,
          callId: blockDiv.dataset.callId || undefined,
          autoAllowed: true,
        });
        if (res.status === 'dispatched') {
          blockDiv.dataset.errorAnnounced = 'true';
          renderLifecyclePill(blockDiv, { tone: 'info', label: 'Error sent', detail: capturedMessage });
        } else if (res.status === 'capped') {
          renderLifecyclePill(blockDiv, { tone: 'warning', label: 'Retry limit reached', detail: capturedMessage });
        }
      }, 400);
      parseErrorTimers.set(cardId, timerId);
    }
  }

  let buttonContainer = blockDiv.querySelector<HTMLDivElement>('.function-buttons');
  if (!buttonContainer) {
    buttonContainer = mk('div', 'function-buttons');
    onDelegatedClick(buttonContainer, e => e.stopPropagation());
    const headerRight = header.querySelector('.function-name-right');
    if (headerRight) headerRight.insertBefore(buttonContainer, headerRight.querySelector('.expand-button'));
    else blockDiv.appendChild(buttonContainer);
  }

  const nameRowEl = header.querySelector<HTMLElement>('.function-name-row');
  if (nameRowEl) {
    const catalog = useToolStore.getState().availableTools;
    let resolved = functionName;
    try {
      resolved = resolveToolName(functionName, catalog);
    } catch {
      // An ambiguous alias has no authoritative definition. Execution will surface the ambiguity.
    }
    const tool = catalog.find(t => t.name === resolved);
    renderRiskBadge(
      nameRowEl,
      classifyCallRisk(resolved, completeParameters ?? partialParameters, tool && toolHints(tool)),
    );
  }

  if (isComplete || Boolean(error) || Boolean(splitFence)) {
    addRawXmlToggle(expandableContent, rawContent);
  }
  if (isComplete) {
    if (!blockDiv.querySelector('.execute-button')) {
      const callKey = opaqueCallKey(callId);
      registerCardCallKey(blockDiv, callKey);
      automationMachine.registerCall(callKey, 'detected');
      if (error) {
        automationMachine.settleCall(callKey, 'blocked', 'invalid_jsonl');
      } else {
        automationMachine.advanceCallTo(callKey, 'validated');
      }
      record(trace, error ? 'invalid' : 'parsed');
      addExecuteButton(buttonContainer, rawContent);
      const autoExecuteEnabled = getAutomationState().autoExecute;
      const autoDiscovery = (window as any).__mcpAutomationState?.autoDiscovery === true;
      const wantsAuto =
        allowAuto &&
        contentSignature !== null &&
        !executionTracker.isFunctionExecuted(callId, contentSignature, functionName) &&
        !isInUserMessage(block) &&
        autoRun(functionName, autoExecuteEnabled, autoDiscovery) &&
        !executionTracker.isBlockExecuted(cardId);
      const armed = isAutomationArmed();
      if (wantsAuto && armed) {
        renderLifecyclePill(blockDiv, formatLifecycleStatus({ stage: 'detected', outcome: 'skipped' }));
        scheduleAutoExecution(
          cardId,
          { functionName, callId, contentSignature: contentSignature!, args: completeParameters ?? {} },
          trace,
        );
      } else {
        record(trace, 'skipped');
        if (error) {
          renderLifecyclePill(
            blockDiv,
            formatLifecycleStatus({ stage: 'validated', outcome: 'blocked', reason: 'invalid_jsonl' }),
          );
        } else {
          const skipReason = wantsAuto && !armed ? 'awaiting_manual_start' : 'auto_execute_skipped';
          automationMachine.settleCall(callKey, 'skipped', skipReason);
          renderLifecyclePill(
            blockDiv,
            formatLifecycleStatus({ stage: 'detected', outcome: 'skipped', reason: skipReason }),
          );
        }
        if (contentSignature && !isInUserMessage(block)) {
          void hydrateCardLedgerStatus(blockDiv, functionName, callId, contentSignature, completeParameters ?? {});
        }
      }
    }
  }
  return true;
};

export const renderFunctionCall = (
  block: HTMLPreElement,
  _isProcessingRef: { current: boolean },
  allowAuto = true,
): boolean => {
  if (renderedFunctionBlocks.size > 24) pruneDetachedFunctionBlocks();
  if (block.parentElement?.closest(CONFIG.targetSelectors.join(', '))) return false;

  const functionInfo = containsFunctionCalls(block);
  if (!functionInfo.hasFunctionCalls || block.closest('.function-block')) return false;
  if ((block.textContent?.trim() || '').length < 10) return false;

  const blockId =
    block.getAttribute('data-block-id') || `block-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
  const isPreExistingIncomplete = ((window as any).preExistingIncompleteBlocks || new Set<string>()).has(blockId);

  if (functionInfo.detectedBlockType === 'json' || functionInfo.detectedBlockType === 'antml') {
    const isJson = functionInfo.detectedBlockType === 'json';
    const raw = isJson ? jsonBlockText(block) : getBlockText(block);
    const segments = isJson ? splitJSONFunctionSegments(raw) : splitAntmlInvokeSegments(raw);
    if (segments.length > 1) {
      const allComplete =
        functionInfo.isComplete &&
        segments.every((_, i) =>
          Boolean(
            document
              .querySelector(`.function-block[data-block-id="${i === 0 ? blockId : `${blockId}-s${i}`}"]`)
              ?.classList.contains('function-complete'),
          ),
        );
      if (allComplete) return false;
      processedElements.add(block);
      block.setAttribute('data-block-id', blockId);
      let allSegmentsComplete = functionInfo.isComplete;
      segments.forEach((seg: any, i) => {
        const cardId = i === 0 ? blockId : `${blockId}-s${i}`;
        const info = isJson ? analyzeJSONSegment(seg) : seg;
        const rendered = renderCard(
          block,
          cardId,
          i,
          isJson ? seg : seg.segment,
          info,
          isPreExistingIncomplete,
          isJson ? 'json' : 'antml',
          undefined,
          allowAuto,
        );
        if (!rendered || !info.isComplete) allSegmentsComplete = false;
      });
      if (allSegmentsComplete) recordCompletedStream(blockId);
      return true;
    }
  }

  const existing = document.querySelector(`.function-block[data-block-id="${blockId}"]`);
  if (existing?.classList.contains('function-complete') && functionInfo.isComplete) return false;

  processedElements.add(block);
  block.setAttribute('data-block-id', blockId);
  let rawContent = functionInfo.detectedBlockType === 'json' ? jsonBlockText(block) : getBlockText(block);
  const { tag } = extractLanguageTag(rawContent);
  const isJSON = functionInfo.detectedBlockType === 'json';
  let isComplete = functionInfo.isComplete;
  let mergedSiblings: HTMLElement[] | undefined;
  if (isJSON && !isComplete && hasEnvelopeCall(rawContent)) {
    const reassembled = reassembleSplitEnvelopeBlock(block, rawContent);
    if (reassembled) {
      rawContent = reassembled.stitched;
      mergedSiblings = reassembled.consumed;
      isComplete = true;
      for (const el of mergedSiblings) {
        el.dataset.dwMergedInto = blockId;
        el.style.display = 'none';
      }
    }
  }
  const cardInfo = isJSON
    ? { ...extractJSONFunctionInfo(rawContent), isComplete }
    : (() => {
        const parsed = parseXmlContent(rawContent);
        return {
          functionName: parsed.functionName,
          callId: parsed.callId,
          description: null,
          isComplete,
        };
      })();

  const rendered = renderCard(
    block,
    blockId,
    0,
    rawContent,
    cardInfo,
    isPreExistingIncomplete,
    isJSON ? 'json' : 'xml',
    tag || functionInfo.languageTag || undefined,
    allowAuto,
  );
  if (rendered && mergedSiblings) {
    const card = document.querySelector<HTMLElement>(`.function-block[data-block-id="${blockId}"]`);
    if (card) {
      card._mcpMergedSiblings = mergedSiblings;
      card.dataset.splitReassembled = 'true';
    }
  }
  if (rendered && cardInfo.isComplete) {
    recordCompletedStream(blockId);
  }
  return rendered;
};

export const createOrUpdateParamElement = (
  container: HTMLDivElement,
  name: string,
  value: any,
  blockId: string,
  _isNewRender: boolean,
  isStreaming = false,
): void => {
  const paramId = `${blockId}-${name}`;
  let paramNameEl = container.querySelector<HTMLDivElement>(`.param-name[data-param-id="${paramId}"]`);
  let paramValueEl = container.querySelector<HTMLDivElement>(`.param-value[data-param-id="${paramId}"]`);

  if (!paramNameEl) {
    paramNameEl = mk('div', 'param-name', name);
    paramNameEl.setAttribute('data-param-id', paramId);
    container.appendChild(paramNameEl);
  }
  if (!paramValueEl) {
    paramValueEl = mk('div', 'param-value');
    paramValueEl.setAttribute('data-param-id', paramId);
    paramValueEl.setAttribute('data-param-name', name);
    onDelegatedScroll(paramValueEl, () => {
      const atBottom = paramValueEl!.scrollHeight - paramValueEl!.scrollTop - paramValueEl!.clientHeight < 20;
      paramValueEl!._userHasScrolled = !atBottom;
    });
    container.appendChild(paramValueEl);
  }

  const displayValue = typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value);
  if (paramValueEl.getAttribute('data-current-value') === displayValue && !isStreaming) return;
  if (!isStreaming) {
    paramValueEl.setAttribute('data-current-value', displayValue);
    paramValueEl.setAttribute('data-param-value', JSON.stringify(value));
  }

  if (isStreaming || paramValueEl.hasAttribute('data-streaming')) {
    let pre = paramValueEl.querySelector('pre');
    if (!pre) {
      paramValueEl.textContent = '';
      pre = mk('pre');
      paramValueEl.appendChild(pre);
    }
    if (pre.textContent !== displayValue) pre.textContent = displayValue;
    if (isStreaming) {
      paramValueEl.setAttribute('data-streaming', 'true');
      if (!paramValueEl._userHasScrolled) {
        if (typeof requestAnimationFrame === 'function') {
          if (!paramValueEl._scrollRaf) {
            const targetEl = paramValueEl;
            targetEl._scrollRaf = requestAnimationFrame(() => {
              targetEl._scrollRaf = 0;
              if (!targetEl._userHasScrolled && targetEl.isConnected) {
                targetEl.scrollTop = targetEl.scrollHeight;
              }
            });
          }
        } else {
          paramValueEl.scrollTop = paramValueEl.scrollHeight;
        }
      }
      const blockDiv = container.closest<HTMLDivElement>('.function-block');
      if (blockDiv && !blockDiv.classList.contains('expanded')) setExpanded(blockDiv, true, true);
    } else {
      paramValueEl.removeAttribute('data-streaming');
    }
  } else if (paramValueEl.textContent !== displayValue) {
    paramValueEl.textContent = displayValue;
  }
};

export const performanceCleanup = {
  clearAllCaches: (): void => {
    pruneDetachedFunctionBlocks();
    renderedFunctionBlocks.clear();
    streamingPendingOps.clear();
  },
  clearBlockCache: (blockId: string): void => {
    renderedFunctionBlocks.delete(blockId);
  },
  getCacheStats: () => ({ renderedFunctionBlocksSize: renderedFunctionBlocks.size }),
};

export const performanceUtils = { parseContentEfficiently: (_el: HTMLElement, raw: string) => parseXmlContent(raw) };

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', () => performanceCleanup.clearAllCaches());
}
