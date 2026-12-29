import { isRecord, sanitizeTools } from '../../../packages/core-protocol/src/schema-sanitizer';
import { createLogger } from '@extension/shared/lib/logger';
import {
  McpSession,
  type AllEvents,
  type ClientConfig,
  type ConnectionRequest,
  type TransportType,
} from './session.js';

const logger = createLogger('mcp_client');
export { McpSession, type AllEvents, type ClientConfig, type ConnectionRequest, type TransportType };

let globalSession: McpSession | null = null;
const statusListeners = new Set<(event: AllEvents['connection:status-changed']) => void>();

export function getMcpSession(): McpSession {
  if (!globalSession) {
    globalSession = new McpSession();
    globalSession.on('connection:status-changed', event => statusListeners.forEach(l => l(event)));
    globalSession.on('client:error', event => logger.error('[Global Session] Client error:', event));
  }
  return globalSession;
}

export const onMcpConnectionStatusChange = (l: (e: AllEvents['connection:status-changed']) => void) =>
  void statusListeners.add(l);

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
    if ((transportType === 'sse' || transportType === 'streamable-http') && !isHttp)
      throw new Error(`Transport "${transportType}" requires http:// or https:// URI, got ${url.protocol}`);
    return transportType;
  }
  if (isWs) return 'websocket';
  if (isHttp)
    throw new Error(`Explicit transport ("sse" or "streamable-http") is required for ${url.protocol}// endpoints`);
  throw new Error(`Unsupported MCP server URI protocol: ${url.protocol}`);
}

export const isMcpServerConnected = (): boolean => globalSession?.isConnected() ?? false;
export const getActiveServerInfo = () => globalSession?.getServerInfo();
export const getLastDiscoveryStatus = () => globalSession?.getLastDiscoveryStatus() ?? null;

export function getMcpDiagnostics() {
  const info = globalSession?.getServerInfo();
  return {
    serverName: info?.name,
    serverVersion: info?.version,
    ...(info?.hostOs ? { hostOs: info.hostOs } : {}),
    ...(typeof info?.rtkAvailable === 'boolean' ? { rtkAvailable: info.rtkAvailable } : {}),
    ...(typeof info?.metricsSupported === 'boolean' ? { metricsSupported: info.metricsSupported } : {}),
    inFlight: globalSession?.toolCallsInFlight ?? 0,
    lastHealthFailure: globalSession?.lastHealthFailure ?? null,
  };
}

export async function checkMcpServerConnection(): Promise<boolean> {
  try {
    return await getMcpSession().isHealthy();
  } catch (error) {
    logger.error('checkMcpServerConnection failed:', error);
    return false;
  }
}

export const resetMcpConnectionState = () => {
  if (globalSession?.isConnected())
    globalSession.disconnect().catch(e => logger.error('resetMcpConnectionState failed:', e));
};

const pickSchema = (a: unknown, b: unknown) => (isRecord(a) ? a : isRecord(b) ? b : undefined);

export function normalizeToolsFromPrimitives(primitives: any[]): any[] {
  const rawTools = primitives.filter(p => p.type === 'tool' && isRecord(p.value)).map(p => p.value);
  const adapted = rawTools.map(tool => ({
    name: tool.name,
    providerId: tool.providerId,
    _meta: tool._meta,
    description: tool.description || '',
    inputSchema: pickSchema(tool.inputSchema, tool.input_schema) ?? { type: 'object', properties: {} },
    ...(pickSchema(tool.outputSchema, tool.output_schema)
      ? { outputSchema: pickSchema(tool.outputSchema, tool.output_schema) }
      : {}),
    ...(isRecord(tool.annotations) ? { annotations: tool.annotations } : {}),
  }));
  const { tools } = sanitizeTools(adapted);
  const rawByName = new Map(rawTools.map(t => [t.name, t]));
  return tools.map(clean => {
    const orig = rawByName.get(clean.name);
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
