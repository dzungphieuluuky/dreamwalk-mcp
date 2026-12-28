import { McpClient as CoreMcpClient, ProtocolError, type ServerInfo } from '../../../packages/core-protocol/src/client';
import { SseTransport } from '../../../packages/core-protocol/src/sse-transport';
import { isLoopback, StreamableHttpTransport } from '../../../packages/core-protocol/src/streamable-http';
import { WebSocketTransport } from '../../../packages/core-protocol/src/ws-transport';
import { createLogger } from '@extension/shared/lib/logger';
import { classifyConnectionError } from '@extension/shared/lib/connection-diagnostics';
import type {
  DiscoveryCategoryStatus,
  DiscoveryStatus,
  NormalizedTool,
  PrimitivesResponse,
} from './types/primitives.js';

const logger = createLogger('McpSession');

export type TransportType = 'sse' | 'websocket' | 'streamable-http';
export interface PluginConfig {
  [key: string]: any;
}
export interface PluginMetadata {
  readonly name: string;
  readonly version: string;
  readonly transportType: TransportType;
  readonly description?: string;
  readonly author?: string;
}
export interface ITransportPlugin {
  readonly metadata: PluginMetadata;
}
export interface GlobalConfig {
  timeout: number;
  maxRetries: number;
  reconnectDelay: number;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
}
export interface SSEPluginConfig extends PluginConfig {
  keepAlive?: boolean;
  connectionTimeout?: number;
  readTimeout?: number;
  headers?: Record<string, string>;
}
export interface WebSocketPluginConfig extends PluginConfig {
  protocols?: string[];
  pingInterval?: number;
  pongTimeout?: number;
  maxReconnectAttempts?: number;
  binaryType?: 'blob' | 'arraybuffer';
}
export interface StreamableHttpPluginConfig extends PluginConfig {
  keepAlive?: boolean;
  connectionTimeout?: number;
  readTimeout?: number;
  headers?: Record<string, string>;
  fallbackToSSE?: boolean;
  maxRetries?: number;
}
export interface ClientConfig {
  defaultTransport: TransportType;
  defaultUri: string;
  plugins: { sse?: SSEPluginConfig; websocket?: WebSocketPluginConfig; 'streamable-http'?: StreamableHttpPluginConfig };
  global: GlobalConfig;
}
export interface ConnectionRequest {
  uri: string;
  type: TransportType;
  config?: PluginConfig;
}

export const DEFAULT_CLIENT_CONFIG: ClientConfig = {
  defaultTransport: 'sse',
  defaultUri: 'http://localhost:3006/sse',
  plugins: {
    sse: { keepAlive: true, connectionTimeout: 5000, readTimeout: 30000 },
    websocket: {
      protocols: ['mcp-v1'],
      pingInterval: 30000,
      pongTimeout: 5000,
      maxReconnectAttempts: 3,
      binaryType: 'arraybuffer',
    },
    'streamable-http': {
      keepAlive: true,
      connectionTimeout: 5000,
      readTimeout: 30000,
      fallbackToSSE: false,
      maxRetries: 2,
    },
  },
  global: { timeout: 30000, maxRetries: 3, reconnectDelay: 2000, logLevel: 'info' },
};

export interface AllEvents {
  'client:initialized': { config: any };
  'client:connecting': { uri: string; type: TransportType };
  'client:connected': { uri: string; type: TransportType };
  'client:disconnecting': { type: TransportType };
  'client:disconnected': { type: TransportType };
  'client:error': { error: Error; context?: string };
  'client:plugin-switched': { from: TransportType | null; to: TransportType };
  'registry:plugin-registered': { plugin: ITransportPlugin };
  'registry:plugin-unregistered': { type: TransportType };
  'registry:plugins-loaded': { count: number };
  'connection:status-changed': {
    isConnected: boolean;
    type: TransportType | null;
    error?: string;
    dropped?: boolean;
    detail?: string;
  };
  'connection:health-check': { healthy: boolean; type: TransportType; timestamp: number };
  'connection:reconnecting': { attempt: number; maxAttempts: number; type: TransportType };
  'tool:call-started': { toolName: string; args: any };
  'tool:call-completed': { toolName: string; result: any; duration: number };
  'tool:call-failed': { toolName: string; error: Error; duration: number };
  'tools:list-updated': { tools: any[]; type: TransportType };
}

