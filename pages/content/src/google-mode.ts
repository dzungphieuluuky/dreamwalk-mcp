import { cardStyle, destroyAllCardHosts, getCardHostByElement } from '../../../packages/ui-cards/src/card-host';
import { subscribeDomHub } from './core/dom-hub';
import { applicationInit, applicationCleanup } from './core';
import { runtimeBridge } from './core/runtime-bridge';
import { adapterController as pluginRegistry } from './plugins/adapter-controller';
import { googleInput, GoogleAIModeAdapter } from './plugins/adapters/google-ai-mode.adapter';
import { renderFunctionCall, renderedFunctionBlocks, styles } from './render_prescript/src/renderer';
import { startThemeMonitoring, stopThemeMonitoring } from './render_prescript/src/utils/themeDetector';
import { GoogleRequest } from './google-request';
import { jsonBlockText } from './render_prescript/src/parser/jsonFunctionParser';
import {
  INJECTED_UI_SELECTOR,
  hasEnvelopeCall,
  reassembleSplitEnvelopeBlock,
} from './render_prescript/src/parser/literalCommand';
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
  hostBusy,
  isAutomationArmed,
  syncAutomationArmingForUrl,
} from './services/automation-batch';
import { automationService } from './services/automation.service';
import {
  getAutoSubmitDelayMs,
  hasNoResponseError,
  isToolResultMessage,
  MAX_AI_MODE_NO_RESPONSE_RETRIES,
} from './services/google-ai-mode-recovery';
import { useAppState } from './stores/appState';
import { initializeAllServices, cleanupAllServices } from './services';

const excluded = 'aside, .AdmSkc, .sUKAcb, .function-block, [role="complementary"], [data-message-author-role="user"]';
const BLOCK_TAGS = new Set(['P', 'DIV', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'SECTION', 'ARTICLE', 'TR']);
const UNFENCED_HEADER_RE =
  /^[ \t]*\/\/[ \t]*@dw:run[ \t]+([A-Z0-9]{4,16}(?:_[A-Z0-9]{1,8})?)[ \t]+#(\d+)(?:[ \t]+\{.*\})?[ \t]*$/;

export function extractUnfencedEnvelope(turn?: Element): string | null {
  if (!turn || !turn.textContent?.includes('@dw:run')) return null;
  const unfencedExcluded = `${excluded}, blockquote, .aiModeUiCodeBlock__Container, pre, code`;
  let buf = '';
  const breakLine = () => {
    if (buf.length > 0 && !buf.endsWith('\n')) buf += '\n';
  };
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      buf += (node.textContent ?? '').replace(/\u200B/g, '');
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    if (el !== turn && (el.matches(unfencedExcluded) || el.matches(INJECTED_UI_SELECTOR))) return;
    if (el.tagName === 'BR') {
      buf += '\n';
      return;
    }
    const isBlock = el !== turn && BLOCK_TAGS.has(el.tagName);
    if (isBlock) breakLine();
    for (const child of Array.from(el.childNodes)) walk(child);
    if (isBlock) breakLine();
  };
  walk(turn);
  const lines = buf.split(/\r?\n/).map(line => line.replace(/\u200B/g, ''));
  const startIdx = lines.findIndex(line => hasEnvelopeCall(line));
  if (startIdx < 0) return null;

  let endIdx = -1;
  const headerMatch = UNFENCED_HEADER_RE.exec(lines[startIdx]!);
  if (headerMatch) {
    const endRe = new RegExp(
      `^[ \\t]*\\/\\/[ \\t]*@dw:end[ \\t]+${headerMatch[1]}[ \\t]+#${headerMatch[2]}[.,;:\`~\\s]*$`,
    );
    for (let i = startIdx + 1; i < lines.length; i++) {
      if (endRe.test(lines[i]!)) {
        endIdx = i;
        break;
      }
    }
  }
  const sliced = (endIdx >= 0 ? lines.slice(startIdx, endIdx + 1) : lines.slice(startIdx)).join('\n').trim();
  return sliced.length > 0 ? sliced : null;
}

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
      !pre.closest(excluded) &&
      !pre.closest('[data-dw-merged-into]') &&
      !pre.closest('[data-dw-virtual="true"]') &&
      pre.parentElement?.checkVisibility({ visibilityProperty: true, opacityProperty: true }),
  );
}

const complete = (pre: Element) =>
  pre.closest('.aiModeUiCodeBlock__Container')?.getAttribute('data-complete') === 'true';

