// @vitest-environment jsdom
import * as fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const storageListeners: Array<(changes: Record<string, unknown>, area: string) => void> = [];

function createMemoryStorage() {
  const data = new Map<string, unknown>();
  return {
    data,
    get: vi.fn(async (keys?: string | string[] | null) => {
      if (keys == null) return Object.fromEntries(data.entries());
      if (typeof keys === 'string') {
        return data.has(keys) ? { [keys]: data.get(keys) } : {};
      }
      const out: Record<string, unknown> = {};
      for (const k of keys) {
        if (data.has(k)) out[k] = data.get(k);
      }
      return out;
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(items)) {
        data.set(k, v);
      }
    }),
    remove: vi.fn(async (keys: string | string[]) => {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) data.delete(k);
    }),
    onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
  };
}

beforeEach(() => {
  vi.resetModules();
  storageListeners.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Phase 8 · #30 Capture queuing & insertion receipt', () => {
  it('queuePendingCapture stores multiple captures in a bounded FIFO queue (max 10, 90 s TTL) and handleContentReady drains pendingQueue in order', async () => {
    vi.useFakeTimers();
    const sessionStore = createMemoryStorage();
    const localStore = createMemoryStorage();
    const push = vi.fn();

    vi.stubGlobal('chrome', {
      storage: {
        session: sessionStore,
        local: localStore,
      },
      commands: { onCommand: { addListener: vi.fn() } },
      tabs: { query: vi.fn(), create: vi.fn(), update: vi.fn(), sendMessage: push },
      windows: { update: vi.fn() },
      scripting: { executeScript: vi.fn() },
    });

    vi.doMock('@extension/storage', () => ({
      AI_PLATFORMS: {},
      browserBridgeStorage: { get: vi.fn(async () => ({ browserToolsEnabled: true, domainDenylist: [] })) },
      platformForUrl: vi.fn(() => null),
      isDeniedHostname: vi.fn(() => false),
      normalizeHostname: (h: string) => h.toLowerCase(),
    }));
    vi.doMock('@extension/shared/lib/logger', () => ({
      createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
    }));
    vi.doMock('../../chrome-extension/src/background/utils/telemetry', () => ({
      telemetry: { record: vi.fn() },
    }));

    const captureModule = (await import('../../chrome-extension/src/background/browser-tools/capture')) as Record<
      string,
      unknown
    >;

    const queuePendingCapture = captureModule.queuePendingCapture as
      ((tabId: number, text: string, autoSubmit: boolean, push?: boolean) => Promise<void>) | undefined;
    const handleContentReady = captureModule.handleContentReady as (
      sender: chrome.runtime.MessageSender,
      sendResponse: (response: {
        pending?: { text: string; autoSubmit: boolean };
        pendingQueue?: Array<{ text: string; autoSubmit: boolean }>;
      }) => void,
    ) => void;

    expect(typeof queuePendingCapture).toBe('function');

    // 1. Multiple captures queued in FIFO order without overwriting the first.
    await queuePendingCapture!(7, 'capture-one', false);
    await queuePendingCapture!(7, 'capture-two', true);

    const drainTab = async (tabId: number) =>
      new Promise<{
        pending?: { text: string; autoSubmit: boolean };
        pendingQueue?: Array<{ text: string; autoSubmit: boolean }>;
      }>(resolve => {
        handleContentReady({ tab: { id: tabId } } as chrome.runtime.MessageSender, resolve);
      });

    const drained = await drainTab(7);
    expect(drained.pendingQueue).toEqual([
      { text: 'capture-one', autoSubmit: false },
      { text: 'capture-two', autoSubmit: true },
    ]);

    // 2. Bounded max 10: queueing 12 keeps the latest 10 in FIFO order.
    for (let i = 1; i <= 12; i++) {
      await queuePendingCapture!(8, `item-${i}`, i % 2 === 0);
    }
    const bounded = await drainTab(8);
    expect(bounded.pendingQueue).toHaveLength(10);
    expect(bounded.pendingQueue?.[0]?.text).toBe('item-3');
    expect(bounded.pendingQueue?.[9]?.text).toBe('item-12');

    // 3. 90 s TTL: expired entries are dropped while fresh entries remain.
    await queuePendingCapture!(9, 'stale', false);
    vi.advanceTimersByTime(91_000);
    await queuePendingCapture!(9, 'fresh', true);

    await fc.assert(
      fc.asyncProperty(fc.array(fc.string(), { minLength: 2, maxLength: 16 }), async texts => {
        const writes = texts.map(text => queuePendingCapture!(7, text, false));
        const [first, second] = await Promise.all([drainTab(7), drainTab(7), ...writes]);
        expect(first.pendingQueue?.map(item => item.text)).toEqual(texts.slice(-10));
        expect(second.pendingQueue).toBeUndefined();
      }),
      { numRuns: 25 },
    );
    await queuePendingCapture!(7, 'a', false);
    const [before] = await Promise.all([drainTab(7), queuePendingCapture!(7, 'b', false)]);
    expect(before.pending?.text).toBe('a');
    expect((await drainTab(7)).pending?.text).toBe('b');

    push.mockResolvedValueOnce({ success: true }).mockRejectedValueOnce(new Error('not ready'));
    await queuePendingCapture!(8, 'sent', false);
    const [, receipt] = await Promise.all([queuePendingCapture!(8, 'pending', true, true), drainTab(8)]);
    expect(push).toHaveBeenCalledTimes(2);
    expect(receipt.pendingQueue).toEqual([{ text: 'pending', autoSubmit: true }]);

    const afterTtl = await drainTab(9);
    expect(afterTtl.pendingQueue).toEqual([{ text: 'fresh', autoSubmit: true }]);
  });

  it('receiveCapture buffers multiple captures before adapter:activated in FIFO order, returns receipt status, and flushes in order', async () => {
    vi.doMock('@extension/shared/lib/logger', () => ({
      createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
    }));

    const { useAppState } = await import('../../pages/content/src/stores/appState');
    const { receiveCapture } = await import('../../pages/content/src/services/capture-receiver');

    const insertedTexts: string[] = [];
    vi.spyOn(useAppState, 'getState').mockReturnValue({
      ...useAppState.getState(),
      getActiveAdapter: () => undefined,
    });

    const firstReceipt = await receiveCapture({ text: 'first-capture', autoSubmit: false });
    const secondReceipt = await receiveCapture({ text: 'second-capture', autoSubmit: false });

    expect(firstReceipt).toBe('buffered');
    expect(secondReceipt).toBe('buffered');

    // Now activate an adapter that records every insertText call.
    vi.spyOn(useAppState, 'getState').mockReturnValue({
      ...useAppState.getState(),
      getActiveAdapter: () =>
        ({
          plugin: {
            insertText: vi.fn(async (text: string) => {
              insertedTexts.push(text);
              return true;
            }),
          },
        }) as unknown as ReturnType<ReturnType<typeof useAppState.getState>['getActiveAdapter']>,
    });

    useAppState.setState({ activeAdapterName: 'mock-adapter' });

    await vi.waitFor(() => {
      expect(insertedTexts).toEqual(['first-capture', 'second-capture']);
    });

    // Active adapter immediate receipt returns 'inserted'.
    const directReceipt = await receiveCapture({ text: 'third-capture', autoSubmit: false });
    expect(directReceipt).toBe('inserted');
    expect(insertedTexts).toEqual(['first-capture', 'second-capture', 'third-capture']);
  });
});

