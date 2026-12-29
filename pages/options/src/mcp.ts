// Thin wrapper around chrome.runtime.sendMessage matching the background's
// handleMcpMessage envelope. Requests: { type, payload, origin, timestamp, id }.
// Responses come back through sendResponse as { type, payload, success, error }.

export type ConnectionType = 'sse' | 'websocket' | 'streamable-http';

export interface ServerConfig {
  uri: string;
  connectionType: ConnectionType;
}

interface McpResponse<T> {
  type: string;
  payload?: T;
  success: boolean;
  error?: string;
}

let counter = 0;
const nextId = () => `options-${Date.now()}-${counter++}`;

const rawSend = <T>(type: string, payload: Record<string, unknown>): Promise<McpResponse<T>> =>
  chrome.runtime.sendMessage({ type, payload, origin: 'options', timestamp: Date.now(), id: nextId() });

// The background may be asleep when the page opens; the first message can be
// dropped while the worker spins up, so retry once.
const send = async <T>(type: string, payload: Record<string, unknown> = {}): Promise<T> => {
  let res: McpResponse<T> | undefined;
  try {
    res = await rawSend<T>(type, payload);
  } catch {
    res = undefined;
  }
  if (!res) {
    res = await rawSend<T>(type, payload);
  }
  if (!res?.success) {
    throw new Error(res?.error || 'No response from background');
  }
  return res.payload as T;
};

export const getServerConfig = () => send<ServerConfig>('mcp:get-server-config');

export const updateServerConfig = (config: ServerConfig & { proxyToken: string }) =>
  send<{ success: boolean }>('mcp:update-server-config', { config });

export interface ConnectionStatusSnapshot {
  status: string;
  isConnected: boolean;
  revision?: number;
  uri?: string;
  transport?: string;
  error?: string;
  serverInfo?: {
    name?: string;
    version?: string;
    hostOs?: 'unix' | 'windows';
    rtkAvailable?: boolean;
    metricsSupported?: boolean;
  } | null;
  discoveryStatus?: {
    tools: 'ok' | 'unsupported' | 'failed';
    resources: 'ok' | 'unsupported' | 'failed';
    prompts: 'ok' | 'unsupported' | 'failed';
    warnings?: string[];
  } | null;
  timestamp: number;
}

export const getConnectionStatus = () => send<ConnectionStatusSnapshot>('mcp:get-connection-status');
