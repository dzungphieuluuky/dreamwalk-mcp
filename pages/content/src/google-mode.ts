import { cardStyle, startLegacyViews, stopLegacyViews } from '../../../packages/ui-cards/src/legacy-card-view';
import { applicationInit, applicationCleanup } from './core/main-initializer';
import { mcpClient } from './core/mcp-client';
import { pluginRegistry } from './plugins/plugin-registry';
import { googleInput, GoogleAIModeAdapter } from './plugins/adapters/google-ai-mode.adapter';
import { renderFunctionCall, renderedFunctionBlocks, styles } from './render_prescript/src/renderer';
import { startThemeMonitoring, stopThemeMonitoring } from './render_prescript/src/utils/themeDetector';
import { GoogleRequest } from './google-request';
import { jsonBlockText } from './render_prescript/src/parser/jsonFunctionParser';
import {
  getExecutedFunctionsForCurrentUrl,
  isExecutionHistoryHydrated,
  waitForExecutionHistory,
} from './render_prescript/src/mcpexecute/storage';
import {
  canPromoteConversation,
  normalizeConversationKey,
} from '../../../packages/core-automation/src/conversation-scope';
import {
  activeAutomationBatch,
  armAutomationSession,
  automationBatch,
  disarmAutomationSession,
  isAutomationArmed,
  syncAutomationArmingForUrl,
} from './services/automation-batch';
import { automationService } from './services/automation.service';
import { initializeAllServices, cleanupAllServices } from './services';

const excluded = 'aside, .AdmSkc, .sUKAcb, .function-block, [role="complementary"], [data-message-author-role="user"]';

function latestTurn() {
  return Array.from(document.querySelectorAll('[data-container-id="main-col"]'))
    .filter(turn => !turn.closest(excluded) && turn.checkVisibility())
    .pop();
}

function sources(turn?: Element) {
  return Array.from(
    turn?.querySelectorAll<HTMLPreElement>('.aiModeUiCodeBlock__Container pre:has(> code)') ?? [],
  ).filter(
    pre =>
      !pre.closest(excluded) && pre.parentElement?.checkVisibility({ visibilityProperty: true, opacityProperty: true }),
  );
}

const complete = (pre: Element) =>
  pre.closest('.aiModeUiCodeBlock__Container')?.getAttribute('data-complete') === 'true';

function clearCards() {
  automationService.cancelTurn('turn_invalidated');
  for (const card of renderedFunctionBlocks.values()) {
    const source = card._mcpSource;
    if (source) {
      source.style.removeProperty('display');
      source.removeAttribute('data-block-id');
    }
    card.remove();
  }
  renderedFunctionBlocks.clear();
}

type ArmedFollowUp = {
  prompt: string;
  input: HTMLTextAreaElement;
  expiresAt: number;
  confirmed: boolean;
};

type GoogleSession = {
  request: GoogleRequest;
  armedFollowUp?: ArmedFollowUp;
};

function isSameOrPromotedScope(baseKey: string, href: string): boolean {
  const nextKey = normalizeConversationKey(href);
  return nextKey === baseKey || canPromoteConversation(baseKey, nextKey);
}

function isGoogleSearchUrl(href: string): boolean {
  try {
    const parsed = new URL(href);
    return parsed.origin === 'https://www.google.com' && parsed.pathname === '/search';
  } catch {
    return false;
  }
}

function getGoogleQuery(href: string): string {
  try {
    return new URL(href).searchParams.get('q')?.trim() ?? '';
  } catch {
    return '';
  }
}

function promoteExecutionScope(oldUrl: string, newUrl: string): void {
  if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
    void chrome.runtime
      .sendMessage({ type: 'mcp:promote-execution-scope', payload: { oldUrl, newUrl } })
      .catch(() => {});
  }
}

