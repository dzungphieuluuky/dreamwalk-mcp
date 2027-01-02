import { isRecord, sanitizeTools } from './schema-sanitizer';
import { ToolCatalog } from './meta-tools';

export const MODERN = '2026-07-28';
export const LEGACY = '2025-11-25';
export type Version = '2026-07-28' | '2025-11-25' | '2025-06-18' | '2025-03-26' | '2024-11-05' | (string & {});
export interface RpcRequest {
  jsonrpc: '2.0';
  id?: number;
  method: string;
  params: Record<string, unknown>;
}
export interface Transport {
  exchange(request: RpcRequest, version: Version, signal?: AbortSignal): Promise<unknown>;
}

export class ProtocolError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

export type RpcTrace = (kind: 'request' | 'response', message: unknown) => void;

export type HostOs = 'unix' | 'windows';

export interface ServerInfo {
  name?: string;
  version?: string;
  hostOs?: HostOs;
  rtkAvailable?: boolean;
  metricsSupported?: boolean;
}

export interface OptionalDiscoveryResult {
  status: 'ok' | 'unsupported' | 'failed';
  items: unknown[];
  warning?: string;
}

export interface McpClientOptions {
  acceptCompatVersions?: boolean;
  skipDiscover?: boolean;
  requestTimeoutMs?: number;
}

export interface RawToolResult {
  content: unknown[];
  isError?: boolean;
  [key: string]: unknown;
}

