// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TabPicker, type TabPickerTheme } from '../../pages/content/src/components/mcpPopover/TabPicker';
import { useAdapterStore } from '../../pages/content/src/stores/adapter.store';

const TEST_THEME: TabPickerTheme = {
  mainBackground: '#ffffff',
  secondaryBackground: '#f5f5f5',
  buttonBackground: '#eeeeee',
  primaryText: '#111111',
  secondaryText: '#666666',
  borderColor: '#dddddd',
  dividerColor: '#e5e5e5',
};

const LIST_TABS_RESPONSE = {
  success: true,
  hasAllUrls: true,
  senderTabId: 1,
  tabs: [
    { tabId: 1, title: 'Current', url: 'https://chat.example', active: true, windowId: 1, pinned: false },
    { tabId: 2, title: 'Docs', url: 'https://docs.example/page', active: false, windowId: 1, pinned: false },
  ],
};

const GET_TAB_CONTENT_RESPONSE = {
  success: true,
  title: 'Docs',
  url: 'https://docs.example/page',
  content: 'Hello from docs',
  truncated: false,
};

function setActiveAdapterWithInsert(insertText: (...args: any[]) => Promise<boolean> | boolean): void {
  useAdapterStore.setState({
    activeAdapterName: 'test-adapter',
    registeredPlugins: {
      'test-adapter': {
        plugin: { name: 'test-adapter', version: '1.0.0', insertText } as any,
        config: {
          id: 'test-adapter',
          name: 'Test Adapter',
          description: '',
          version: '1.0.0',
          enabled: true,
          priority: 1,
          settings: {},
        } as any,
        registeredAt: Date.now(),
        status: 'active',
      },
    },
  });
}

function findButton(container: HTMLElement, label: string): HTMLButtonElement {
  const buttons = Array.from(container.querySelectorAll('button'));
  const match = buttons.find(btn => btn.textContent?.trim() === label);
  if (!match) {
    throw new Error(`Button "${label}" not found. Available: ${buttons.map(b => b.textContent?.trim()).join(', ')}`);
  }
  return match;
}

describe('TabPicker insertText outcome handling', () => {
  let container: HTMLDivElement;
  let root: Root;
  let originalChrome: unknown;
  let hasOriginalChrome: boolean;
  let originalAdapterState: ReturnType<typeof useAdapterStore.getState>;

  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    originalAdapterState = {
      ...useAdapterStore.getState(),
      registeredPlugins: { ...useAdapterStore.getState().registeredPlugins },
    };
    hasOriginalChrome = 'chrome' in globalThis;
    originalChrome = (globalThis as any).chrome;

    (globalThis as any).chrome = {
      runtime: {
        lastError: undefined,
        sendMessage: vi.fn((message: { type: string }, callback?: (resp: any) => void) => {
          if (message.type === 'browser-bridge:list-tabs') {
            callback?.(LIST_TABS_RESPONSE);
          } else if (message.type === 'browser-bridge:get-tab-content') {
            callback?.(GET_TAB_CONTENT_RESPONSE);
          }
        }),
      },
    };

    useAdapterStore.setState({ registeredPlugins: {}, activeAdapterName: null });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.clearAllTimers();
    vi.useRealTimers();
    useAdapterStore.setState({
      registeredPlugins: originalAdapterState.registeredPlugins,
      activeAdapterName: originalAdapterState.activeAdapterName,
      currentCapabilities: originalAdapterState.currentCapabilities,
      lastAdapterError: originalAdapterState.lastAdapterError,
      adapterHealth: originalAdapterState.adapterHealth,
    });
    if (hasOriginalChrome) {
      (globalThis as any).chrome = originalChrome;
    } else {
      delete (globalThis as any).chrome;
    }
  });

  async function renderAndSelectDocs(onDone: () => void): Promise<HTMLButtonElement> {
    await act(async () => {
      root.render(React.createElement(TabPicker, { theme: TEST_THEME, onDone }));
    });

    const rows = Array.from(container.querySelectorAll('.mcp-tab-row'));
    const docsRow = rows.find(row => row.textContent?.includes('Docs'));
    if (!docsRow) {
      throw new Error('Docs tab row not found');
    }

    await act(async () => {
      (docsRow as HTMLElement).click();
    });

    return findButton(container, 'Attach 1 tab');
  }

  async function flushMicrotasks(): Promise<void> {
    await act(async () => {
      for (let i = 0; i < 6; i++) {
        await Promise.resolve();
      }
    });
  }

  it('reports failure and does not call onDone when no active adapter is present', async () => {
    const onDone = vi.fn();
    const attachBtn = await renderAndSelectDocs(onDone);

    await act(async () => {
      attachBtn.click();
    });
    await flushMicrotasks();

    expect(container.textContent).not.toContain('Attached!');
    expect(onDone).not.toHaveBeenCalled();
    expect(findButton(container, 'Attach 1 tab')).toBeTruthy();
    expect(container.textContent).toContain('Attached 0 of 1 tabs');
    expect(container.textContent).toContain('No active chat adapter found.');
  });

  it('reports failure and does not call onDone when insertText returns false', async () => {
    const insertText = vi.fn(async () => false);
    setActiveAdapterWithInsert(insertText);
    const onDone = vi.fn();
    const attachBtn = await renderAndSelectDocs(onDone);

    await act(async () => {
      attachBtn.click();
    });
    await flushMicrotasks();

    expect(insertText).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toContain('Attached!');
    expect(onDone).not.toHaveBeenCalled();
    expect(findButton(container, 'Attach 1 tab')).toBeTruthy();
    expect(container.textContent).toContain('Attached 0 of 1 tabs');
    expect(container.textContent).toContain('Could not insert tab content into the chat input.');
  });

  it('reports failure and does not call onDone when insertText throws', async () => {
    const insertText = vi.fn(async () => {
      throw new Error('boom');
    });
    setActiveAdapterWithInsert(insertText);
    const onDone = vi.fn();
    const attachBtn = await renderAndSelectDocs(onDone);

    await act(async () => {
      attachBtn.click();
    });
    await flushMicrotasks();

    expect(insertText).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toContain('Attached!');
    expect(onDone).not.toHaveBeenCalled();
    expect(findButton(container, 'Attach 1 tab')).toBeTruthy();
    expect(container.textContent).toContain('Attached 0 of 1 tabs');
    expect(container.textContent).toContain('boom');
  });

  it('shows Attached! and calls onDone after 700ms when insertText returns true', async () => {
    vi.useFakeTimers();
    const insertText = vi.fn(async () => true);
    setActiveAdapterWithInsert(insertText);
    const onDone = vi.fn();
    const attachBtn = await renderAndSelectDocs(onDone);

    await act(async () => {
      attachBtn.click();
    });
    await flushMicrotasks();

    expect(insertText).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Attached!');
    expect(onDone).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(699);
    });
    expect(onDone).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(onDone).toHaveBeenCalledTimes(1);
  });
});