describe('Phase 8 · #31 Browser snapshot baseline scoping', () => {
  it('scopes snapshot dedup baseline by (callerTabId, callerConversationKey, targetTabId)', async () => {
    const mockElements = [{ index: 0, tag: 'button', type: 'button', label: 'Send' }];

    const localStore = createMemoryStorage();
    vi.stubGlobal('chrome', {
      permissions: { contains: vi.fn(async () => true) },
      storage: {
        local: localStore,
        session: createMemoryStorage(),
        onChanged: { addListener: vi.fn() },
      },
      tabs: {
        get: vi.fn(async (tabId: number) => ({
          id: tabId,
          url: 'https://example.com/app',
          status: 'complete',
          discarded: false,
        })),
      },
      scripting: {
        executeScript: vi.fn(async () => [
          {
            result: {
              title: 'Example App',
              url: 'https://example.com/app',
              elements: mockElements,
            },
          },
        ]),
      },
    });

    vi.doMock('@extension/storage', () => ({
      browserBridgeStorage: {
        get: vi.fn(async () => ({
          browserToolsEnabled: true,
          browserControlEnabled: true,
          domainDenylist: [],
          captureMode: 'article',
        })),
      },
      isDeniedHostname: vi.fn(() => false),
      normalizeHostname: (h: string) => h.toLowerCase(),
    }));
    vi.doMock('@extension/shared/lib/logger', () => ({
      createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
    }));

    const browserTools = (await import('../../chrome-extension/src/background/browser-tools/index')) as Record<
      string,
      unknown
    >;

    const executeBrowserTool = browserTools.executeBrowserTool as (
      toolName: string,
      args: Record<string, unknown>,
      sender: chrome.runtime.MessageSender,
    ) => Promise<{ isError: boolean; content: Array<{ type: string; text: string }> }>;
    const clearSnapshotCacheForTests = browserTools.clearSnapshotCacheForTests as (() => void) | undefined;

    expect(typeof clearSnapshotCacheForTests).toBe('function');
    clearSnapshotCacheForTests!();

    try {
      const senderA1 = {
        tab: { id: 10, url: 'https://chatgpt.com/c/conv-a?utm_source=1#top' },
      } as chrome.runtime.MessageSender;
      const senderA2 = {
        tab: { id: 10, url: 'https://chatgpt.com/c/conv-a?utm_source=2#bottom' },
      } as chrome.runtime.MessageSender;
      const senderB = { tab: { id: 10, url: 'https://chatgpt.com/c/conv-b' } } as chrome.runtime.MessageSender;
      const otherCallerTab = { tab: { id: 20, url: 'https://chatgpt.com/c/conv-a' } } as chrome.runtime.MessageSender;

      const first = await executeBrowserTool('browser_snapshot_tab', { tabId: 99 }, senderA1);
      expect(first.isError).toBe(false);
      expect(first.content[0].text).toContain('Send');
      expect(first.content[0].text).not.toContain('Snapshot unchanged');

      // Same caller tab + same normalized conversation URL -> deduped stub.
      const sameScope = await executeBrowserTool('browser_snapshot_tab', { tabId: 99 }, senderA2);
      expect(sameScope.isError).toBe(false);
      expect(sameScope.content[0].text).toContain('Snapshot unchanged');

      // Different conversation URL on same caller tab -> full TSV snapshot.
      const diffConversation = await executeBrowserTool('browser_snapshot_tab', { tabId: 99 }, senderB);
      expect(diffConversation.isError).toBe(false);
      expect(diffConversation.content[0].text).toContain('Send');
      expect(diffConversation.content[0].text).not.toContain('Snapshot unchanged');

      // Different caller tab with same conversation URL -> full TSV snapshot.
      const diffCallerTab = await executeBrowserTool('browser_snapshot_tab', { tabId: 99 }, otherCallerTab);
      expect(diffCallerTab.isError).toBe(false);
      expect(diffCallerTab.content[0].text).toContain('Send');
      expect(diffCallerTab.content[0].text).not.toContain('Snapshot unchanged');
    } finally {
      clearSnapshotCacheForTests?.();
    }
  });
});

