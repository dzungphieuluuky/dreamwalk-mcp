import { cardTrace, record, type Context } from '../../../services/diagnostics';
import { autoRun } from '../../../../../../packages/core-rust/src';
import { automationBatch, hostBusy } from '../../../services/automation-batch';
import { CONFIG, getUserTurnSelector } from '../core/config';
import {
  containsFunctionCalls,
  extractLanguageTag,
  extractParameters,
  extractInvokeInfo,
  splitAntmlInvokeSegments,
} from '../parser/index';
import {
  addRawXmlToggle,
  addExecuteButton,
  executeActions,
  extractFunctionParameters,
} from './components';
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
  literalError,
  hasFinalLiteralError,
  isJSONFunctionStreaming,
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

const getBlockText = (block: HTMLElement): string => {
  const text = block.textContent || '';
  if (text.includes('\n')) return text.trim();
  const lines = block.querySelectorAll('code > span.block');
  return (lines.length > 1 ? Array.from(lines, l => l.textContent).join('\n') : text).trim();
};

declare global {
  interface HTMLElement {
    _userHasScrolled?: boolean;
    _scrollInitialized?: boolean;
    _scrollCleanup?: () => void;
    _scrollHandlersInitialized?: boolean;
    _mcpSource?: HTMLElement;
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
  return { autoInsert: l?.autoInsert === true, autoSubmit: l?.autoSubmit === true, autoExecute: l?.autoExecute === true };
}

const mk = <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] => {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
};

const parseXmlContent = (rawContent: string): { functionName: string; callId: string; parameters: Record<string, string> } => {
  const info = extractInvokeInfo(rawContent);
  const parameters: Record<string, string> = {};
  for (const p of extractParameters(rawContent)) {
    parameters[p.name] = (typeof p.value === 'string' ? p.value : JSON.stringify(p.value)).trim();
  }
  return { functionName: info.name || 'function', callId: info.callId || '', parameters };
};

export const processedElements = new WeakSet<HTMLElement>();
export const renderedFunctionBlocks = new Map<string, HTMLDivElement>();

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
        if (parts.length === 3 && parts[1] === callId && parts[2] === contentSignature) { fn = parts[0]; break; }
      }
    }
    if (typeof fn === 'string') {
      return this.executedFunctions.has(`${fn}:${callId}:${contentSignature}`) || getPreviousExecution(fn, callId, contentSignature) !== null;
    }
    return (
      this.executedFunctions.has(`${callId}:${contentSignature}`) ||
      this.executedFunctions.has(`:${callId}:${contentSignature}`) ||
      getPreviousExecutionLegacy(callId, contentSignature) !== null
    );
  },
  markFunctionExecuted(callId, sig, fn) { this.executedFunctions.add(fn ? `${fn}:${callId}:${sig}` : `${callId}:${sig}`); },
  unmarkFunctionExecuted(callId, sig, fn) { this.executedFunctions.delete(fn ? `${fn}:${callId}:${sig}` : `${callId}:${sig}`); },
  isBlockExecuted(blockId) { return this.executed.has(blockId); },
  markBlockExecuted(blockId) { this.executed.add(blockId); },
  unmarkBlockExecuted(blockId) { this.executed.delete(blockId); },
  getAttempts(blockId) { return this.attempts.get(blockId) || 0; },
  incrementAttempts(blockId) { const n = this.getAttempts(blockId) + 1; this.attempts.set(blockId, n); return n; },
  cleanupBlock(blockId) { this.attempts.delete(blockId); },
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

