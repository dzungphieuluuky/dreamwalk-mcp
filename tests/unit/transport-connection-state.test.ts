// @vitest-environment jsdom
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as mcpClientIndex from '../../chrome-extension/src/mcpclient/index';
import { McpClient } from '../../chrome-extension/src/mcpclient/core/McpClient';
import {
  McpClient as CoreMcpClient,
  ProtocolError,
  type RpcRequest,
  type Transport,
  type Version,
} from '../../packages/core-protocol/src/client';
import { StreamableHttpTransport } from '../../packages/core-protocol/src/streamable-http';
import * as connectionStoreModule from '../../pages/content/src/stores/connection.store';
import { useToolStore } from '../../pages/content/src/stores/tool.store';
import { initialUserPreferences, useUIStore } from '../../pages/content/src/stores/ui.store';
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
  serverInfo?: { name?: string; version?: string; hostOs?: 'windows' | 'unix' };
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
  serverInfo?: { name?: string; version?: string; hostOs?: 'windows' | 'unix' };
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
}) => DreamwalkServerManagerLike;

async function loadServerManager(): Promise<{ DreamwalkServerManager: DreamwalkServerManagerCtor }> {
  return (await import(pathToFileURL(resolve('scripts/proxy/server-manager.mjs')).href)) as {
    DreamwalkServerManager: DreamwalkServerManagerCtor;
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
    useToolStore.setState({
      availableTools: [],
      enabledTools: new Set(),
      isLoadingEnablement: false,
      enablementError: null,
    });
    useUIStore.setState({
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

      // Must NOT guess 'sse' for HTTP(S) endpoints when transportType is omitted.
      expect(() => resolveTransportType!('http://127.0.0.1:3006/mcp')).toThrow(/transport/i);
      expect(() => resolveTransportType!('https://example.com/mcp')).toThrow(/transport/i);

      // Explicit valid transports pass.
      expect(resolveTransportType!('http://127.0.0.1:3006/sse', 'sse')).toBe('sse');
      expect(resolveTransportType!('http://127.0.0.1:3006/mcp', 'streamable-http')).toBe('streamable-http');
      expect(resolveTransportType!('ws://127.0.0.1:3006/message', 'websocket')).toBe('websocket');

      // Protocol mismatches are rejected.
      expect(() => resolveTransportType!('ws://127.0.0.1:3006/message', 'sse')).toThrow();
      expect(() => resolveTransportType!('ws://127.0.0.1:3006/message', 'streamable-http')).toThrow();
      expect(() => resolveTransportType!('http://127.0.0.1:3006/mcp', 'websocket')).toThrow();

      // ws:// and wss:// allow omitted transportType.
      expect(resolveTransportType!('ws://127.0.0.1:3006/message')).toBe('websocket');
      expect(resolveTransportType!('wss://example.com/ws')).toBe('websocket');
    });

    it('getPrimitivesWithBackwardsCompatibility reconnects when called with a different (uri, type)', async () => {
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

      await mcpClientIndex.getPrimitivesWithBackwardsCompatibility(uriB, false, 'streamable-http');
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
    it('useConnectionStore.applyConnectionSnapshot ignores stale revisions and atomically updates serverInfo and discoveryStatus', () => {
      const store = connectionStoreModule.useConnectionStore;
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
      useToolStore.setState({
        availableTools: tools,
        enabledTools: new Set(['start_process']),
      });

      // Browser claims Linux, proxy reports Windows -> PowerShell syntax wins.
      restoreNavigator = stubNavigatorPlatform('Linux x86_64', 'Mozilla/5.0 (X11; Linux x86_64)');
      (
        connectionStoreModule.useConnectionStore as unknown as { setState: (s: Record<string, unknown>) => void }
      ).setState({
        serverInfo: { name: 'dreamwalk-proxy', version: '0.8.0', hostOs: 'windows' },
      });
      const winText = buildCurrentInstructions();
      expect(winText).toContain('PowerShell');

      // Browser claims Windows, proxy reports Unix -> Bash syntax wins.
      restoreNavigator();
      restoreNavigator = stubNavigatorPlatform('Win32', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)');
      (
        connectionStoreModule.useConnectionStore as unknown as { setState: (s: Record<string, unknown>) => void }
      ).setState({
        serverInfo: { name: 'dreamwalk-proxy', version: '0.8.0', hostOs: 'unix' },
      });
      const unixText = buildCurrentInstructions();
      expect(unixText).toContain('Bash');

      // Without serverInfo.hostOs, fallback matches browser navigator (Windows -> PowerShell).
      (
        connectionStoreModule.useConnectionStore as unknown as { setState: (s: Record<string, unknown>) => void }
      ).setState({
        serverInfo: undefined,
      });
      const fallbackText = buildCurrentInstructions();
      expect(fallbackText).toContain('PowerShell');

      // Direct generator sanity check remains consistent.
      expect(generateInstructionsCompact(tools, '', false, 'windows')).toContain('PowerShell');
      expect(generateInstructionsCompact(tools, '', false, 'unix')).toContain('Bash');
    });
  });
});