function observeAnswers(
  input: HTMLTextAreaElement,
  url: string,
  history: Set<string | null>,
  adapter: GoogleAIModeAdapter,
  session: GoogleSession,
  renderedSources: WeakSet<HTMLPreElement>,
) {
  let scopeKey = normalizeConversationKey(url);
  const inScope = () => {
    const currentKey = normalizeConversationKey(location.href);
    if (currentKey === scopeKey) return true;
    if (canPromoteConversation(scopeKey, currentKey)) {
      scopeKey = currentKey;
      return true;
    }
    return false;
  };
  let timer: number;
  let current: (() => boolean) | undefined;
  function scan() {
    if (input !== googleInput() || !inScope()) return;
    adapter.mount(input);
    if (current?.()) return;
    clearCards();
    clearTimeout(timer);
    const turn = latestTurn();
    const blocks = sources(turn);
    const texts = blocks.map(pre => pre.textContent);
    const completed = blocks.map(complete);
    const valid = () => {
      if (!inScope() || input !== googleInput() || latestTurn() !== turn) return false;
      const now = sources(turn);
      return (
        now.length === blocks.length &&
        now.every((pre, i) => pre === blocks[i] && pre.textContent === texts[i] && complete(pre) === completed[i])
      );
    };
    current = valid;
    const batch = automationBatch();
    batch.validTurn = valid;
    if (!blocks.length || !completed.every(Boolean)) return;
    timer = window.setTimeout(() => {
      if (!batch.current || !turn) return;
      const request = session.request;
      batch.googleRequest = request;
      const hydrated = !request.restored && isExecutionHistoryHydrated();
      const fresh = hydrated && !request.navigated && texts.every(text => !history.has(text));
      const pre = blocks[0]!;
      const { allow, trailing } = request.inspect(blocks.map(jsonBlockText), fresh);
      for (const source of blocks) {
        renderFunctionCall(source, { current: false }, hydrated && allow && !history.has(source.textContent));
        renderedSources.add(source);
      }
      if (batch.pending) {
        request.reviewed.add(turn);
        request.queued = true;
        void batch.executions.finally(() => {
          if (batch.current) request.queued = false;
        });
      }
      if (
        !trailing ||
        request.reviewed.has(turn) ||
        getExecutedFunctionsForCurrentUrl().some(call => call.callId === trailing.id)
      )
        return;
      const warning = renderedFunctionBlocks.get(pre.dataset.blockId!)?.querySelector('.literal-error');
      if (!warning) return;
      warning.setAttribute('role', 'status');
      warning.textContent = 'Command not run. The block contains extra text or another call. Send one clean call.';
      request.reviewed.add(turn);
      if (!trailing.repeated || batch.interrupted || !isAutomationArmed()) return;
      void request
        .correct(trailing.id, trailing.tool, () => adapter.requestCorrection())
        .catch(error => {
          console.error('Google AI Mode correction stopped', error);
        });
    }, 350);
  }
  const observer = new MutationObserver(scan);
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    characterData: true,
    attributeFilter: ['data-complete'],
  });
  let confirmation: number | undefined;
  const interrupt = (event: Event) => {
    if (!event.isTrusted) return;
    clearTimeout(confirmation);
    session.armedFollowUp = undefined;
    automationBatch().interrupted = true;
    automationService.cancelTurn('user_edit');
  };
  // A reload can hydrate completed turns long after the composer appears.
  const onPrompt = (event: Event) => {
    if (!event.isTrusted) return;
    const enter =
      event instanceof KeyboardEvent &&
      event.target === input &&
      event.key === 'Enter' &&
      !event.shiftKey &&
      !event.isComposing;
    const send =
      event.type === 'click' &&
      event.target instanceof Element &&
      event.target.closest('button')?.isSameNode(adapter.findSendButton(input));
    if (enter || send) {
      if (!input.value.trim()) return;
      automationBatch().interrupted = true;
      automationService.cancelTurn('superseded');
      // Google can clear the composer asynchronously after accepting a prompt.
      clearTimeout(confirmation);
      const wasArmed = isAutomationArmed(location.href);
      const prompt = input.value;
      session.armedFollowUp = wasArmed ? { prompt, input, expiresAt: Date.now() + 5000, confirmed: false } : undefined;
      const deadline = Date.now() + 5000;
      const confirm = () => {
        if (googleInput() !== input || !inScope()) return;
        if (!input.value) {
          session.request = new GoogleRequest();
          if (session.armedFollowUp?.input === input) {
            session.armedFollowUp.confirmed = true;
            session.armedFollowUp.expiresAt = Date.now() + 5000;
          }
        } else if (input.value === prompt && Date.now() < deadline) {
          confirmation = window.setTimeout(confirm, 50);
        }
      };
      confirmation = window.setTimeout(confirm);
    }
  };
  const composer = input.closest('.esoFne')!;
  document.addEventListener('click', onPrompt, true);
  composer.addEventListener('keydown', onPrompt, true);
  input.addEventListener('input', interrupt);
  scan();
  return () => {
    document.removeEventListener('click', onPrompt, true);
    composer.removeEventListener('keydown', onPrompt, true);
    input.removeEventListener('input', interrupt);
    clearTimeout(confirmation);
    observer.disconnect();
    clearTimeout(timer);
    clearCards();
  };
}