describe('Phase 8 · #27 Adapter capability taxonomy', () => {
  it('returns unsupported for un-overridden BaseAdapterPlugin stubs and supported for overridden declared capabilities', async () => {
    const baseAdapterModule = (await import('../../pages/content/src/plugins/adapter-controller')) as Record<
      string,
      unknown
    >;

    const BaseAdapterPlugin =
      baseAdapterModule.BaseAdapterPlugin as typeof import('../../pages/content/src/plugins/adapter-controller').BaseAdapterPlugin;
    const resolveAdapterCapability = baseAdapterModule.resolveAdapterCapability as
      ((plugin: unknown, capability: string) => string) | undefined;

    expect(typeof resolveAdapterCapability).toBe('function');

    class StubAdapter extends BaseAdapterPlugin {
      readonly name = 'stub-adapter';
      readonly version = '1.0.0';
      readonly hostnames = ['example.com'];
      readonly capabilities = ['text-insertion', 'form-submission', 'file-attachment'] as Array<
        'text-insertion' | 'form-submission' | 'file-attachment'
      >;
    }

    class FullAdapter extends BaseAdapterPlugin {
      readonly name = 'full-adapter';
      readonly version = '1.0.0';
      readonly hostnames = ['example.com'];
      readonly capabilities = ['text-insertion', 'form-submission', 'file-attachment'] as Array<
        'text-insertion' | 'form-submission' | 'file-attachment'
      >;

      async insertText(): Promise<boolean> {
        return true;
      }
      async submitForm(): Promise<boolean> {
        return true;
      }
      async attachFile(): Promise<boolean> {
        return true;
      }
    }

    const stub = new StubAdapter();
    expect(resolveAdapterCapability!(stub, 'text-insertion')).toBe('unsupported');
    expect(resolveAdapterCapability!(stub, 'form-submission')).toBe('unsupported');
    expect(resolveAdapterCapability!(stub, 'file-attachment')).toBe('unsupported');

    const full = new FullAdapter();
    expect(resolveAdapterCapability!(full, 'text-insertion')).toBe('supported');
    expect(resolveAdapterCapability!(full, 'form-submission')).toBe('supported');
    expect(resolveAdapterCapability!(full, 'file-attachment')).toBe('supported');
  });
});

