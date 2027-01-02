// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanupLiveSourcePreview,
  isLivePreviewOpen,
  syncLiveSourcePreview,
} from '../../pages/content/src/render_prescript/src/renderer/liveSourcePreview';

function makeCard() {
  const card = document.createElement('div');
  card.className = 'function-block expanded auto-expanded';
  const expandable = document.createElement('div');
  expandable.className = 'expandable-content';
  const params = document.createElement('div');
  params.className = 'function-params';
  params.textContent = 'command: echo hi';
  expandable.appendChild(params);
  card.appendChild(expandable);
  document.body.appendChild(card);
  return { card, expandable, params };
}

beforeEach(() => {
  document.body.innerHTML = '';
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('liveSourcePreview default single-panel behavior', () => {
  it('keeps raw panel hidden by default while streaming', () => {
    const { card, expandable } = makeCard();
    const raw = '// @dw:run T1 #1\nreturn await mcp.sh({ command: "echo hi" });';

    syncLiveSourcePreview(expandable, raw, { isStreaming: true, isComplete: false });

    const panel = card.querySelector('.dw-source-panel') as HTMLDivElement;
    const toggle = card.querySelector('.raw-toggle') as HTMLButtonElement;

    expect(panel.style.display).toBe('none');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent?.trim()).toBe('View raw');
    expect(card.classList.contains('raw-open')).toBe(false);
    expect(isLivePreviewOpen(card)).toBe(false);

    // Subsequent streaming chunks must continue to keep raw hidden.
    syncLiveSourcePreview(expandable, `${raw}\n// more`, { isStreaming: true, isComplete: false });
    expect(panel.style.display).toBe('none');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent?.trim()).toBe('View raw');
    expect(card.classList.contains('raw-open')).toBe(false);
    expect(isLivePreviewOpen(card)).toBe(false);

    cleanupLiveSourcePreview(card);
  });

  it('toggles single-panel state between above panel and raw panel on click', () => {
    const { card, expandable } = makeCard();
    const raw = '// @dw:run T2 #1\nreturn await mcp.sh({ command: "echo toggle" });';

    syncLiveSourcePreview(expandable, raw, { isStreaming: true, isComplete: false });

    const panel = card.querySelector('.dw-source-panel') as HTMLDivElement;
    const toggle = card.querySelector('.raw-toggle') as HTMLButtonElement;

    expect(toggle.tagName).toBe('BUTTON');
    expect(toggle.type).toBe('button');

    toggle.click();
    expect(panel.style.display).toBe('flex');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.textContent?.trim()).toBe('Hide raw');
    expect(card.classList.contains('raw-open')).toBe(true);
    expect(isLivePreviewOpen(card)).toBe(true);

    toggle.click();
    expect(panel.style.display).toBe('none');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent?.trim()).toBe('View raw');
    expect(card.classList.contains('raw-open')).toBe(false);
    expect(isLivePreviewOpen(card)).toBe(false);

    cleanupLiveSourcePreview(card);
  });

  it('scrolls viewport to bottom when opening raw mid-stream while following, not on already-complete cards', () => {
    const { card, expandable } = makeCard();
    const lines = Array.from({ length: 120 }, (_, i) => `line-${i}`).join('\n');

    syncLiveSourcePreview(expandable, lines, { isStreaming: true, isComplete: false });
    const viewport = card.querySelector('.dw-preview-viewport') as HTMLDivElement;
    Object.defineProperty(viewport, 'scrollHeight', { configurable: true, value: 1800 });
    Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 300 });
    viewport.scrollTop = 0;

    const toggle = card.querySelector('.raw-toggle') as HTMLButtonElement;
    toggle.click();
    expect(viewport.scrollTop).toBe(1800);
    cleanupLiveSourcePreview(card);

    // Completed card that never streamed should stay at top when raw is opened.
    const done = makeCard();
    syncLiveSourcePreview(done.expandable, lines, { isStreaming: false, isComplete: true });
    const doneViewport = done.card.querySelector('.dw-preview-viewport') as HTMLDivElement;
    Object.defineProperty(doneViewport, 'scrollHeight', { configurable: true, value: 1800 });
    Object.defineProperty(doneViewport, 'clientHeight', { configurable: true, value: 300 });
    doneViewport.scrollTop = 0;

    const doneToggle = done.card.querySelector('.raw-toggle') as HTMLButtonElement;
    doneToggle.click();
    expect(doneViewport.scrollTop).toBe(0);
    cleanupLiveSourcePreview(done.card);
  });
});