const scheduleAutoExecution = (blockId: string, functionDetails: { functionName: string; callId: string; contentSignature: string }, trace?: Context): void => {
  const batch = automationBatch();
  if (batch.pendingBlocks.has(blockId)) return;
  batch.pendingBlocks.add(blockId);
  batch.trace = trace;
  let attempted = false;
  const { functionName, callId, contentSignature } = functionDetails;
  const due = Date.now() + 500 + ((window as any).__mcpAutomationState?.autoExecuteDelay || 0) * 1000;
  const wait = (ms: number) => new Promise<void>(resolve => window.setTimeout(resolve, ms));
  batch.pending++;
  batch.executions = batch.executions
    .then(async () => {
      if (!batch.current || batch.interrupted || batch.failed) return;
      await waitForExecutionHistory();
      if (due > Date.now()) await wait(due - Date.now());
      const deadline = Date.now() + 30000;
      while (batch.current && Date.now() < deadline) {
        if (batch.interrupted || batch.failed) return;
        if (!autoRun(functionName, getAutomationState().autoExecute, (window as any).__mcpAutomationState?.autoDiscovery)) {
          batch.failed = true;
          return;
        }
        if (getPreviousExecution(functionName, callId, contentSignature)) return;
        if (executionTracker.isFunctionExecuted(callId, contentSignature, functionName) || executionTracker.isBlockExecuted(blockId)) return;

        const matches = Array.from(document.querySelectorAll<HTMLElement>('.function-block[data-call-signature]')).filter(card => {
          const panel = card.querySelector<HTMLElement>('.function-results-panel[data-call-id]');
          return (
            card.dataset.callSignature === contentSignature &&
            panel?.dataset.functionName === functionName &&
            (card.dataset.blockId === blockId || panel?.dataset.callId === String(callId)) &&
            !isInUserMessage(card._mcpSource || card)
          );
        });
        const card = matches.find(el => el.dataset.blockId === blockId) ?? (matches.length === 1 ? matches[0] : undefined);
        const button = card?.querySelector<HTMLButtonElement>('.execute-button');
        const execute = button && executeActions.get(button);
        if (card?.matches('.exec-running, .exec-success, .exec-error')) return;
        if (button && !button.disabled && execute && window.mcpClient?.isReady?.() && (!batch.validTurn || !hostBusy())) {
          executionTracker.markFunctionExecuted(callId, contentSignature, functionName);
          executionTracker.markBlockExecuted(blockId);
          telemetry('auto_execute');
          try {
            attempted = true;
            await execute();
          } catch (execErr) {
            executionTracker.unmarkFunctionExecuted(callId, contentSignature, functionName);
            executionTracker.unmarkBlockExecuted(blockId);
            throw execErr;
          }
          return;
        }
        await wait(250);
      }
      if (batch.current) {
        if (!window.mcpClient?.isReady?.()) record(trace, 'offline');
        throw Error('Tool card or MCP connection unavailable');
      }
    })
    .catch(error => {
      batch.failed = true;
      logger.error('Auto-execution stopped. Run the card manually.', error);
    })
    .finally(() => {
      if (!attempted) record(trace, !batch.current ? 'navigation' : batch.interrupted ? 'cancelled' : 'skipped');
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
        : Object.fromEntries(extractParameters(rawContent).map(p => [p.name, (typeof p.value === 'string' ? p.value : JSON.stringify(p.value)).trim()]));

  const blockDiv = existingDiv || mk('div', 'function-block');
  if (isNewRender) {
    blockDiv.setAttribute('data-block-id', cardId);
    applyThemeClass(blockDiv);
    renderedFunctionBlocks.set(cardId, blockDiv);
    if (!isComplete && !isPreExistingIncomplete) blockDiv.classList.add('function-loading');
    if (languageTag) blockDiv.appendChild(mk('div', 'language-tag', languageTag));
  } else if (prevComplete === false && isComplete) {
    blockDiv.classList.remove('function-loading');
    blockDiv.classList.add('function-complete');
    blockDiv.querySelector('.spinner')?.remove();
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
    expandBtn.onclick = toggle;
    header.onclick = toggle;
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
    Object.assign(expandableContent.style, { display: 'none', maxHeight: '0px', opacity: '0', paddingTop: '0', paddingBottom: '0' });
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
        ? !rawContent.includes('</parameter>') || rawContent.indexOf('</parameter>', rawContent.indexOf(`<parameter name="${paramName}"`)) === -1
        : !isComplete;
    batchStreamingUpdate(`${cardId}-${paramName}`, () => {
      createOrUpdateParamElement(paramsContainer!, paramName, extractedValue, cardId, isNewRender, isParamStreaming);
    });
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
  if (format === 'json' && !isComplete && !isJSONFunctionStreaming(rawContent) && !blockDiv.classList.contains('function-complete')) {
    record(trace, 'invalid');
  }
  const error = format === 'json' && literalError(rawContent);
  let warning = blockDiv.querySelector<HTMLElement>('.literal-error');
  if (error) {
    const finalError = hasFinalLiteralError(rawContent);
    if (finalError) {
      record(trace, 'invalid');
      blockDiv.classList.remove('function-loading');
    }
    if (!warning) {
      warning = mk('div', 'literal-error');
      blockDiv.appendChild(warning);
    }
    warning.textContent = `Not runnable. ${error} ${finalError ? 'Resend the corrected block.' : 'If finished, resend the complete block.'}`;
  } else warning?.remove();

  let buttonContainer = blockDiv.querySelector<HTMLDivElement>('.function-buttons');
  if (!buttonContainer) {
    buttonContainer = mk('div', 'function-buttons');
    buttonContainer.onclick = e => e.stopPropagation();
    const headerRight = header.querySelector('.function-name-right');
    if (headerRight) headerRight.insertBefore(buttonContainer, headerRight.querySelector('.expand-button'));
    else blockDiv.appendChild(buttonContainer);
  }

  if (isComplete) {
    if (!blockDiv.querySelector('.raw-toggle')) addRawXmlToggle(expandableContent, rawContent);
    if (!blockDiv.querySelector('.execute-button')) {
      record(trace, error ? 'invalid' : 'parsed');
      addExecuteButton(buttonContainer, rawContent);
      const autoExecuteEnabled = getAutomationState().autoExecute;
      const autoDiscovery = (window as any).__mcpAutomationState?.autoDiscovery === true;
      if (
        allowAuto && contentSignature &&
        !executionTracker.isFunctionExecuted(callId, contentSignature, functionName) &&
        !isInUserMessage(block) &&
        autoRun(functionName, autoExecuteEnabled, autoDiscovery) &&
        !executionTracker.isBlockExecuted(cardId)
      ) {
        scheduleAutoExecution(cardId, { functionName, callId, contentSignature }, trace);
      } else {
        record(trace, 'skipped');
      }
    }
  }
  return true;
};

export const renderFunctionCall = (block: HTMLPreElement, _isProcessingRef: { current: boolean }, allowAuto = true): boolean => {
  if (block.parentElement?.closest(CONFIG.targetSelectors.join(', '))) return false;

  const functionInfo = containsFunctionCalls(block);
  if (!functionInfo.hasFunctionCalls || block.closest('.function-block')) return false;
  if ((block.textContent?.trim() || '').length < 10) return false;

  const blockId = block.getAttribute('data-block-id') || `block-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
  if ((window as any).resyncingBlocks?.has(blockId)) return false;
  const isPreExistingIncomplete = ((window as any).preExistingIncompleteBlocks || new Set<string>()).has(blockId);

  if (functionInfo.detectedBlockType === 'json' || functionInfo.detectedBlockType === 'antml') {
    const isJson = functionInfo.detectedBlockType === 'json';
    const raw = isJson ? jsonBlockText(block) : getBlockText(block);
    const segments = isJson ? splitJSONFunctionSegments(raw) : splitAntmlInvokeSegments(raw);
    if (segments.length > 1) {
      const allComplete =
        functionInfo.isComplete &&
        segments.every((_, i) =>
          Boolean(document.querySelector(`.function-block[data-block-id="${i === 0 ? blockId : `${blockId}-s${i}`}"]`)?.classList.contains('function-complete')),
        );
      if (allComplete) return false;
      processedElements.add(block);
      block.setAttribute('data-block-id', blockId);
      segments.forEach((seg: any, i) => {
        const cardId = i === 0 ? blockId : `${blockId}-s${i}`;
        if (isJson) renderCard(block, cardId, i, seg, analyzeJSONSegment(seg), isPreExistingIncomplete, 'json', undefined, allowAuto);
        else renderCard(block, cardId, i, seg.segment, seg, isPreExistingIncomplete, 'antml', undefined, allowAuto);
      });
      return true;
    }
  }

  const existing = document.querySelector(`.function-block[data-block-id="${blockId}"]`);
  if (existing?.classList.contains('function-complete') && functionInfo.isComplete) return false;

  processedElements.add(block);
  block.setAttribute('data-block-id', blockId);
  const rawContent = functionInfo.detectedBlockType === 'json' ? jsonBlockText(block) : getBlockText(block);
  const { tag } = extractLanguageTag(rawContent);
  const isJSON = functionInfo.detectedBlockType === 'json';
  const cardInfo = isJSON
    ? { ...extractJSONFunctionInfo(rawContent), isComplete: functionInfo.isComplete }
    : (() => {
        const parsed = parseXmlContent(rawContent);
        return { functionName: parsed.functionName, callId: parsed.callId, description: null, isComplete: functionInfo.isComplete };
      })();

  return renderCard(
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
    paramValueEl.addEventListener('scroll', () => {
      const atBottom = paramValueEl!.scrollHeight - paramValueEl!.scrollTop - paramValueEl!.clientHeight < 20;
      paramValueEl!._userHasScrolled = !atBottom;
    }, { passive: true });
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
      if (!paramValueEl._userHasScrolled) paramValueEl.scrollTop = paramValueEl.scrollHeight;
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