describe('Phase 8 · #36 Local bridge dispatch consistency', () => {
  it('rejects browser_read_tab with policy_denied in both describe and call, and honors bridge:loopback scoped preferences', async () => {
    const localStore = createMemoryStorage();
    await localStore.set({
      mcpBridgeMode: 'loopback',
      mcp_tool_enablement: [],
      mcp_tool_preferences_by_scope: {
        'bridge:loopback': {
          enabled: ['sample.echo'],
        },
      },
    });

    vi.stubGlobal('chrome', {
      runtime: {
        id: 'ext-id',
        getURL: (p: string) => `chrome-extension://ext-id/${p}`,
      },
      storage: {
        local: localStore,
        onChanged: {
          addListener: (fn: (changes: Record<string, unknown>, area: string) => void) => {
            storageListeners.push(fn);
          },
        },
      },
    });

    const callToolSpy = vi.fn(async (name: string) => ({
      result: { content: [{ type: 'text', text: `ran:${name}` }] },
      isToolError: false,
    }));

    const fakeCatalog = {
      manifest: () => [{ name: 'sample.echo' }, { name: 'browser_read_tab' }],
      describe_tool: ({ name }: { name: string }) => ({
        name,
        description: `desc:${name}`,
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: true, destructiveHint: false },
      }),
    };

    vi.doMock('../../chrome-extension/src/background/native-transport', () => ({
      NativeMessagingTransport: class {
        close = vi.fn();
        exchange = vi.fn();
      },
      installationToken: async () => 'k9p2m7x4q1v6b5n0c8d2e9r7t3y1w4z6a8f3',
    }));

    vi.doMock('../../packages/core-protocol/src/client', () => ({
      McpClient: class {
        connect = vi.fn(async () => {});
        listTools = vi.fn(async () => ({ catalog: fakeCatalog, warnings: [] }));
        callTool = callToolSpy;
      },
    }));

    const { bridgeRequest } = await import('../../chrome-extension/src/background/protocol-service');
    const sender = {
      id: 'ext-id',
      url: 'chrome-extension://ext-id/options/index.html',
      tab: { id: 42 },
    } as chrome.runtime.MessageSender;

    // 1. Local browser tool rejected with policy_denied in both describe and call.
    await expect(bridgeRequest({ op: 'describe', name: 'browser_read_tab' }, sender)).rejects.toMatchObject({
      code: 'policy_denied',
    });
    await expect(
      bridgeRequest({ op: 'call', name: 'browser_read_tab', args: { tabId: 1 } }, sender),
    ).rejects.toMatchObject({
      code: 'policy_denied',
    });

    // 2. Scoped preference mcp_tool_preferences_by_scope['bridge:loopback'].enabled allows sample.echo
    //    even though global mcp_tool_enablement is empty.
    const described = await bridgeRequest({ op: 'describe', name: 'sample.echo' }, sender);
    expect(described).toMatchObject({ name: 'sample.echo' });

    const called = await bridgeRequest({ op: 'call', name: 'sample.echo', args: {} }, sender);
    expect(called).toMatchObject({ isToolError: false });
    expect(callToolSpy).toHaveBeenCalledWith('sample.echo', {}, undefined, {
      'dreamwalk/confirmUnknown': true,
      'dreamwalk/executionMode': 'manual',
      'dreamwalk/providerKey': 'bridge:loopback',
      'dreamwalk/scopeUrl': 'chrome-extension://ext-id/options/index.html',
    });
  });
});
