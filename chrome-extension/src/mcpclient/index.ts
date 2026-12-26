// Core exports
import { McpClient } from './core/McpClient.js';
import { EventEmitter } from './core/EventEmitter.js';
import { WebSocketTransport } from '../../../packages/core-protocol/src/ws-transport';
import { isRecord, sanitizeTools } from '../../../packages/core-protocol/src/schema-sanitizer';

// Configuration
import type { AllEvents } from './types/events.js';
import type { TransportType } from './types/plugin.js';
import type { ClientConfig } from './types/config.js';
import { DEFAULT_CLIENT_CONFIG } from './types/config.js';
import { createLogger } from '@extension/shared/lib/logger';

const logger = createLogger('mcp_client');

export { McpClient, EventEmitter, WebSocketTransport, DEFAULT_CLIENT_CONFIG };

export type { PluginMetadata, PluginConfig, TransportType } from './types/plugin.js';

export type {
  ClientConfig,
  ConnectionRequest,
  SSEPluginConfig,
  WebSocketPluginConfig,
  GlobalConfig,
} from './types/config.js';

export type {
  Primitive,
  NormalizedTool,
  PrimitivesResponse,
  DiscoveryCategoryStatus,
  DiscoveryStatus,
  ToolCallRequest,
  ToolCallResult,
  ToolAnnotations,
} from './types/primitives.js';

export type { AllEvents } from './types/events.js';

// Singleton client instance for backward compatibility
let globalClient: McpClient | null = null;

async function getGlobalClient(): Promise<McpClient> {
  if (!globalClient) {
    globalClient = new McpClient();
    await globalClient.initialize();
    setupGlobalClientEventListeners(globalClient);
  }
  return globalClient;
}

const statusListeners = new Set<(event: AllEvents['connection:status-changed']) => void>();

/** Subscribe to connection status changes of the global client (same context, no message passing). */
export function onMcpConnectionStatusChange(listener: (event: AllEvents['connection:status-changed']) => void): void {
  statusListeners.add(listener);
}

function setupGlobalClientEventListeners(client: McpClient): void {
  client.on('connection:status-changed', event => {
    logger.debug('[Global Client] Connection status changed:', event);
    statusListeners.forEach(listener => listener(event));
  });

  client.on('client:connected', event => {
    logger.debug('[Global Client] Client connected:', event);
  });

  client.on('client:disconnected', event => {
    logger.debug('[Global Client] Client disconnected:', event);
  });

  client.on('client:error', event => {
    logger.error('[Global Client] Client error:', event);
  });
}

export async function createMcpClient(config?: Partial<ClientConfig>): Promise<McpClient> {
  const client = new McpClient(config);
  await client.initialize();
  return client;
}

export function resolveTransportType(uri: string, transportType?: TransportType): TransportType {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    throw new Error(`Invalid MCP server URI: ${uri}`);
  }

  const isWs = url.protocol === 'ws:' || url.protocol === 'wss:';
  const isHttp = url.protocol === 'http:' || url.protocol === 'https:';

  if (transportType) {
    if (transportType === 'websocket' && !isWs) {
      throw new Error(`Transport "websocket" requires ws:// or wss:// URI, got ${url.protocol}`);
    }
    if ((transportType === 'sse' || transportType === 'streamable-http') && !isHttp) {
      throw new Error(`Transport "${transportType}" requires http:// or https:// URI, got ${url.protocol}`);
    }
    return transportType;
  }

  if (isWs) return 'websocket';
  if (isHttp) {
    throw new Error(`Explicit transport ("sse" or "streamable-http") is required for ${url.protocol}// endpoints`);
  }
  throw new Error(`Unsupported MCP server URI protocol: ${url.protocol}`);
}

// =============================================================================
// BACKWARD COMPATIBILITY API
// =============================================================================

export function isMcpServerConnected(): boolean {
  if (!globalClient) return false;
  return globalClient.isConnected();
}

export function getActiveServerInfo():
  { name?: string; version?: string; hostOs?: 'unix' | 'windows'; rtkAvailable?: boolean } | undefined {
  return globalClient?.getServerInfo();
}

export function getLastDiscoveryStatus() {
  return globalClient?.getLastDiscoveryStatus() ?? null;
}

/** For telemetry: server name/version, calls in flight, and why the last health check failed. */
export function getMcpDiagnostics(): {
  serverName?: string;
  serverVersion?: string;
  hostOs?: 'unix' | 'windows';
  rtkAvailable?: boolean;
  inFlight: number;
  lastHealthFailure: 'timeout' | 'unreachable' | null;
} {
  const info = globalClient?.getServerInfo();
  return {
    serverName: info?.name,
    serverVersion: info?.version,
    ...(info?.hostOs ? { hostOs: info.hostOs } : {}),
    ...(typeof info?.rtkAvailable === 'boolean' ? { rtkAvailable: info.rtkAvailable } : {}),
    inFlight: globalClient?.toolCallsInFlight ?? 0,
    lastHealthFailure: globalClient?.lastHealthFailure ?? null,
  };
}

export async function checkMcpServerConnection(): Promise<boolean> {
  try {
    const client = await getGlobalClient();
    return await client.isHealthy();
  } catch (error) {
    logger.error('[Backward Compatibility] checkMcpServerConnection failed:', error);
    return false;
  }
}