function clearCards() {
  automationService.cancelTurn('turn_invalidated');
  for (const el of document.querySelectorAll<HTMLElement>('[data-dw-merged-into]')) {
    el.removeAttribute('data-dw-merged-into');
    el.style.removeProperty('display');
  }
  for (const el of document.querySelectorAll('[data-dw-virtual="true"]')) {
    el.remove();
  }
  for (const card of renderedFunctionBlocks.values()) {
    const source = card._mcpSource;
    if (source) {
      source.style.removeProperty('display');
      source.removeAttribute('data-block-id');
    }
    const cardHost = getCardHostByElement(card);
    if (cardHost) cardHost.destroy();
    else card.remove();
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
  lastUserPrompt?: string;
  noResponseRetryCount: number;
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
  let noResponseTimer: number | undefined;
  const noResponseHandledTurns = new WeakSet<Element>();
  let current: (() => boolean) | undefined;
  function scan() {
    if (input !== googleInput() || !inScope()) return;
    adapter.mount(input);
    const turn = latestTurn();
    if (turn && hasNoResponseError(turn)) {
      if (
        !noResponseHandledTurns.has(turn) &&
        session.lastUserPrompt &&
        session.noResponseRetryCount < MAX_AI_MODE_NO_RESPONSE_RETRIES
      ) {
        noResponseHandledTurns.add(turn);
        const promptToResend = session.lastUserPrompt;
        const delayMs = getAutoSubmitDelayMs();
        clearTimeout(noResponseTimer);
        noResponseTimer = window.setTimeout(() => {
          noResponseTimer = undefined;
          if (!inScope() || input !== googleInput() || latestTurn() !== turn) return;
          if (hostBusy() || input.value.trim()) return;
          const { mcpEnabled, preferences } = useAppState.getState();
          if (!mcpEnabled || !preferences.autoSubmit) return;
          session.noResponseRetryCount += 1;
          void adapter.resendPrompt(promptToResend).then(ok => {
            if (ok) session.request = new GoogleRequest();
          });
        }, delayMs);
      }
    } else if (turn && !hostBusy() && (turn.textContent?.trim() ?? '').length > 0) {
      session.noResponseRetryCount = 0;
    }
    if (current?.()) return;
    clearCards();
    clearTimeout(timer);
    const blocks = sources(turn);
    const texts = blocks.map(pre => pre.textContent);
    const completed = blocks.map(complete);
    const unfenced = !blocks.length ? extractUnfencedEnvelope(turn) : null;
    const mergedPres = new Set<HTMLPreElement>();
    const valid = () => {
      if (!inScope() || input !== googleInput() || latestTurn() !== turn) return false;
      if (!blocks.length && unfenced) return extractUnfencedEnvelope(turn) === unfenced;
      const now = sources(turn);
      const expected = blocks.filter(pre => !mergedPres.has(pre));
      return (
        now.length === expected.length &&
        now.every((pre, i) => {
          const idx = blocks.indexOf(expected[i]!);
          return pre === expected[i] && pre.textContent === texts[idx] && complete(pre) === completed[idx];
        })
      );
    };
    current = valid;
    const batch = automationBatch();
    batch.validTurn = valid;
    if (!blocks.length && !unfenced) return;
    if (blocks.length && !completed.every(Boolean)) return;
    timer = window.setTimeout(() => {
      if (!batch.current || !turn) return;
      const request = session.request;
      batch.googleRequest = request;
      const hydrated = !request.restored && isExecutionHistoryHydrated();
      if (!blocks.length && unfenced) {
        const fresh = hydrated && !request.navigated && !history.has(unfenced);
        const virtualPre = document.createElement('pre');
        virtualPre.dataset.dwVirtual = 'true';
        virtualPre.style.display = 'none';
        const code = document.createElement('code');
        code.textContent = unfenced;
        virtualPre.append(code);
        turn.append(virtualPre);
        const { allow } = request.inspect([unfenced], fresh);
        renderFunctionCall(virtualPre, { current: false }, hydrated && allow && !history.has(unfenced));
        renderedSources.add(virtualPre);
        if (batch.pending) {
          request.reviewed.add(turn);
          request.queued = true;
          void batch.executions.finally(() => {
            if (batch.current) request.queued = false;
          });
        }
        return;
      }
      const inspectedTexts: string[] = [];
      const blocksToRender: HTMLPreElement[] = [];
      for (const candidate of blocks) {
        if (mergedPres.has(candidate)) continue;
        const text = jsonBlockText(candidate);
        if (hasEnvelopeCall(text)) {
          const reassembled = reassembleSplitEnvelopeBlock(candidate, text);
          if (reassembled) {
            for (const el of reassembled.consumed) {
              for (const p of blocks) {
                if (el === p || el.contains(p)) mergedPres.add(p);
              }
            }
            inspectedTexts.push(reassembled.stitched);
            blocksToRender.push(candidate);
            continue;
          }
        }
        inspectedTexts.push(text);
        blocksToRender.push(candidate);
      }
      const fresh = hydrated && !request.navigated && blocksToRender.every(b => !history.has(b.textContent));
      const pre = blocksToRender[0]!;
      const { allow, trailing } = request.inspect(inspectedTexts, fresh);
      for (const source of blocksToRender) {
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
      const cardEl = renderedFunctionBlocks.get(pre.dataset.blockId!);
      if (!cardEl) return;
      let warning = cardEl.querySelector<HTMLElement>('.literal-error');
      if (!warning) {
        warning = document.createElement('div');
        warning.className = 'literal-error';
        cardEl.appendChild(warning);
      }
      warning.setAttribute('role', 'status');
      warning.textContent = 'Command not run. The block contains extra text or another call. Send one clean call.';
      cardEl.querySelector('.execute-button')?.remove();
      cardEl.querySelector('.spinner')?.remove();
      request.reviewed.add(turn);
      if (!trailing.repeated || batch.interrupted || !isAutomationArmed()) return;
      void request
        .correct(trailing.id, trailing.tool, () => adapter.requestCorrection())
        .catch(error => {
          console.error('Google AI Mode correction stopped', error);
        });
    }, 350);
  }
  const unsubscribeToolbarMount = subscribeDomHub(
    () => {
      if (input === googleInput() && inScope()) adapter.mount(input);
    },
    { types: ['childList'], immediate: true },
  );
  const unsubscribeDomHub = subscribeDomHub(scan, {
    types: ['childList', 'characterData', 'attributes'],
    attributeFilter: ['data-complete'],
  });
  let confirmation: number | undefined;
  const interrupt = (event: Event) => {
    if (!event.isTrusted) return;
    clearTimeout(confirmation);
    clearTimeout(noResponseTimer);
    noResponseTimer = undefined;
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
      const { mcpEnabled, preferences } = useAppState.getState();
      if (mcpEnabled && preferences.autoExecute) {
        armAutomationSession(location.href);
      }
      clearTimeout(noResponseTimer);
      noResponseTimer = undefined;
      if (!isToolResultMessage(input.value)) {
        session.lastUserPrompt = input.value.trim();
        session.noResponseRetryCount = 0;
      }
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
    clearTimeout(noResponseTimer);
    noResponseTimer = undefined;
    unsubscribeToolbarMount();
    unsubscribeDomHub();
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
    noResponseRetryCount: 0,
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
        session.lastUserPrompt = undefined;
        session.noResponseRetryCount = 0;
        session.request.navigated = true;
        syncAutomationArmingForUrl(here);
      }
    }
    if (force) {
      session.armedFollowUp = undefined;
      session.lastUserPrompt = undefined;
      session.noResponseRetryCount = 0;
    }
    if (!session.lastUserPrompt && next) {
      const q = getGoogleQuery(here);
      if (q && !isToolResultMessage(q)) {
        session.lastUserPrompt = q;
      }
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
      if (next) {
        for (const turn of document.querySelectorAll('[data-container-id="main-col"]')) {
          if (turn.closest(excluded) || !turn.checkVisibility()) continue;
          const unfenced = extractUnfencedEnvelope(turn);
          if (unfenced) history.add(unfenced);
        }
      }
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
          destroyAllCardHosts();
          await cleanupAllServices();
          await applicationCleanup();
          runtimeBridge.cleanup();
        }
        if (gen !== syncGen || !next || next !== googleInput() || !isSameOrPromotedScope(hereKey, location.href))
          return;
        runtimeBridge.initialize();
        Object.assign(window, { mcpClient: runtimeBridge, pluginRegistry });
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
  let unsubscribeComposer: (() => void) | null = null;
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
      unsubscribeComposer = subscribeDomHub(scheduleSync, {
        throttleMs: 100,
        types: ['childList'],
      });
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
    session.lastUserPrompt = undefined;
    session.noResponseRetryCount = 0;
    disarmAutomationSession();
    sync(true);
  };
  const onPageShow = () => sync();
  const teardown = () => {
    stop?.();
    stop = undefined;
    session.armedFollowUp = undefined;
    session.lastUserPrompt = undefined;
    session.noResponseRetryCount = 0;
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
    unsubscribeComposer?.();
    unsubscribeComposer = null;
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
