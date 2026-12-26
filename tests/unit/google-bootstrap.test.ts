// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://www.google.com/search?q=ordinary"}
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const SCRIPT = readFileSync(resolve('chrome-extension/public/google-bootstrap.js'), 'utf8');

function mountComposer() {
  const wrap = document.createElement('div');
  wrap.className = 'esoFne';
  const textarea = document.createElement('textarea');
  textarea.className = 'ITIRGe';
  textarea.placeholder = 'Ask anything';
  const plus = document.createElement('button');
  plus.setAttribute('aria-label', 'Add files, tools, and select a model');
  wrap.append(textarea, plus);
  document.body.append(wrap);
  return wrap;
}

describe('google-bootstrap.js', () => {
  const originalCheckVisibility = (Element.prototype as { checkVisibility?: () => boolean }).checkVisibility;
  let sendMessage: ReturnType<typeof vi.fn>;
  let rafQueue: FrameRequestCallback[];

  beforeEach(() => {
    document.body.replaceChildren();
    delete (window as { __dwGoogleBootstrapped?: boolean }).__dwGoogleBootstrapped;
    delete (window as { __dwContentLoaded?: boolean }).__dwContentLoaded;
    history.replaceState({}, '', '/search?q=ordinary');
    (Element.prototype as { checkVisibility: () => boolean }).checkVisibility = () => true;
    rafQueue = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal('cancelAnimationFrame', () => {});
    sendMessage = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('chrome', { runtime: { sendMessage } });
  });

  afterEach(() => {
    window.dispatchEvent(new Event('pagehide'));
    if (originalCheckVisibility) {
      (Element.prototype as { checkVisibility: () => boolean }).checkVisibility = originalCheckVisibility;
    } else {
      delete (Element.prototype as { checkVisibility?: () => boolean }).checkVisibility;
    }
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const flushRaf = () => {
    const callbacks = rafQueue.splice(0);
    for (const cb of callbacks) cb(performance.now());
  };

  it('stays inert on ordinary Google search without the AI Mode composer', async () => {
    window.eval(SCRIPT);
    await Promise.resolve();
    expect(sendMessage).not.toHaveBeenCalled();

    document.body.append(document.createElement('div'));
    await Promise.resolve();
    flushRaf();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('requests mcp:load-google-ai-mode once when the AI Mode composer mounts', async () => {
    window.eval(SCRIPT);
    expect(sendMessage).not.toHaveBeenCalled();

    mountComposer();
    await Promise.resolve();
    flushRaf();
    await Promise.resolve();
    await Promise.resolve();
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith({ type: 'mcp:load-google-ai-mode' });

    // Further DOM mutations after successful load never re-trigger.
    document.body.append(document.createElement('span'));
    await Promise.resolve();
    flushRaf();
    await Promise.resolve();
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('retries cleanly after a transient failure while the composer stays present', async () => {
    vi.useFakeTimers();
    sendMessage.mockRejectedValueOnce(new Error('SW asleep')).mockResolvedValueOnce({ ok: true });
    mountComposer();
    window.eval(SCRIPT);

    await Promise.resolve();
    await Promise.resolve();
    expect(sendMessage).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(250);
    await Promise.resolve();
    await Promise.resolve();
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });

  it('no-ops if window.__dwContentLoaded is already true', async () => {
    (window as { __dwContentLoaded?: boolean }).__dwContentLoaded = true;
    mountComposer();
    window.eval(SCRIPT);
    await Promise.resolve();
    expect(sendMessage).not.toHaveBeenCalled();
  });
});