export function watchGoogleMode() {
  let input: HTMLTextAreaElement | undefined;
  let url = '';
  let urlKey = '';
  let stop: (() => void) | undefined;
  let pending = Promise.resolve();
  let syncGen = 0;
  let currentHistory = new Set<string | null>();
  const renderedSources = new WeakSet<HTMLPreElement>();
  const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
  const session: GoogleSession = {
    request: new GoogleRequest(navigation?.type === 'reload' || navigation?.type === 'back_forward'),
  };
  function sync(force = false) {
    const next = googleInput();
    if (!force && next === input) {
      if (!input) return;
      const here = location.href;
      const nextKey = normalizeConversationKey(here);
      const sameKey = Boolean(urlKey) && nextKey === urlKey;
      const promoted = Boolean(urlKey) && !sameKey && canPromoteConversation(urlKey, nextKey);
      if (sameKey) {
        url = here;
        return;
      }
      if (promoted) {
        const prevUrl = url;
        url = here;
        urlKey = nextKey;
        syncAutomationArmingForUrl(here);
        activeAutomationBatch()?.promoteIfPossible(here);
        promoteExecutionScope(prevUrl, here);
        return;
      }
    }
    const previous = input;
    const here = location.href;
    const nextKey = normalizeConversationKey(here);
    const sameKey = Boolean(urlKey) && nextKey === urlKey;
    const promoted = Boolean(urlKey) && !sameKey && canPromoteConversation(urlKey, nextKey);
    const gen = ++syncGen;
    const followUp = session.armedFollowUp;
    const followUpAccepted =
      !force &&
      !sameKey &&
      !promoted &&
      Boolean(previous) &&
      Boolean(next) &&
      Boolean(followUp) &&
      Date.now() <= followUp!.expiresAt &&
      isGoogleSearchUrl(here) &&
      (followUp!.confirmed ||
        !followUp!.input.value ||
        (next !== followUp!.input && !next!.value) ||
        getGoogleQuery(here) === followUp!.prompt.trim());
    if (promoted) {
      syncAutomationArmingForUrl(here);
      promoteExecutionScope(url, here);
    } else if (!sameKey && url) {
      if (followUpAccepted) {
        session.armedFollowUp = undefined;
        session.request = new GoogleRequest();
      } else {
        session.armedFollowUp = undefined;
        session.request.navigated = true;
        syncAutomationArmingForUrl(here);
      }
    }
    if (force) {
      session.armedFollowUp = undefined;
    }
    const preserveArmed =
      !force &&
      Boolean(previous) &&
      Boolean(next) &&
      (followUpAccepted || ((sameKey || promoted) && isAutomationArmed(here)));
    let history: Set<string | null>;
    if (Boolean(previous) && !force && (sameKey || promoted)) {
      history = new Set(currentHistory);
      if (next) {
        for (const pre of sources(document.documentElement)) {
          if (complete(pre) && renderedSources.has(pre)) history.add(pre.textContent);
        }
      }
      currentHistory = history;
    } else {
      history = new Set(
        next
          ? sources(document.documentElement)
              .filter(complete)
              .map(pre => pre.textContent)
          : [],
      );
      currentHistory = history;
    }
    input = next;
    url = here;
    urlKey = nextKey;
    const hereKey = nextKey;
    stop?.();
    stop = undefined;
    pending = pending
      .then(async () => {
        if (previous) {
          stopThemeMonitoring();
          stopLegacyViews();
          await cleanupAllServices();
          await applicationCleanup();
          mcpClient.cleanup();
        }
        if (gen !== syncGen || !next || next !== googleInput() || !isSameOrPromotedScope(hereKey, location.href))
          return;
        mcpClient.initialize();
        Object.assign(window, { mcpClient, pluginRegistry });
        await Promise.all([applicationInit(), waitForExecutionHistory()]);
        await initializeAllServices();
        const adapter = pluginRegistry.getActivePlugin();
        if (
          gen !== syncGen ||
          next !== googleInput() ||
          !isSameOrPromotedScope(hereKey, location.href) ||
          !(adapter instanceof GoogleAIModeAdapter)
        )
          return;
        const liveHref = location.href;
        const liveKey = normalizeConversationKey(liveHref);
        if (liveKey !== urlKey && canPromoteConversation(urlKey, liveKey)) {
          promoteExecutionScope(url, liveHref);
        }
        url = liveHref;
        urlKey = liveKey;
        if (preserveArmed) armAutomationSession(liveHref);
        startThemeMonitoring();
        cardStyle('base', styles);
        startLegacyViews();
        stop = observeAnswers(next, liveHref, history, adapter, session, renderedSources);
      })
      .catch(error => console.error('Google AI Mode setup failed', error));
  }
  // Prefer Chromium's Navigation API + DOM MutationObserver when available
  // (AI Mode mounts/replaces the composer in-place without changing the URL);
  // fall back to 200ms polling when the Navigation API is absent.
  const navTarget = (window as { navigation?: EventTarget }).navigation;
  const syncWhenVisible = () => {
    if (typeof document !== 'undefined' && document.hidden === true) return;
    sync();
  };
  let syncInterval: number | null = null;
  let syncRaf: number | null = null;
  let composerObserver: MutationObserver | null = null;
  const scheduleSync = () => {
    if (typeof document !== 'undefined' && document.hidden === true) return;
    if (syncRaf !== null) return;
    syncRaf = window.requestAnimationFrame(() => {
      syncRaf = null;
      syncWhenVisible();
    });
  };
  if (typeof navTarget?.addEventListener === 'function') {
    navTarget.addEventListener('currententrychange', syncWhenVisible);
    if (typeof MutationObserver === 'function' && document.documentElement) {
      composerObserver = new MutationObserver(scheduleSync);
      composerObserver.observe(document.documentElement, { childList: true, subtree: true });
    }
  } else {
    syncInterval = window.setInterval(syncWhenVisible, 200);
  }
  const onVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.hidden === false) sync();
  };
  const onPopState = () => {
    session.request.restored = true;
    session.armedFollowUp = undefined;
    disarmAutomationSession();
    sync(true);
  };
  const onPageShow = () => sync();
  const teardown = () => {
    stop?.();
    stop = undefined;
    session.armedFollowUp = undefined;
    session.request.restored = true;
    disarmAutomationSession();
    syncGen++;
    url = '';
    urlKey = '';
    input = undefined;
    currentHistory = new Set();
    if (syncInterval !== null) {
      window.clearInterval(syncInterval);
      syncInterval = null;
    }
    if (syncRaf !== null) {
      window.cancelAnimationFrame(syncRaf);
      syncRaf = null;
    }
    composerObserver?.disconnect();
    composerObserver = null;
    if (typeof navTarget?.removeEventListener === 'function') {
      navTarget.removeEventListener('currententrychange', syncWhenVisible);
    }
    document.removeEventListener('visibilitychange', onVisibilityChange);
  };
  const dispose = () => {
    teardown();
    window.removeEventListener('popstate', onPopState);
    window.removeEventListener('pagehide', teardown);
    window.removeEventListener('pageshow', onPageShow);
  };
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('popstate', onPopState);
  window.addEventListener('pagehide', teardown);
  window.addEventListener('pageshow', onPageShow);
  sync();
  return dispose;
}
