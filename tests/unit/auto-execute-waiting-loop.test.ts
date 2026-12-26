// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { waitForCondition } from '../../packages/core-automation/src/automation-machine';
import {
  clearCardCountdown,
  showCardCountdown,
} from '../../pages/content/src/render_prescript/src/renderer/cardTransparency';

function makeCard(): HTMLDivElement {
  const card = document.createElement('div');
  card.className = 'function-block';
  const header = document.createElement('div');
  header.className = 'function-name';
  card.appendChild(header);
  document.body.appendChild(card);
  return card;
}

beforeEach(() => {
  document.body.innerHTML = '';
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('showCardCountdown waiting phase idempotency', () => {
  it('reuses the exact same waiting bar and cancel button DOM nodes on repeated calls', async () => {
    const card = makeCard();
    const firstCancel = vi.fn();
    const latestCancel = vi.fn();

    const cleanup1 = showCardCountdown(card, {
      phase: 'waiting',
      label: 'Waiting for reply…',
      onCancel: firstCancel,
    });

    const bar1 = card.querySelector<HTMLElement>(':scope > .dw-countdown-bar[data-phase="waiting"]');
    const cancelBtn1 = bar1?.querySelector<HTMLButtonElement>('.dw-cancel-button') ?? null;
    expect(bar1).not.toBeNull();
    expect(cancelBtn1).not.toBeNull();

    const mutations: MutationRecord[] = [];
    const observer = new MutationObserver(records => mutations.push(...records));
    observer.observe(card, { childList: true, subtree: true, attributes: true, characterData: true });

    const cleanup2 = showCardCountdown(card, {
      phase: 'waiting',
      label: 'Waiting for reply…',
      onCancel: latestCancel,
    });
    const cleanup3 = showCardCountdown(card, {
      phase: 'waiting',
      onCancel: latestCancel,
    });

    await Promise.resolve();
    observer.disconnect();

    expect(cleanup2).toBe(cleanup1);
    expect(cleanup3).toBe(cleanup1);
    expect(mutations).toHaveLength(0);
    expect(card.querySelectorAll(':scope > .dw-countdown-bar')).toHaveLength(1);
    expect(card.querySelector(':scope > .dw-countdown-bar')).toBe(bar1);
    expect(card.querySelector('.dw-cancel-button')).toBe(cancelBtn1);

    cancelBtn1!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(latestCancel).toHaveBeenCalledTimes(1);
    expect(firstCancel).not.toHaveBeenCalled();
    expect(card.querySelector('.dw-countdown-bar')).toBeNull();
  });

  it('replaces the waiting bar when the label changes or when transitioning to another phase', () => {
    const card = makeCard();

    showCardCountdown(card, {
      phase: 'waiting',
      label: 'Waiting for reply…',
      onCancel: vi.fn(),
    });
    const waitingBar = card.querySelector(':scope > .dw-countdown-bar');

    showCardCountdown(card, {
      phase: 'waiting',
      label: 'Still waiting…',
      onCancel: vi.fn(),
    });
    const updatedWaitingBar = card.querySelector(':scope > .dw-countdown-bar');
    expect(updatedWaitingBar).not.toBe(waitingBar);
    expect(updatedWaitingBar?.querySelector('.dw-countdown-label')?.textContent).toBe('Still waiting…');

    showCardCountdown(card, {
      phase: 'execute',
      endsAt: Date.now() + 2000,
      totalMs: 2000,
      onCancel: vi.fn(),
    });
    const executeBar = card.querySelector<HTMLElement>(':scope > .dw-countdown-bar');
    expect(executeBar).not.toBe(updatedWaitingBar);
    expect(executeBar?.dataset.phase).toBe('execute');

    clearCardCountdown(card);
    expect(card.querySelector('.dw-countdown-bar')).toBeNull();
  });

  it('does not trigger a MutationObserver spin-loop in waitForCondition and remains cancellable', async () => {
    const card = makeCard();
    let checkCalls = 0;
    let cancelled = false;

    const onCancel = vi.fn(() => {
      cancelled = true;
    });

    const waitPromise = waitForCondition({
      check: () => {
        checkCalls++;
        if (cancelled) return true;
        showCardCountdown(card, {
          phase: 'waiting',
          label: 'Waiting for reply…',
          onCancel,
        });
        return false;
      },
      timeoutMs: 5_000,
      pollMs: 50,
      observeTarget: document.body,
    });

    // Let any microtask spin-loop manifest if present
    await new Promise(resolve => setTimeout(resolve, 120));

    // With pollMs=50 and initial synchronous check, ~3-4 calls are expected; a spin-loop hits hundreds/thousands
    expect(checkCalls).toBeGreaterThanOrEqual(1);
    expect(checkCalls).toBeLessThan(10);

    const cancelBtn = card.querySelector<HTMLButtonElement>(':scope > .dw-countdown-bar .dw-cancel-button');
    expect(cancelBtn).not.toBeNull();
    cancelBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));

    const outcome = await waitPromise;
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(outcome).toBe('met');
    expect(card.querySelector('.dw-countdown-bar')).toBeNull();
  });
});
