// @vitest-environment jsdom
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as mcpClientIndex from '../../chrome-extension/src/mcpclient/index';
import { McpSession as McpClient } from '../../chrome-extension/src/mcpclient/session';
import {
  McpClient as CoreMcpClient,
  ProtocolError,
  type RpcRequest,
  type Transport,
  type Version,
} from '../../packages/core-protocol/src/client';
import { StreamableHttpTransport } from '../../packages/core-protocol/src/streamable-http';
import * as connectionStoreModule from '../../pages/content/src/stores/appState';
import { useAppState } from '../../pages/content/src/stores/appState';
import { initialUserPreferences } from '../../pages/content/src/stores/appState';
import {
  buildCurrentInstructions,
  resetInstructionsSyncForTests,
} from '../../pages/content/src/components/sidebar/Instructions/instructionsService';
import { generateInstructionsCompact } from '../../pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact';

// Namespace-safe accessors for Phase 5 additions that may not exist yet on production modules.
type ResolveTransportFn = (uri: string, transportType?: string) => string;

interface Phase5CoreClient extends CoreMcpClient {}

interface Phase5PrimitivesResponse {
  tools: unknown[];
  resources: unknown[];
  prompts: unknown[];
  discoveryStatus?: {
    tools: 'ok' | 'unsupported' | 'failed';
    resources: 'ok' | 'unsupported' | 'failed';
    prompts: 'ok' | 'unsupported' | 'failed';
    warnings?: string[];
  };
  timestamp: number;
}

interface Phase5ConnectionSnapshot {
  status: 'connected' | 'disconnected' | 'connecting' | 'reconnecting' | 'error';
  isConnected: boolean;
  revision: number;
  uri: string;
  transport: string;
  error?: string;
  serverInfo?: { name?: string; version?: string; hostOs?: 'windows' | 'unix'; rtkAvailable?: boolean };
  discoveryStatus?: {
    tools: 'ok' | 'unsupported' | 'failed';
    resources: 'ok' | 'unsupported' | 'failed';
    prompts: 'ok' | 'unsupported' | 'failed';
    warnings?: string[];
  };
  timestamp: number;
}

interface Phase5ConnectionState {
  status: string;
  revision?: number;
  serverInfo?: { name?: string; version?: string; hostOs?: 'windows' | 'unix'; rtkAvailable?: boolean };
  discoveryStatus?: {
    tools: 'ok' | 'unsupported' | 'failed';
    resources: 'ok' | 'unsupported' | 'failed';
    prompts: 'ok' | 'unsupported' | 'failed';
    warnings?: string[];
  };
  error: string | null;
  lastConnectedAt: number | null;
  applyConnectionSnapshot?: (snapshot: Phase5ConnectionSnapshot) => boolean | void;
}

interface ServerManagerEntry {
  name: string;
  connected: boolean;
  discoveryStatus?: {
    tools?: 'ok' | 'unsupported' | 'failed';
    resources?: 'ok' | 'unsupported' | 'failed';
    prompts?: 'ok' | 'unsupported' | 'failed';
    warnings?: string[];
  };
}

interface DreamwalkServerManagerLike {
  servers: Map<string, ServerManagerEntry>;
  startAll(
    mcpServers: Record<string, { command: string; args?: string[]; env?: Record<string, string> }>,
  ): Promise<void>;
  handleRequest(request: Record<string, unknown>): Promise<{
    jsonrpc: '2.0';
    id?: number;
    result?: Record<string, unknown>;
    error?: { code: number; message: string };
  }>;
  _listOptional(entry: Record<string, unknown>, method: string, key: string): Promise<unknown>;
  close(): Promise<void>;
}

type DreamwalkServerManagerCtor = new (opts?: {
  logger?: { info?: (...a: unknown[]) => void; warn?: (...a: unknown[]) => void; error?: (...a: unknown[]) => void };
  version?: string;
  hostOs?: string;
  rtkAvailable?: boolean;
}) => DreamwalkServerManagerLike;

async function loadServerManager(): Promise<{
  DreamwalkServerManager: DreamwalkServerManagerCtor;
  probeRtkAvailable: (opts?: { timeoutMs?: number; env?: NodeJS.ProcessEnv; platform?: string }) => Promise<boolean>;
}> {
  return (await import(pathToFileURL(resolve('scripts/proxy/server-manager.mjs')).href)) as {
    DreamwalkServerManager: DreamwalkServerManagerCtor;
    probeRtkAvailable: (opts?: { timeoutMs?: number; env?: NodeJS.ProcessEnv; platform?: string }) => Promise<boolean>;
  };
}

function inlineServerArgs(script: string): string[] {
  return ['--input-type=module', '-e', script];
}

function stubNavigatorPlatform(platform: string, userAgent: string) {
  const originalPlatform = Object.getOwnPropertyDescriptor(window.navigator, 'platform');
  const originalUserAgent = Object.getOwnPropertyDescriptor(window.navigator, 'userAgent');
  const originalUaData = Object.getOwnPropertyDescriptor(window.navigator, 'userAgentData');

  Object.defineProperty(window.navigator, 'platform', { configurable: true, value: platform });
  Object.defineProperty(window.navigator, 'userAgent', { configurable: true, value: userAgent });
  Object.defineProperty(window.navigator, 'userAgentData', { configurable: true, value: undefined });

  return () => {
    if (originalPlatform) Object.defineProperty(window.navigator, 'platform', originalPlatform);
    if (originalUserAgent) Object.defineProperty(window.navigator, 'userAgent', originalUserAgent);
    if (originalUaData) Object.defineProperty(window.navigator, 'userAgentData', originalUaData);
  };
}

