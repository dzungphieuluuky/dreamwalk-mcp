import { cardStyle, getAllCardHosts, getCardHost } from '../../../../../../packages/ui-cards/src/card-host';
import { CONFIG, getUserTurnSelector } from '../core/config';
import { checkStreamingUpdates, abruptlyEndedStreams } from './streamObserver';
import { renderedFunctionBlocks, renderFunctionCall } from '../renderer/index';
import { hostBusy, isAutomationArmed, isInLatestTurn } from '../../../services/automation-batch';
import { announceUnrunnableBlock } from '../../../services/parse-error-announcer';
import { useAppState } from '../../../stores/appState';
import { createLogger } from '@extension/shared/lib/logger';

const logger = createLogger('StalledStreamHandler');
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
const isInUserMessage = (el: Element): boolean => Boolean(el.closest(USER_MESSAGE_SELECTOR));

declare global {
  interface Window {
    _isProcessing?: boolean;
    _stalledStreams?: Set<string>;
    _stalledStreamRetryCount?: Map<string, number>;
    _updateQueue?: Map<string, HTMLElement>;
    _processUpdateQueue?: () => void;
    preExistingIncompleteBlocks?: Set<string>;
    customRenderEvent?: boolean;
  }
}

export const stalledStreams = new Set<string>();
export const stalledStreamRetryCount = new Map<string, number>();
export const preExistingIncompleteBlocks = new Set<string>();

const createStalledSvgIcon = (isPreExisting: boolean): SVGSVGElement => {
  const ns = ['http:', '', 'www.w3.org', '2000', 'svg'].join('/');
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');

  const path = (d: string, extra: Record<string, string> = {}) => {
    const el = document.createElementNS(ns, 'path');
    el.setAttribute('d', d);
    el.setAttribute('stroke', 'currentColor');
    el.setAttribute('stroke-width', '1.5');
    el.setAttribute('fill', 'none');
    for (const [k, v] of Object.entries(extra)) el.setAttribute(k, v);
    svg.appendChild(el);
  };

  if (isPreExisting) {
    path('M8 15A7 7 0 108 1a7 7 0 000 14z', { 'stroke-opacity': '0.8' });
    path('M8 4v4.5l3 1.5', {
      'stroke-opacity': '0.8',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    });
  } else {
    path('M7.5 1.5l-5.6 8.8c-.5.8.1 1.7 1 1.7h11.2c.9 0 1.5-.9 1-1.7l-5.6-8.8c-.5-.7-1.5-.7-2 0z');
    path('M8 6v2.5', { 'stroke-linecap': 'round' });
    const circle = document.createElementNS(ns, 'circle');
    circle.setAttribute('cx', '8');
    circle.setAttribute('cy', '11');
    circle.setAttribute('r', '0.75');
    circle.setAttribute('fill', 'currentColor');
    svg.appendChild(circle);
  }
  return svg as SVGSVGElement;
};

