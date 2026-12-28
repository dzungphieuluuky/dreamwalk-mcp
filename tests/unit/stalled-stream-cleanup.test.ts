// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as stalledHandler from '../../pages/content/src/render_prescript/src/observer/stalledStreamHandler';
import {
  abruptlyEndedStreams,
  clearAllStreamTimers,
  completedStreams,
  monitorNode,
  streamingLastUpdated,
  streamingObservers,
  streamingTimers,
} from '../../pages/content/src/render_prescript/src/observer/streamObserver';
import { renderFunctionCall } from '../../pages/content/src/render_prescript/src/renderer/functionBlock';
import { destroyAllCardHosts, getCardHost } from '../../packages/ui-cards/src/card-host';

const INCOMPLETE_JSONL = [
  '{"type":"function_call_start","name":"sample.echo","call_id":1}',
  '{"type":"parameter","key":"message","value":"hello"}',
].join('\n');

const END_LINE = '{"type":"function_call_end","call_id":1}';

function makeAssistantPre(text: string): HTMLPreElement {
  const assistant = document.createElement('div');
  assistant.setAttribute('data-message-author-role', 'assistant');
  const pre = document.createElement('pre');
  pre.textContent = text;
  assistant.appendChild(pre);
  document.body.appendChild(assistant);
  return pre;
}

