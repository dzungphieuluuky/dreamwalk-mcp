import { toolHints } from '../../../../../../chrome-extension/src/background/processCommand';
import { useAppState } from '../../../stores/appState';
import { resolveToolName } from '../../../stores/toolEnablement';
import {
  isCallConcurrencySafe,
  isRemoteMcpTool,
  resourceLaneKey,
} from '../../../../../../packages/core-protocol/src/call-coalescer';
import { coerceToolArgs } from '../../../../../../packages/core-protocol/src/tool-args';
import { cardTrace, record, type Context } from '../../../services/diagnostics';
const autoRun = (name: string | null | undefined, execute?: boolean, discovery?: boolean) => {
  const meta = name === 'get_tool_schema' || name === 'tool_lookup' || name === 'get_tool_result_range';
  return execute === true || (discovery === true && meta);
};
import { waitForCondition } from '../../../../../../packages/core-automation/src/automation-machine';
import {
  automationBatch,
  automationMachine,
  cancelAutomation,
  hostBusy,
  isAutomationArmed,
  isInLatestTurn,
  opaqueCallKey,
} from '../../../services/automation-batch';
import { announceUnrunnableBlock, type ParseErrorReason } from '../../../services/parse-error-announcer';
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
import { getSessionToken } from '../../../components/sidebar/Instructions/instructionGeneratorCompact';
import { isComposerClear } from '../../../services/automation-delivery';
import { containsFunctionCalls, extractLanguageTag, hasSessionEnvelope } from '../parser/index';
import { addRawXmlToggle, addExecuteButton, executeActions } from './components';
import { cleanupLiveSourcePreview, isLivePreviewOpen } from './liveSourcePreview';
import { clearStalledIndicator } from '../observer/stalledStreamHandler';
import { recordCompletedStream } from '../observer/streamObserver';
import { emitToolErrorCompletion, queryExecutionStatus, showLedgerBanner } from './functionHistory';
import { onDelegatedClick, onDelegatedScroll } from './delegatedEvents';
import { scheduleWork } from '../utils/index';
import { applyThemeClass } from '../utils/themeDetector';
import { getPreviousExecution, generateContentSignature, waitForExecutionHistory } from '../mcpexecute/storage';
import {
  extractJSONFunctionInfo,
  extractJSONParameters,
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
import { createCardHost, getAllCardHosts, getCardHost } from '../../../../../../packages/ui-cards/src/card-host';
import {
  enforceRenderedFunctionBlockCap,
  executionTracker,
  processedElements,
  pruneDetachedFunctionBlocks,
  renderedFunctionBlocks,
} from './cardState';
export { executionTracker, processedElements, pruneDetachedFunctionBlocks, renderedFunctionBlocks };
const logger = createLogger('FunctionBlockRenderer');
const parseErrorTimers = new Map<string, number>();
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
declare global {
  interface HTMLElement {
    _userHasScrolled?: boolean;
    _scrollRaf?: number;
    _mcpSource?: HTMLElement;
    _mcpMergedSiblings?: HTMLElement[];
    value?: string;
  }
}

const CHEVRON_SVG =
  '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M6 9L12 15L18 9" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const streamingPendingOps = new Map<string, () => void>();
const rawSourceVersion = new Map<string, number>();
let streamingUpdateScheduled = false;
const cancelStreamingUpdate = (key: string): void => {
  streamingPendingOps.delete(key);
};
const bumpRawSourceVersion = (cardId: string): number => {
  const next = (rawSourceVersion.get(cardId) ?? 0) + 1;
  rawSourceVersion.set(cardId, next);
  return next;
};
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

const getAutomationState = () => {
  const s = (window as any).__mcpAutomationState ?? (window as any).toggleState;
  return {
    autoInsert: Boolean(s?.autoInsert),
    autoSubmit: Boolean(s?.autoSubmit),
    autoExecute: Boolean(s?.autoExecute),
  };
};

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

const resolveCard = (cardId: string): HTMLDivElement | undefined => {
  const cached = renderedFunctionBlocks.get(cardId);
  if (cached?.isConnected) return cached;
  return (
    getCardHost(cardId)?.card ??
    document.querySelector<HTMLDivElement>(`.function-block[data-block-id="${cardId}"]`) ??
    undefined
  );
};

const stopLoading = (cardId: string, blockDiv: HTMLElement): void => {
  blockDiv.classList.remove('function-loading');
  blockDiv.querySelector('.spinner')?.remove();
  clearStalledIndicator(cardId, blockDiv);
};

const setCardOutcome = (
  card: HTMLElement | undefined,
  outcome: 'skipped' | 'cancelled' | 'blocked',
  reason: string,
): void => {
  if (!card) return;
  if (outcome !== 'skipped' || reason === 'awaiting_manual_start') clearCardCountdown(card);
  renderLifecyclePill(card, formatLifecycleStatus({ stage: 'validated', outcome, reason }));
};
const settleSkip = (card: HTMLElement | undefined, callKey: string, reason: string): void => {
  automationMachine.settleCall(callKey, 'skipped', reason);
  setCardOutcome(card, 'skipped', reason);
};
const setExpanded = (blockDiv: HTMLDivElement, expand: boolean, auto = false): void => {
  const content = blockDiv.querySelector<HTMLDivElement>('.expandable-content');
  if (!content) return;
  blockDiv.classList.toggle('expanded', expand);
  blockDiv.classList.toggle('auto-expanded', expand && auto);
  Object.assign(
    content.style,
    expand
      ? { display: 'block', maxHeight: 'none', opacity: '1', paddingTop: '12px', paddingBottom: '12px' }
      : { maxHeight: '0px', opacity: '0', paddingTop: '0', paddingBottom: '0', display: 'none' },
  );
  const expandBtn = blockDiv.querySelector<HTMLButtonElement>('.expand-button');
  if (expandBtn) expandBtn.setAttribute('aria-expanded', String(expand));
  const svg = expandBtn?.querySelector('svg');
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
  const entry = (await queryExecutionStatus([{ callId, toolName: functionName, args }]))?.[0];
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
  let cancelledByUser = false;
  const { functionName, callId, contentSignature, args } = functionDetails;
  const callKey = opaqueCallKey(callId);
  automationMachine.registerCall(callKey, 'detected');
  automationMachine.advanceCallTo(callKey, 'validated');
  const due = Date.now() + 500 + ((window as any).__mcpAutomationState?.autoExecuteDelay || 0) * 1000;

  const findCard = (): HTMLElement | undefined => {
    const candidates = new Set<HTMLElement>([
      ...getAllCardHosts().map(h => h.card),
      ...document.querySelectorAll<HTMLElement>('.function-block[data-call-signature]'),
    ]);
    const matches = Array.from(candidates).filter(card => {
      const panel = card.querySelector<HTMLElement>('.function-results-panel[data-call-id]');
      return (
        card.dataset.callSignature === contentSignature &&
        panel?.dataset.functionName === functionName &&
        (card.dataset.blockId === blockId || panel?.dataset.callId === String(callId)) &&
        !isInUserMessage(card._mcpSource || card)
      );
    });
    return matches.find(el => el.dataset.blockId === blockId) ?? (matches.length === 1 ? matches[0] : undefined);
  };

  const handleCancel = () => {
    cancelledByUser = true;
    automationMachine.settleCall(callKey, 'cancelled', 'user_abort');
    cancelAutomation('user_abort');
    const card = findCard();
    if (!card) return;
    setCardOutcome(card, 'cancelled', 'user_abort');
    showActionStrip(card, {
      tone: 'warning',
      message: 'Cancelled by user. Click Run to execute manually.',
      actions: [],
    });
  };
  const showCountdown = (card: HTMLElement | undefined) => {
    if (card && due > Date.now())
      showCardCountdown(card, {
        phase: 'execute',
        endsAt: due,
        totalMs: Math.max(1, due - Date.now()),
        onCancel: handleCancel,
      });
  };

  const initialCard = findCard();
  if (initialCard && due > Date.now()) {
    registerCardCallKey(initialCard, callKey);
    showCountdown(initialCard);
  }

  batch.pending++;
  const state = useAppState.getState();
  const catalog = state.availableTools;
  let resolvedName = functionName;
  try {
    resolvedName = resolveToolName(functionName, catalog);
  } catch {
    // Keep raw name on ambiguity; execution will handle it.
  }
  const toolInfo = catalog.find(t => t.name === resolvedName);
  const isSafe = isCallConcurrencySafe(resolvedName, args, toolInfo);
  const concurrent =
    isSafe &&
    !((state.serverConfig?.connectionType as string | undefined) === 'native' && isRemoteMcpTool(resolvedName));
  const laneKey = concurrent ? resourceLaneKey(resolvedName, args) : null;

  batch.scheduleExecution({ concurrent, maxConcurrency: 4, laneKey }, async () => {
    try {
      const aborted = () => cancelledByUser || !batch.current || batch.interrupted || batch.failed;
      if (aborted()) return;
      await waitForExecutionHistory();
      if (due > Date.now()) {
        const delayCard = findCard();
        if (delayCard && !delayCard.querySelector(':scope > .dw-countdown-bar')) showCountdown(delayCard);
        const delayOutcome = await waitForCondition({
          check: aborted,
          timeoutMs: due - Date.now(),
          pollMs: 100,
          pauseWhileHidden: false,
          signal: batch.signal,
        });
        if (delayOutcome === 'aborted' || aborted()) return;
      }

      let readyButton: HTMLButtonElement | null = null;
      let readyExecute: (() => Promise<void>) | undefined;
      let stopExecution = false;

      const canExecuteNow = () => {
        if (aborted()) return (stopExecution = true);
        if (!isAutomationArmed()) {
          settleSkip(findCard(), callKey, 'awaiting_manual_start');
          return (stopExecution = true);
        }
        if (
          !autoRun(functionName, getAutomationState().autoExecute, (window as any).__mcpAutomationState?.autoDiscovery)
        ) {
          batch.failed = true;
          automationMachine.settleCall(callKey, 'blocked', 'auto_run_denied');
          setCardOutcome(findCard(), 'blocked', 'auto_run_denied');
          return (stopExecution = true);
        }
        const card = findCard();
        if (card && !isInLatestTurn(card)) {
          settleSkip(card, callKey, 'auto_execute_skipped');
          return (stopExecution = true);
        }
        if (getPreviousExecution(functionName, callId, contentSignature)) {
          applyLedgerStatusToCard(card, 'succeeded');
          automationMachine.settleCall(callKey, 'skipped', 'already_executed');
          return (stopExecution = true);
        }
        if (
          executionTracker.isFunctionExecuted(callId, contentSignature, functionName) ||
          executionTracker.isBlockExecuted(blockId)
        )
          return (stopExecution = true);
        const button = card?.querySelector<HTMLButtonElement>('.execute-button') ?? null;
        const execute = button ? executeActions.get(button) : undefined;
        if (card?.matches('.exec-running, .exec-success, .exec-error')) return (stopExecution = true);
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
          showCardCountdown(card, { phase: 'waiting', label: 'Waiting for reply…', onCancel: handleCancel });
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
      if (waitOutcome === 'aborted' || stopExecution || aborted()) return;

      if (waitOutcome === 'met' && readyButton && readyExecute) {
        const card = findCard();
        const ledgerStatus = (await queryExecutionStatus([{ callId, toolName: functionName, args }]))?.[0]?.status;
        if (ledgerStatus && ledgerStatus !== 'none') {
          executionTracker.markFunctionExecuted(callId, contentSignature, functionName);
          executionTracker.markBlockExecuted(blockId);
          applyLedgerStatusToCard(card, ledgerStatus);
          automationMachine.settleCall(callKey, 'skipped', 'already_executed');
          const dupKind =
            ledgerStatus === 'succeeded' || ledgerStatus === 'tool_error'
              ? 'duplicate_completed'
              : ledgerStatus === 'unknown' || ledgerStatus === 'dispatched'
                ? 'duplicate_unknown'
                : null;
          if (dupKind && batch.current && isAutomationArmed() && (!card || isInLatestTurn(card))) {
            emitToolErrorCompletion({
              callId,
              functionName,
              parameters: args,
              errorMessage:
                dupKind === 'duplicate_completed'
                  ? 'Already executed: this call already completed. Use Run again to rerun.'
                  : 'Execution outcome unknown: this call may already have run. Check side effects before rerunning manually.',
              toolError: null,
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
        if (aborted()) return;
        if (card && !isInLatestTurn(card)) {
          settleSkip(card, callKey, 'auto_execute_skipped');
          return;
        }
        if (!isAutomationArmed()) {
          settleSkip(card, callKey, 'awaiting_manual_start');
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
    } catch (error) {
      batch.failed = true;
      logger.error('Auto-execution stopped. Run the card manually.', error);
    } finally {
      const card = findCard();
      if (card) clearCardCountdown(card);
      if (!attempted && card) {
        if (cancelledByUser) setCardOutcome(card, 'cancelled', 'user_abort');
        else if (!batch.current && !card.matches('.exec-running, .exec-success, .exec-error'))
          setCardOutcome(card, 'cancelled', 'navigation');
      }
      if (!attempted)
        record(trace, !batch.current ? 'navigation' : batch.interrupted || cancelledByUser ? 'cancelled' : 'skipped');
      batch.pendingBlocks.delete(blockId);
      batch.pending--;
      if (batch.current) executionTracker.cleanupBlock(blockId);
    }
  });
};

const syncParseErrorBanner = (
  block: HTMLPreElement,
  blockDiv: HTMLDivElement,
  cardId: string,
  rawContent: string,
  isComplete: boolean,
  allowAuto: boolean,
  trace?: Context,
): { hasError: boolean; hasSplitFence: boolean; hasFinalError: boolean } => {
  const error = literalError(rawContent);
  const splitFence = !isComplete && !hostBusy() ? detectSplitLiteralBlock(block, rawContent) : null;
  let warning = blockDiv.querySelector<HTMLElement>('.literal-error');
  let message = '';
  let reason: ParseErrorReason | null = null;
  let finalError = false;

  if (splitFence) {
    record(trace, 'invalid');
    stopLoading(cardId, blockDiv);
    blockDiv.dataset.splitFence = 'true';
    if (!warning) blockDiv.appendChild((warning = mk('div', 'literal-error')));
    warning.setAttribute('role', 'status');
    warning.dataset.splitFence = 'true';
    const lines = rawContent.trim().split(/\r?\n/);
    const lastLine = (lines.at(-1) ?? '').trim().slice(0, 60);
    const expected = splitFence.delimiter ? `"${splitFence.delimiter}"` : 'closing delimiter';
    warning.textContent =
      splitFence.reason === 'tail-match'
        ? `Not runnable: block split at line ${lines.length} ("${lastLine}") before ${expected}. Retry with a tilde outer fence (~~~text / ~~~~text) or "encoding":"base64".`
        : `Not runnable: block ended at line ${lines.length} ("${lastLine}") before ${expected}. If split by an inner fence or truncated, retry with ~~~text / ~~~~text or "encoding":"base64".`;
    message = warning.textContent;
    reason = 'split_fence';
    finalError = true;
  } else {
    delete blockDiv.dataset.splitFence;
    if (warning) delete warning.dataset.splitFence;
    if (error) {
      finalError = hasFinalLiteralError(rawContent);
      if (finalError) {
        record(trace, 'invalid');
        blockDiv.classList.remove('function-loading');
        blockDiv.querySelector('.spinner')?.remove();
      }
      if (!warning) blockDiv.appendChild((warning = mk('div', 'literal-error')));
      warning.textContent = `Not runnable. ${error} ${finalError ? 'Resend the corrected block.' : 'If finished, resend the complete block.'}`;
      message = warning.textContent;
      reason = /header/i.test(String(error)) ? 'invalid_header' : 'invalid_jsonl';
    } else {
      const pendingTimer = parseErrorTimers.get(cardId);
      if (pendingTimer !== undefined) {
        clearTimeout(pendingTimer);
        parseErrorTimers.delete(cardId);
      }
      if (warning || pendingTimer !== undefined) clearActionStrip(blockDiv);
      warning?.remove();
    }
  }

  if (reason && message) {
    const dispatch = (opts: { force?: true; autoAllowed?: true }) => {
      const res = announceUnrunnableBlock({
        cardId,
        message,
        reason: reason!,
        callId: blockDiv.dataset.callId || undefined,
        ...opts,
        onDeliveryResult: inserted => {
          if (!blockDiv.isConnected) return;
          if (inserted) {
            blockDiv.dataset.errorAnnounced = 'true';
            renderLifecyclePill(blockDiv, { tone: 'info', label: 'Error sent', detail: message });
          } else {
            delete blockDiv.dataset.errorAnnounced;
            renderLifecyclePill(blockDiv, { tone: 'warning', label: 'Not inserted', detail: message });
          }
        },
      });
      if (res.status === 'dispatched') {
        blockDiv.dataset.errorAnnounced = 'true';
      } else if (res.status === 'capped')
        renderLifecyclePill(blockDiv, { tone: 'warning', label: 'Retry limit reached', detail: message });
    };
    showActionStrip(blockDiv, {
      tone: 'warning',
      message: 'Unrunnable tool call.',
      actions: [{ label: 'Send error to chat', kind: 'secondary', onClick: () => dispatch({ force: true }) }],
    });
    const s = getAutomationState();
    // A fresh header error can request correction before Run, without arming tool execution.
    const canReport = () =>
      isAutomationArmed() ||
      (reason === 'invalid_header' &&
        finalError &&
        isInLatestTurn(block) &&
        hasSessionEnvelope(rawContent, getSessionToken()) &&
        isComposerClear());
    const canAuto =
      allowAuto &&
      !isInUserMessage(block) &&
      !hostBusy() &&
      (reason === 'split_fence' || isComplete || finalError) &&
      s.autoExecute &&
      s.autoInsert &&
      canReport() &&
      blockDiv.dataset.errorAnnounced !== 'true';
    if (canAuto && !parseErrorTimers.has(cardId)) {
      parseErrorTimers.set(
        cardId,
        window.setTimeout(() => {
          parseErrorTimers.delete(cardId);
          const latest = getAutomationState();
          if (
            !blockDiv.isConnected ||
            hostBusy() ||
            isInUserMessage(block) ||
            blockDiv.dataset.errorAnnounced === 'true' ||
            !latest.autoExecute ||
            !latest.autoInsert ||
            !canReport()
          )
            return;
          dispatch({ autoAllowed: true });
        }, 400),
      );
    }
  }
  return { hasError: Boolean(error), hasSplitFence: Boolean(splitFence), hasFinalError: finalError };
};

const renderCard = (
  block: HTMLPreElement,
  cardId: string,
  _segment: number,
  rawContent: string,
  cardInfo: { functionName: string | null; callId: string | null; description: string | null; isComplete: boolean },
  isPreExistingIncomplete: boolean,
  languageTag?: string,
  allowAuto = true,
): boolean => {
  const isComplete = cardInfo.isComplete;
  ensureLifecycleCardSync();
  const existingDiv = resolveCard(cardId);
  if (existingDiv) renderedFunctionBlocks.set(cardId, existingDiv);

  const isNewRender = !existingDiv;
  const prevComplete = existingDiv ? existingDiv.classList.contains('function-complete') : null;
  const functionName = cardInfo.functionName || 'function';
  const callId = cardInfo.callId || cardId;
  const partialParameters: Record<string, any> = extractJSONParameters(rawContent);

  const blockDiv = existingDiv || mk('div', 'function-block');
  if (isNewRender) {
    blockDiv.setAttribute('data-block-id', cardId);
    applyThemeClass(blockDiv);
    renderedFunctionBlocks.set(cardId, blockDiv);
    if (isComplete) blockDiv.classList.add('function-complete');
    else if (!isPreExistingIncomplete) blockDiv.classList.add('function-loading');
    if (languageTag) blockDiv.appendChild(mk('div', 'language-tag', languageTag));
  } else if (isComplete) {
    stopLoading(cardId, blockDiv);
    blockDiv.classList.add('function-complete');
    const baseId = cardId.replace(/-s\d+$/, '');
    if (baseId !== cardId) clearStalledIndicator(baseId);
  } else if (prevComplete === true && !blockDiv.classList.contains('function-complete')) {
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
      blockDiv.dataset.userToggledExpand = 'true';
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
    if (left && !left.querySelector('.function-description'))
      left.appendChild(mk('div', 'function-description', cardInfo.description));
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
    if (!isComplete)
      batchStreamingUpdate(`${cardId}-${paramName}`, () =>
        createOrUpdateParamElement(paramsContainer!, paramName, extractedValue, cardId, isNewRender, true),
      );
    else createOrUpdateParamElement(paramsContainer!, paramName, extractedValue, cardId, isNewRender, false);
  }

  let completeParameters: Record<string, any> | null = null;
  let contentSignature: string | null = null;
  if (isComplete) {
    const rawComplete = extractJSONParameters(rawContent);
    const catalog = useAppState.getState().availableTools;
    let resolved = functionName;
    try {
      resolved = resolveToolName(functionName, catalog);
    } catch {
      /* ambiguity surfaced on execute */
    }
    const matchedTool = catalog.find(t => t.name === resolved);
    completeParameters = matchedTool ? coerceToolArgs(matchedTool, rawComplete) : rawComplete;
    contentSignature = generateContentSignature(functionName, completeParameters);
    blockDiv.dataset.callSignature = contentSignature;
    if (blockDiv.classList.contains('auto-expanded') && !isLivePreviewOpen(blockDiv))
      window.setTimeout(() => {
        if (
          blockDiv.isConnected &&
          blockDiv.dataset.userToggledExpand !== 'true' &&
          blockDiv.classList.contains('auto-expanded') &&
          !isLivePreviewOpen(blockDiv)
        ) {
          setExpanded(blockDiv, false);
        }
      }, 1500);
  }

  if (isNewRender) {
    if (!block.parentNode) return false;
    block.parentNode.insertBefore(createCardHost(cardId, block, blockDiv).host, block);
    blockDiv._mcpSource = block;
    telemetry('card');
    block.style.display = 'none';
  }

  const trace = cardTrace(blockDiv);
  if (!isComplete && !isJSONFunctionStreaming(rawContent) && !blockDiv.classList.contains('function-complete')) {
    record(trace, 'invalid');
  }
  const { hasError, hasSplitFence, hasFinalError } = syncParseErrorBanner(
    block,
    blockDiv,
    cardId,
    rawContent,
    isComplete,
    allowAuto,
    trace,
  );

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
    const catalog = useAppState.getState().availableTools;
    let resolved = functionName;
    try {
      resolved = resolveToolName(functionName, catalog);
    } catch {
      /* ambiguity surfaced on execute */
    }
    const tool = catalog.find(t => t.name === resolved);
    renderRiskBadge(
      nameRowEl,
      classifyCallRisk(resolved, completeParameters ?? partialParameters, tool && toolHints(tool)),
    );
  }

  const rawKey = `${cardId}-raw-source`;
  const applyRawPreview = (isStreaming: boolean): void => {
    if (!blockDiv.isConnected) return;
    addRawXmlToggle(expandableContent, rawContent, {
      isStreaming,
      isPreExistingIncomplete,
      isComplete,
      validatedArgs: isComplete ? completeParameters : null,
    });
  };
  const isLiveStream = !isComplete && !isPreExistingIncomplete;
  if (isComplete || hasFinalError || hasSplitFence || (!isLiveStream && hasError)) {
    cancelStreamingUpdate(rawKey);
    bumpRawSourceVersion(cardId);
    applyRawPreview(false);
  } else if (isLiveStream) {
    const shouldAutoOpen = !blockDiv.dataset.livePreviewOpened && blockDiv.dataset.userToggledExpand !== 'true';
    if (shouldAutoOpen) {
      blockDiv.dataset.livePreviewOpened = 'true';
      if (!blockDiv.classList.contains('expanded')) setExpanded(blockDiv, true, true);
      bumpRawSourceVersion(cardId);
      applyRawPreview(true);
    } else {
      const version = bumpRawSourceVersion(cardId);
      batchStreamingUpdate(rawKey, () => {
        if (!blockDiv.isConnected || rawSourceVersion.get(cardId) !== version) return;
        applyRawPreview(true);
      });
    }
  }

  if (isComplete && !blockDiv.querySelector('.execute-button')) {
    const callKey = opaqueCallKey(callId);
    registerCardCallKey(blockDiv, callKey);
    automationMachine.registerCall(callKey, 'detected');
    if (hasError) automationMachine.settleCall(callKey, 'blocked', 'invalid_jsonl');
    else automationMachine.advanceCallTo(callKey, 'validated');
    record(trace, hasError ? 'invalid' : 'parsed');
    addExecuteButton(buttonContainer, rawContent);
    const wantsAuto =
      allowAuto &&
      isInLatestTurn(block) &&
      contentSignature !== null &&
      !executionTracker.isFunctionExecuted(callId, contentSignature, functionName) &&
      !isInUserMessage(block) &&
      autoRun(
        functionName,
        getAutomationState().autoExecute,
        (window as any).__mcpAutomationState?.autoDiscovery === true,
      ) &&
      !executionTracker.isBlockExecuted(cardId);
    if (wantsAuto && isAutomationArmed()) {
      renderLifecyclePill(blockDiv, formatLifecycleStatus({ stage: 'detected', outcome: 'skipped' }));
      scheduleAutoExecution(
        cardId,
        { functionName, callId, contentSignature: contentSignature!, args: completeParameters ?? {} },
        trace,
      );
    } else {
      record(trace, 'skipped');
      if (hasError) setCardOutcome(blockDiv, 'blocked', 'invalid_jsonl');
      else settleSkip(blockDiv, callKey, wantsAuto ? 'awaiting_manual_start' : 'auto_execute_skipped');
      if (contentSignature && !isInUserMessage(block))
        void hydrateCardLedgerStatus(blockDiv, functionName, callId, contentSignature, completeParameters ?? {});
    }
  }
  return true;
};

export const renderFunctionCall = (
  block: HTMLPreElement,
  _isProcessingRef: { current: boolean },
  allowAuto = true,
): boolean => {
  enforceRenderedFunctionBlockCap();
  if (block.parentElement?.closest(CONFIG.targetSelectors.join(', '))) return false;
  const functionInfo = containsFunctionCalls(block);
  if (!functionInfo.hasFunctionCalls || block.closest('.function-block')) return false;
  if ((block.textContent?.trim() || '').length < 10) return false;

  const blockId =
    block.getAttribute('data-block-id') || `block-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
  const isPreExistingIncomplete = ((window as any).preExistingIncompleteBlocks || new Set<string>()).has(blockId);

  if (resolveCard(blockId)?.classList.contains('function-complete') && functionInfo.isComplete) return false;
  processedElements.add(block);
  block.setAttribute('data-block-id', blockId);
  let rawContent = jsonBlockText(block);
  const { tag } = extractLanguageTag(rawContent);
  let isComplete = functionInfo.isComplete;
  let mergedSiblings: HTMLElement[] | undefined;

  if (!isComplete && hasEnvelopeCall(rawContent)) {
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

  const cardInfo = { ...extractJSONFunctionInfo(rawContent), isComplete };

  const rendered = renderCard(
    block,
    blockId,
    0,
    rawContent,
    cardInfo,
    isPreExistingIncomplete,
    tag || functionInfo.languageTag || undefined,
    allowAuto,
  );
  if (rendered && mergedSiblings) {
    const card = resolveCard(blockId);
    if (card) {
      card._mcpMergedSiblings = mergedSiblings;
      card.dataset.splitReassembled = 'true';
    }
  }
  if (rendered && cardInfo.isComplete) recordCompletedStream(blockId);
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
    (paramNameEl = mk('div', 'param-name', name)).setAttribute('data-param-id', paramId);
    container.appendChild(paramNameEl);
  }
  if (!paramValueEl) {
    (paramValueEl = mk('div', 'param-value')).setAttribute('data-param-id', paramId);
    paramValueEl.setAttribute('data-param-name', name);
    onDelegatedScroll(paramValueEl, () => {
      paramValueEl!._userHasScrolled =
        paramValueEl!.scrollHeight - paramValueEl!.scrollTop - paramValueEl!.clientHeight >= 20;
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
      pre = paramValueEl.appendChild(mk('pre'));
    }
    if (pre.textContent !== displayValue) pre.textContent = displayValue;
    if (isStreaming) {
      paramValueEl.setAttribute('data-streaming', 'true');
      if (!paramValueEl._userHasScrolled) {
        if (typeof requestAnimationFrame === 'function') {
          if (!paramValueEl._scrollRaf) {
            const target = paramValueEl;
            target._scrollRaf = requestAnimationFrame(() => {
              target._scrollRaf = 0;
              if (!target._userHasScrolled && target.isConnected) target.scrollTop = target.scrollHeight;
            });
          }
        } else paramValueEl.scrollTop = paramValueEl.scrollHeight;
      }
      const blockDiv = container.closest<HTMLDivElement>('.function-block');
      if (blockDiv && !blockDiv.classList.contains('expanded') && blockDiv.dataset.userToggledExpand !== 'true')
        setExpanded(blockDiv, true, true);
    } else paramValueEl.removeAttribute('data-streaming');
  } else if (paramValueEl.textContent !== displayValue) {
    paramValueEl.textContent = displayValue;
  }
};

export const performanceCleanup = {
  clearAllCaches: (): void => {
    for (const h of getAllCardHosts()) {
      if (!h.host.isConnected) {
        cleanupLiveSourcePreview(h.card);
        h.destroy();
      }
    }
    for (const card of renderedFunctionBlocks.values()) {
      if (!card.isConnected) cleanupLiveSourcePreview(card);
    }
    pruneDetachedFunctionBlocks();
    renderedFunctionBlocks.clear();
    streamingPendingOps.clear();
    rawSourceVersion.clear();
  },
  clearBlockCache: (blockId: string): void => {
    const card = renderedFunctionBlocks.get(blockId);
    if (card) cleanupLiveSourcePreview(card);
    cancelStreamingUpdate(`${blockId}-raw-source`);
    rawSourceVersion.delete(blockId);
    renderedFunctionBlocks.delete(blockId);
  },
  getCacheStats: () => ({ renderedFunctionBlocksSize: renderedFunctionBlocks.size }),
};
if (typeof window !== 'undefined') window.addEventListener('beforeunload', () => performanceCleanup.clearAllCaches());
