import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const storageListeners: Array<(changes: Record<string, unknown>, area: string) => void> = [];

function createDeferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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

describe('protocol-service mode-switch TOCTOU race and cross-tab trace isolation', () => {
  it('rejects stale bridgeRequest when mcpBridgeMode changes while storage.get is pending', async () => {
    const getDeferred = createDeferred<{ mcpBridgeMode?: string }>();
    const nativeClose = vi.fn();
    const connectSpy = vi.fn();

    vi.stubGlobal('chrome', {
      runtime: {
        id: 'ext-id',
        getURL: (p: string) => `chrome-extension://ext-id/${p}`,
      },
      storage: {
        local: {
          get: vi.fn((keys: string | string[]) => {
            if (keys === 'mcpBridgeMode') return getDeferred.promise;
            return Promise.resolve({});
          }),
        },
        onChanged: {
          addListener: (fn: (changes: Record<string, unknown>, area: string) => void) => {
            storageListeners.push(fn);
          },
        },
      },
    });

    vi.doMock('../../chrome-extension/src/background/native-transport', () => ({
      NativeMessagingTransport: class {
        close = nativeClose;
        exchange = vi.fn();
      },
      installationToken: async () => 'k9p2m7x4q1v6b5n0c8d2e9r7t3y1w4z6a8f3',
    }));

    vi.doMock('../../packages/core-protocol/src/client', () => ({
      McpClient: class {
        connect = connectSpy;
        listTools = vi.fn();
        callTool = vi.fn();
      },
    }));

    const { bridgeRequest } = await import('../../chrome-extension/src/background/protocol-service');

    const pendingReq = bridgeRequest({ op: 'list', turnId: 't1' }, {
      id: 'ext-id',
      tab: { id: 10 },
    } as chrome.runtime.MessageSender);

    // Flip bridge mode while chrome.storage.local.get('mcpBridgeMode') is still in flight
    for (const listener of storageListeners) {
      listener({ mcpBridgeMode: { oldValue: 'native', newValue: 'loopback' } }, 'local');
    }
    getDeferred.resolve({ mcpBridgeMode: 'native' });

    await expect(pendingReq).rejects.toThrow(/Bridge mode changed/i);
    expect(connectSpy).not.toHaveBeenCalled();
    expect(nativeClose).not.toHaveBeenCalled();
  });

  it('closes native transport if mode switches during connect() and does not leak it', async () => {
    const connectDeferred = createDeferred<void>();
    const nativeClose = vi.fn();
    const listToolsSpy = vi.fn();

    vi.stubGlobal('chrome', {
      runtime: {
        id: 'ext-id',
        getURL: (p: string) => `chrome-extension://ext-id/${p}`,
      },
      storage: {
        local: {
          get: vi.fn(async (keys: string | string[]) => {
            if (keys === 'mcpBridgeMode') return { mcpBridgeMode: 'native' };
            return {};
          }),
        },
        onChanged: {
          addListener: (fn: (changes: Record<string, unknown>, area: string) => void) => {
            storageListeners.push(fn);
          },
        },
      },
    });

    vi.doMock('../../chrome-extension/src/background/native-transport', () => ({
      NativeMessagingTransport: class {
        close = nativeClose;
        exchange = vi.fn();
      },
      installationToken: async () => 'k9p2m7x4q1v6b5n0c8d2e9r7t3y1w4z6a8f3',
    }));

    vi.doMock('../../packages/core-protocol/src/client', () => ({
      McpClient: class {
        connect = () => connectDeferred.promise;
        listTools = listToolsSpy;
        callTool = vi.fn();
      },
    }));

    const { bridgeRequest } = await import('../../chrome-extension/src/background/protocol-service');

    const req = bridgeRequest({ op: 'list', turnId: 't-stale' }, {
      id: 'ext-id',
      tab: { id: 1 },
    } as chrome.runtime.MessageSender);

    await vi.waitFor(() => expect(storageListeners).toHaveLength(1));
    // Wait a microtask so open() has constructed NativeMessagingTransport
    await Promise.resolve();
    await Promise.resolve();

    for (const listener of storageListeners) {
      listener({ mcpBridgeMode: { oldValue: 'native', newValue: 'off' } }, 'local');
    }
    connectDeferred.resolve();

    await expect(req).rejects.toThrow(/Bridge mode changed/i);
    expect(nativeClose).toHaveBeenCalled();
    expect(listToolsSpy).not.toHaveBeenCalled();
  });

  it('preserves cached loopback connection on ProtocolError timeout (-32001) and clears it on transport errors', async () => {
    const actualClient = await vi.importActual<typeof import('../../packages/core-protocol/src/client')>(
      '../../packages/core-protocol/src/client',
    );
    const connectSpy = vi.fn(async () => {});
    const listToolsSpy = vi.fn(async () => ({
      catalog: {
        manifest: () => [],
        describe_tool: ({ name }: { name: string }) => ({ name, annotations: { readOnlyHint: true } }),
      },
      warnings: [],
    }));
    const callToolSpy = vi
      .fn()
      .mockRejectedValueOnce(new actualClient.ProtocolError('MCP request timed out after 300000ms', -32001))
      .mockRejectedValueOnce(new actualClient.ProtocolError('HTTP 502'));

    vi.stubGlobal('chrome', {
      runtime: {
        id: 'ext-id',
        getURL: (p: string) => `chrome-extension://ext-id/${p}`,
      },
      storage: {
        local: {
          get: vi.fn(async (keys: string | string[]) => {
            if (keys === 'mcpBridgeMode') return { mcpBridgeMode: 'loopback' };
            return {
              mcp_tool_enablement: ['sample.ping'],
              mcpAllowedTools: ['sample.ping'],
              mcpBridgePolicies: {},
              mcpTrustedBridges: [],
            };
          }),
          set: vi.fn(async () => {}),
        },
        onChanged: {
          addListener: (fn: (changes: Record<string, unknown>, area: string) => void) => {
            storageListeners.push(fn);
          },
        },
      },
    });

    vi.doMock('../../chrome-extension/src/background/native-transport', () => ({
      NativeMessagingTransport: class {
        close = vi.fn();
        exchange = vi.fn();
      },
      installationToken: async () => 'k9p2m7x4q1v6b5n0c8d2e9r7t3y1w4z6a8f3',
    }));

    vi.doMock('../../packages/core-protocol/src/streamable-http', () => ({
      StreamableHttpTransport: class {
        close = vi.fn();
        exchange = vi.fn();
      },
    }));

    vi.doMock('../../packages/core-protocol/src/client', () => ({
      ProtocolError: actualClient.ProtocolError,
      McpClient: class {
        connect = connectSpy;
        listTools = listToolsSpy;
        callTool = callToolSpy;
      },
    }));

    const { bridgeRequest } = await import('../../chrome-extension/src/background/protocol-service');
    const sender = {
      id: 'ext-id',
      url: 'https://chatgpt.com/c/timeout-test',
      tab: { id: 1 },
    } as chrome.runtime.MessageSender;

    await expect(
      bridgeRequest(
        { op: 'call', name: 'sample.ping', args: {}, idempotencyKey: 'c1', executionMode: 'manual' },
        sender,
      ),
    ).rejects.toMatchObject({ code: -32001 });
    expect(connectSpy).toHaveBeenCalledTimes(1);
    expect(listToolsSpy).toHaveBeenCalledTimes(1);

    // Timeout must NOT tear down the cached loopback connection.
    await bridgeRequest({ op: 'list' }, sender);
    expect(connectSpy).toHaveBeenCalledTimes(1);
    expect(listToolsSpy).toHaveBeenCalledTimes(1);

    // Non-timeout transport/HTTP errors MUST still clear the connection and trigger reconnect.
    await expect(
      bridgeRequest(
        { op: 'call', name: 'sample.ping', args: {}, idempotencyKey: 'c2', executionMode: 'manual' },
        sender,
      ),
    ).rejects.toThrow(/HTTP 502/);
    await bridgeRequest({ op: 'list' }, sender);
    expect(connectSpy).toHaveBeenCalledTimes(2);
    expect(listToolsSpy).toHaveBeenCalledTimes(2);
  });
});