describe('stalled stream indicator guards and cleanup', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    destroyAllCardHosts();
    stalledHandler.stalledStreams.clear();
    stalledHandler.stalledStreamRetryCount.clear();
    stalledHandler.preExistingIncompleteBlocks.clear();
    abruptlyEndedStreams.clear();
    completedStreams.clear();
    streamingLastUpdated.clear();
    clearAllStreamTimers();
    streamingObservers.forEach(observer => observer.disconnect());
    streamingObservers.clear();
    window._stalledStreams = new Set<string>();
  });

  afterEach(() => {
    vi.useRealTimers();
    clearAllStreamTimers();
    streamingObservers.forEach(observer => observer.disconnect());
    streamingObservers.clear();
    document.body.innerHTML = '';
    destroyAllCardHosts();
  });

  it.each([
    ['.function-complete class', (card: HTMLElement) => card.classList.add('function-complete')],
    [
      '.execute-button child',
      (card: HTMLElement) => {
        const btn = document.createElement('button');
        btn.className = 'execute-button';
        card.appendChild(btn);
      },
    ],
    ['.exec-running class', (card: HTMLElement) => card.classList.add('exec-running')],
    ['.exec-success class', (card: HTMLElement) => card.classList.add('exec-success')],
    ['.exec-error class', (card: HTMLElement) => card.classList.add('exec-error')],
  ])('Case 1: createStalledIndicator skips cards that already have %s', (_label, prepare) => {
    const card = document.createElement('div');
    card.className = 'function-block';
    card.setAttribute('data-block-id', 'block-guard-test');
    prepare(card);
    document.body.appendChild(card);

    stalledHandler.createStalledIndicator('block-guard-test', card, true);

    expect(card.querySelectorAll('.stalled-indicator').length).toBe(0);
    expect(card.classList.contains('function-stalled')).toBe(false);
    expect(stalledHandler.stalledStreams.has('block-guard-test')).toBe(false);
  });

  it('Case 2: clearStalledIndicator removes DOM banner, class, and all stalled tracking sets', () => {
    const blockId = 'block-clear-test';
    const card = document.createElement('div');
    card.className = 'function-block function-stalled';
    card.setAttribute('data-block-id', blockId);

    const indicator = document.createElement('div');
    indicator.className = 'stalled-indicator abruptly-ended-indicator';
    indicator.setAttribute('data-stalled-for', blockId);
    indicator.textContent = 'Stream ended abruptly. Function call may be incomplete.';
    card.appendChild(indicator);
    document.body.appendChild(card);

    stalledHandler.stalledStreams.add(blockId);
    stalledHandler.stalledStreamRetryCount.set(blockId, 2);
    stalledHandler.preExistingIncompleteBlocks.add(blockId);
    window._stalledStreams?.add(blockId);

    const clearStalledIndicator = (
      stalledHandler as unknown as {
        clearStalledIndicator?: (id: string, block?: HTMLElement | null) => void;
      }
    ).clearStalledIndicator;

    expect(typeof clearStalledIndicator).toBe('function');
    clearStalledIndicator!(blockId, card);

    expect(card.querySelectorAll('.stalled-indicator').length).toBe(0);
    expect(card.classList.contains('function-stalled')).toBe(false);
    expect(stalledHandler.stalledStreams.has(blockId)).toBe(false);
    expect(stalledHandler.stalledStreamRetryCount.has(blockId)).toBe(false);
    expect(stalledHandler.preExistingIncompleteBlocks.has(blockId)).toBe(false);
    expect(window._stalledStreams?.has(blockId)).toBe(false);
  });

  it('Case 3: completing an incomplete JSONL block clears an existing abrupt stalled indicator', () => {
    const pre = makeAssistantPre(INCOMPLETE_JSONL);

    expect(renderFunctionCall(pre, { current: false })).toBe(true);
    const blockId = pre.getAttribute('data-block-id');
    expect(blockId).toBeTruthy();

    const card = (getCardHost(blockId!)?.card ??
      document.querySelector(`.function-block[data-block-id="${blockId}"]`)) as HTMLElement | null;
    expect(card).toBeTruthy();

    stalledHandler.createStalledIndicator(blockId!, card!, true);
    expect(card!.querySelectorAll('.stalled-indicator').length).toBe(1);
    expect(card!.classList.contains('function-stalled')).toBe(true);

    pre.textContent = `${INCOMPLETE_JSONL}\n${END_LINE}`;
    renderFunctionCall(pre, { current: false });

    expect(card!.querySelectorAll('.stalled-indicator').length).toBe(0);
    expect(card!.classList.contains('function-stalled')).toBe(false);
    expect(card!.classList.contains('function-complete')).toBe(true);
    expect(card!.querySelector('.execute-button')).toBeTruthy();
  });

  it('Case 4: monitorNode pauses abrupt-end detection while host is busy and uses an 8s idle threshold', () => {
    vi.useFakeTimers();

    const dispatched: CustomEvent[] = [];
    const onAbrupt = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      dispatched.push(event as CustomEvent);
      if (detail?.blockId && detail?.element) {
        stalledHandler.createStalledIndicator(detail.blockId, detail.element, true);
      }
    };
    document.addEventListener('stream-abruptly-ended', onAbrupt);

    try {
      const pre = makeAssistantPre(INCOMPLETE_JSONL);
      expect(renderFunctionCall(pre, { current: false })).toBe(true);
      const blockId = pre.getAttribute('data-block-id')!;
      const card = (getCardHost(blockId)?.card ??
        document.querySelector(`.function-block[data-block-id="${blockId}"]`)) as HTMLElement;
      expect(card).toBeTruthy();

      const stopBtn = document.createElement('button');
      stopBtn.setAttribute('data-testid', 'stop-button');
      stopBtn.textContent = 'Stop generating';
      stopBtn.getClientRects = () =>
        [{ width: 24, height: 24, x: 0, y: 0, top: 0, left: 0, right: 24, bottom: 24 }] as unknown as DOMRectList;
      document.body.appendChild(stopBtn);

      monitorNode(pre, blockId);

      // While host stop button is visible, 10s of unchanged incomplete output must NOT trigger abrupt end
      vi.advanceTimersByTime(10_000);
      expect(dispatched).toHaveLength(0);
      expect(card.querySelectorAll('.stalled-indicator').length).toBe(0);
      expect(abruptlyEndedStreams.has(blockId)).toBe(false);

      // Remove stop button: host is no longer busy
      stopBtn.remove();

      // At 3.5s idle, must NOT fire yet (threshold raised from 3s to 8s)
      vi.advanceTimersByTime(3_500);
      expect(dispatched).toHaveLength(0);
      expect(card.querySelectorAll('.stalled-indicator').length).toBe(0);

      // Past 8.5s idle, abrupt-end event DOES fire
      vi.advanceTimersByTime(5_000);
      expect(dispatched).toHaveLength(1);
      expect(abruptlyEndedStreams.has(blockId)).toBe(true);
      expect(card.querySelectorAll('.stalled-indicator').length).toBe(1);
      expect(streamingTimers.has(blockId)).toBe(false);
      expect(streamingObservers.has(blockId)).toBe(true);

      // When closing JSONL line arrives and re-renders, banner and abruptlyEndedStreams clear
      pre.textContent = `${INCOMPLETE_JSONL}\n${END_LINE}`;
      renderFunctionCall(pre, { current: false });

      expect(card.querySelectorAll('.stalled-indicator').length).toBe(0);
      expect(card.classList.contains('function-stalled')).toBe(false);
      expect(abruptlyEndedStreams.has(blockId)).toBe(false);
      expect(completedStreams.has(blockId)).toBe(true);
      expect(streamingObservers.has(blockId)).toBe(false);
    } finally {
      document.removeEventListener('stream-abruptly-ended', onAbrupt);
    }
  });
});