type Listener<T> = (event: T) => void;
type ManagedTransport = SseTransport | WebSocketTransport | StreamableHttpTransport;

const AVAILABLE_TRANSPORTS: TransportType[] = ['sse', 'websocket', 'streamable-http'];
const PRIMITIVES_CACHE_TTL_MS = 5_000;
const CONNECT_TIMEOUT_MS = 30_000;
const HEALTH_PING_TIMEOUT_MS = 8_000;

export class EventEmitter<TEvents extends Record<string, any> = AllEvents> {
  private listeners = new Map<keyof TEvents, Set<Listener<any>>>();
  on<K extends keyof TEvents>(event: K, listener: Listener<TEvents[K]>): this {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
    return this;
  }
  off<K extends keyof TEvents>(event: K, listener: Listener<TEvents[K]>): this {
    this.listeners.get(event)?.delete(listener);
    return this;
  }
  once<K extends keyof TEvents>(event: K, listener: Listener<TEvents[K]>): this {
    const wrap: Listener<TEvents[K]> = payload => {
      this.off(event, wrap);
      listener(payload);
    };
    return this.on(event, wrap);
  }
  emit<K extends keyof TEvents>(event: K, payload: TEvents[K]): boolean {
    const set = this.listeners.get(event);
    if (!set || set.size === 0) return false;
    for (const fn of Array.from(set)) {
      try {
        fn(payload);
      } catch (err) {
        logger.error(`Error in listener for ${String(event)}:`, err);
      }
    }
    return true;
  }
  removeAllListeners<K extends keyof TEvents>(event?: K): this {
    if (event === undefined) this.listeners.clear();
    else this.listeners.delete(event);
    return this;
  }
  listenerCount<K extends keyof TEvents>(event: K): number {
    return this.listeners.get(event)?.size ?? 0;
  }
}

const mergeConfig = (base: ClientConfig, patch: Partial<ClientConfig>): ClientConfig => ({
  ...base,
  ...patch,
  global: { ...base.global, ...patch.global },
  plugins: { ...base.plugins, ...patch.plugins },
});

export class McpSession extends EventEmitter<AllEvents> {
  private config: ClientConfig;
  private coreClient: CoreMcpClient | null = null;
  private activeTransport: ManagedTransport | null = null;
  private activeType: TransportType | null = null;
  private activeUri = '';
  private isConnectedFlag = false;
  private disconnecting = false;
  private connectionPromise: Promise<void> | null = null;
  private transportUnsubscribers: Array<() => void> = [];
  private inflightToolCalls = 0;
  lastHealthFailure: 'timeout' | 'unreachable' | null = null;
  private primitivesCache: PrimitivesResponse | null = null;
  private primitivesCacheTime = 0;
  private lastDiscoveryStatus: DiscoveryStatus | null = null;

  constructor(config: Partial<ClientConfig> = {}) {
    super();
    this.config = mergeConfig(DEFAULT_CLIENT_CONFIG, config);
    this.emit('client:initialized', { config: this.config });
  }

  async initialize(): Promise<void> {}

  private isAlreadyConnectedTo(request: ConnectionRequest): boolean {
    return (
      this.isConnectedFlag &&
      this.activeType === request.type &&
      this.activeUri === request.uri &&
      this.activeTransport?.isConnected() === true
    );
  }

  async connect(request: ConnectionRequest): Promise<void> {
    for (;;) {
      if (this.isAlreadyConnectedTo(request)) return;
      const inflight = this.connectionPromise;
      if (inflight) {
        try {
          await inflight;
        } catch {
          /* retry with new request */
        }
        continue;
      }
      const promise = (async () => {
        if (this.isConnectedFlag && (this.activeType !== request.type || this.activeUri !== request.uri)) {
          await this.disconnect();
        }
        await this.performConnection(request);
      })();
      this.connectionPromise = promise;
      try {
        await promise;
        return;
      } finally {
        if (this.connectionPromise === promise) this.connectionPromise = null;
      }
    }
  }

