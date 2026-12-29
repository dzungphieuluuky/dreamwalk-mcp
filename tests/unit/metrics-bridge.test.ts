// @vitest-environment jsdom
import http from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LEGACY,
  McpClient,
  type RpcRequest,
  type ServerInfo,
  type Transport,
  type Version,
} from '../../packages/core-protocol/src/client';
import { StreamableHttpTransport } from '../../packages/core-protocol/src/streamable-http';
import { McpSession } from '../../chrome-extension/src/mcpclient/session';
import type { DomHubEvent, DomHubOptions } from '../../pages/content/src/core/dom-hub';

interface MetricsCapableServerInfo extends ServerInfo {
  metricsSupported?: boolean;
}

interface MetricsCapableClient {
  connect(): Promise<void>;
  getServerInfo(): MetricsCapableServerInfo | undefined;
  notify(method: string, params: Record<string, unknown>): Promise<void> | void;
}

interface MetricsCapableSession extends McpSession {
  sendMetrics(payload: Record<string, unknown>): Promise<boolean>;
}

interface MetricsCollector {
  onClientMetrics(payload: unknown): void;
  snapshot(): {
    totals: {
      requests: number;
      toolCalls: number;
      errors: number;
      toolErrors: number;
      rpcErrors: number;
      httpErrors: number;
      errorRate: number;
      inputChars: number;
      outputChars: number;
      inputTokensEst: number;
      outputTokensEst: number;
      tokensSavedEst: number;
      policyBlocks?: number;
    };
    latency: {
      avgMs: number;
      p50Ms: number;
      p95Ms: number;
      p99Ms: number;
      maxMs: number;
      count: number;
    };
    ttft: {
      count: number;
      latestMs: number;
      latestTokensPerSec: number;
      latestContextTokens: number;
    };
    tools: Array<{
      name: string;
      provider: string;
      builtin: boolean;
      calls: number;
      ok: number;
      toolErrors: number;
      rpcErrors: number;
      inputChars: number;
      outputChars: number;
      inputTokensEst: number;
      outputTokensEst: number;
      totalDurationMs: number;
    }>;
    buckets: Array<{
      ts: number;
      tokensSavedEst: number;
      [key: string]: unknown;
    }>;
    events: Array<{
      kind?: string;
      name?: string;
      provider?: string;
      status?: string | number;
      reason?: string;
      subReason?: string;
      errorCode?: string;
      [key: string]: unknown;
    }>;
  };
  reset(): void;
  close(): void;
}

interface MetricsModule {
  estimateTokens(chars: number): number;
  createMetricsCollector(opts?: { now?: () => number; tickMs?: number }): MetricsCollector;
}

