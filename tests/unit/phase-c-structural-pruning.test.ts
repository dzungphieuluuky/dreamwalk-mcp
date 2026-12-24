// @vitest-environment jsdom
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CONFIG } from '../../pages/content/src/render_prescript/src/core/config';
import {
  initializeObserver,
  stopDirectMonitoring,
} from '../../pages/content/src/render_prescript/src/observer/mutationObserver';
import {
  initializeFunctionResultObserver,
  stopFunctionResultMonitoring,
} from '../../pages/content/src/render_prescript/src/observer/functionResultObserver';

describe('Phase C: dead-file pruning', () => {
  const DEAD_FILES = [
    'pages/content/src/hooks/useSidebarPlugin.ts',
    'pages/content/src/hooks/useAdapterBridge.ts',
    'pages/content/src/hooks/useShadowDomStyles.ts',
    'pages/content/src/utils/performanceMonitor.ts',
    'pages/content/src/events/event-system.ts',
  ];

  it.each(DEAD_FILES)('removes dead file %s', relPath => {
    expect(existsSync(resolve(process.cwd(), relPath))).toBe(false);
  });
});

describe('Phase C: slimming budgets', () => {
  const BUDGETS: Array<[string, number]> = [
    ['pages/content/src/utils/shadowDom.ts', 150],
    ['pages/content/src/hooks/useStores.ts', 230],
    ['pages/content/src/hooks/useEventBus.ts', 140],
    ['pages/content/src/hooks/useAdapter.ts', 175],
  ];

  it.each(BUDGETS)('%s stays within %i lines', (relPath, maxLines) => {
    const lines = readFileSync(resolve(process.cwd(), relPath), 'utf8').split('\n').length;
    expect(lines).toBeLessThanOrEqual(maxLines);
  });
});

describe('Phase C: single consolidated DOM MutationObserver', () => {
  it('removes new MutationObserver( from functionResultObserver.ts', () => {
    const source = readFileSync(
      resolve(process.cwd(), 'pages/content/src/render_prescript/src/observer/functionResultObserver.ts'),
      'utf8',
    );
    expect(source).not.toContain('new MutationObserver(');
  });

  it('attaches at most one MutationObserver to document.body when initializing both observers', () => {
    const OriginalMutationObserver = globalThis.MutationObserver;
    let bodyObserveCount = 0;

    class CountingMutationObserver extends OriginalMutationObserver {
      override observe(target: Node, options?: MutationObserverInit): void {
        if (target === document.body) {
          bodyObserveCount++;
        }
        super.observe(target, options);
      }
    }

    const prevEnableDirectMonitoring = CONFIG.enableDirectMonitoring;
    const prevResultSelectors = CONFIG.function_result_selector;

    globalThis.MutationObserver = CountingMutationObserver;
    CONFIG.enableDirectMonitoring = true;
    CONFIG.function_result_selector = ['.test-function-result'];

    try {
      initializeObserver();
      initializeFunctionResultObserver();
      expect(bodyObserveCount).toBeLessThanOrEqual(1);
    } finally {
      stopFunctionResultMonitoring();
      stopDirectMonitoring();
      CONFIG.enableDirectMonitoring = prevEnableDirectMonitoring;
      CONFIG.function_result_selector = prevResultSelectors;
      globalThis.MutationObserver = OriginalMutationObserver;
    }
  });
});