  private createTransport(request: ConnectionRequest, token?: string): ManagedTransport {
    const { uri, type, config: pluginConfig } = request;
    const merged = { ...this.config.plugins[type], ...pluginConfig };
    if (type === 'websocket') {
      const ws = merged as WebSocketPluginConfig & { connectionTimeout?: number };
      const endpoint = new URL(uri);
      if (token) endpoint.searchParams.set('token', token);
      return new WebSocketTransport(endpoint.href, {
        protocols: ws.protocols,
        connectTimeoutMs: ws.connectionTimeout,
        binaryType: ws.binaryType,
      });
    }
    if (type === 'streamable-http') return new StreamableHttpTransport(uri, token ? async () => token : undefined);
    return new SseTransport(uri, { token, connectTimeoutMs: (merged as SSEPluginConfig).connectionTimeout });
  }

  private async performConnection(request: ConnectionRequest): Promise<void> {
    const { uri, type } = request;
    try {
      this.emit('client:connecting', { uri, type });
      if (this.isConnectedFlag) await this.disconnect();
      this.disconnecting = false;
      const endpoint = new URL(uri);
      let token: string | undefined;
      if (isLoopback(endpoint)) {
        const { mcpProxyAuth } = await chrome.storage.session.get<{ mcpProxyAuth?: { uri: string; token: string } }>(
          'mcpProxyAuth',
        );
        if (mcpProxyAuth?.uri === endpoint.href) token = mcpProxyAuth.token;
      }
      const transport = this.createTransport(request, token);
      const client = new CoreMcpClient(`mcp-${type}`, transport, undefined, {
        acceptCompatVersions: true,
        skipDiscover: true,
      });
      this.activeTransport = transport;
      this.activeType = type;
      this.coreClient = client;

      const onDrop = (droppedType: TransportType, detail: string) => {
        if (this.activeTransport !== transport || this.disconnecting) return;
        this.isConnectedFlag = false;
        this.emit('connection:status-changed', { isConnected: false, type: droppedType, dropped: true, detail });
        void this.cleanup();
      };
      if (transport instanceof SseTransport) {
        this.transportUnsubscribers.push(transport.onStreamLoss(() => onDrop('sse', 'SSE stream disconnected')));
      } else if (transport instanceof WebSocketTransport) {
        this.transportUnsubscribers.push(
          transport.onClose(() => onDrop('websocket', 'WebSocket disconnected: connection closed')),
        );
      }

      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          (async () => {
            if (transport instanceof SseTransport || transport instanceof WebSocketTransport) await transport.connect();
            await client.connect();
          })(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`MCP client connection timeout after ${CONNECT_TIMEOUT_MS}ms`)),
              CONNECT_TIMEOUT_MS,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }

