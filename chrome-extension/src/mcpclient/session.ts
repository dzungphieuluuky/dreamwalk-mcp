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
export interface ConnectionRequest {
  uri: string;
  type: TransportType;
  config?: Record<string, any>;
}
export interface ClientConfig {
  plugins?: {
    sse?: { connectionTimeout?: number };
    websocket?: { protocols?: string[]; connectionTimeout?: number; binaryType?: 'blob' | 'arraybuffer' };
    'streamable-http'?: { connectionTimeout?: number };
  };
}
export interface AllEvents {
  'client:error': { error: Error; context?: string };
  'connection:status-changed': {
    isConnected: boolean;
    type: TransportType | null;
    error?: string;
    dropped?: boolean;
    detail?: string;
  };
}

type Listener<T> = (event: T) => void;
type ManagedTransport = SseTransport | WebSocketTransport | StreamableHttpTransport;

const PRIMITIVES_CACHE_TTL_MS = 5_000;
const CONNECT_TIMEOUT_MS = 30_000;
const HEALTH_PING_TIMEOUT_MS = 8_000;
const DEFAULT_PLUGINS: NonNullable<ClientConfig['plugins']> = {
  sse: { connectionTimeout: 5000 },
  websocket: { protocols: ['mcp-v1'], binaryType: 'arraybuffer' },
  'streamable-http': { connectionTimeout: 5000 },
};

export class McpSession {
  private listeners = new Map<keyof AllEvents, Set<Listener<any>>>();
  private config: NonNullable<ClientConfig['plugins']>;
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

  constructor(config: ClientConfig = {}) {
    this.config = { ...DEFAULT_PLUGINS, ...config.plugins };
  }

  on<K extends keyof AllEvents>(event: K, listener: Listener<AllEvents[K]>): this {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    set.add(listener);
    return this;
  }

  private emit<K extends keyof AllEvents>(event: K, payload: AllEvents[K]): void {
    for (const fn of Array.from(this.listeners.get(event) ?? [])) {
      try {
        fn(payload);
      } catch (err) {
        logger.error(`Listener error (${event}):`, err);
      }
    }
  }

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
      if (this.connectionPromise) {
        await this.connectionPromise.catch(() => {});
        continue;
      }
      const promise = (async () => {
        if (this.isConnectedFlag && (this.activeType !== request.type || this.activeUri !== request.uri))
          await this.disconnect();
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
    const { uri, type, config } = request;
    if (type === 'websocket') {
      const ws = { ...this.config.websocket, ...config };
      const endpoint = new URL(uri);
      if (token) endpoint.searchParams.set('token', token);
      return new WebSocketTransport(endpoint.href, {
        protocols: ws.protocols,
        connectTimeoutMs: ws.connectionTimeout,
        binaryType: ws.binaryType,
      });
    }
    if (type === 'streamable-http') return new StreamableHttpTransport(uri, token ? async () => token : undefined);
    const sse = { ...this.config.sse, ...config };
    return new SseTransport(uri, { token, connectTimeoutMs: sse.connectionTimeout });
  }

  private async performConnection(request: ConnectionRequest): Promise<void> {
    const { uri, type } = request;
    try {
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
      this.emit('connection:status-changed', { isConnected: true, type, error: undefined });
    } catch (error) {
      const diagnosis = classifyConnectionError(error, { uri, transport: type });
      const wrapped =
        error instanceof Error && (error.message.includes('timeout') || error.message.includes('HTTPS'))
          ? error
          : new Error(`${type}: ${diagnosis.title}. ${diagnosis.cause}`);
      logger.error('Connection failed:', error);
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
    try {
      await this.cleanup();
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
    for (const u of this.transportUnsubscribers.splice(0)) u();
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

  private async handleFailureIfUnhealthy(detail: string): Promise<void> {
    const currentType = this.activeType;
    if (!(await this.isHealthy())) {
      this.isConnectedFlag = false;
      this.emit('connection:status-changed', { isConnected: false, type: currentType, dropped: true, detail });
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
    this.inflightToolCalls++;
    try {
      const callMeta =
        adapterName || meta
          ? { ...(meta ?? {}), ...(adapterName ? { 'dreamwalk/adapter': adapterName } : {}) }
          : undefined;
      return await this.coreClient.callToolRaw(toolName, args, undefined, callMeta);
    } catch (error) {
      await this.handleFailureIfUnhealthy('Connection lost during tool call');
      throw error instanceof Error ? error : new Error(String(error));
    } finally {
      unsubLoss?.();
      this.inflightToolCalls--;
    }
  }

  async sendMetrics(payload: Record<string, unknown>): Promise<boolean> {
    if (
      !this.isConnectedFlag ||
      !this.coreClient ||
      !this.activeTransport?.isConnected() ||
      this.coreClient.getServerInfo()?.metricsSupported !== true
    ) {
      return false;
    }
    try {
      await this.coreClient.notify('notifications/dreamwalk/metrics', payload);
      return true;
    } catch {
      return false;
    }
  }

  private async fetchOptional(
    kind: 'resources' | 'prompts',
  ): Promise<{ status: DiscoveryCategoryStatus; items: any[]; warning?: string }> {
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
  }

  async getPrimitives(forceRefresh = false): Promise<PrimitivesResponse> {
    if (!this.isConnectedFlag || !this.coreClient) throw new Error('Not connected to any MCP server');
    if (!forceRefresh && this.primitivesCache && Date.now() - this.primitivesCacheTime < PRIMITIVES_CACHE_TTL_MS) {
      return this.primitivesCache;
    }
    try {
      const [{ catalog, warnings: toolWarnings }, resourcesResult, promptsResult] = await Promise.all([
        this.coreClient.listTools(),
        this.fetchOptional('resources'),
        this.fetchOptional('prompts'),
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
      this.primitivesCache = {
        tools,
        resources: resourcesResult.items,
        prompts: promptsResult.items,
        discoveryStatus,
        timestamp: Date.now(),
      };
      this.primitivesCacheTime = Date.now();
      return this.primitivesCache;
    } catch (error) {
      await this.handleFailureIfUnhealthy('Connection lost while getting primitives');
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
    const { activeTransport: transport, coreClient: client } = this;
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
}
