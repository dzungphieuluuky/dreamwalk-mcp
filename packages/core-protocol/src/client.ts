import { isRecord, sanitizeTools } from './schema-sanitizer';
import { ToolCatalog } from './meta-tools';

export const MODERN = '2026-07-28';
export const LEGACY = '2025-11-25';
export type Version = typeof MODERN | typeof LEGACY;
export interface RpcRequest {
  jsonrpc: '2.0';
  id?: number;
  method: string;
  params: Record<string, unknown>;
}
export interface Transport {
  exchange(request: RpcRequest, version: Version): Promise<unknown>;
}

export class ProtocolError extends Error {
  constructor(message: string, readonly code?: number) { super(message); }
}

export type RpcTrace = (kind:'request'|'response',message:unknown)=>void;

const REQUEST_TIMEOUT_MS = 300_000;

/** Bound every exchange: a hanging transport must not poison the shared
 * connection promise forever. Loser's late settlement is ignored by race. */
async function exchangeWithTimeout(promise: Promise<unknown>, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new ProtocolError(`MCP request timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
export class McpClient {
  private sequence = 0;
  private version: Version = MODERN;
  private connected = false;
  constructor(readonly server: string, private readonly transport: Transport, private readonly trace?: RpcTrace) {}

  private async request(method: string, params: Record<string, unknown> = {}, trace = this.trace) {
    const id = ++this.sequence;
    const message: RpcRequest = { jsonrpc: '2.0', id, method, params };
    if (this.version === MODERN) {
      message.params = { ...params, _meta: {
        'io.modelcontextprotocol/protocolVersion': MODERN,
        'io.modelcontextprotocol/clientCapabilities': {},
      } };
    }
    trace?.('request',message);
    const reply = await exchangeWithTimeout(this.transport.exchange(message, this.version));
    trace?.('response',reply);
    if (!isRecord(reply) || reply.jsonrpc !== '2.0' || reply.id !== id) throw new ProtocolError('Mismatched JSON-RPC response');
    if (isRecord(reply.error)) throw new ProtocolError(String(reply.error.message), Number(reply.error.code));
    if (!isRecord(reply.result)) throw new ProtocolError('Missing result object');
    return reply.result;
  }

  async connect(trace = this.trace) {
    this.connected = false;
    this.version = MODERN;
    try {
      const result = await this.request('server/discover', {}, trace);
      if (!Array.isArray(result.supportedVersions)) throw new ProtocolError('Missing supportedVersions');
      if (result.supportedVersions.includes(MODERN)) { this.connected = true; return; }
      if (!result.supportedVersions.includes(LEGACY)) throw new ProtocolError('No shared protocol version');
    } catch (error) {
      if (!(error instanceof ProtocolError) || ![-32601, -32600].includes(error.code ?? 0)) throw error;
    }

    this.version = LEGACY;
    const result = await this.request('initialize', { protocolVersion: LEGACY, capabilities: {},
      clientInfo: { name: 'MCP SuperAssistant', version: '0.7.3' } }, trace);
    if (result.protocolVersion !== LEGACY) throw new ProtocolError('Unsupported handshake version');
    await this.transport.exchange({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }, LEGACY);
    this.connected = true;
  }

  async listTools(trace = this.trace) {
    if (!this.connected) throw new ProtocolError('Connect before listing tools');
    const raw: unknown[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await this.request('tools/list', cursor ? { cursor } : {}, trace);
      if (!Array.isArray(page.tools)) throw new ProtocolError('Missing tool list');
      raw.push(...page.tools);
      if (page.nextCursor !== undefined && typeof page.nextCursor !== 'string') throw new ProtocolError('Invalid tools cursor');
      cursor = page.nextCursor;
      if (cursor && cursors.has(cursor)) throw new ProtocolError('Repeated tools cursor');
      if (cursor) cursors.add(cursor);
    } while (cursor);
    const { tools, warnings } = sanitizeTools(raw);
    return { catalog: new ToolCatalog(this.server, tools), warnings };
  }

  async callTool(name: string, args: Record<string, unknown>, trace = this.trace) {
    if (!this.connected) throw new ProtocolError('Connect before executing tools');
    const result = await this.request('tools/call', { name, arguments: args },trace);
    if (!Array.isArray(result.content)) throw new ProtocolError('Missing tool result content');
    return { result, isToolError: result.isError === true };
  }
}
