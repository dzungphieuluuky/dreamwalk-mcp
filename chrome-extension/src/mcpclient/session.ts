import { McpClient as CoreMcpClient, ProtocolError, type ServerInfo } from '../../../packages/core-protocol/src/client';
import { isLoopback, StreamableHttpTransport } from '../../../packages/core-protocol/src/streamable-http';
import { createLogger } from '@extension/shared/lib/logger';
import { classifyConnectionError } from '@extension/shared/lib/connection-diagnostics';
import type {
  DiscoveryCategoryStatus,
  DiscoveryStatus,
  NormalizedTool,
  PrimitivesResponse,
} from './types/primitives.js';

const logger = createLogger('McpSession');

export type TransportType = 'streamable-http';
export interface ConnectionRequest {
  uri: string;
  type: TransportType;
  config?: Record<string, any>;
}
export interface ClientConfig {
  plugins?: {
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

const PRIMITIVES_CACHE_TTL_MS = 5_000;
const CONNECT_TIMEOUT_MS = 30_000;
const HEALTH_PING_TIMEOUT_MS = 8_000;

export class McpSession {
  private listeners = new Map<keyof AllEvents, Set<Listener<any>>>();
  private coreClient: CoreMcpClient | null = null;
  private activeTransport: StreamableHttpTransport | null = null;
  private activeType: TransportType | null = null;
  private activeUri = '';
  private isConnectedFlag = false;
  private disconnecting = false;
  private connectEpoch = 0;
  private connectionPromise: Promise<void> | null = null;
  private inflightToolCalls = 0;
  lastHealthFailure: 'timeout' | 'unreachable' | null = null;
  private primitivesCache: PrimitivesResponse | null = null;
  private primitivesCacheTime = 0;
  private lastDiscoveryStatus: DiscoveryStatus | null = null;

  constructor(_config: ClientConfig = {}) {}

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

  private createTransport(request: ConnectionRequest, getToken?: () => Promise<string>): StreamableHttpTransport {
    return new StreamableHttpTransport(request.uri, getToken);
  }

  private async performConnection(request: ConnectionRequest): Promise<void> {
    const { uri, type } = request;
    let transport: StreamableHttpTransport | null = null;
    let epoch = ++this.connectEpoch;
    try {
      if (this.isConnectedFlag) await this.disconnect();
      epoch = ++this.connectEpoch;
      this.disconnecting = false;
      const endpoint = new URL(uri);
      let token: string | undefined;
      if (isLoopback(endpoint)) {
        const { mcpProxyAuth } = await chrome.storage.session.get<{ mcpProxyAuth?: { uri: string; token: string } }>(
          'mcpProxyAuth',
        );
        if (epoch !== this.connectEpoch || this.disconnecting) return;
        if (mcpProxyAuth?.uri === endpoint.href) token = mcpProxyAuth.token;
      }
      const authToken = token;
      transport = this.createTransport(request, authToken ? async () => authToken : undefined);
      const client = new CoreMcpClient(`mcp-${type}`, transport, undefined, {
        acceptCompatVersions: true,
        skipDiscover: true,
      });
      this.activeTransport = transport;
      this.activeType = type;
      this.coreClient = client;

      const ownedTransport = transport;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          client.connect(),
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

      if (epoch !== this.connectEpoch || this.activeTransport !== ownedTransport || this.disconnecting) {
        await ownedTransport.close().catch(() => {});
        return;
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
      if (epoch !== this.connectEpoch && this.activeTransport !== transport) {
        if (transport) await transport.close().catch(() => {});
        throw wrapped;
      }
      await this.cleanup();
      this.emit('client:error', { error: wrapped, context: 'connection' });
      this.emit('connection:status-changed', { isConnected: false, type, error: wrapped.message });
      throw wrapped;
    }
  }

  async disconnect(): Promise<void> {
    this.connectEpoch++;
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
    this.connectEpoch++;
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
    _onStreamLoss?: () => void,
    meta?: Record<string, unknown>,
  ): Promise<any> {
    if (!this.isConnectedFlag || !this.coreClient || !this.activeTransport)
      throw new Error('Not connected to any MCP server');
    this.inflightToolCalls++;
    try {
      const callMeta =
        adapterName || meta
          ? { ...(meta ?? {}), ...(adapterName ? { 'dreamwalk/adapter': adapterName } : {}) }
          : undefined;
      return await this.coreClient.callToolRaw(toolName, args, undefined, callMeta);
    } catch (error) {
      const code = (error as { code?: unknown })?.code;
      const isDaemonReject = code === -32010 || code === -32011 || code === -32012;
      if (!isDaemonReject) {
        await this.handleFailureIfUnhealthy('Connection lost during tool call');
      }
      throw error instanceof Error ? error : new Error(String(error));
    } finally {
      this.inflightToolCalls--;
    }
  }

  async daemon(op: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    if (!this.isConnectedFlag || !this.coreClient || !this.activeTransport) {
      throw new Error('Not connected to any MCP server');
    }
    return this.coreClient.daemon(op, params);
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
    const client = this.coreClient;
    const epoch = this.connectEpoch;
    const current = () => client === this.coreClient && epoch === this.connectEpoch;
    try {
      const [{ catalog, warnings: toolWarnings }, resourcesResult, promptsResult] = await Promise.all([
        client.listTools(),
        this.fetchOptional('resources'),
        this.fetchOptional('prompts'),
      ]);
      if (!current()) throw new Error('Connection changed during tool discovery');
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
          ...(def.promptEager !== undefined && { promptEager: def.promptEager }),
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
      if (current()) await this.handleFailureIfUnhealthy('Connection lost while getting primitives');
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
      if (
        this.connectionPromise ||
        !this.isConnectedFlag ||
        this.activeTransport !== transport ||
        this.coreClient !== client
      ) {
        return false;
      }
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
