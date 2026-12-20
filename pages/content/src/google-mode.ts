import { cardStyle, startLegacyViews, stopLegacyViews } from '../../../packages/ui-cards/src/legacy-card-view';
import { applicationInit, applicationCleanup } from './core/main-initializer';
import { mcpClient } from './core/mcp-client';
import { pluginRegistry } from './plugins/plugin-registry';
import { googleInput, GoogleAIModeAdapter } from './plugins/adapters/google-ai-mode.adapter';
import { renderFunctionCall, renderedFunctionBlocks, styles } from './render_prescript/src/renderer';
import { startThemeMonitoring, stopThemeMonitoring } from './render_prescript/src/utils/themeDetector';
import { isExecutionHistoryHydrated, waitForExecutionHistory } from './render_prescript/src/mcpexecute/storage';
import { automationBatch, cancelAutomation } from './services/automation-batch';
import { initializeAllServices, cleanupAllServices } from './services';

const excluded = 'aside, .AdmSkc, .sUKAcb, .function-block, [role="complementary"], [data-message-author-role="user"]';

function latestTurn() {
  return Array.from(document.querySelectorAll('[data-container-id="main-col"]'))
    .filter((turn) => !turn.closest(excluded) && turn.checkVisibility())
    .pop();
}

function sources(turn?: Element) {
  return Array.from(
    turn?.querySelectorAll<HTMLPreElement>('.aiModeUiCodeBlock__Container pre:has(> code)') ?? [],
  ).filter(
    (pre) =>
      !pre.closest(excluded) && pre.parentElement?.checkVisibility({ visibilityProperty: true, opacityProperty: true }),
  );
}

const complete = (pre: Element) =>
  pre.closest('.aiModeUiCodeBlock__Container')?.getAttribute('data-complete') === 'true';

function clearCards() {
  cancelAutomation();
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

function observeAnswers(
  input: HTMLTextAreaElement,
  url: string,
  history: Set<string | null>,
  adapter: GoogleAIModeAdapter,
  restored: boolean,
) {
  let timer: number;
  let current: (() => boolean) | undefined;
  function scan() {
    if (input !== googleInput() || location.href !== url) return;
    adapter.mount(input);
    if (current?.()) return;
    clearCards();
    clearTimeout(timer);
    const turn = latestTurn();
    const blocks = sources(turn);
    const texts = blocks.map((pre) => pre.textContent);
    const completed = blocks.map(complete);
    const valid = () => {
      if (location.href !== url || input !== googleInput() || latestTurn() !== turn) return false;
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
      if (!batch.current) return;
      const automatic = !restored && isExecutionHistoryHydrated();
      for (const pre of blocks) renderFunctionCall(pre, { current: false }, automatic && !history.has(pre.textContent));
    }, 350);
  }
  const observer = new MutationObserver(scan);
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    characterData: true,
    attributeFilter: ['data-complete'],
  });
  const interrupt = (event: Event) => {
    if (event.isTrusted) automationBatch().interrupted = true;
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
      event.target.closest('button[data-xid="input-plate-send-button"]');
    if (enter || send) {
      restored = false;
      automationBatch().interrupted = true;
    }
  };
  const composer = input.closest('.esoFne')!;
  composer.addEventListener('click', onPrompt, true);
  composer.addEventListener('keydown', onPrompt, true);
  input.addEventListener('input', interrupt);
  scan();
  return () => {
    composer.removeEventListener('click', onPrompt, true);
    composer.removeEventListener('keydown', onPrompt, true);
    input.removeEventListener('input', interrupt);
    observer.disconnect();
    clearTimeout(timer);
    clearCards();
  };
}

export function watchGoogleMode() {
  let input: HTMLTextAreaElement | undefined;
  let url = '';
  let stop: (() => void) | undefined;
  let pending = Promise.resolve();
  const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
  let restored = navigation?.type === 'reload' || navigation?.type === 'back_forward';
  function sync() {
    const next = googleInput();
    if (next === input && (!input || url === location.href)) return;
    const previous = input;
    input = next;
    url = location.href;
    const here = url;
    stop?.();
    stop = undefined;
    const history = new Set(
      next
        ? sources(document.documentElement)
            .filter(complete)
            .map((pre) => pre.textContent)
        : [],
    );
    pending = pending
      .then(async () => {
        if (previous) {
          stopThemeMonitoring();
          stopLegacyViews();
          await cleanupAllServices();
          await applicationCleanup();
          mcpClient.cleanup();
        }
        if (!next || next !== googleInput() || location.href !== here) return;
        mcpClient.initialize();
        Object.assign(window, { mcpClient, pluginRegistry });
        await Promise.all([applicationInit(), waitForExecutionHistory()]);
        await initializeAllServices();
        const adapter = pluginRegistry.getActivePlugin();
        if (next !== googleInput() || location.href !== here || !(adapter instanceof GoogleAIModeAdapter)) return;
        startThemeMonitoring();
        cardStyle('base', styles);
        startLegacyViews();
        stop = observeAnswers(next, here, history, adapter, restored);
        restored = false;
      })
      .catch((error) => console.error('Google AI Mode setup failed', error));
  }
  // History API updates do not always mutate the DOM or fire popstate.
  window.setInterval(sync, 200);
  window.addEventListener('popstate', () => {
    restored = true;
    sync();
  });
  window.addEventListener('pagehide', () => {
    stop?.();
    stop = undefined;
    restored = true;
    url = '';
  });
  window.addEventListener('pageshow', sync);
  sync();
}
