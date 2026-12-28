// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

// Regression: with async chrome.storage hydration (post localStorage
// migration), AutomationService exposed pre-hydration defaults
// (autoExecute=false) exactly once; nothing re-exposed after the persisted
// preferences landed, so Gemini auto-run stayed dead until manual toggles.
// Deterministic: chrome.storage.get is a deferred promise the test resolves.
describe('AutomationService state exposure after async hydration', () => {
  afterEach(() => {
    delete (globalThis as any).chrome;
    delete (window as any).__mcpAutomationState;
    vi.resetModules();
  });

  it('re-exposes window automation state once persisted preferences hydrate', async () => {
    const blob = JSON.stringify({
      state: {
        sidebar: { width: 400, position: 'right', isVisible: true, isMinimized: false },
        preferences: {
          autoInsert: true,
          autoSubmit: true,
          autoExecute: true,
          autoInsertDelay: 0,
          autoSubmitDelay: 0,
          autoExecuteDelay: 0,
          autoDiscovery: true,
        },
        theme: 'system',
        mcpEnabled: true,
      },
      version: 0,
    });

    let resolveGet: (value: unknown) => void = () => {};
    const pendingGet = new Promise(resolve => {
      resolveGet = resolve;
    });
    (globalThis as any).chrome = {
      storage: {
        local: {
          get: () => pendingGet,
          set: async () => {},
          remove: async () => {},
        },
        onChanged: { addListener: () => {} },
      },
    };

    const { useAppState } = await import('../../pages/content/src/stores/appState');
    const hydrated = new Promise<void>(resolve => useAppState.persist.onFinishHydration(() => resolve()));

    const { AutomationService } = await import('../../pages/content/src/services/automation.service');
    const service = AutomationService.getInstance();
    await service.initialize();

    // Pre-hydration: defaults were exposed (autoExecute off).
    expect((window as any).__mcpAutomationState?.autoExecute).toBe(false);

    resolveGet({ 'dreamwalk-ui-store': blob });
    await hydrated;
    // Subscription listener re-exposes async (dynamic import already loaded).
    for (let i = 0; i < 50 && (window as any).__mcpAutomationState?.autoExecute !== true; i++) {
      await Promise.resolve();
    }
    expect((window as any).__mcpAutomationState?.autoExecute).toBe(true);
    service.cleanup();
  });

  it('defaults sidebar hidden and all autos off for first-time users', async () => {
    (globalThis as any).chrome = {
      storage: {
        local: {
          get: async () => ({}),
          set: async () => {},
          remove: async () => {},
        },
        onChanged: { addListener: () => {} },
      },
    };
    const { useAppState, initialUserPreferences } = await import('../../pages/content/src/stores/appState');
    expect(useAppState.getState().sidebar.isVisible).toBe(false);
    expect(initialUserPreferences.autoInsert).toBe(false);
    expect(initialUserPreferences.autoSubmit).toBe(false);
    expect(initialUserPreferences.autoExecute).toBe(false);
    expect(initialUserPreferences.autoDiscovery).toBe(false);
  });
});
