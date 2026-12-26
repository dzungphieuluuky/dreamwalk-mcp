(() => {
  if (window.__dwGoogleBootstrapped || window.__dwContentLoaded) return;
  window.__dwGoogleBootstrapped = true;

  const plusSelector =
    'button[aria-label="Add files, tools, and select a model"], .o8Wipc button.uMMzHc[aria-haspopup="menu"]';
  const inputSelectors = [
    '.esoFne textarea.ITIRGe',
    '.esoFne textarea[placeholder="Ask anything"], .esoFne textarea[aria-label*="Ask"], .esoFne textarea',
  ];

  const isVisible = node =>
    typeof node?.checkVisibility === 'function'
      ? node.checkVisibility({ opacityProperty: true, visibilityProperty: true })
      : Boolean(node && node.getClientRects?.().length);

  function hasGoogleAIModeComposer() {
    if (
      location.origin !== 'https://www.google.com' ||
      (location.pathname !== '/search' && location.pathname !== '/webhp')
    ) {
      return false;
    }
    for (const selector of inputSelectors) {
      const inputs = Array.from(document.querySelectorAll(selector)).filter(
        el => isVisible(el) && el.closest('.esoFne')?.querySelector(plusSelector),
      );
      if (inputs.length === 1) return true;
    }
    return false;
  }

  let done = false;
  let inFlight = false;
  let attempts = 0;
  let rafId = null;
  let retryTimer = null;
  let observer = null;
  const navTarget = window.navigation;

  function teardown() {
    done = true;
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    observer?.disconnect();
    observer = null;
    navTarget?.removeEventListener?.('currententrychange', schedule);
    window.removeEventListener('popstate', schedule);
    window.removeEventListener('pageshow', schedule);
    window.removeEventListener('pagehide', teardown);
    document.removeEventListener('visibilitychange', onVisibility);
  }

  function requestLoad() {
    if (done || inFlight || window.__dwContentLoaded) {
      if (window.__dwContentLoaded) teardown();
      return;
    }
    inFlight = true;
    attempts += 1;
    Promise.resolve()
      .then(() => chrome.runtime.sendMessage({ type: 'mcp:load-google-ai-mode' }))
      .then(res => {
        if (res?.ok) {
          teardown();
          return;
        }
        inFlight = false;
        if (attempts < 3 && hasGoogleAIModeComposer()) {
          retryTimer = setTimeout(() => {
            retryTimer = null;
            check();
          }, 250);
        }
      })
      .catch(() => {
        inFlight = false;
        if (attempts < 3 && hasGoogleAIModeComposer()) {
          retryTimer = setTimeout(() => {
            retryTimer = null;
            check();
          }, 250);
        }
      });
  }

  function check() {
    if (done) return;
    if (window.__dwContentLoaded) {
      teardown();
      return;
    }
    if (hasGoogleAIModeComposer()) requestLoad();
  }

  function schedule() {
    if (done || rafId !== null) return;
    rafId = requestAnimationFrame(() => {
      rafId = null;
      check();
    });
  }

  function onVisibility() {
    if (!document.hidden) schedule();
  }

  if (typeof MutationObserver === 'function' && document.documentElement) {
    observer = new MutationObserver(schedule);
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }
  navTarget?.addEventListener?.('currententrychange', schedule);
  window.addEventListener('popstate', schedule);
  window.addEventListener('pageshow', schedule);
  window.addEventListener('pagehide', teardown);
  document.addEventListener('visibilitychange', onVisibility);
  check();
})();