describe('Phase 5 · Transport, protocol negotiation, connection state, and discovery truthfulness', () => {
  const activeManagers: DreamwalkServerManagerLike[] = [];
  let restoreNavigator: (() => void) | undefined;

  beforeEach(() => {
    resetInstructionsSyncForTests();
    useAppState.setState({
      availableTools: [],
      enabledTools: new Set(),
      isLoadingEnablement: false,
      enablementError: null,
    });
    useAppState.setState({
      preferences: { ...initialUserPreferences },
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    restoreNavigator?.();
    restoreNavigator = undefined;
    while (activeManagers.length > 0) {
      await activeManagers
        .pop()!
        .close()
        .catch(() => {});
    }
  });

  describe('#32 Explicit HTTP transport & endpoint mismatch', () => {
    it('resolveTransportType rejects omitted transport for http(s):// and validates explicit transports', () => {
      const resolveTransportType = (mcpClientIndex as Record<string, unknown>).resolveTransportType as
        ResolveTransportFn | undefined;
      expect(typeof resolveTransportType).toBe('function');

      // HTTP(S) defaults to 'streamable-http' and accepts explicit 'streamable-http'.
      expect(resolveTransportType!('http://127.0.0.1:3006/mcp')).toBe('streamable-http');
      expect(resolveTransportType!('https://example.com/mcp')).toBe('streamable-http');
      expect(resolveTransportType!('http://127.0.0.1:3006/mcp', 'streamable-http')).toBe('streamable-http');

      // Retired transports and ws:// schemes are rejected.
      expect(() => resolveTransportType!('http://127.0.0.1:3006/sse', 'sse')).toThrow();
      expect(() => resolveTransportType!('ws://127.0.0.1:3006/message', 'websocket')).toThrow();
      expect(() => resolveTransportType!('ws://127.0.0.1:3006/message')).toThrow();
      expect(() => resolveTransportType!('wss://example.com/ws')).toThrow();
      expect(() => resolveTransportType!('ws://127.0.0.1:3006/message', 'streamable-http')).toThrow();
    });

    it('McpSession.connect with resolveTransportType reconnects when called with a different (uri, type)', async () => {
      const uriA = 'http://127.0.0.1:3006/sse';
      const uriB = 'http://127.0.0.1:3007/mcp';

      const connectSpy = vi.spyOn(McpClient.prototype, 'connect').mockResolvedValue(undefined);
      vi.spyOn(McpClient.prototype, 'isConnected').mockReturnValue(true);
      vi.spyOn(McpClient.prototype, 'getPrimitives').mockResolvedValue({
        tools: [],
        resources: [],
        prompts: [],
        timestamp: Date.now(),
      });

      const session = mcpClientIndex.getMcpSession();
      await session.connect({ uri: uriB, type: mcpClientIndex.resolveTransportType(uriB, 'streamable-http') });
      await session.getPrimitives(false);
      expect(connectSpy).toHaveBeenCalledWith({ uri: uriB, type: 'streamable-http' });
      expect(connectSpy).not.toHaveBeenCalledWith({ uri: uriA, type: 'sse' });
    });

    it('McpClient.connect switches/disconnects when switching from (uriA, sse) to (uriB, streamable-http)', async () => {
      const client = new McpClient();
      const internal = client as unknown as {
        isConnectedFlag: boolean;
        activeType: string | null;
        activeUri: string;
        activeTransport: { isConnected: () => boolean; close: () => Promise<void> } | null;
        performConnection: (req: { uri: string; type: string }) => Promise<void>;
      };
      internal.isConnectedFlag = true;
      internal.activeType = 'sse';
      internal.activeUri = 'http://127.0.0.1:3006/sse';
      internal.activeTransport = { isConnected: () => true, close: vi.fn(async () => {}) };

      const disconnectSpy = vi.spyOn(client, 'disconnect').mockResolvedValue(undefined);
      const performSpy = vi.spyOn(internal, 'performConnection').mockImplementation(async req => {
        internal.isConnectedFlag = true;
        internal.activeType = req.type;
        internal.activeUri = req.uri;
      });

      await client.connect({ uri: 'http://127.0.0.1:3007/mcp', type: 'streamable-http' });
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
      expect(performSpy).toHaveBeenCalledWith({ uri: 'http://127.0.0.1:3007/mcp', type: 'streamable-http' });
      expect(client.getConnectionInfo()).toMatchObject({
        isConnected: true,
        type: 'streamable-http',
        uri: 'http://127.0.0.1:3007/mcp',
      });
    });
  });

  describe('#33 Negotiated protocol version', () => {
    it('passes the negotiated 2025-06-18 version on notifications/initialized and subsequent RPC calls', async () => {
      const seenVersions: Array<{ method: string; version: Version }> = [];
      const transport: Transport = {
        async exchange(request: RpcRequest, version: Version) {
          seenVersions.push({ method: request.method, version });
          if (request.method === 'initialize') {
            return {
              jsonrpc: '2.0',
              id: request.id,
              result: {
                protocolVersion: '2025-06-18',
                capabilities: { tools: {} },
                serverInfo: { name: 'compat-server', version: '1.0.0' },
              },
            };
          }
          if (request.method === 'notifications/initialized') return undefined;
          if (request.method === 'tools/list') {
            return { jsonrpc: '2.0', id: request.id, result: { tools: [] } };
          }
          if (request.method === 'tools/call') {
            return {
              jsonrpc: '2.0',
              id: request.id,
              result: { content: [{ type: 'text', text: 'ok' }], isError: false },
            };
          }
          return undefined;
        },
      };

      const client = new CoreMcpClient('compat', transport, undefined, {
        acceptCompatVersions: true,
        skipDiscover: true,
      }) as Phase5CoreClient;

      await client.connect();
      expect(typeof client.getProtocolVersion).toBe('function');
      expect(client.getProtocolVersion!()).toBe('2025-06-18');

      await client.listTools();
      await client.callToolRaw('echo', { message: 'hi' });

      const afterInit = seenVersions.filter(entry => entry.method !== 'initialize');
      expect(afterInit.map(entry => entry.method)).toEqual(['notifications/initialized', 'tools/list', 'tools/call']);
      for (const entry of afterInit) {
        expect(entry.version).toBe('2025-06-18');
      }
    });

    it('StreamableHttpTransport sends negotiated MCP-Protocol-Version and preserves Mcp-Session-Id without MODERN-only headers', async () => {
      const capturedHeaders: Headers[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: string | URL, init?: RequestInit) => {
          capturedHeaders.push(new Headers(init?.headers));
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-06-18' } }), {
            status: 200,
            headers: {
              'Content-Type': 'application/json',
              'Mcp-Session-Id': 'sess-2025-06-18',
            },
          });
        }),
      );

      const transport = new StreamableHttpTransport('http://127.0.0.1:4300/mcp');
      await transport.exchange({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, '2025-06-18' as Version);
      await transport.exchange(
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echo', arguments: {} } },
        '2025-06-18' as Version,
      );

      expect(capturedHeaders[0]?.get('MCP-Protocol-Version')).toBe('2025-06-18');
      expect(capturedHeaders[1]?.get('MCP-Protocol-Version')).toBe('2025-06-18');
      expect(capturedHeaders[1]?.get('Mcp-Session-Id')).toBe('sess-2025-06-18');
      expect(capturedHeaders[1]?.get('Mcp-Method')).toBeNull();
      expect(capturedHeaders[1]?.get('Mcp-Name')).toBeNull();
    });
  });

  describe('#34 Discovery status vs. empty list', () => {
    it('DreamwalkServerManager omits resources/prompts capabilities when no server advertises them and includes them when advertised', async () => {
      const { DreamwalkServerManager } = await loadServerManager();
      const toolsOnlyScript = `
        import { createInterface } from 'node:readline';
        createInterface({ input: process.stdin }).on('line', line => {
          const { id, method, params } = JSON.parse(line);
          if (id === undefined) return;
          if (method === 'initialize') {
            console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'tools-only', version: '1' } } }));
          } else if (method === 'tools/list') {
            console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { tools: [{ name: 'ping', inputSchema: { type: 'object' } }] } }));
          } else {
            console.log(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }));
          }
        });
      `;
      const fullCapsScript = `
        import { createInterface } from 'node:readline';
        createInterface({ input: process.stdin }).on('line', line => {
          const { id, method, params } = JSON.parse(line);
          if (id === undefined) return;
          if (method === 'initialize') {
            console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2025-03-26', capabilities: { tools: {}, resources: {}, prompts: {} }, serverInfo: { name: 'full-caps', version: '1' } } }));
          } else if (method === 'tools/list') {
            console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { tools: [] } }));
          } else if (method === 'resources/list') {
            console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { resources: [] } }));
          } else if (method === 'prompts/list') {
            console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { prompts: [] } }));
          }
        });
      `;

      const minimalManager = new DreamwalkServerManager({ version: '0.8.0' });
      activeManagers.push(minimalManager);
      await minimalManager.startAll({
        minimal: { command: process.execPath, args: inlineServerArgs(toolsOnlyScript) },
      });
      const minimalInit = await minimalManager.handleRequest({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26' },
      });
      const minimalCaps = minimalInit.result?.capabilities as Record<string, unknown>;
      expect(minimalCaps).toHaveProperty('tools');
      expect(minimalCaps).not.toHaveProperty('resources');
      expect(minimalCaps).not.toHaveProperty('prompts');

      const fullManager = new DreamwalkServerManager({ version: '0.8.0' });
      activeManagers.push(fullManager);
      await fullManager.startAll({
        full: { command: process.execPath, args: inlineServerArgs(fullCapsScript) },
      });
      const fullInit = await fullManager.handleRequest({
        jsonrpc: '2.0',
        id: 2,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26' },
      });
      const fullCaps = fullInit.result?.capabilities as Record<string, unknown>;
      expect(fullCaps).toHaveProperty('tools');
      expect(fullCaps).toHaveProperty('resources');
      expect(fullCaps).toHaveProperty('prompts');
    });

    it('DreamwalkServerManager._listOptional distinguishes ok (empty), unsupported (-32601), and failed', async () => {
      const { DreamwalkServerManager } = await loadServerManager();
      const manager = new DreamwalkServerManager({ version: '0.8.0' });
      activeManagers.push(manager);

      const makeFakeEntry = (impl: () => Promise<unknown>) =>
        ({
          name: 'fake',
          _sendImpl: impl,
        }) as Record<string, unknown>;

      vi.spyOn(
        manager as unknown as { _send: (e: Record<string, unknown>) => Promise<unknown> },
        '_send',
      ).mockImplementation(async entry => (entry._sendImpl as () => Promise<unknown>)());

      for (const kind of ['resources', 'prompts']) {
        let page = 0;
        const paged = makeFakeEntry(async () => ({
          [kind]: [++page],
          nextCursor: page < 3 ? String(page) : undefined,
        }));
        expect(await manager._listOptional(paged, kind + '/list', kind)).toEqual({ status: 'ok', items: [1, 2, 3] });
        let pages = 0;
        const endless = makeFakeEntry(async () => ({ [kind]: [], nextCursor: String(++pages) }));
        expect(await manager._listOptional(endless, kind + '/list', kind)).toMatchObject({
          status: 'failed',
          items: [],
        });
        expect(pages).toBe(100);
        for (const nextCursor of ['repeat', 123]) {
          const bad = makeFakeEntry(async () => ({ [kind]: [1], nextCursor }));
          expect(await manager._listOptional(bad, kind + '/list', kind)).toMatchObject({ status: 'failed', items: [] });
        }
      }

      const okRes = await manager._listOptional(
        makeFakeEntry(async () => ({ resources: [] })),
        'resources/list',
        'resources',
      );
      expect(okRes).toMatchObject({ status: 'ok', items: [] });

      const unsupportedRes = await manager._listOptional(
        makeFakeEntry(async () => {
          const err = new Error('Method not found') as Error & { code?: number };
          err.code = -32601;
          throw err;
        }),
        'prompts/list',
        'prompts',
      );
      expect(unsupportedRes).toMatchObject({ status: 'unsupported', items: [] });

      const failedRes = await manager._listOptional(
        makeFakeEntry(async () => {
          throw new Error('Upstream boom');
        }),
        'prompts/list',
        'prompts',
      );
      expect(failedRes).toMatchObject({ status: 'failed', items: [] });
    });

    it('rejects a late catalog without overwriting the replacement session', async () => {
      const client = new McpClient();
      const core = (uri: string) => ({
        listTools: async () => ({ catalog: { manifest: () => [] } }),
        listResources: async () => [{ uri }],
        listPrompts: async () => [],
      });
      let release!: () => void;
      const wait = new Promise<void>(resolve => {
        release = resolve;
      });
      const old = core('old');
      Object.assign(client, {
        isConnectedFlag: true,
        coreClient: { ...old, listTools: () => wait.then(old.listTools) },
      });
      const stale = client.getPrimitives(true);
      Object.assign(client, { coreClient: core('current') });
      const fresh = await client.getPrimitives(true);
      release();
      await expect(stale).rejects.toThrow(/connection changed/i);
      expect(await client.getPrimitives()).toBe(fresh);
    });

    it('McpClient.getPrimitives populates discoveryStatus distinguishing ok, unsupported, and failed', async () => {
      const client = new McpClient();
      const fakeCore = {
        listTools: vi.fn(async () => ({
          catalog: { manifest: () => [], describe_tool: () => ({}) },
          warnings: [],
        })),
        listResources: vi.fn(async () => []),
        listPrompts: vi.fn(async () => {
          throw new Error('Prompt listing timed out');
        }),
        getServerInfo: () => undefined,
      };
      const internal = client as unknown as {
        isConnectedFlag: boolean;
        activeType: string;
        coreClient: typeof fakeCore;
      };
      internal.isConnectedFlag = true;
      internal.activeType = 'sse';
      internal.coreClient = fakeCore;

      const failedPrompts = (await client.getPrimitives(true)) as Phase5PrimitivesResponse;
      expect(failedPrompts.discoveryStatus).toMatchObject({
        tools: 'ok',
        resources: 'ok',
        prompts: 'failed',
      });
      expect(failedPrompts.discoveryStatus?.warnings?.length ?? 0).toBeGreaterThan(0);

      fakeCore.listPrompts.mockRejectedValueOnce(new ProtocolError('Method not found', -32601));
      const unsupportedPrompts = (await client.getPrimitives(true)) as Phase5PrimitivesResponse;
      expect(unsupportedPrompts.discoveryStatus).toMatchObject({
        tools: 'ok',
        resources: 'ok',
        prompts: 'unsupported',
      });
    });
  });

  describe('#35 Monotonic connection snapshot revisions', () => {
    it('useAppState.applyConnectionSnapshot ignores stale revisions and atomically updates serverInfo and discoveryStatus', () => {
      const store = connectionStoreModule.useAppState;
      const state = store.getState() as unknown as Phase5ConnectionState;
      expect(typeof state.applyConnectionSnapshot).toBe('function');

      state.applyConnectionSnapshot!({
        status: 'connected',
        isConnected: true,
        revision: 5,
        uri: 'http://127.0.0.1:3006/mcp',
        transport: 'streamable-http',
        serverInfo: { name: 'dreamwalk-proxy', version: '0.8.0', hostOs: 'unix' },
        discoveryStatus: { tools: 'ok', resources: 'unsupported', prompts: 'ok' },
        timestamp: 1000,
      });

      expect((store.getState() as unknown as Phase5ConnectionState).status).toBe('connected');
      expect((store.getState() as unknown as Phase5ConnectionState).revision).toBe(5);

      // Stale rev 3 MUST be ignored.
      state.applyConnectionSnapshot!({
        status: 'disconnected',
        isConnected: false,
        revision: 3,
        uri: 'http://127.0.0.1:3006/mcp',
        transport: 'streamable-http',
        error: 'stale drop',
        timestamp: 900,
      });

      const afterStale = store.getState() as unknown as Phase5ConnectionState;
      expect(afterStale.status).toBe('connected');
      expect(afterStale.revision).toBe(5);
      expect(afterStale.error).toBeNull();
      expect(afterStale.serverInfo).toMatchObject({ name: 'dreamwalk-proxy', hostOs: 'unix' });
      expect(afterStale.discoveryStatus).toMatchObject({ tools: 'ok', resources: 'unsupported', prompts: 'ok' });

      // Newer rev 6 MUST apply atomically.
      state.applyConnectionSnapshot!({
        status: 'error',
        isConnected: false,
        revision: 6,
        uri: 'http://127.0.0.1:3006/mcp',
        transport: 'streamable-http',
        error: 'socket reset',
        serverInfo: undefined,
        discoveryStatus: { tools: 'failed', resources: 'unsupported', prompts: 'unsupported' },
        timestamp: 2000,
      });

      const afterNext = store.getState() as unknown as Phase5ConnectionState;
      expect(afterNext.status).toBe('error');
      expect(afterNext.revision).toBe(6);
      expect(afterNext.error).toBe('socket reset');
      expect(afterNext.discoveryStatus).toMatchObject({
        tools: 'failed',
        resources: 'unsupported',
        prompts: 'unsupported',
      });
    });
  });

  describe('#6 Execution OS provenance', () => {
    it('DreamwalkServerManager initialize reports serverInfo.hostOs and _meta["dreamwalk/platform"]', async () => {
      const { DreamwalkServerManager } = await loadServerManager();
      const winManager = new DreamwalkServerManager({ version: '0.8.0', hostOs: 'windows' });
      activeManagers.push(winManager);

      const initReply = await winManager.handleRequest({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26' },
      });
      const serverInfo = initReply.result?.serverInfo as Record<string, unknown> | undefined;
      const meta = initReply.result?._meta as Record<string, unknown> | undefined;
      expect(serverInfo?.hostOs).toBe('windows');
      expect(meta?.['dreamwalk/platform']).toBe('windows');
    });

    it('CoreMcpClient preserves valid hostOs from serverInfo or _meta and rejects invalid values', async () => {
      const makeClientWithInitResult = (result: Record<string, unknown>) =>
        new CoreMcpClient(
          'os-test',
          {
            async exchange(req: RpcRequest) {
              if (req.method === 'initialize') return { jsonrpc: '2.0', id: req.id, result };
              return undefined;
            },
          },
          undefined,
          { acceptCompatVersions: true, skipDiscover: true },
        ) as Phase5CoreClient;

      const fromServerInfo = makeClientWithInitResult({
        protocolVersion: '2025-11-25',
        serverInfo: { name: 'srv', version: '1.0', hostOs: 'windows' },
      });
      await fromServerInfo.connect();
      expect(fromServerInfo.getServerInfo()?.hostOs).toBe('windows');

      const fromMeta = makeClientWithInitResult({
        protocolVersion: '2025-11-25',
        serverInfo: { name: 'srv', version: '1.0' },
        _meta: { 'dreamwalk/platform': 'unix' },
      });
      await fromMeta.connect();
      expect(fromMeta.getServerInfo()?.hostOs).toBe('unix');

      const invalidOs = makeClientWithInitResult({
        protocolVersion: '2025-11-25',
        serverInfo: { name: 'srv', version: '1.0', hostOs: 'freebsd' },
      });
      await invalidOs.connect();
      expect(invalidOs.getServerInfo()?.hostOs).toBeUndefined();
    });

    it('instructionsService prefers proxy serverInfo.hostOs over browser navigator platform and falls back when absent', () => {
      const tools = [
        {
          name: 'start_process',
          description: 'Run a shell command',
          input_schema: { type: 'object', properties: { command: { type: 'string' } } },
          schema: JSON.stringify({ type: 'object', properties: { command: { type: 'string' } } }),
        },
      ];
      useAppState.setState({
        availableTools: tools,
        enabledTools: new Set(['start_process']),
      });

      // Browser claims Linux, proxy reports Windows -> PowerShell syntax wins.
      restoreNavigator = stubNavigatorPlatform('Linux x86_64', 'Mozilla/5.0 (X11; Linux x86_64)');
      (connectionStoreModule.useAppState as unknown as { setState: (s: Record<string, unknown>) => void }).setState({
        serverInfo: { name: 'dreamwalk-proxy', version: '0.8.0', hostOs: 'windows' },
      });
      const winText = buildCurrentInstructions();
      expect(winText).toContain('PowerShell');

      // Browser claims Windows, proxy reports Unix -> Bash syntax wins.
      restoreNavigator();
      restoreNavigator = stubNavigatorPlatform('Win32', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)');
      (connectionStoreModule.useAppState as unknown as { setState: (s: Record<string, unknown>) => void }).setState({
        serverInfo: { name: 'dreamwalk-proxy', version: '0.8.0', hostOs: 'unix' },
      });
      const unixText = buildCurrentInstructions();
      expect(unixText).toContain('Bash');

      // Without serverInfo.hostOs, fallback matches browser navigator (Windows -> PowerShell).
      (connectionStoreModule.useAppState as unknown as { setState: (s: Record<string, unknown>) => void }).setState({
        serverInfo: undefined,
      });
      const fallbackText = buildCurrentInstructions();
      expect(fallbackText).toContain('PowerShell');

      // Direct generator sanity check remains consistent.
      expect(generateInstructionsCompact(tools, '', false, 'windows')).toContain('PowerShell');
      expect(generateInstructionsCompact(tools, '', false, 'unix')).toContain('Bash');
    });

    it('reports and preserves boolean rtkAvailable across server-manager, probeRtkAvailable, CoreMcpClient, and connection store', async () => {
      const { DreamwalkServerManager, probeRtkAvailable } = await loadServerManager();
      const rtkOn = new DreamwalkServerManager({ version: '0.9.4', rtkAvailable: true });
      const rtkOff = new DreamwalkServerManager({ version: '0.9.4' });
      activeManagers.push(rtkOn, rtkOff);

      const onInit = await rtkOn.handleRequest({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26' },
      });
      expect(onInit.result?.serverInfo).toMatchObject({ rtkAvailable: true });
      expect((onInit.result?._meta as Record<string, unknown>)?.['dreamwalk/rtk']).toBe(true);

      const offInit = await rtkOff.handleRequest({
        jsonrpc: '2.0',
        id: 2,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26' },
      });
      expect(offInit.result?.serverInfo).not.toHaveProperty('rtkAvailable');
      expect(offInit.result?._meta).not.toHaveProperty('dreamwalk/rtk');

      // probeRtkAvailable checks exit status and version banner
      const tmp = mkdtempSync(join(tmpdir(), 'dw-rtk-probe-'));
      try {
        expect(await probeRtkAvailable({ env: { PATH: '' }, platform: 'linux' })).toBe(false);

        const fakeRtk = join(tmp, 'rtk');
        writeFileSync(fakeRtk, '#!/bin/sh\necho "rtk 1.4.0"\n');
        chmodSync(fakeRtk, 0o755);
        expect(await probeRtkAvailable({ env: { PATH: tmp }, platform: 'linux' })).toBe(true);

        writeFileSync(fakeRtk, '#!/bin/sh\necho "not-rtk"\n');
        chmodSync(fakeRtk, 0o755);
        expect(await probeRtkAvailable({ env: { PATH: tmp }, platform: 'linux' })).toBe(false);

        writeFileSync(fakeRtk, '#!/bin/sh\necho "rtk 1.4.0"\nexit 1\n');
        chmodSync(fakeRtk, 0o755);
        expect(await probeRtkAvailable({ env: { PATH: tmp }, platform: 'linux' })).toBe(false);
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }

      const makeClientWithInit = (result: Record<string, unknown>) =>
        new CoreMcpClient(
          'rtk-test',
          {
            async exchange(req: RpcRequest) {
              if (req.method === 'initialize') return { jsonrpc: '2.0', id: req.id, result };
              return undefined;
            },
          },
          undefined,
          { acceptCompatVersions: true, skipDiscover: true },
        ) as Phase5CoreClient;

      const fromServerInfo = makeClientWithInit({
        protocolVersion: '2025-11-25',
        serverInfo: { name: 'srv', version: '1.0', rtkAvailable: true },
      });
      await fromServerInfo.connect();
      expect(fromServerInfo.getServerInfo()?.rtkAvailable).toBe(true);

      const fromMeta = makeClientWithInit({
        protocolVersion: '2025-11-25',
        serverInfo: { name: 'srv', version: '1.0' },
        _meta: { 'dreamwalk/rtk': false },
      });
      await fromMeta.connect();
      expect(fromMeta.getServerInfo()?.rtkAvailable).toBe(false);

      const invalidType = makeClientWithInit({
        protocolVersion: '2025-11-25',
        serverInfo: { name: 'srv', version: '1.0', rtkAvailable: 'true' },
        _meta: { 'dreamwalk/rtk': 1 },
      });
      await invalidType.connect();
      expect(invalidType.getServerInfo()?.rtkAvailable).toBeUndefined();

      const store = connectionStoreModule.useAppState;
      const state = store.getState() as unknown as Phase5ConnectionState;
      const nextRev = (state.revision ?? 0) + 1;
      state.applyConnectionSnapshot!({
        status: 'connected',
        isConnected: true,
        revision: nextRev,
        uri: 'http://127.0.0.1:3006/sse',
        transport: 'sse',
        serverInfo: { name: 'dreamwalk-proxy', version: '0.9.4', hostOs: 'unix', rtkAvailable: true },
        timestamp: Date.now(),
      });
      expect((store.getState() as unknown as Phase5ConnectionState).serverInfo?.rtkAvailable).toBe(true);
    });
  });

  describe('#9 Stop forced tool discovery every 30s per tab & double fetch on connect', () => {
    it('applyStatusSnapshot fetches tools only on transition into connected and ignores repeated connected snapshots', async () => {
      vi.stubGlobal('chrome', {
        runtime: {
          id: 'test-ext',
          getManifest: () => ({ version: '0.8.0' }),
          onMessage: { addListener: () => {} },
          sendMessage: () => {},
        },
        storage: {
          local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
          onChanged: { addListener: () => {} },
        },
      });
      const prevLocation = globalThis.location;
      const canRedefineLocation = Object.getOwnPropertyDescriptor(globalThis, 'location')?.configurable ?? true;
      if (canRedefineLocation) {
        vi.stubGlobal('location', { ...prevLocation, hostname: 'www.google.com', href: 'https://www.google.com/' });
      }

      const mod = await import('../../pages/content/src/core/runtime-bridge');
      const client = mod.runtimeBridge as unknown as {
        applyStatusSnapshot: (
          snapshot: Partial<Phase5ConnectionSnapshot> & { status: string; isConnected?: boolean },
          fetchTools?: boolean,
        ) => void;
        getAvailableTools: (forceRefresh?: boolean) => Promise<unknown[]>;
        cleanup?: () => void;
      };
      // Ensure any auto-init heartbeat is cleaned up if jsdom did not allow stubbing location.
      client.cleanup?.();

      try {
        connectionStoreModule.useAppState.setState({
          status: 'disconnected',
          revision: 0,
          error: null,
          serverInfo: null,
          discoveryStatus: null,
        });

        const fetchSpy = vi.spyOn(client, 'getAvailableTools').mockResolvedValue([]);

        // 1. disconnected -> connected triggers getAvailableTools(true) once.
        client.applyStatusSnapshot({ status: 'connected', isConnected: true, revision: 1, timestamp: 1000 });
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(fetchSpy).toHaveBeenLastCalledWith(true);

        // 2. Repeated connected snapshots with increasing revision (30s health checks) trigger 0 extra fetches.
        client.applyStatusSnapshot({ status: 'connected', isConnected: true, revision: 2, timestamp: 31_000 });
        client.applyStatusSnapshot({ status: 'connected', isConnected: true, revision: 3, timestamp: 61_000 });
        client.applyStatusSnapshot({ status: 'connected', isConnected: true, revision: 4, timestamp: 91_000 });
        expect(fetchSpy).toHaveBeenCalledTimes(1);

        // 3. connected -> disconnected -> connected triggers getAvailableTools(true) once again.
        client.applyStatusSnapshot({ status: 'disconnected', isConnected: false, revision: 5, timestamp: 120_000 });
        expect(fetchSpy).toHaveBeenCalledTimes(1);
        client.applyStatusSnapshot({ status: 'connected', isConnected: true, revision: 6, timestamp: 121_000 });
        expect(fetchSpy).toHaveBeenCalledTimes(2);
        expect(fetchSpy).toHaveBeenLastCalledWith(true);
      } finally {
        client.cleanup?.();
      }
    });

    it('McpSession.getPrimitives(false) calls listTools once on fresh connect and caches back-to-back calls', async () => {
      vi.stubGlobal('chrome', {
        storage: {
          session: { get: vi.fn(async () => ({})) },
        },
      });

      let connected = true;
      const fakeTransport: Transport & { isConnected: () => boolean; close: () => Promise<void> } = {
        isConnected: () => connected,
        close: async () => {
          connected = false;
        },
        async exchange(request: RpcRequest) {
          if (request.method === 'initialize') {
            return {
              jsonrpc: '2.0',
              id: request.id,
              result: {
                protocolVersion: '2025-11-25',
                capabilities: { tools: {} },
                serverInfo: { name: 'cache-test', version: '1.0.0' },
              },
            };
          }
          if (request.method === 'notifications/initialized') return undefined;
          if (request.method === 'tools/list') {
            return {
              jsonrpc: '2.0',
              id: request.id,
              result: { tools: [{ name: 'ping', inputSchema: { type: 'object' } }] },
            };
          }
          return { jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } };
        },
      };

      vi.spyOn(
        McpClient.prototype as unknown as { createTransport: () => Transport },
        'createTransport',
      ).mockReturnValue(fakeTransport);
      const listToolsSpy = vi.spyOn(CoreMcpClient.prototype, 'listTools');

      const uri = 'http://127.0.0.1:4301/mcp';
      const session = mcpClientIndex.getMcpSession();
      await session.connect({ uri, type: mcpClientIndex.resolveTransportType(uri, 'streamable-http') });
      const first = await session.getPrimitives(false);
      expect(first.tools.some(t => t.name === 'ping')).toBe(true);
      expect(listToolsSpy).toHaveBeenCalledTimes(1);

      const second = await session.getPrimitives(false);
      expect(second).toEqual(first);
      expect(listToolsSpy).toHaveBeenCalledTimes(1);

      mcpClientIndex.resetMcpConnectionState();
    });
  });

  describe('#10 Serialized McpClient.connect()', () => {
    const createDeferred = <T = void>() => {
      let resolve!: (value: T | PromiseLike<T>) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    const makeFakeTransport = (opts: {
      onInit?: () => Promise<void>;
    }): {
      transport: Transport & { isConnected: () => boolean; close: () => Promise<void> };
      closeCalls: () => number;
    } => {
      let connected = true;
      let closes = 0;
      const transport: Transport & { isConnected: () => boolean; close: () => Promise<void> } = {
        isConnected: () => connected,
        close: async () => {
          connected = false;
          closes++;
        },
        async exchange(request: RpcRequest) {
          if (request.method === 'initialize') {
            if (opts.onInit) await opts.onInit();
            return {
              jsonrpc: '2.0',
              id: request.id,
              result: {
                protocolVersion: '2025-11-25',
                capabilities: { tools: {} },
                serverInfo: { name: 'serialize-test', version: '1.0.0' },
              },
            };
          }
          if (request.method === 'notifications/initialized') return undefined;
          return { jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } };
        },
      };
      return { transport, closeCalls: () => closes };
    };

    beforeEach(() => {
      vi.stubGlobal('chrome', {
        storage: {
          session: { get: vi.fn(async () => ({})) },
        },
      });
    });

    it('serializes concurrent connect(URL1), connect(URL2), connect(URL3) and closes earlier transports', async () => {
      const url1 = 'http://127.0.0.1:4401/mcp';
      const url2 = 'http://127.0.0.1:4402/mcp';
      const url3 = 'http://127.0.0.1:4403/mcp';

      const client = new McpClient();
      const internal = client as unknown as {
        connectionPromise: Promise<void> | null;
        isConnectedFlag: boolean;
        activeUri: string;
        createTransport: (req: { uri: string; type: string }) => Transport;
        performConnection: (req: { uri: string; type: string }) => Promise<void>;
      };

      const gates = new Map([
        [url1, createDeferred()],
        [url2, createDeferred()],
        [url3, createDeferred()],
      ]);
      const started = new Map([
        [url1, createDeferred()],
        [url2, createDeferred()],
        [url3, createDeferred()],
      ]);
      const transports = new Map<string, ReturnType<typeof makeFakeTransport>>();

      vi.spyOn(internal, 'createTransport').mockImplementation(req => {
        const entry = makeFakeTransport({
          onInit: async () => {
            started.get(req.uri)!.resolve();
            await gates.get(req.uri)!.promise;
          },
        });
        transports.set(req.uri, entry);
        return entry.transport;
      });

      let active = 0;
      let maxActive = 0;
      const origPerform = internal.performConnection.bind(client);
      vi.spyOn(internal, 'performConnection').mockImplementation(async req => {
        active++;
        maxActive = Math.max(maxActive, active);
        try {
          await origPerform(req);
        } finally {
          active--;
        }
      });

      const p1 = client.connect({ uri: url1, type: 'streamable-http' });
      const p2 = client.connect({ uri: url2, type: 'streamable-http' });
      const p3 = client.connect({ uri: url3, type: 'streamable-http' });

      await started.get(url1)!.promise;
      expect(transports.has(url2)).toBe(false);
      expect(transports.has(url3)).toBe(false);

      gates.get(url1)!.resolve();
      await p1;
      await started.get(url2)!.promise;
      expect(transports.get(url1)!.closeCalls()).toBe(1);
      expect(transports.has(url3)).toBe(false);

      gates.get(url2)!.resolve();
      await p2;
      await started.get(url3)!.promise;
      expect(transports.get(url2)!.closeCalls()).toBe(1);

      gates.get(url3)!.resolve();
      await p3;

      expect(maxActive).toBe(1);
      expect(internal.activeUri).toBe(url3);
      expect(internal.isConnectedFlag).toBe(true);
      expect(internal.connectionPromise).toBeNull();
      expect(transports.get(url1)!.closeCalls()).toBe(1);
      expect(transports.get(url2)!.closeCalls()).toBe(1);
      expect(transports.get(url3)!.closeCalls()).toBe(0);
    });

    it('holds a caller arriving while a previous switch is suspended inside disconnect()', async () => {
      const url1 = 'http://127.0.0.1:4411/mcp';
      const url2 = 'http://127.0.0.1:4412/mcp';
      const url3 = 'http://127.0.0.1:4413/mcp';

      const client = new McpClient();
      const internal = client as unknown as {
        connectionPromise: Promise<void> | null;
        isConnectedFlag: boolean;
        activeType: string | null;
        activeUri: string;
        activeTransport: { isConnected: () => boolean; close: () => Promise<void> } | null;
        performConnection: (req: { uri: string; type: string }) => Promise<void>;
      };

      internal.isConnectedFlag = true;
      internal.activeType = 'streamable-http';
      internal.activeUri = url1;
      internal.activeTransport = { isConnected: () => true, close: vi.fn(async () => {}) };

      const disconnectEntered = createDeferred();
      const disconnectRelease = createDeferred();
      const origDisconnect = client.disconnect.bind(client);
      vi.spyOn(client, 'disconnect').mockImplementation(async () => {
        disconnectEntered.resolve();
        await disconnectRelease.promise;
        await origDisconnect();
      });

      let active = 0;
      let maxActive = 0;
      const seenUris: string[] = [];
      const performSpy = vi.spyOn(internal, 'performConnection').mockImplementation(async req => {
        active++;
        maxActive = Math.max(maxActive, active);
        seenUris.push(req.uri);
        await Promise.resolve();
        internal.isConnectedFlag = true;
        internal.activeType = req.type;
        internal.activeUri = req.uri;
        internal.activeTransport = { isConnected: () => true, close: vi.fn(async () => {}) };
        active--;
      });

      const switchTo2 = client.connect({ uri: url2, type: 'streamable-http' });
      await disconnectEntered.promise;

      // Arrives while switchTo2 is suspended inside disconnect().
      const switchTo3 = client.connect({ uri: url3, type: 'streamable-http' });
      await Promise.resolve();
      await Promise.resolve();
      expect(performSpy).not.toHaveBeenCalled();

      disconnectRelease.resolve();
      await Promise.all([switchTo2, switchTo3]);

      expect(maxActive).toBe(1);
      expect(seenUris).toEqual([url2, url3]);
      expect(internal.activeUri).toBe(url3);
      expect(internal.connectionPromise).toBeNull();
    });

    it('concurrent connect(URL1) + connect(URL1) calls performConnection exactly once', async () => {
      const url1 = 'http://127.0.0.1:4421/mcp';
      const client = new McpClient();
      const internal = client as unknown as {
        connectionPromise: Promise<void> | null;
        isConnectedFlag: boolean;
        activeUri: string;
        createTransport: (req: { uri: string; type: string }) => Transport;
        performConnection: (req: { uri: string; type: string }) => Promise<void>;
      };

      const initGate = createDeferred();
      vi.spyOn(internal, 'createTransport').mockImplementation(() => {
        return makeFakeTransport({ onInit: () => initGate.promise }).transport;
      });
      const performSpy = vi.spyOn(internal, 'performConnection');

      const p1 = client.connect({ uri: url1, type: 'streamable-http' });
      const p2 = client.connect({ uri: url1, type: 'streamable-http' });

      initGate.resolve();
      await Promise.all([p1, p2]);

      expect(performSpy).toHaveBeenCalledTimes(1);
      expect(internal.isConnectedFlag).toBe(true);
      expect(internal.activeUri).toBe(url1);
      expect(internal.connectionPromise).toBeNull();
    });

    it('failed connect(URL1) unblocks waiting connect(URL2) which succeeds cleanly', async () => {
      const url1 = 'http://127.0.0.1:4431/mcp';
      const url2 = 'http://127.0.0.1:4432/mcp';

      const client = new McpClient();
      const internal = client as unknown as {
        connectionPromise: Promise<void> | null;
        isConnectedFlag: boolean;
        activeUri: string;
        createTransport: (req: { uri: string; type: string }) => Transport;
      };

      const failGate = createDeferred();
      const initStarted = createDeferred();
      vi.spyOn(internal, 'createTransport').mockImplementation(req => {
        if (req.uri === url1) {
          return makeFakeTransport({
            onInit: async () => {
              initStarted.resolve();
              await failGate.promise;
              throw new Error('connect boom');
            },
          }).transport;
        }
        return makeFakeTransport({}).transport;
      });

      const p1 = client.connect({ uri: url1, type: 'streamable-http' });
      await initStarted.promise;
      const p2 = client.connect({ uri: url2, type: 'streamable-http' });

      failGate.resolve();
      await expect(p1).rejects.toThrow();
      await p2;

      expect(internal.isConnectedFlag).toBe(true);
      expect(internal.activeUri).toBe(url2);
      expect(internal.connectionPromise).toBeNull();
    });
  });
});