interface ProxyLogger {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

interface DreamwalkServerManagerInstance {
  readonly metrics?: MetricsCollector;
  handleRequest(request: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
}

interface DreamwalkServerManagerCtor {
  new (opts?: { logger?: ProxyLogger; metrics?: boolean | MetricsCollector }): DreamwalkServerManagerInstance;
}

interface ProxyServerHandle {
  server: http.Server;
  start(): Promise<{ host: string; port: number; endpoint: string }>;
  close(): Promise<void>;
}

interface TransportsModule {
  createProxyServer(opts: {
    manager: DreamwalkServerManagerInstance;
    host?: string;
    port?: number;
    outputTransport?: 'sse' | 'streamableHttp' | 'ws';
    logger?: ProxyLogger;
  }): ProxyServerHandle;
}

interface MetricsObserverOptions {
  now?: () => number;
  emit?: (payload: Record<string, unknown>) => void;
  subscribeDom?: (listener: (event: DomHubEvent) => void, options?: DomHubOptions) => () => void;
  isHostBusy?: () => boolean;
  readContextTokens?: () => number | undefined;
  site?: string;
  adapter?: string;
  settleDebounceMs?: number;
  ttftTimeoutMs?: number;
}

interface MetricsObserverInstance {
  markPromptSubmitted(source: 'auto' | 'manual'): void;
  cancelPending(): void;
  dispose(): void;
}

interface MetricsObserverModule {
  MetricsObserver: new (options: MetricsObserverOptions) => MetricsObserverInstance;
  reportDeliveryMetrics(payload: {
    rawChars: number;
    deliveredChars: number;
    sessionEstTokens?: number;
    deliveryMode?: string;
  }): void;
}

async function loadMetrics(): Promise<MetricsModule> {
  return (await import(pathToFileURL(resolve('scripts/proxy/metrics.mjs')).href)) as MetricsModule;
}

async function loadServerManager(): Promise<{ DreamwalkServerManager: DreamwalkServerManagerCtor }> {
  return (await import(pathToFileURL(resolve('scripts/proxy/server-manager.mjs')).href)) as {
    DreamwalkServerManager: DreamwalkServerManagerCtor;
  };
}

async function loadTransports(): Promise<TransportsModule> {
  return (await import(pathToFileURL(resolve('scripts/proxy/transports.mjs')).href)) as TransportsModule;
}

async function loadMetricsObserverModule(): Promise<MetricsObserverModule> {
  // Dynamic non-literal specifier keeps Vitest collecting sibling suites during TDD red phase.
  const specifier = '../../pages/content/src/services/metrics-observer';
  return (await import(specifier)) as MetricsObserverModule;
}

function createSilentLogger(): ProxyLogger {
  return { info: () => {}, warn: () => {}, error: () => {} };
}

function makeChildListEvent(target: Node, addedNodes: Node[] = []): DomHubEvent {
  const record = {
    type: 'childList',
    target,
    addedNodes: addedNodes as unknown as NodeList,
    removedNodes: [] as unknown as NodeList,
    previousSibling: null,
    nextSibling: null,
    attributeName: null,
    attributeNamespace: null,
    oldValue: null,
  } as MutationRecord;
  return {
    records: [record],
    addedNodes: new Set(addedNodes),
    changedTargets: new Set([target]),
  };
}

function makeChromeStub(sendMessage = vi.fn(async () => ({ ok: true }))) {
  return {
    storage: {
      session: {
        get: vi.fn(async () => ({})),
      },
    },
    runtime: {
      sendMessage,
      lastError: undefined as { message: string } | undefined,
    },
  };
}

const collectors: MetricsCollector[] = [];
const managers: DreamwalkServerManagerInstance[] = [];
const servers: ProxyServerHandle[] = [];
const sessions: McpSession[] = [];
let originalChromeDescriptor: PropertyDescriptor | undefined;
let originalFetch: typeof globalThis.fetch | undefined;

beforeEach(() => {
  originalChromeDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  Object.defineProperty(globalThis, 'chrome', {
    configurable: true,
    writable: true,
    value: makeChromeStub(),
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.body.innerHTML = '';

  while (sessions.length > 0) {
    await sessions
      .pop()!
      .disconnect()
      .catch(() => {});
  }
  while (servers.length > 0) {
    await servers
      .pop()!
      .close()
      .catch(() => {});
  }
  while (managers.length > 0) {
    await managers
      .pop()!
      .close()
      .catch(() => {});
  }
  while (collectors.length > 0) {
    collectors.pop()!.close();
  }

  if (originalFetch) {
    globalThis.fetch = originalFetch;
    originalFetch = undefined;
  }

  if (originalChromeDescriptor) {
    Object.defineProperty(globalThis, 'chrome', originalChromeDescriptor);
  } else {
    delete (globalThis as { chrome?: unknown }).chrome;
  }
});

describe('McpClient metrics capability and notify()', () => {
  it('captures _meta["dreamwalk/metrics"]: true onto getServerInfo().metricsSupported and leaves undefined when absent', async () => {
    const withMetricsTransport: Transport = {
      exchange: vi.fn(async (request: RpcRequest) => {
        if (request.method === 'initialize') {
          return {
            jsonrpc: '2.0',
            id: request.id,
            result: {
              protocolVersion: LEGACY,
              capabilities: { tools: {} },
              serverInfo: { name: 'dreamwalk-proxy', version: '1.0.0' },
              _meta: { 'dreamwalk/metrics': true },
            },
          };
        }
        return { jsonrpc: '2.0', id: request.id, result: { tools: [] } };
      }),
    };
    const withoutMetricsTransport: Transport = {
      exchange: vi.fn(async (request: RpcRequest) => {
        if (request.method === 'initialize') {
          return {
            jsonrpc: '2.0',
            id: request.id,
            result: {
              protocolVersion: LEGACY,
              capabilities: { tools: {} },
              serverInfo: { name: 'plain-server', version: '1.0.0' },
            },
          };
        }
        return { jsonrpc: '2.0', id: request.id, result: { tools: [] } };
      }),
    };

    const enabled = new McpClient('enabled', withMetricsTransport, undefined, { skipDiscover: true });
    await enabled.connect();
    expect((enabled.getServerInfo() as MetricsCapableServerInfo | undefined)?.metricsSupported).toBe(true);

    const disabled = new McpClient('disabled', withoutMetricsTransport, undefined, { skipDiscover: true });
    await disabled.connect();
    expect((disabled.getServerInfo() as MetricsCapableServerInfo | undefined)?.metricsSupported).toBeUndefined();
  });

  it('sends JSON-RPC notifications with id === undefined when connected', async () => {
    const seen: Array<{ request: RpcRequest; version: Version }> = [];
    const transport: Transport = {
      exchange: vi.fn(async (request: RpcRequest, version: Version) => {
        seen.push({ request, version });
        if (request.method === 'initialize') {
          return {
            jsonrpc: '2.0',
            id: request.id,
            result: {
              protocolVersion: LEGACY,
              capabilities: { tools: {} },
              serverInfo: { name: 'dreamwalk-proxy', version: '1.0.0' },
              _meta: { 'dreamwalk/metrics': true },
            },
          };
        }
        return undefined;
      }),
    };

    const client = new McpClient('proxy', transport, undefined, {
      skipDiscover: true,
    }) as unknown as MetricsCapableClient;
    await client.connect();
    seen.length = 0;

    expect(typeof client.notify).toBe('function');
    const payload = { kind: 'llm_turn', site: 'chatgpt.com', ttftMs: 220 };
    await client.notify('notifications/dreamwalk/metrics', payload);

    expect(seen).toHaveLength(1);
    expect(seen[0]!.request.jsonrpc).toBe('2.0');
    expect(seen[0]!.request.id).toBeUndefined();
    expect(seen[0]!.request.method).toBe('notifications/dreamwalk/metrics');
    expect(seen[0]!.request.params).toEqual(payload);
    expect(seen[0]!.version).toBe(LEGACY);
  });

  it('treats notify() as a safe no-op when not connected', async () => {
    const exchange = vi.fn(async () => undefined);
    const client = new McpClient('proxy', { exchange }, undefined, {
      skipDiscover: true,
    }) as unknown as MetricsCapableClient;

    expect(typeof client.notify).toBe('function');
    await expect(
      Promise.resolve(client.notify('notifications/dreamwalk/metrics', { kind: 'llm_turn', ttftMs: 100 })),
    ).resolves.toBeUndefined();
    expect(exchange).not.toHaveBeenCalled();
  });
});

describe('McpSession.sendMetrics()', () => {
  beforeEach(() => {
    // Strip jsdom's cross-realm AbortSignal before handing requests to Node's undici fetch.
    originalFetch = globalThis.fetch;
    const realFetch = originalFetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (!init?.signal) return realFetch(input, init);
      const { signal: _signal, ...rest } = init;
      return realFetch(input, rest);
    }) as typeof globalThis.fetch;
  });

  async function startProxy(outputTransport: 'streamableHttp' | 'sse', metrics = true) {
    const { DreamwalkServerManager } = await loadServerManager();
    const { createProxyServer } = await loadTransports();
    const manager = new DreamwalkServerManager({ logger: createSilentLogger(), metrics });
    managers.push(manager);
    const proxy = createProxyServer({
      manager,
      host: '127.0.0.1',
      port: 0,
      outputTransport,
      logger: createSilentLogger(),
    });
    servers.push(proxy);
    const { port } = await proxy.start();
    const uri = outputTransport === 'streamableHttp' ? `http://127.0.0.1:${port}/mcp` : `http://127.0.0.1:${port}/sse`;
    const type = outputTransport === 'streamableHttp' ? ('streamable-http' as const) : ('sse' as const);
    return { manager, proxy, port, uri, type };
  }

  it.each(['streamableHttp', 'sse'] as const)(
    'delivers metrics to local proxy over %s and returns true',
    async outputTransport => {
      const { manager, uri, type } = await startProxy(outputTransport, true);
      const session = new McpSession() as MetricsCapableSession;
      sessions.push(session);
      await session.connect({ uri, type });

      expect(typeof session.sendMetrics).toBe('function');
      const sent = await session.sendMetrics({
        kind: 'llm_turn',
        site: 'chatgpt.com',
        adapter: 'ChatGPT',
        ttftMs: 310,
        estOutputTokens: 80,
        tokensPerSec: 40,
      });
      expect(sent).toBe(true);

      await expect.poll(() => manager.metrics!.snapshot().ttft.count, { timeout: 2_000 }).toBe(1);
      expect(manager.metrics!.snapshot().ttft.latestMs).toBe(310);
    },
  );

  it('returns false and sends no request when proxy does not advertise dreamwalk/metrics', async () => {
    const { proxy, uri, type } = await startProxy('streamableHttp', false);
    const session = new McpSession() as MetricsCapableSession;
    sessions.push(session);
    await session.connect({ uri, type });

    const requestCount = { value: 0 };
    proxy.server.on('request', () => {
      requestCount.value += 1;
    });

    expect(typeof session.sendMetrics).toBe('function');
    const sent = await session.sendMetrics({
      kind: 'llm_turn',
      site: 'chatgpt.com',
      adapter: 'ChatGPT',
      ttftMs: 310,
      estOutputTokens: 80,
      tokensPerSec: 40,
    });
    expect(sent).toBe(false);
    expect(requestCount.value).toBe(0);
  });

  it('returns false without emitting a connection drop or disconnecting when notification fails', async () => {
    const { uri, type } = await startProxy('streamableHttp', true);
    const session = new McpSession() as MetricsCapableSession;
    sessions.push(session);

    const statusChanges: Array<{ isConnected: boolean; dropped?: boolean }> = [];
    session.on('connection:status-changed', event => statusChanges.push(event));
    await session.connect({ uri, type });
    statusChanges.length = 0;

    const origExchange = StreamableHttpTransport.prototype.exchange;
    vi.spyOn(StreamableHttpTransport.prototype, 'exchange').mockImplementation(function (
      this: StreamableHttpTransport,
      request: RpcRequest,
      version: Version,
    ) {
      if (request.method === 'notifications/dreamwalk/metrics') {
        return Promise.reject(new Error('network blip'));
      }
      return origExchange.call(this, request, version);
    });

    expect(typeof session.sendMetrics).toBe('function');
    const sent = await session.sendMetrics({
      kind: 'llm_turn',
      site: 'chatgpt.com',
      adapter: 'ChatGPT',
      ttftMs: 180,
    });
    expect(sent).toBe(false);
    expect(statusChanges).toEqual([]);
    expect(session.isConnected()).toBe(true);
  });
});

describe('metrics.mjs Phase 2 onClientMetrics kinds', () => {
  it('handles kind: "delivery" by recording tokensSavedEst without incrementing ttft, requests, or errors', async () => {
    const { createMetricsCollector, estimateTokens } = await loadMetrics();
    const clock = 1_700_000_000_000;
    const collector = createMetricsCollector({ now: () => clock });
    collectors.push(collector);

    collector.onClientMetrics({
      kind: 'delivery',
      site: 'chatgpt.com',
      adapter: 'ChatGPT',
      rawChars: 6000,
      deliveredChars: 1500,
      sessionEstTokens: 500,
      deliveryMode: 'file',
    });

    const expectedSaved = estimateTokens(6000) - estimateTokens(1500);
    expect(expectedSaved).toBe(1500);

    const snap = collector.snapshot();
    expect(snap.totals.tokensSavedEst).toBe(1500);
    expect(snap.buckets.some(b => b.tokensSavedEst === 1500)).toBe(true);
    expect(snap.events.some(e => e.kind === 'delivery')).toBe(true);
    expect(snap.ttft.count).toBe(0);
    expect(snap.totals.requests).toBe(0);
    expect(snap.totals.errors).toBe(0);
  });

  it('handles kind: "local_tool" success and error outcomes as browser-provider tools', async () => {
    const { createMetricsCollector, estimateTokens } = await loadMetrics();
    const clock = 1_700_000_000_000;
    const collector = createMetricsCollector({ now: () => clock });
    collectors.push(collector);

    collector.onClientMetrics({
      kind: 'local_tool',
      name: 'browser_read_tab',
      site: 'chatgpt.com',
      adapter: 'ChatGPT',
      ok: true,
      durationMs: 45,
      inputChars: 90,
      outputChars: 900,
    });

    const snapOk = collector.snapshot();
    expect(snapOk.totals.requests).toBe(1);
    expect(snapOk.totals.toolCalls).toBe(1);
    expect(snapOk.totals.errors).toBe(0);
    expect(snapOk.totals.toolErrors).toBe(0);
    expect(snapOk.latency.count).toBe(1);
    expect(snapOk.latency.avgMs).toBe(45);
    expect(snapOk.totals.inputTokensEst).toBe(estimateTokens(90));
    expect(snapOk.totals.outputTokensEst).toBe(estimateTokens(900));
    expect(snapOk.tools).toContainEqual(
      expect.objectContaining({
        name: 'browser_read_tab',
        provider: 'browser',
        builtin: false,
        calls: 1,
        ok: 1,
        toolErrors: 0,
      }),
    );
    expect(snapOk.events.some(e => e.kind === 'tool' && e.name === 'browser_read_tab')).toBe(true);

    collector.onClientMetrics({
      kind: 'local_tool',
      name: 'browser_read_tab',
      site: 'chatgpt.com',
      adapter: 'ChatGPT',
      ok: false,
      errorCode: 'TOOL_ERROR',
      durationMs: 15,
      inputChars: 30,
      outputChars: 0,
    });

    const snapErr = collector.snapshot();
    expect(snapErr.totals.requests).toBe(2);
    expect(snapErr.totals.toolCalls).toBe(2);
    expect(snapErr.totals.errors).toBe(1);
    expect(snapErr.totals.toolErrors).toBe(1);
  });

  it('handles kind: "policy_block" without counting as an error and zeroes policyBlocks on reset()', async () => {
    const { createMetricsCollector } = await loadMetrics();
    const clock = 1_700_000_000_000;
    const collector = createMetricsCollector({ now: () => clock });
    collectors.push(collector);

    collector.onClientMetrics({
      kind: 'policy_block',
      name: 'dreamwalk.sh',
      site: 'chatgpt.com',
      adapter: 'ChatGPT',
      reason: 'approval',
      subReason: 'policy_denied',
    });

    const snap = collector.snapshot();
    expect(snap.totals.policyBlocks).toBe(1);
    expect(snap.totals.errors).toBe(0);
    expect(snap.totals.errorRate).toBe(0);
    expect(snap.events).toContainEqual(
      expect.objectContaining({
        kind: 'policy_block',
        name: 'dreamwalk.sh',
        status: 'blocked',
        reason: 'approval',
      }),
    );

    collector.reset();
    expect(collector.snapshot().totals.policyBlocks).toBe(0);
  });
});

describe('MetricsObserver and reportDeliveryMetrics', () => {
  function setupObserver(overrides: Partial<MetricsObserverOptions> = {}) {
    let clock = 1_000;
    let busy = true;
    const emitted: Array<Record<string, unknown>> = [];
    const subscriptions: Array<{
      listener: (event: DomHubEvent) => void;
      options?: DomHubOptions;
      unsubscribed: boolean;
      unsub: ReturnType<typeof vi.fn>;
    }> = [];

    const subscribeDom = vi.fn((listener: (event: DomHubEvent) => void, options?: DomHubOptions) => {
      const entry = {
        listener,
        options,
        unsubscribed: false,
        unsub: vi.fn(),
      };
      entry.unsub.mockImplementation(() => {
        entry.unsubscribed = true;
      });
      subscriptions.push(entry);
      return entry.unsub;
    });

    const fireDom = (event: DomHubEvent) => {
      for (const sub of [...subscriptions]) {
        if (!sub.unsubscribed) sub.listener(event);
      }
    };

    const options: MetricsObserverOptions = {
      now: () => clock,
      emit: payload => emitted.push(payload),
      subscribeDom,
      isHostBusy: () => busy,
      readContextTokens: () => 2048,
      site: 'chatgpt.com',
      adapter: 'ChatGPT',
      settleDebounceMs: 500,
      ttftTimeoutMs: 30_000,
      ...overrides,
    };

    return {
      options,
      emitted,
      subscriptions,
      subscribeDom,
      fireDom,
      getClock: () => clock,
      advance: (ms: number) => {
        clock += ms;
        vi.advanceTimersByTime(ms);
      },
      setBusy: (next: boolean) => {
        busy = next;
      },
    };
  }

  it('captures TTFT via immediate DomHub subscription, unsubscribes immediately on T1, and excludes settle debounce from generationMs', async () => {
    vi.useFakeTimers();
    const { MetricsObserver } = await loadMetricsObserverModule();
    const h = setupObserver({ settleDebounceMs: 500 });
    const observer = new MetricsObserver(h.options);

    observer.markPromptSubmitted('auto');
    expect(h.subscriptions.some(s => s.options?.immediate === true && !s.unsubscribed)).toBe(true);
    const immediateSub = h.subscriptions.find(s => s.options?.immediate === true)!;

    // First non-empty assistant chunk arrives at t0 + 250ms (T1).
    h.advance(250);
    const assistant = document.createElement('div');
    assistant.dataset.messageAuthorRole = 'assistant';
    const firstText = 'Hello from assistant! ';
    assistant.textContent = firstText;
    document.body.appendChild(assistant);
    h.fireDom(makeChildListEvent(document.body, [assistant]));

    expect(immediateSub.unsubscribed).toBe(true);

    // Second chunk arrives 400ms after T1 (lastTokenAt = t0 + 650ms).
    h.advance(400);
    const fullText = firstText + 'Here is the rest of the streaming reply for our test.';
    assistant.textContent = fullText;
    h.fireDom(makeChildListEvent(assistant));

    // Streaming stops; settle debounce (500ms) runs after lastTokenAt.
    h.setBusy(false);
    h.advance(500);

    expect(h.emitted).toHaveLength(1);
    const expectedTokens = Math.ceil(fullText.length / 4);
    expect(h.emitted[0]).toMatchObject({
      kind: 'llm_turn',
      site: 'chatgpt.com',
      adapter: 'ChatGPT',
      ttftMs: 250,
      generationMs: 400,
      estOutputTokens: expectedTokens,
      contextTokens: 2048,
    });
    expect(h.emitted[0]!.tokensPerSec).toBeCloseTo(expectedTokens / 0.4, 1);

    observer.dispose();
  });

  it('ignores mutations inside .function-block and #mcp-popover-portal', async () => {
    vi.useFakeTimers();
    const { MetricsObserver } = await loadMetricsObserverModule();
    const h = setupObserver();
    const observer = new MetricsObserver(h.options);

    const fnBlock = document.createElement('div');
    fnBlock.className = 'function-block';
    const portal = document.createElement('div');
    portal.id = 'mcp-popover-portal';
    document.body.append(fnBlock, portal);

    observer.markPromptSubmitted('manual');
    const immediateSub = h.subscriptions.find(s => s.options?.immediate === true)!;

    h.advance(100);
    const fakeAssistantInBlock = document.createElement('div');
    fakeAssistantInBlock.dataset.messageAuthorRole = 'assistant';
    fakeAssistantInBlock.textContent = 'Tool card content';
    fnBlock.appendChild(fakeAssistantInBlock);
    h.fireDom(makeChildListEvent(fnBlock, [fakeAssistantInBlock]));
    expect(immediateSub.unsubscribed).toBe(false);

    h.advance(50);
    const fakeAssistantInPortal = document.createElement('div');
    fakeAssistantInPortal.dataset.messageAuthorRole = 'assistant';
    fakeAssistantInPortal.textContent = 'Popover content';
    portal.appendChild(fakeAssistantInPortal);
    h.fireDom(makeChildListEvent(portal, [fakeAssistantInPortal]));
    expect(immediateSub.unsubscribed).toBe(false);

    // Real assistant node at t0 + 300ms should capture ttftMs === 300.
    h.advance(150);
    const realAssistant = document.createElement('div');
    realAssistant.dataset.messageAuthorRole = 'assistant';
    realAssistant.textContent = 'Real assistant text';
    document.body.appendChild(realAssistant);
    h.fireDom(makeChildListEvent(document.body, [realAssistant]));
    expect(immediateSub.unsubscribed).toBe(true);

    h.setBusy(false);
    h.advance(500);

    expect(h.emitted).toHaveLength(1);
    expect(h.emitted[0]!.ttftMs).toBe(300);

    observer.dispose();
  });

  it('deduplicates rapid double-triggers within 300ms so T0 is preserved', async () => {
    vi.useFakeTimers();
    const { MetricsObserver } = await loadMetricsObserverModule();
    const h = setupObserver();
    const observer = new MetricsObserver(h.options);

    observer.markPromptSubmitted('manual');
    h.advance(120);
    observer.markPromptSubmitted('manual');
    h.advance(130);

    const assistant = document.createElement('div');
    assistant.dataset.messageAuthorRole = 'assistant';
    assistant.textContent = 'Single measured turn';
    document.body.appendChild(assistant);
    h.fireDom(makeChildListEvent(document.body, [assistant]));

    h.setBusy(false);
    h.advance(500);

    expect(h.emitted).toHaveLength(1);
    expect(h.emitted[0]!.ttftMs).toBe(250);

    observer.dispose();
  });

  it('aborts pending and settling turns on cancelPending() without emitting', async () => {
    vi.useFakeTimers();
    const { MetricsObserver } = await loadMetricsObserverModule();
    const h = setupObserver();
    const observer = new MetricsObserver(h.options);

    // Abort before T1.
    observer.markPromptSubmitted('auto');
    h.advance(100);
    observer.cancelPending();
    const assistant1 = document.createElement('div');
    assistant1.dataset.messageAuthorRole = 'assistant';
    assistant1.textContent = 'Should not emit';
    document.body.appendChild(assistant1);
    h.fireDom(makeChildListEvent(document.body, [assistant1]));
    h.setBusy(false);
    h.advance(1_000);
    expect(h.emitted).toHaveLength(0);

    // Abort during settle debounce after T1.
    h.setBusy(true);
    observer.markPromptSubmitted('auto');
    h.advance(150);
    const assistant2 = document.createElement('div');
    assistant2.dataset.messageAuthorRole = 'assistant';
    assistant2.textContent = 'Halfway streamed';
    document.body.appendChild(assistant2);
    h.fireDom(makeChildListEvent(document.body, [assistant2]));
    h.setBusy(false);
    h.advance(200);
    observer.cancelPending();
    h.advance(1_000);
    expect(h.emitted).toHaveLength(0);

    observer.dispose();
  });

  it('disarms cleanly when ttftTimeoutMs expires without emitting', async () => {
    vi.useFakeTimers();
    const { MetricsObserver } = await loadMetricsObserverModule();
    const h = setupObserver({ ttftTimeoutMs: 5_000 });
    const observer = new MetricsObserver(h.options);

    observer.markPromptSubmitted('auto');
    const immediateSub = h.subscriptions.find(s => s.options?.immediate === true)!;
    h.advance(5_000);

    expect(immediateSub.unsubscribed).toBe(true);

    const lateAssistant = document.createElement('div');
    lateAssistant.dataset.messageAuthorRole = 'assistant';
    lateAssistant.textContent = 'Too late';
    document.body.appendChild(lateAssistant);
    h.fireDom(makeChildListEvent(document.body, [lateAssistant]));
    h.setBusy(false);
    h.advance(1_000);

    expect(h.emitted).toHaveLength(0);
    observer.dispose();
  });

  it('reportDeliveryMetrics emits a delivery payload via chrome.runtime.sendMessage', async () => {
    const { reportDeliveryMetrics } = await loadMetricsObserverModule();
    const sendMessage = vi.fn(async (_message?: unknown) => ({ ok: true }));
    Object.defineProperty(globalThis, 'chrome', {
      configurable: true,
      writable: true,
      value: makeChromeStub(sendMessage),
    });

    reportDeliveryMetrics({
      rawChars: 3000,
      deliveredChars: 900,
      sessionEstTokens: 300,
      deliveryMode: 'file',
    });

    expect(sendMessage).toHaveBeenCalledTimes(1);
    const serialized = JSON.stringify(sendMessage.mock.calls[0]?.[0]);
    expect(serialized).toContain('"kind":"delivery"');
    expect(serialized).toContain('"rawChars":3000');
    expect(serialized).toContain('"deliveredChars":900');
    expect(serialized).toContain('"sessionEstTokens":300');
    expect(serialized).toContain('"deliveryMode":"file"');
  });
});
