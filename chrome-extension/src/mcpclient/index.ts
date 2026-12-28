import { WebSocketTransport } from '../../../packages/core-protocol/src/ws-transport';
import { isRecord, sanitizeTools } from '../../../packages/core-protocol/src/schema-sanitizer';
import { createLogger } from '@extension/shared/lib/logger';
import {
  McpSession,
  EventEmitter,
  DEFAULT_CLIENT_CONFIG,
  type AllEvents,
  type ClientConfig,
  type ConnectionRequest,
  type GlobalConfig,
  type PluginConfig,
  type PluginMetadata,
  type SSEPluginConfig,
  type StreamableHttpPluginConfig,
  type TransportType,
  type WebSocketPluginConfig,
} from './session.js';

const logger = createLogger('mcp_client');

export { McpSession, McpSession as McpClient, EventEmitter, WebSocketTransport, DEFAULT_CLIENT_CONFIG };
export type {
  AllEvents,
  ClientConfig,
  ConnectionRequest,
  GlobalConfig,
  PluginConfig,
  PluginMetadata,
  SSEPluginConfig,
  StreamableHttpPluginConfig,
  TransportType,
  WebSocketPluginConfig,
};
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

let globalClient: McpSession | null = null;
const statusListeners = new Set<(event: AllEvents['connection:status-changed']) => void>();

async function getGlobalClient(): Promise<McpSession> {
  if (!globalClient) {
    globalClient = new McpSession();
    await globalClient.initialize();
    globalClient.on('connection:status-changed', event => {
      logger.debug('[Global Client] Connection status changed:', event);
      statusListeners.forEach(listener => listener(event));
    });
    globalClient.on('client:error', event => logger.error('[Global Client] Client error:', event));
  }
  return globalClient;
}

export function onMcpConnectionStatusChange(listener: (event: AllEvents['connection:status-changed']) => void): void {
  statusListeners.add(listener);
}

export async function createMcpClient(config?: Partial<ClientConfig>): Promise<McpSession> {
  const client = new McpSession(config);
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
    if (transportType === 'websocket' && !isWs)
      throw new Error(`Transport "websocket" requires ws:// or wss:// URI, got ${url.protocol}`);
    if ((transportType === 'sse' || transportType === 'streamable-http') && !isHttp) {
      throw new Error(`Transport "${transportType}" requires http:// or https:// URI, got ${url.protocol}`);
    }
    return transportType;
  }
  if (isWs) return 'websocket';
  if (isHttp)
    throw new Error(`Explicit transport ("sse" or "streamable-http") is required for ${url.protocol}// endpoints`);
  throw new Error(`Unsupported MCP server URI protocol: ${url.protocol}`);
}

export function isMcpServerConnected(): boolean {
  return globalClient ? globalClient.isConnected() : false;
}
export function getActiveServerInfo() {
  return globalClient?.getServerInfo();
}
export function getLastDiscoveryStatus() {
  return globalClient?.getLastDiscoveryStatus() ?? null;
}

export function getMcpDiagnostics() {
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
    return await (await getGlobalClient()).isHealthy();
  } catch (error) {
    logger.error('checkMcpServerConnection failed:', error);
    return false;
  }
}

export async function callToolWithBackwardsCompatibility(
  uri: string,
  toolName: string,
  args: Record<string, unknown>,
  adapterName?: string,
  transportType?: TransportType,
  onStreamLoss?: () => void,
  meta?: Record<string, unknown>,
): Promise<any> {
  const client = await getGlobalClient();
  await client.connect({ uri, type: resolveTransportType(uri, transportType) });
  return client.callTool(toolName, args, adapterName, onStreamLoss, meta);
}

export async function getPrimitivesWithBackwardsCompatibility(
  uri: string,
  forceRefresh = false,
  transportType?: TransportType,
): Promise<any[]> {
  const client = await getGlobalClient();
  await client.connect({ uri, type: resolveTransportType(uri, transportType) });
  const response = await client.getPrimitives(forceRefresh);
  return [
    ...response.tools.map(value => ({ type: 'tool', value })),
    ...response.resources.map(value => ({ type: 'resource', value })),
    ...response.prompts.map(value => ({ type: 'prompt', value })),
  ];
}

export async function forceReconnectToMcpServer(uri: string, transportType?: TransportType): Promise<void> {
  const client = await getGlobalClient();
  const type = resolveTransportType(uri, transportType);
  if (client.isConnected()) await client.disconnect();
  await client.connect({ uri, type });
}

export async function runWithBackwardsCompatibility(uri: string, transportType?: TransportType): Promise<void> {
  const client = await getGlobalClient();
  await client.connect({ uri, type: resolveTransportType(uri, transportType) });
  await client.getPrimitives();
}

export function resetMcpConnectionState(): void {
  if (globalClient?.isConnected())
    globalClient.disconnect().catch(error => logger.error('resetMcpConnectionState failed:', error));
}
export function resetMcpConnectionStateForRecovery(): void {}
export function abortMcpConnection(): void {
  if (globalClient) globalClient.disconnect().catch(error => logger.error('abortMcpConnection failed:', error));
}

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
