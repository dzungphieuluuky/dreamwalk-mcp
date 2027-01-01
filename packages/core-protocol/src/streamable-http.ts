import { MODERN, ProtocolError, type RpcRequest, type Transport, type Version } from './client';
import { isRecord } from './schema-sanitizer';

export const isLoopback = (url: URL) => ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);

const REQUEST_TIMEOUT_MS = 300_000;
const MAX_SSE_BUFFER_CHARS = 8 * 1024 * 1024;

export function assertTransportUrl(url: URL) {
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url))) {
    throw new Error('MCP requires HTTPS or loopback HTTP');
  }
}

async function readEventStream(response: Response, id: number) {
  const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader();
  if (!reader) throw new ProtocolError('Missing SSE response stream');
  let buffer = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) throw new ProtocolError('Stream closed before JSON-RPC reply');
      buffer += chunk.value;
      for (;;) {
        const separator = /\r?\n\r?\n/.exec(buffer);
        if (!separator) break;
        const lines = buffer.slice(0, separator.index).split(/\r?\n/);
        buffer = buffer.slice(separator.index + separator[0].length);
        const data = lines
          .filter(line => line.startsWith('data:'))
          .map(line => line.slice(5).trimStart())
          .join('\n');
        if (!data) continue;
        let message: unknown;
        try {
          message = JSON.parse(data);
        } catch {
          continue;
        }
        if (isRecord(message) && message.id === id) return message;
      }
      if (buffer.length > MAX_SSE_BUFFER_CHARS) {
        throw new ProtocolError('SSE response buffer exceeded limit');
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export class StreamableHttpTransport implements Transport {
  private session?: string;
  private connected = false;
  private readonly url: URL;
  constructor(
    endpoint: string,
    private readonly getToken?: () => Promise<string>,
  ) {
    this.url = new URL(endpoint);
    assertTransportUrl(this.url);
  }

  isConnected(): boolean {
    return this.connected;
  }

  async close(): Promise<void> {
    this.session = undefined;
    this.connected = false;
  }

  async exchange(message: RpcRequest, version: Version) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const headers = new Headers({
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
      });
      if (isLoopback(this.url) && this.getToken) {
        const token = await this.getToken();
        if (!token) throw new Error('Pair the loopback proxy before connecting');
        headers.set('Authorization', 'Bearer ' + token);
      }
      if (message.method === 'initialize' || message.method === 'server/discover') this.session = undefined;
      headers.set('MCP-Protocol-Version', version);
      if (version === MODERN) {
        headers.set('Mcp-Method', message.method);
        if (message.method === 'tools/call') headers.set('Mcp-Name', String(message.params.name));
      } else if (this.session) headers.set('Mcp-Session-Id', this.session);

      const response = await fetch(this.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(message),
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!response.ok) {
        this.connected = false;
        if (response.status === 404) this.session = undefined;
        if (response.status === 400) {
          const body: unknown = await response.json().catch(() => null);
          if (isRecord(body) && isRecord(body.error))
            throw new ProtocolError(String(body.error.message), Number(body.error.code));
        }
        throw new ProtocolError('HTTP ' + response.status);
      }
      if (version !== MODERN && message.method === 'initialize')
        this.session = response.headers.get('Mcp-Session-Id') ?? undefined;
      this.connected = true;
      if (message.id === undefined) {
        // Notifications expect no reply body — cancel it so the connection is not held open.
        await response.body?.cancel().catch(() => {});
        return;
      }
      if (response.headers.get('Content-Type')?.includes('text/event-stream'))
        return await readEventStream(response, message.id);
      return await response.json();
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw new ProtocolError(`MCP request timed out after ${REQUEST_TIMEOUT_MS}ms`, -32001);
      }
      this.connected = false;
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}