export const detectPreExistingIncompleteBlocks = (): void => {
  if (!document.body) return;

  const shadowLoading = getAllCardHosts()
    .map(h => h.card)
    .filter(c => c.classList.contains('function-loading'));
  const functionBlocks = document.querySelectorAll('.function-block.function-loading');
  const potentialFunctionCalls = Array.from(document.querySelectorAll('pre, code')).filter(el => {
    const content = el.textContent || '';
    return content.includes('@dw:run') && !content.includes('@dw:end');
  });
  const elementsToProcess = new Set([...shadowLoading, ...Array.from(functionBlocks), ...potentialFunctionCalls]);

  for (const block of elementsToProcess) {
    const blockId =
      block.getAttribute('data-block-id') || `pre-existing-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;

    if (!block.getAttribute('data-block-id')) {
      block.setAttribute('data-block-id', blockId);
    }
    preExistingIncompleteBlocks.add(blockId);

    if (!block.querySelector('.stalled-indicator[data-pre-existing="true"]')) {
      const indicator = document.createElement('div');
      indicator.className = 'stalled-indicator';
      indicator.setAttribute('data-stalled-for', blockId);
      indicator.setAttribute('data-pre-existing', 'true');

      const message = document.createElement('div');
      message.className = 'stalled-message';
      message.appendChild(createStalledSvgIcon(true));
      const span = document.createElement('span');
      span.textContent = 'This function call was incomplete when the page loaded.';
      message.appendChild(span);
      indicator.appendChild(message);
      block.appendChild(indicator);
    }

    document.dispatchEvent(new CustomEvent('render-function-call', { detail: { blockId, element: block } }));
  }
};

export const clearStalledIndicator = (blockId: string, card?: HTMLElement | null): void => {
  stalledStreams.delete(blockId);
  stalledStreamRetryCount.delete(blockId);
  preExistingIncompleteBlocks.delete(blockId);
  abruptlyEndedStreams.delete(blockId);
  window._stalledStreams?.delete(blockId);

  const target =
    card ??
    getCardHost(blockId)?.card ??
    renderedFunctionBlocks.get(blockId) ??
    document.querySelector<HTMLElement>(`.function-block[data-block-id="${blockId}"]`);
  if (target) {
    target.classList.remove('function-stalled');
    target.querySelectorAll('.stalled-indicator').forEach(el => el.remove());
  }
  document.querySelectorAll(`.stalled-indicator[data-stalled-for="${blockId}"]`).forEach(el => el.remove());
};

export const createStalledIndicator = (blockId: string, block: HTMLElement, isAbrupt: boolean = false): void => {
  if (
    block.classList.contains('function-complete') ||
    Boolean(block.querySelector('.execute-button')) ||
    block.matches('.exec-running, .exec-success, .exec-error')
  ) {
    return;
  }

  stalledStreams.add(blockId);
  window._stalledStreams?.add(blockId);
  stalledStreamRetryCount.set(blockId, 0);

  block.classList.remove('function-loading');
  block.classList.add('function-stalled');

  block.querySelector(`.stalled-indicator[data-stalled-for="${blockId}"]`)?.remove();

  const indicator = document.createElement('div');
  indicator.className = isAbrupt ? 'stalled-indicator abruptly-ended-indicator' : 'stalled-indicator';
  indicator.setAttribute('data-stalled-for', blockId);

  const message = document.createElement('div');
  message.className = 'stalled-message';
  if (!isAbrupt) {
    message.appendChild(createStalledSvgIcon(false));
  }
  const span = document.createElement('span');
  span.textContent = isAbrupt
    ? 'Stream ended abruptly. Function call may be incomplete.'
    : 'Stream appears to be stalled. Updates may be incomplete.';
  message.appendChild(span);

  const retryButton = document.createElement('button');
  retryButton.className = 'stalled-retry-button';
  retryButton.textContent = 'Check for updates';
  retryButton.onclick = () => {
    const retryCount = (stalledStreamRetryCount.get(blockId) || 0) + 1;
    stalledStreamRetryCount.set(blockId, retryCount);
    retryButton.textContent = retryCount > 1 ? `Check again (${retryCount})` : 'Check again';
    checkStreamingUpdates();
    document.dispatchEvent(new CustomEvent('render-function-call', { detail: { blockId, element: block } }));
  };

  indicator.appendChild(message);
  indicator.appendChild(retryButton);
  block.appendChild(indicator);

  const prefs = useAppState.getState().preferences;
  if (
    (isAbrupt || !hostBusy()) &&
    isAutomationArmed() &&
    isInLatestTurn(block) &&
    !isInUserMessage(block) &&
    prefs?.autoExecute &&
    prefs?.autoInsert
  ) {
    announceUnrunnableBlock({
      cardId: blockId,
      message: span.textContent || 'Stream ended abruptly before tool call completed.',
      reason: 'stalled_stream',
      callId: block.dataset.callId || undefined,
      hostIsBusy: false,
      autoAllowed: true,
    });
  }
};

let stalledEventListenersAttached = false;

const onRenderFunctionCallEvent = (event: Event): void => {
  const detail = (event as CustomEvent).detail;
  if (detail && detail.element) {
    renderFunctionCall(detail.element, { current: false });
  }
};

const onStreamAbruptlyEndedEvent = (event: Event): void => {
  const detail = (event as CustomEvent).detail;
  if (detail && detail.element && detail.blockId) {
    if (CONFIG.debug) {
      logger.debug('Handling abruptly ended stream', detail);
    }
    createStalledIndicator(detail.blockId, detail.element, true);
  }
};

export const startStalledStreamDetection = (): void => {
  if (!CONFIG.enableStalledStreamDetection) return;

  if (typeof document !== 'undefined' && !stalledEventListenersAttached) {
    stalledEventListenersAttached = true;
    document.addEventListener('render-function-call', onRenderFunctionCallEvent);
    document.addEventListener('stream-abruptly-ended', onStreamAbruptlyEndedEvent);
  }

  addStalledStreamStyles();
  detectPreExistingIncompleteBlocks();
};

export const stopStalledStreamDetection = (): void => {
  if (typeof document !== 'undefined' && stalledEventListenersAttached) {
    stalledEventListenersAttached = false;
    document.removeEventListener('render-function-call', onRenderFunctionCallEvent);
    document.removeEventListener('stream-abruptly-ended', onStreamAbruptlyEndedEvent);
  }
};

const addStalledStreamStyles = (): void => {
  if (document.getElementById('stalled-stream-styles')) return;
  cardStyle(
    'stalled',
    `.function-stalled .stalled-indicator{background-color:rgba(255,200,0,0.1);border-left:3px solid #ff9800;padding:10px;margin:10px 0;border-radius:4px;font-family:ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,sans-serif;}
.function-stalled .abruptly-ended-indicator{border-top:1px solid rgba(255,152,0,0.3);border-left:none;margin-top:15px;padding-top:15px;}
.function-stalled .stalled-message{display:flex;align-items:center;color:#e65100;font-size:14px;margin-bottom:8px;}
.function-stalled .stalled-message svg{margin-right:8px;flex-shrink:0;}
.function-stalled .stalled-retry-button{background-color:#ff9800;color:white;border:none;padding:6px 12px;border-radius:4px;cursor:pointer;font-size:12px;transition:background-color 0.2s;}
.function-stalled .stalled-retry-button:hover{background-color:#f57c00;}`,
  );
};
