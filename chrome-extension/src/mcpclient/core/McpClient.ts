import {
  McpClient as CoreMcpClient,
  ProtocolError,
  type ServerInfo,
} from '../../../../packages/core-protocol/src/client';
import { SseTransport } from '../../../../packages/core-protocol/src/sse-transport';
import { isLoopback, StreamableHttpTransport } from '../../../../packages/core-protocol/src/streamable-http';
import { WebSocketTransport } from '../../../../packages/core-protocol/src/ws-transport';
import { createLogger } from '@extension/shared/lib/logger';
import { classifyConnectionError } from '@extension/shared/lib/connection-diagnostics';

import { EventEmitter } from './EventEmitter.js';
import type { ClientConfig, ConnectionRequest } from '../types/config.js';
import { DEFAULT_CLIENT_CONFIG } from '../types/config.js';
import type { TransportType } from '../types/plugin.js';
import type {
  DiscoveryCategoryStatus,
  DiscoveryStatus,
  NormalizedTool,
  PrimitivesResponse,
} from '../types/primitives.js';
import type { AllEvents } from '../types/events.js';

const logger = createLogger('McpClient');

type ManagedTransport = SseTransport | WebSocketTransport | StreamableHttpTransport;

const AVAILABLE_TRANSPORTS: TransportType[] = ['sse', 'websocket', 'streamable-http'];
const PRIMITIVES_CACHE_TTL_MS = 5_000;
const CONNECT_TIMEOUT_MS = 30_000;
const HEALTH_PING_TIMEOUT_MS = 8_000;

export class McpClient extends EventEmitter<AllEvents> {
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
  /** Why the last health check failed (for telemetry): no reply in time, or the server could not be reached. */
  lastHealthFailure: 'timeout' | 'unreachable' | null = null;
  private primitivesCache: PrimitivesResponse | null = null;
  private primitivesCacheTime = 0;
  private lastDiscoveryStatus: DiscoveryStatus | null = null;

  constructor(config: Partial<ClientConfig> = {}) {
    super();

    this.config = {
      ...DEFAULT_CLIENT_CONFIG,
      ...config,
      global: {
        ...DEFAULT_CLIENT_CONFIG.global,
        ...config.global,
      },
      plugins: {
        ...DEFAULT_CLIENT_CONFIG.plugins,
        ...config.plugins,
      },
    };

    logger.debug('[McpClient] Initialized with config:', this.config);
    this.emit('client:initialized', { config: this.config });
  }