      this.isConnectedFlag = true;
      this.activeUri = uri;
      this.clearPrimitivesCache();
      this.emit('client:connected', { uri, type });
      this.emit('connection:status-changed', { isConnected: true, type, error: undefined });
    } catch (error) {
      const diagnosis = classifyConnectionError(error, { uri, transport: type });
      const wrapped =
        error instanceof Error && (error.message.includes('timeout') || error.message.includes('HTTPS'))
          ? error
          : new Error(`${type}: ${diagnosis.title}. ${diagnosis.cause}`);
      logger.error(`Connection failed:`, error);
      await this.cleanup();
      this.emit('client:error', { error: wrapped, context: 'connection' });
      this.emit('connection:status-changed', { isConnected: false, type, error: wrapped.message });
      throw wrapped;
    }
  }

  async disconnect(): Promise<void> {
    if (!this.isConnectedFlag && !this.activeTransport) return;
    const currentType = this.activeType;
    this.disconnecting = true;
    this.activeUri = '';
    if (currentType) this.emit('client:disconnecting', { type: currentType });
    try {
      await this.cleanup();
      if (currentType) this.emit('client:disconnected', { type: currentType });
      this.emit('connection:status-changed', { isConnected: false, type: currentType || null });
    } catch (error) {
      this.emit('client:error', {
        error: error instanceof Error ? error : new Error(String(error)),
        context: 'disconnect',
      });
    } finally {
      this.disconnecting = false;
    }
  }

  private async cleanup(): Promise<void> {
    const unsubs = this.transportUnsubscribers;
    this.transportUnsubscribers = [];
    for (const u of unsubs) u();
    const transport = this.activeTransport;
    this.activeTransport = null;
    this.coreClient = null;
    this.activeType = null;
    this.isConnectedFlag = false;
    this.clearPrimitivesCache();
    if (transport) {
      try {
        await transport.close();
      } catch (err) {
        logger.warn('Error closing transport:', err);
      }
    }
  }

  async callTool(
    toolName: string,
    args: Record<string, any>,
    adapterName?: string,
    onStreamLoss?: () => void,
    meta?: Record<string, unknown>,
  ): Promise<any> {
    if (!this.isConnectedFlag || !this.coreClient || !this.activeTransport)
      throw new Error('Not connected to any MCP server');
    const unsubLoss =
      this.activeTransport instanceof SseTransport && onStreamLoss
        ? this.activeTransport.onStreamLoss(onStreamLoss)
        : undefined;
    const start = Date.now();
    this.emit('tool:call-started', { toolName, args });
    this.inflightToolCalls++;
    try {
      const callMeta =
        adapterName || meta
          ? { ...(meta ?? {}), ...(adapterName ? { 'dreamwalk/adapter': adapterName } : {}) }
          : undefined;
      const result = await this.coreClient.callToolRaw(toolName, args, undefined, callMeta);
      this.emit('tool:call-completed', { toolName, result, duration: Date.now() - start });
      return result;
    } catch (error) {
      const toolError = error instanceof Error ? error : new Error(String(error));
      this.emit('tool:call-failed', { toolName, error: toolError, duration: Date.now() - start });
      const currentType = this.activeType;
      if (!(await this.isHealthy())) {
        this.isConnectedFlag = false;
        this.emit('connection:status-changed', {
          isConnected: false,
          type: currentType,
          dropped: true,
          detail: 'Connection lost during tool call',
        });
      }
      throw toolError;
    } finally {
      unsubLoss?.();
      this.inflightToolCalls--;
    }
  }

  async getPrimitives(forceRefresh = false): Promise<PrimitivesResponse> {
    if (!this.isConnectedFlag || !this.coreClient) throw new Error('Not connected to any MCP server');
    if (!forceRefresh && this.primitivesCache && Date.now() - this.primitivesCacheTime < PRIMITIVES_CACHE_TTL_MS) {
      return this.primitivesCache;
    }
    const fetchOptional = async (
      kind: 'resources' | 'prompts',
    ): Promise<{ status: DiscoveryCategoryStatus; items: any[]; warning?: string }> => {
      const core = this.coreClient;
      if (!core) return { status: 'failed', items: [], warning: 'MCP client unavailable' };
      const withStatus = kind === 'resources' ? core.listResourcesWithStatus : core.listPromptsWithStatus;
      try {
        if (typeof withStatus === 'function') {
          const res = await withStatus.call(core);
          return {
            status: res.status,
            items: Array.isArray(res.items) ? res.items : [],
            ...(res.warning ? { warning: res.warning } : {}),
          };
        }
        const items = kind === 'resources' ? await core.listResources() : await core.listPrompts();
        return { status: 'ok', items: Array.isArray(items) ? items : [] };
      } catch (err) {
        if (err instanceof ProtocolError && [-32601, -32600].includes(err.code ?? 0))
          return { status: 'unsupported', items: [] };
        return { status: 'failed', items: [], warning: `${kind}: ${err instanceof Error ? err.message : String(err)}` };
      }
    };
    try {
      const [{ catalog, warnings: toolWarnings }, resourcesResult, promptsResult] = await Promise.all([
        this.coreClient.listTools(),
        fetchOptional('resources'),
        fetchOptional('prompts'),
      ]);
      const warnings = [
        ...(Array.isArray(toolWarnings) ? toolWarnings : []),
        ...(resourcesResult.warning ? [resourcesResult.warning] : []),
        ...(promptsResult.warning ? [promptsResult.warning] : []),
      ];
      const discoveryStatus: DiscoveryStatus = {
        tools: 'ok',
        resources: resourcesResult.status,
        prompts: promptsResult.status,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
      this.lastDiscoveryStatus = discoveryStatus;
      const tools: NormalizedTool[] = catalog.manifest().map(entry => {
        const def = catalog.describe_tool({ name: entry.toolName });
        return {
          name: def.name,
          ...(def.providerId && { providerId: def.providerId }),
          description: def.description,
          ...(def.annotations && { annotations: def.annotations }),
          ...(def.outputSchema && { outputSchema: def.outputSchema }),
          input_schema: def.inputSchema,
          schema: JSON.stringify(def.inputSchema),
        };
      });
      const response: PrimitivesResponse = {
        tools,
        resources: resourcesResult.items,
        prompts: promptsResult.items,
        discoveryStatus,
        timestamp: Date.now(),
      };
      this.primitivesCache = response;
      this.primitivesCacheTime = Date.now();
      if (this.activeType) this.emit('tools:list-updated', { tools, type: this.activeType });
      return response;
    } catch (error) {
      const currentType = this.activeType;
      if (!(await this.isHealthy())) {
        this.isConnectedFlag = false;
        this.emit('connection:status-changed', {
          isConnected: false,
          type: currentType,
          dropped: true,
          detail: 'Connection lost while getting primitives',
        });
      }
      throw error;
    }
  }

  private clearPrimitivesCache(): void {
    this.primitivesCache = null;
    this.primitivesCacheTime = 0;
    this.lastDiscoveryStatus = null;
  }

  async isHealthy(): Promise<boolean> {
    if (this.connectionPromise || !this.isConnectedFlag || !this.coreClient || !this.activeTransport) return false;
    if (!this.activeTransport.isConnected()) {
      this.lastHealthFailure = 'unreachable';
      await this.cleanup();
      return false;
    }
    const transport = this.activeTransport,
      client = this.coreClient;
    try {
      await client.ping(HEALTH_PING_TIMEOUT_MS);
      this.lastHealthFailure = null;
      return true;
    } catch (error) {
      if (this.connectionPromise || this.activeTransport !== transport || this.coreClient !== client) return false;
      const isTimeout = error instanceof ProtocolError && error.code === -32001;
      if (error instanceof ProtocolError && error.code !== undefined && !isTimeout) {
        this.lastHealthFailure = null;
        return true;
      }
      if (isTimeout && this.inflightToolCalls > 0) return true;
      this.lastHealthFailure = isTimeout ? 'timeout' : 'unreachable';
      await this.cleanup();
      return false;
    }
  }

  isConnected(): boolean {
    return this.isConnectedFlag && this.activeTransport?.isConnected() === true;
  }
  getServerInfo(): ServerInfo | undefined {
    return this.coreClient?.getServerInfo();
  }
  getLastDiscoveryStatus(): DiscoveryStatus | null {
    return this.lastDiscoveryStatus ? { ...this.lastDiscoveryStatus } : null;
  }
  get toolCallsInFlight(): number {
    return this.inflightToolCalls;
  }
  getConnectionInfo() {
    return {
      isConnected: this.isConnectedFlag,
      type: this.activeType,
      uri: this.activeUri || null,
      pluginInfo: this.activeType ? { transportType: this.activeType } : null,
    };
  }
  getAvailableTransports(): TransportType[] {
    return [...AVAILABLE_TRANSPORTS];
  }
  async switchTransport(request: ConnectionRequest): Promise<void> {
    if (this.activeType !== request.type)
      this.emit('client:plugin-switched', { from: this.activeType, to: request.type });
    await this.connect(request);
  }
  getConfig(): ClientConfig {
    return { ...this.config };
  }
  updateConfig(newConfig: Partial<ClientConfig>): void {
    this.config = mergeConfig(this.config, newConfig);
  }
}

export { McpSession as McpClient };