describe('browser-tools denylist enforcement and per-tab snapshot cache', () => {
  function setupBrowserToolsChrome(options: {
    denylist?: string[];
    tabsGetImpl: (tabId: number) => Promise<Partial<chrome.tabs.Tab>>;
    tabsQueryImpl?: (queryInfo: chrome.tabs.QueryInfo) => Promise<Array<Partial<chrome.tabs.Tab>>>;
    executeScriptImpl?: (details: unknown) => Promise<Array<{ result: unknown }>>;
  }) {
    const executeScript = vi.fn(options.executeScriptImpl ?? (async () => [{ result: null }]));
    const tabsGet = vi.fn(options.tabsGetImpl);
    const tabsQuery = vi.fn(options.tabsQueryImpl ?? (async () => []));
    vi.stubGlobal('chrome', {
      permissions: {
        contains: vi.fn(async () => true),
      },
      storage: {
        local: {
          get: vi.fn(async () => ({
            'browser-bridge-settings': {
              defaultAiPlatform: 'gemini',
              openBehavior: 'focus-existing',
              captureMode: 'article',
              captureTemplate: '{content}',
              autoSubmitCapture: false,
              browserToolsEnabled: true,
              browserControlEnabled: true,
              domainDenylist: options.denylist ?? [],
            },
          })),
          set: vi.fn(async () => {}),
          onChanged: {
            addListener: vi.fn(),
            removeListener: vi.fn(),
          },
        },
        onChanged: {
          addListener: vi.fn(),
          removeListener: vi.fn(),
        },
      },
      tabs: {
        get: tabsGet,
        query: tabsQuery,
        reload: vi.fn(async () => {}),
      },
      scripting: {
        executeScript,
      },
    });
    return { executeScript, tabsGet };
  }

  it('marks a failed interaction and an unmet wait as MCP failures even when injection resolves', async () => {
    setupBrowserToolsChrome({
      tabsGetImpl: async () => ({ id: 7, url: 'https://example.com/', status: 'complete' }),
      executeScriptImpl: async () => [{ result: { ok: false, matched: false, note: 'no match' } }],
    });
    const { executeBrowserTool } = await import('../../chrome-extension/src/background/browser-tools/index');
    const sender = {} as chrome.runtime.MessageSender;
    const action = await executeBrowserTool(
      'browser_interact_tab',
      { tabId: 7, action: 'click', selector: 'a' },
      sender,
    );
    const wait = await executeBrowserTool('browser_wait', { tabId: 7, wait: 'selector', value: 'a' }, sender);
    expect(action).toMatchObject({ isError: true });
    expect(wait).toMatchObject({ isError: true });
  });

  it('stops browser_wait url_substring immediately on mid-wait denylist redirect without leaking URL', async () => {
    vi.useFakeTimers();
    let polls = 0;
    const { executeScript } = setupBrowserToolsChrome({
      denylist: ['mail.google.com'],
      tabsGetImpl: async () => {
        polls++;
        if (polls <= 1) return { id: 7, url: 'https://example.com/start', status: 'complete' };
        return { id: 7, url: 'https://mail.google.com/secret-inbox', status: 'complete' };
      },
    });

    const { executeBrowserTool } = await import('../../chrome-extension/src/background/browser-tools/index');
    const pending = executeBrowserTool(
      'browser_wait',
      { tabId: 7, wait: 'url_substring', value: 'secret-inbox', timeout: 5000 },
      {} as chrome.runtime.MessageSender,
    );
    await vi.advanceTimersByTimeAsync(250);
    const res = await pending;

    expect(res.content[0].text).toContain('denylist');
    expect(res.content[0].text).not.toContain('secret-inbox');
    expect(res.content[0].text).not.toContain('mail.google.com');
    expect(executeScript).not.toHaveBeenCalled();
  });

  it('blocks browser_wait load and selector if tab navigates onto a denylisted host', async () => {
    let calls = 0;
    const { executeScript } = setupBrowserToolsChrome({
      denylist: ['bank.example'],
      tabsGetImpl: async () => {
        calls++;
        if (calls === 1) return { id: 8, url: 'https://example.com', status: 'loading' };
        return { id: 8, url: 'https://bank.example/account', status: 'complete' };
      },
    });

    const { executeBrowserTool } = await import('../../chrome-extension/src/background/browser-tools/index');
    const loadRes = await executeBrowserTool(
      'browser_wait',
      { tabId: 8, wait: 'load', timeout: 2000 },
      {} as chrome.runtime.MessageSender,
    );
    expect(loadRes.content[0].text).toContain('denylist');
    expect(loadRes.content[0].text).not.toContain('bank.example');

    calls = 0;
    const selRes = await executeBrowserTool(
      'browser_wait',
      { tabId: 8, wait: 'selector', value: '#balance', timeout: 2000 },
      {} as chrome.runtime.MessageSender,
    );
    expect(selRes.content[0].text).toContain('denylist');
    expect(executeScript).not.toHaveBeenCalled();
  });

  it('blocks readTabRaw and browser_snapshot_tab when waitForComplete lands on a denylisted host', async () => {
    let step = 0;
    const { executeScript } = setupBrowserToolsChrome({
      denylist: ['private.internal'],
      tabsGetImpl: async () => {
        step++;
        if (step % 2 === 1) return { id: 9, url: 'https://example.com/redir', status: 'loading' };
        return { id: 9, url: 'https://private.internal/secret', status: 'complete' };
      },
    });

    const { readTabRaw, executeBrowserTool } =
      await import('../../chrome-extension/src/background/browser-tools/index');
    const readRes = await readTabRaw(9);
    expect(readRes.ok).toBe(false);
    if (!readRes.ok) expect(readRes.error).toContain('denylist');

    const snapRes = await executeBrowserTool('browser_snapshot_tab', { tabId: 9 }, {} as chrome.runtime.MessageSender);
    expect(snapRes).toMatchObject({ isError: true });
    expect(snapRes.content[0].text).toContain('denylist');
    expect(executeScript).not.toHaveBeenCalled();
  });

  it('redacts Final URL to (restricted) in browser_interact_tab when final tab is denylisted', async () => {
    let step = 0;
    setupBrowserToolsChrome({
      denylist: ['secret.corp'],
      tabsGetImpl: async () => {
        step++;
        if (step === 1) return { id: 12, url: 'https://example.com', status: 'complete' };
        return { id: 12, url: 'https://secret.corp/token', status: 'complete' };
      },
      executeScriptImpl: async () => [{ result: { ok: true, note: 'clicked', urlChanged: false } }],
    });

    const { executeBrowserTool } = await import('../../chrome-extension/src/background/browser-tools/index');
    const res = await executeBrowserTool(
      'browser_interact_tab',
      { tabId: 12, action: 'click', selector: 'a' },
      {} as chrome.runtime.MessageSender,
    );
    expect(res.content[0].text).toContain('Final URL: (restricted)');
    expect(res.content[0].text).not.toContain('secret.corp');
  });

  it('tracks snapshot hashes per tab so alternating tabs still deduplicates Tab 1', async () => {
    setupBrowserToolsChrome({
      denylist: [],
      tabsGetImpl: async (tabId: number) => ({
        id: tabId,
        url: tabId === 1 ? 'https://one.example' : 'https://two.example',
        status: 'complete',
      }),
      executeScriptImpl: async (details: any) => {
        const isOne = details.target.tabId === 1;
        return [
          {
            result: {
              title: isOne ? 'Tab One' : 'Tab Two',
              url: isOne ? 'https://one.example' : 'https://two.example',
              elements: [{ index: 0, tag: 'button', type: 'button', label: isOne ? 'OneBtn' : 'TwoBtn' }],
            },
          },
        ];
      },
    });

    const { executeBrowserTool } = await import('../../chrome-extension/src/background/browser-tools/index');
    const firstOne = await executeBrowserTool('browser_snapshot_tab', { tabId: 1 }, {} as chrome.runtime.MessageSender);
    const firstTwo = await executeBrowserTool('browser_snapshot_tab', { tabId: 2 }, {} as chrome.runtime.MessageSender);
    const secondOne = await executeBrowserTool(
      'browser_snapshot_tab',
      { tabId: 1 },
      {} as chrome.runtime.MessageSender,
    );

    expect(firstOne.content[0].text).not.toContain('Snapshot unchanged');
    expect(firstTwo.content[0].text).not.toContain('Snapshot unchanged');
    expect(secondOne).not.toMatchObject({ isError: true });
    expect(secondOne.content[0].text).toContain('Snapshot unchanged');
  });

  it('checks pendingUrl in tabBlockedReason', async () => {
    setupBrowserToolsChrome({
      denylist: ['blocked.example'],
      tabsGetImpl: async () => ({ id: 1, url: 'https://safe.example', status: 'complete' }),
    });
    const { tabBlockedReason } = await import('../../chrome-extension/src/background/browser-tools/index');
    expect(
      tabBlockedReason(
        { id: 1, url: 'https://safe.example', pendingUrl: 'https://sub.blocked.example/x' } as chrome.tabs.Tab,
        ['blocked.example'],
      ),
    ).toContain('denylist');
    expect(
      tabBlockedReason(
        { id: 1, url: 'https://safe.example', pendingUrl: 'https://other.example/x' } as chrome.tabs.Tab,
        ['blocked.example'],
      ),
    ).toBeNull();
  });

  it('browser_get_selection prefers sender.tab.id over active tab when tabId is omitted', async () => {
    const senderUrl = ['https', '://', 'sender.example'].join('');
    const focusedUrl = ['https', '://', 'focused.example'].join('');
    const tabsQueryImpl = vi.fn(async () => [{ id: 99, url: focusedUrl, status: 'complete' }]);
    setupBrowserToolsChrome({
      denylist: [],
      tabsGetImpl: async (tabId: number) => ({
        id: tabId,
        url: tabId === 42 ? senderUrl : focusedUrl,
        status: 'complete',
      }),
      tabsQueryImpl: tabsQueryImpl as any,
      executeScriptImpl: async (details: any) => {
        const isSender = details.target.tabId === 42;
        return [
          {
            result: {
              title: isSender ? 'Sender Tab' : 'Focused Tab',
              url: isSender ? senderUrl : focusedUrl,
              selection: isSender ? 'sender selection' : 'focused selection',
            },
          },
        ];
      },
    });

    const { executeBrowserTool } = await import('../../chrome-extension/src/background/browser-tools/index');
    const senderRes = await executeBrowserTool('browser_get_selection', {}, {
      tab: { id: 42 },
    } as chrome.runtime.MessageSender);
    expect(senderRes.content[0].text).toContain('sender selection');
    expect(senderRes.content[0].text).toContain('Sender Tab');
    expect(tabsQueryImpl).not.toHaveBeenCalled();

    const fallbackRes = await executeBrowserTool('browser_get_selection', {}, {} as chrome.runtime.MessageSender);
    expect(fallbackRes.content[0].text).toContain('focused selection');
    expect(tabsQueryImpl).toHaveBeenCalledWith({ active: true, currentWindow: true });
  });
});