  async initialize(): Promise<void> {
    // Zero-SDK core-protocol transports require no dynamic plugin loading.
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
      if (this.isAlreadyConnectedTo(request)) {
        logger.debug(`Already connected via ${request.type}, skipping`);
        return;
      }

      const inflight = this.connectionPromise;
      if (inflight) {
        logger.debug('[McpClient] Connection already in progress, waiting...');
        try {
          await inflight;
        } catch {
          logger.debug('[McpClient] Previous connection failed, starting new one');
        }
        continue;
      }

      const promise = (async () => {
        if (this.isConnectedFlag && (this.activeType !== request.type || this.activeUri !== request.uri)) {
          logger.debug(`Switching from ${this.activeType} to ${request.type}`);
          await this.disconnect();
        }
        await this.performConnection(request);
      })();

      this.connectionPromise = promise;
      try {
        await promise;
        return;
      } finally {
        if (this.connectionPromise === promise) {
          this.connectionPromise = null;
        }
      }
    }
  }

  private createTransport(request: ConnectionRequest, token?: string): ManagedTransport {
    const { uri, type, config: pluginConfig } = request;
    const merged = { ...this.config.plugins[type], ...pluginConfig };

    if (type === 'websocket') {
      const wsOpts = merged as {
        protocols?: string[];
        connectionTimeout?: number;
        readTimeout?: number;
        binaryType?: BinaryType;
      };
      const endpoint = new URL(uri);
      if (token) endpoint.searchParams.set('token', token);
      return new WebSocketTransport(endpoint.href, {
        protocols: wsOpts.protocols,
        connectTimeoutMs: wsOpts.connectionTimeout,
        binaryType: wsOpts.binaryType,
      });
    }

    if (type === 'streamable-http') {
      return new StreamableHttpTransport(uri, token ? async () => token : undefined);
    }

    const sseOpts = merged as { connectionTimeout?: number };
    return new SseTransport(uri, {
      token,
      connectTimeoutMs: sseOpts.connectionTimeout,
    });
  }

  private async performConnection(request: ConnectionRequest): Promise<void> {
    const { uri, type } = request;
    let transport: ManagedTransport | null = null;

    try {
      logger.debug(`Connecting to ${uri} via ${type}`);
      this.emit('client:connecting', { uri, type });

      if (this.isConnectedFlag) {
        await this.disconnect();
      }

      this.disconnecting = false;
      const endpoint = new URL(uri);
      let token: string | undefined;
      if (isLoopback(endpoint)) {
        const { mcpProxyAuth } = await chrome.storage.session.get<{ mcpProxyAuth?: { uri: string; token: string } }>(
          'mcpProxyAuth',
        );
        if (mcpProxyAuth?.uri === endpoint.href) token = mcpProxyAuth.token;
      }
      transport = this.createTransport(request, token);
      const client = new CoreMcpClient(`mcp-${type}`, transport, undefined, {
        acceptCompatVersions: true,
        skipDiscover: true,
      });

      this.activeTransport = transport;
      this.activeType = type;
      this.coreClient = client;

      if (transport instanceof SseTransport) {
        const captured = transport;
        this.transportUnsubscribers.push(
          captured.onStreamLoss(() => {
            if (this.activeTransport !== captured || this.disconnecting) return;
            logger.debug('SSE stream lost unexpectedly');
            this.isConnectedFlag = false;
            this.emit('connection:status-changed', {
              isConnected: false,
              type: 'sse',
              dropped: true,
              detail: 'SSE stream disconnected',
            });
            void this.cleanup();
          }),
        );
      } else if (transport instanceof WebSocketTransport) {
        const captured = transport;
        this.transportUnsubscribers.push(
          captured.onClose(() => {
            if (this.activeTransport !== captured || this.disconnecting) return;
            logger.debug('WebSocket disconnection detected');
            this.isConnectedFlag = false;
            this.emit('connection:status-changed', {
              isConnected: false,
              type: 'websocket',
              dropped: true,
              detail: 'WebSocket disconnected: connection closed',
            });
            void this.cleanup();
          }),
        );
      }

      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          (async () => {
            if (transport instanceof SseTransport || transport instanceof WebSocketTransport) {
              await transport.connect();
            }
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

      logger.debug(`Successfully connected via ${type}`);
      this.emit('client:connected', { uri, type });
      this.emit('connection:status-changed', {
        isConnected: true,
        type,
        error: undefined,
      });
    } catch (error) {
      const diagnosis = classifyConnectionError(error, { uri, transport: type });
      const rawMessage = error instanceof Error ? error.message : String(error);
      const wrappedError =
        error instanceof Error && (error.message.includes('timeout') || error.message.includes('HTTPS'))
          ? error
          : new Error(`${type}: ${diagnosis.title}. ${diagnosis.cause}`);
      logger.error(`Connection failed (${rawMessage}):`, error);

      await this.cleanup();

      this.emit('client:error', {
        error: wrappedError,
        context: 'connection',
      });
      this.emit('connection:status-changed', {
        isConnected: false,
        type,
        error: wrappedError.message,
      });

      throw wrappedError;
    }
  }

  async disconnect(): Promise<void> {
    if (!this.isConnectedFlag && !this.activeTransport) {
      logger.debug('[McpClient] Already disconnected');
      return;
    }

    const currentType = this.activeType;
    this.disconnecting = true;
    this.activeUri = '';
    logger.debug(`Disconnecting from ${currentType || 'unknown'}`);

    if (currentType) {
      this.emit('client:disconnecting', { type: currentType });
    }

    try {
      await this.cleanup();
      logger.debug('[McpClient] Disconnected successfully');

      if (currentType) {
        this.emit('client:disconnected', { type: currentType });
      }
      this.emit('connection:status-changed', {
        isConnected: false,
        type: currentType || null,
      });
    } catch (error) {
      logger.error('[McpClient] Error during disconnect:', error);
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
    for (const unsub of unsubs) unsub();

    const transport = this.activeTransport;
    this.activeTransport = null;
    this.coreClient = null;
    this.activeType = null;
    this.isConnectedFlag = false;
    this.clearPrimitivesCache();

    if (transport) {
      try {
        await transport.close();
      } catch (error) {
        logger.warn('[McpClient] Error closing transport:', error);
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
    if (!this.isConnectedFlag || !this.coreClient || !this.activeTransport) {
      throw new Error('Not connected to any MCP server');
    }

    const transport = this.activeTransport;
    const unsubLoss =
      transport instanceof SseTransport && onStreamLoss ? transport.onStreamLoss(onStreamLoss) : undefined;

    const startTime = Date.now();
    this.emit('tool:call-started', { toolName, args });
    this.inflightToolCalls++;

    try {
      logger.debug(`Calling tool: ${toolName}`);
      const callMeta =
        adapterName || meta
          ? { ...(meta ?? {}), ...(adapterName ? { 'dreamwalk/adapter': adapterName } : {}) }
          : undefined;
      const result = await this.coreClient.callToolRaw(toolName, args, undefined, callMeta);

      const duration = Date.now() - startTime;
      this.emit('tool:call-completed', { toolName, result, duration });
      return result;
    } catch (error) {
      const duration = Date.now() - startTime;
      const toolError = error instanceof Error ? error : new Error(String(error));
      this.emit('tool:call-failed', { toolName, error: toolError, duration });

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
    if (!this.isConnectedFlag || !this.coreClient) {
      throw new Error('Not connected to any MCP server');
    }

    if (!forceRefresh && this.primitivesCache && this.isCacheValid()) {
      logger.debug('[McpClient] Returning cached primitives');
      return this.primitivesCache;
    }

    try {
      logger.debug('[McpClient] Fetching primitives from server...');
      const fetchOptional = async (
        kind: 'resources' | 'prompts',
      ): Promise<{ status: DiscoveryCategoryStatus; items: any[]; warning?: string }> => {
        const core = this.coreClient;
        if (!core) return { status: 'failed', items: [], warning: 'MCP client unavailable' };
        const withStatus = kind === 'resources' ? core.listResourcesWithStatus : core.listPromptsWithStatus;
        if (typeof withStatus === 'function') {
          try {
            const res = await withStatus.call(core);
            return {
              status: res.status,
              items: Array.isArray(res.items) ? res.items : [],
              ...(res.warning ? { warning: res.warning } : {}),
            };
          } catch (err) {
            if (err instanceof ProtocolError && [-32601, -32600].includes(err.code ?? 0)) {
              return { status: 'unsupported', items: [] };
            }
            const message = err instanceof Error ? err.message : String(err);
            logger.warn(`[McpClient] Failed to list ${kind}:`, err);
            return { status: 'failed', items: [], warning: `${kind}: ${message}` };
          }
        }
        try {
          const items = kind === 'resources' ? await core.listResources() : await core.listPrompts();
          return { status: 'ok', items: Array.isArray(items) ? items : [] };
        } catch (err) {
          if (err instanceof ProtocolError && [-32601, -32600].includes(err.code ?? 0)) {
            return { status: 'unsupported', items: [] };
          }
          const message = err instanceof Error ? err.message : String(err);
          logger.warn(`[McpClient] Failed to list ${kind}:`, err);
          return { status: 'failed', items: [], warning: `${kind}: ${message}` };
        }
      };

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
      const resources = resourcesResult.items;
      const prompts = promptsResult.items;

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
        resources,
        prompts,
        discoveryStatus,
        timestamp: Date.now(),
      };

      this.primitivesCache = response;
      this.primitivesCacheTime = Date.now();

      if (this.activeType) {
        this.emit('tools:list-updated', {
          tools,
          type: this.activeType,
        });
      }

      logger.debug(`Retrieved ${tools.length} tools, ${resources.length} resources, ${prompts.length} prompts`);
      return response;
    } catch (error) {
      logger.error('[McpClient] Failed to get primitives:', error);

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

  private isCacheValid(): boolean {
    return Date.now() - this.primitivesCacheTime < PRIMITIVES_CACHE_TTL_MS;
  }

  async isHealthy(): Promise<boolean> {
    if (this.connectionPromise || !this.isConnectedFlag || !this.coreClient || !this.activeTransport) {
      return false;
    }

    if (!this.activeTransport.isConnected()) {
      this.lastHealthFailure = 'unreachable';
      await this.cleanup();
      return false;
    }

    const transport = this.activeTransport;
    const client = this.coreClient;
    try {
      await client.ping(HEALTH_PING_TIMEOUT_MS);
      this.lastHealthFailure = null;
      return true;
    } catch (error) {
      if (this.connectionPromise || this.activeTransport !== transport || this.coreClient !== client) {
        return false;
      }
      const isTimeout = error instanceof ProtocolError && error.code === -32001;
      // Server answered with a non-timeout JSON-RPC error (e.g. -32601 Method not found): it is alive.
      if (error instanceof ProtocolError && error.code !== undefined && !isTimeout) {
        this.lastHealthFailure = null;
        return true;
      }
      // A server busy inside a long tool call may answer late; the call itself fails if the link really died.
      if (isTimeout && this.inflightToolCalls > 0) {
        return true;
      }
      this.lastHealthFailure = isTimeout ? 'timeout' : 'unreachable';
      logger.warn('[McpClient] Health check failed, dropping the stale connection:', error);
      await this.cleanup();
      return false;
    }
  }

  isConnected(): boolean {
    return this.isConnectedFlag && this.activeTransport?.isConnected() === true;
  }

  /** Name/version/hostOs the server reported at initialize (the proxy reports its own version). */
  getServerInfo(): ServerInfo | undefined {
    return this.coreClient?.getServerInfo();
  }

  /** Per-category discovery status from the latest getPrimitives() call. */
  getLastDiscoveryStatus(): DiscoveryStatus | null {
    return this.lastDiscoveryStatus ? { ...this.lastDiscoveryStatus } : null;
  }

  get toolCallsInFlight(): number {
    return this.inflightToolCalls;
  }

  getConnectionInfo(): {
    isConnected: boolean;
    type: TransportType | null;
    uri: string | null;
    pluginInfo: any;
  } {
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
    const currentType = this.activeType;

    if (currentType === request.type) {
      logger.debug(`Already using ${request.type}, reconnecting...`);
    } else {
      logger.debug(`Switching from ${currentType} to ${request.type}`);
      this.emit('client:plugin-switched', { from: currentType, to: request.type });
    }

    await this.connect(request);
  }

  getConfig(): ClientConfig {
    return { ...this.config };
  }

  updateConfig(newConfig: Partial<ClientConfig>): void {
    this.config = {
      ...this.config,
      ...newConfig,
      global: {
        ...this.config.global,
        ...newConfig.global,
      },
      plugins: {
        ...this.config.plugins,
        ...newConfig.plugins,
      },
    };

    logger.debug('[McpClient] Configuration updated');
  }
}
