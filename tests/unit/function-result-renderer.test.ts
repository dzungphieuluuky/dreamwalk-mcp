// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@extension/shared/lib/logger', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

import { renderFunctionResult } from '../../pages/content/src/render_prescript/src/renderer/functionResult';
import { destroyAllCardHosts, getCardHost } from '../../packages/ui-cards/src/card-host';

function renderBlock(raw: string): HTMLDivElement {
  const block = document.createElement('div');
  block.textContent = raw;
  document.body.appendChild(block);

  const isProcessingRef = { current: true };
  const rendered = renderFunctionResult(block, isProcessingRef);
  expect(rendered).toBe(true);
  expect(isProcessingRef.current).toBe(false);
  const blockId = block.getAttribute('data-block-id');
  return (blockId ? getCardHost(blockId)?.card : undefined) ?? block;
}

function wrapResult(payload: string, callId = 'call-1'): string {
  return `<function_result call_id="${callId}">${payload}</function_result>`;
}

beforeEach(() => {
  document.body.innerHTML = '';
  destroyAllCardHosts();
});

describe('renderFunctionResult image URL validation', () => {
  it.each([
    'https://attacker.example/track?x=1',
    'http://127.0.0.1:8080/admin',
    'data:image/svg+xml;base64,PHN2Zz4=',
    'javascript:alert(1)',
    '//evil.example/a.png',
    'file:///etc/passwd',
    'data:image/png;base64,abc<img src=x onerror=alert(1)>',
    'data:image/png,not-base64',
  ])('blocks untrusted image URL %s and renders inert fallback text', url => {
    const payload = JSON.stringify({
      content: [{ type: 'image', url, alt: 'Untrusted' }],
    });

    const block = renderBlock(wrapResult(payload));

    expect(block.querySelectorAll('img')).toHaveLength(0);
    const fallback = block.querySelector('.function-result-blocked-image');
    expect(fallback).not.toBeNull();
    expect(fallback?.textContent).toBe(`[Blocked external image: ${url}]`);
    expect(fallback?.children).toHaveLength(0);
  });

  it('blocks non-string truthy image URLs without creating an img element', () => {
    const payload = JSON.stringify({
      content: [{ type: 'image', url: { href: 'https://attacker.example/a.png' } }],
    });

    const block = renderBlock(wrapResult(payload));

    expect(block.querySelectorAll('img')).toHaveLength(0);
    const fallback = block.querySelector('.function-result-blocked-image');
    expect(fallback).not.toBeNull();
    expect(fallback?.textContent).toBe('[Blocked external image: [object Object]]');
  });

  it('renders an img element for a valid inline base64 PNG data URL', () => {
    const url = 'data:image/png;base64,iVBORw0KGgo=';
    const payload = JSON.stringify({
      content: [{ type: 'image', url, alt: 'Screenshot' }],
    });

    const block = renderBlock(wrapResult(payload));

    const imgs = block.querySelectorAll('img');
    expect(imgs).toHaveLength(1);
    expect(imgs[0].getAttribute('src')).toBe(url);
    expect(imgs[0].getAttribute('alt')).toBe('Screenshot');
    expect(block.querySelector('.function-result-blocked-image')).toBeNull();
  });

  it.each([
    '  data:image/png;base64,iVBORw0KGgo=  ',
    'data:image/jpeg;base64,/9j/4AAQ',
    'data:image/jpg;base64,/9j/4AAQ',
    'data:image/webp;base64,UklGRh4=',
    'DATA:IMAGE/GIF;BASE64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
  ])('allows safe raster data URL %s and trims src', url => {
    const payload = JSON.stringify({
      content: [{ type: 'image', url }],
    });

    const block = renderBlock(wrapResult(payload));

    const imgs = block.querySelectorAll('img');
    expect(imgs).toHaveLength(1);
    expect(imgs[0].getAttribute('src')).toBe(url.trim());
    expect(block.querySelector('.function-result-blocked-image')).toBeNull();
  });
});

describe('renderFunctionResult wrapper unwrapping', () => {
  it('preserves JSON payload content after a literal </function_result>', () => {
    const text = 'before </function_result> after';
    const payload = JSON.stringify({
      content: [{ type: 'text', text }],
    });

    const block = renderBlock(wrapResult(payload));

    const textEl = block.querySelector('.function-result-text');
    expect(textEl).not.toBeNull();
    expect(textEl?.textContent).toBe(text);
  });

  it('preserves raw text payload content after a literal </function_result>', () => {
    const payload = 'line1 </function_result> line2';

    const block = renderBlock(wrapResult(payload));

    const contentArea = block.querySelector('.function-result-content');
    expect(contentArea).not.toBeNull();
    expect(contentArea?.textContent).toBe(payload);
  });
});