export async function callToolWithBackwardsCompatibility(
  uri: string,
  toolName: string,
  args: { [key: string]: unknown },
  adapterName?: string,
  transportType?: TransportType,
  onStreamLoss?: () => void,
): Promise<any> {
  const client = await getGlobalClient();
  const type = resolveTransportType(uri, transportType);

  await client.connect({ uri, type });

  return await client.callTool(toolName, args, adapterName, onStreamLoss);
}

export async function getPrimitivesWithBackwardsCompatibility(
  uri: string,
  forceRefresh = false,
  transportType?: TransportType,
): Promise<any[]> {
  const client = await getGlobalClient();
  const type = resolveTransportType(uri, transportType);

  await client.connect({ uri, type });

  const response = await client.getPrimitives(forceRefresh);
  const primitives: any[] = [];
  response.tools.forEach(tool => primitives.push({ type: 'tool', value: tool }));
  response.resources.forEach(resource => primitives.push({ type: 'resource', value: resource }));
  response.prompts.forEach(prompt => primitives.push({ type: 'prompt', value: prompt }));
  return primitives;
}

export async function forceReconnectToMcpServer(uri: string, transportType?: TransportType): Promise<void> {
  const client = await getGlobalClient();
  const type = resolveTransportType(uri, transportType);

  if (client.isConnected()) {
    await client.disconnect();
  }

  await client.connect({ uri, type });
}

export async function runWithBackwardsCompatibility(uri: string, transportType?: TransportType): Promise<void> {
  const client = await getGlobalClient();
  const type = resolveTransportType(uri, transportType);

  await client.connect({ uri, type });

  const response = await client.getPrimitives();
  logger.debug(
    `Connected, found ${response.tools.length} tools, ${response.resources.length} resources, ${response.prompts.length} prompts`,
  );
}

export function resetMcpConnectionState(): void {
  if (globalClient && globalClient.isConnected()) {
    globalClient.disconnect().catch(error => {
      logger.error('[Backward Compatibility] resetMcpConnectionState failed:', error);
    });
  }
}

export function resetMcpConnectionStateForRecovery(): void {
  logger.debug('[Backward Compatibility] resetMcpConnectionStateForRecovery - handled by client health monitoring');
}

export function abortMcpConnection(): void {
  if (globalClient) {
    globalClient.disconnect().catch(error => {
      logger.error('[Backward Compatibility] abortMcpConnection failed:', error);
    });
  }
}

// Legacy aliases
export const callToolWithSSE = callToolWithBackwardsCompatibility;
export const getPrimitivesWithSSE = getPrimitivesWithBackwardsCompatibility;
export const runWithSSE = runWithBackwardsCompatibility;

// WebSocket-specific functions
export async function connectWithWebSocket(uri: string, config?: Partial<ClientConfig>): Promise<McpClient> {
  const client = new McpClient(config);
  await client.initialize();
  await client.connect({ uri, type: 'websocket' });
  return client;
}

export async function callToolWithWebSocket(
  uri: string,
  toolName: string,
  args: { [key: string]: unknown },
): Promise<any> {
  const client = await getGlobalClient();
  await client.connect({ uri, type: 'websocket' });
  return await client.callTool(toolName, args);
}

export async function getPrimitivesWithWebSocket(uri: string, forceRefresh = false): Promise<any[]> {
  const client = await getGlobalClient();
  await client.connect({ uri, type: 'websocket' });

  const response = await client.getPrimitives(forceRefresh);
  const primitives: any[] = [];
  response.tools.forEach(tool => primitives.push({ type: 'tool', value: tool }));
  response.resources.forEach(resource => primitives.push({ type: 'resource', value: resource }));
  response.prompts.forEach(prompt => primitives.push({ type: 'prompt', value: prompt }));
  return primitives;
}

// Utility function for normalizing tools (sanitizes hidden Unicode and blocks reserved local spoofs)
export function normalizeToolsFromPrimitives(primitives: any[]): any[] {
  const rawTools = primitives.filter(p => p.type === 'tool' && isRecord(p.value)).map(p => p.value);
  const adapted = rawTools.map(tool => ({
    name: tool.name,
    providerId: tool.providerId,
    _meta: tool._meta,
    description: tool.description || '',
    inputSchema: isRecord(tool.inputSchema)
      ? tool.inputSchema
      : isRecord(tool.input_schema)
        ? tool.input_schema
        : { type: 'object', properties: {} },
    ...(isRecord(tool.outputSchema)
      ? { outputSchema: tool.outputSchema }
      : isRecord(tool.output_schema)
        ? { outputSchema: tool.output_schema }
        : {}),
    ...(isRecord(tool.annotations) ? { annotations: tool.annotations } : {}),
  }));
  const { tools } = sanitizeTools(adapted);
  const rawByCleanName = new Map(rawTools.map(t => [t.name, t]));
  return tools.map(clean => {
    const orig = rawByCleanName.get(clean.name);
    return {
      name: clean.name,
      ...(clean.providerId && { providerId: clean.providerId }),
      description: clean.description,
      input_schema: clean.inputSchema,
      schema: JSON.stringify(clean.inputSchema),
      ...(clean.outputSchema && { outputSchema: clean.outputSchema }),
      ...(clean.annotations && { annotations: clean.annotations }),
      ...(orig?.uri && { uri: orig.uri }),
      ...(orig?.arguments && { arguments: orig.arguments }),
    };
  });
}