const COMPAT_VERSIONS = [MODERN, '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const REQUEST_TIMEOUT_MS = 300_000;
const MAX_PAGINATION_PAGES = 100;

/** Bound every exchange: a hanging transport must not poison the shared
 * connection promise forever. Aborts the underlying transport signal on timeout. */
async function exchangeWithTimeout(
  run: (signal: AbortSignal) => Promise<unknown>,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<unknown> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const exchangePromise = run(controller.signal);
  // Suppress unhandled late rejection if timeout rejects first.
  exchangePromise.catch(() => {});
  try {
    return await Promise.race([
      exchangePromise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new ProtocolError(`MCP request timed out after ${timeoutMs}ms`, -32001));
        }, timeoutMs);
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
  private serverInfo?: ServerInfo;
  constructor(
    readonly server: string,
    private readonly transport: Transport,
    private readonly trace?: RpcTrace,
    private readonly opts: McpClientOptions = {},
  ) {}

  isConnected(): boolean {
    return this.connected;
  }

  getProtocolVersion(): Version {
    return this.version;
  }

  getServerInfo(): ServerInfo | undefined {
    return this.serverInfo ? { ...this.serverInfo } : undefined;
  }

  private captureServerInfo(result: Record<string, unknown>) {
    const rawInfo = isRecord(result.serverInfo) ? result.serverInfo : undefined;
    const rawMeta = isRecord(result._meta) ? result._meta : undefined;
    const candidateOs = rawInfo?.hostOs ?? rawMeta?.['dreamwalk/platform'];
    const hostOs: HostOs | undefined = candidateOs === 'unix' || candidateOs === 'windows' ? candidateOs : undefined;
    const candidateRtk = rawInfo?.rtkAvailable ?? rawMeta?.['dreamwalk/rtk'];
    const rtkAvailable = typeof candidateRtk === 'boolean' ? candidateRtk : undefined;
    const candidateMetrics = rawInfo?.metricsSupported ?? rawMeta?.['dreamwalk/metrics'];
    const metricsSupported = typeof candidateMetrics === 'boolean' ? candidateMetrics : undefined;
    if (!rawInfo && !hostOs && rtkAvailable === undefined && metricsSupported === undefined) return;
    this.serverInfo = {
      ...(typeof rawInfo?.name === 'string' ? { name: rawInfo.name } : {}),
      ...(typeof rawInfo?.version === 'string' ? { version: rawInfo.version } : {}),
      ...(hostOs ? { hostOs } : {}),
      ...(rtkAvailable !== undefined ? { rtkAvailable } : {}),
      ...(metricsSupported !== undefined ? { metricsSupported } : {}),
    };
  }

  private async request(
    method: string,
    params: Record<string, unknown> = {},
    trace = this.trace,
    timeoutMs = this.opts.requestTimeoutMs ?? REQUEST_TIMEOUT_MS,
  ) {
    const id = ++this.sequence;
    const message: RpcRequest = { jsonrpc: '2.0', id, method, params };
    if (this.version === MODERN) {
      const existingMeta = isRecord(params._meta) ? params._meta : {};
      message.params = {
        ...params,
        _meta: {
          ...existingMeta,
          'io.modelcontextprotocol/protocolVersion': MODERN,
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      };
    }
    trace?.('request', message);
    let reply: unknown;
    try {
      reply = await exchangeWithTimeout(signal => this.transport.exchange(message, this.version, signal), timeoutMs);
    } catch (error) {
      if (error instanceof ProtocolError && error.code === -32001 && method !== 'notifications/cancelled') {
        try {
          Promise.resolve(
            this.transport.exchange(
              {
                jsonrpc: '2.0',
                method: 'notifications/cancelled',
                params: { requestId: id, reason: 'Client request timed out' },
              },
              this.version,
            ),
          ).catch(() => {});
        } catch {
          // Best-effort cancellation notification must not mask the timeout error.
        }
      }
      throw error;
    }
    trace?.('response', reply);
    if (!isRecord(reply) || reply.jsonrpc !== '2.0' || reply.id !== id)
      throw new ProtocolError('Mismatched JSON-RPC response');
    if (isRecord(reply.error)) {
      throw new ProtocolError(String(reply.error.message), Number(reply.error.code), reply.error.data);
    }
    if (!isRecord(reply.result)) throw new ProtocolError('Missing result object');
    return reply.result;
  }

  async connect(trace = this.trace) {
    this.connected = false;
    this.serverInfo = undefined;
    this.version = MODERN;
    if (!this.opts.skipDiscover) {
      try {
        const result = await this.request('server/discover', {}, trace);
        if (!Array.isArray(result.supportedVersions)) throw new ProtocolError('Missing supportedVersions');
        this.captureServerInfo(result);
        if (result.supportedVersions.includes(MODERN)) {
          this.connected = true;
          return;
        }
        if (!result.supportedVersions.includes(LEGACY)) throw new ProtocolError('No shared protocol version');
      } catch (error) {
        if (!(error instanceof ProtocolError) || ![-32601, -32600].includes(error.code ?? 0)) throw error;
      }
    }

    this.version = LEGACY;
    const result = await this.request(
      'initialize',
      { protocolVersion: LEGACY, capabilities: {}, clientInfo: { name: 'Dreamwalk MCP', version: '0.9.4' } },
      trace,
    );
    const accepted = this.opts.acceptCompatVersions
      ? typeof result.protocolVersion === 'string' && COMPAT_VERSIONS.includes(result.protocolVersion)
      : result.protocolVersion === LEGACY;
    if (!accepted) throw new ProtocolError('Unsupported handshake version');
    this.version = result.protocolVersion as Version;
    this.captureServerInfo(result);
    await this.transport.exchange({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }, this.version);
    this.connected = true;
  }

  async ping(timeoutMs = 8000): Promise<void> {
    await this.request('ping', {}, this.trace, timeoutMs);
  }

  async daemon(op: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<Record<string, unknown>> {
    if (!this.connected) throw new ProtocolError('Connect before calling daemon API');
    return this.request('dreamwalk/daemon', { op, ...params }, this.trace, timeoutMs);
  }

  async notify(method: string, params: Record<string, unknown> = {}): Promise<void> {
    if (!this.connected) return;
    await this.transport.exchange({ jsonrpc: '2.0', method, params }, this.version);
  }

  private async paginateList(
    method: 'tools/list' | 'resources/list' | 'prompts/list',
    key: 'tools' | 'resources' | 'prompts',
    trace = this.trace,
  ): Promise<unknown[]> {
    const items: unknown[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    do {
      if (++pages > MAX_PAGINATION_PAGES) {
        throw new ProtocolError(`${method} exceeded maximum pagination limit (${MAX_PAGINATION_PAGES} pages)`);
      }
      const page = await this.request(method, cursor ? { cursor } : {}, trace);
      if (!Array.isArray(page[key])) {
        throw new ProtocolError(key === 'tools' ? 'Missing tool list' : `${method} returned a non-array ${key} field`);
      }
      items.push(...page[key]);
      if (page.nextCursor !== undefined && typeof page.nextCursor !== 'string') {
        throw new ProtocolError(`Invalid ${key} cursor`);
      }
      cursor = page.nextCursor;
      if (cursor && cursors.has(cursor)) {
        throw new ProtocolError(`Repeated ${key} cursor`);
      }
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return items;
  }

  async listTools(trace = this.trace) {
    if (!this.connected) throw new ProtocolError('Connect before listing tools');
    const raw = await this.paginateList('tools/list', 'tools', trace);
    const { tools, warnings } = sanitizeTools(raw);
    return { catalog: new ToolCatalog(this.server, tools), warnings };
  }

  private async listOptionalWithStatus(
    method: 'resources/list' | 'prompts/list',
    key: 'resources' | 'prompts',
    trace = this.trace,
  ): Promise<OptionalDiscoveryResult> {
    if (!this.connected) throw new ProtocolError(`Connect before listing ${key}`);
    try {
      const items = await this.paginateList(method, key, trace);
      return { status: 'ok', items };
    } catch (error) {
      if (error instanceof ProtocolError && [-32601, -32600].includes(error.code ?? 0)) {
        return { status: 'unsupported', items: [] };
      }
      const warning = error instanceof Error ? error.message : String(error);
      return { status: 'failed', items: [], warning };
    }
  }

  async listResourcesWithStatus(trace = this.trace): Promise<OptionalDiscoveryResult> {
    return this.listOptionalWithStatus('resources/list', 'resources', trace);
  }

  async listPromptsWithStatus(trace = this.trace): Promise<OptionalDiscoveryResult> {
    return this.listOptionalWithStatus('prompts/list', 'prompts', trace);
  }

  async listResources(trace = this.trace): Promise<unknown[]> {
    const result = await this.listResourcesWithStatus(trace);
    if (result.status === 'failed') {
      throw new ProtocolError(result.warning || 'Failed to list resources');
    }
    return result.items;
  }

  async listPrompts(trace = this.trace): Promise<unknown[]> {
    const result = await this.listPromptsWithStatus(trace);
    if (result.status === 'failed') {
      throw new ProtocolError(result.warning || 'Failed to list prompts');
    }
    return result.items;
  }

  async callToolRaw(
    name: string,
    args: Record<string, unknown>,
    trace = this.trace,
    meta?: Record<string, unknown>,
  ): Promise<RawToolResult> {
    if (!this.connected) throw new ProtocolError('Connect before executing tools');
    const params =
      meta && Object.keys(meta).length ? { name, arguments: args, _meta: meta } : { name, arguments: args };
    const result = await this.request('tools/call', params, trace);
    if (!Array.isArray(result.content)) throw new ProtocolError('Missing tool result content');
    return result as RawToolResult;
  }

  async callTool(name: string, args: Record<string, unknown>, trace = this.trace, meta?: Record<string, unknown>) {
    const result = await this.callToolRaw(name, args, trace, meta);
    return { result, isToolError: result.isError === true };
  }
}
