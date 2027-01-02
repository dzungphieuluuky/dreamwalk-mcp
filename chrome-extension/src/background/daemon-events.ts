import { isLoopback } from '../../../packages/core-protocol/src/streamable-http';
import { isLocalBrowserTool } from '../../../packages/core-protocol/src/tool-identity';

export interface ReverseCallEvent {
  id: string;
  conversationId?: string;
  runId?: string;
  toolName: string;
  args?: Record<string, unknown>;
}

export interface ApprovalNeededEvent {
  id: string;
  conversationId?: string;
  runId?: string;
  toolName: string;
  args?: Record<string, unknown>;
  reason?: string;
  tainted?: boolean;
}

export interface DaemonEventsClientOptions {
  getServerUrl: () => string;
  getAuthToken?: () => Promise<string | undefined>;
  executeBrowserTool: (
    toolName: string,
    args: Record<string, unknown>,
    sender: chrome.runtime.MessageSender,
  ) => Promise<unknown>;
  onApprovalNeeded?: (event: ApprovalNeededEvent) => void;
  onEvent?: (eventName: string, data: unknown) => void;
  reconnectDelayMs?: number;
}

function resolveLoopbackOrigin(serverUrl: string): string | null {
  try {
    const parsed = new URL(serverUrl);
    if (parsed.protocol !== 'http:' || !isLoopback(parsed)) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function createDaemonEventsClient(opts: DaemonEventsClientOptions) {
  let controller: AbortController | null = null;
  let activeOrigin: string | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let wanted = false;
  let attempt = 0;

  const clearReconnect = () => {
    if (reconnectTimer !== undefined) {
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    }
  };

  async function buildHeaders(accept?: string): Promise<Headers> {
    const headers = new Headers();
    if (accept) headers.set('Accept', accept);
    const token = await opts.getAuthToken?.().catch(() => undefined);
    if (token) headers.set('Authorization', `Bearer ${token}`);
    return headers;
  }

  async function postJson(origin: string, path: string, body: Record<string, unknown>): Promise<Response> {
    const headers = await buildHeaders('application/json');
    headers.set('Content-Type', 'application/json');
    return fetch(`${origin}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      credentials: 'omit',
      cache: 'no-store',
    });
  }

  async function handleReverseCall(origin: string, data: ReverseCallEvent): Promise<void> {
    if (!data?.id || typeof data.toolName !== 'string') return;
    if (!isLocalBrowserTool(data.toolName)) {
      await postJson(origin, `/v1/reverse-calls/${encodeURIComponent(data.id)}`, {
        error: { code: 'policy_denied', message: `Tool "${data.toolName}" is not a local browser tool.` },
      }).catch(() => {});
      return;
    }
    try {
      const sender = { id: globalThis.chrome?.runtime?.id } as chrome.runtime.MessageSender;
      const result = await opts.executeBrowserTool(data.toolName, data.args ?? {}, sender);
      await postJson(origin, `/v1/reverse-calls/${encodeURIComponent(data.id)}`, { result });
    } catch (err) {
      await postJson(origin, `/v1/reverse-calls/${encodeURIComponent(data.id)}`, {
        error: { message: err instanceof Error ? err.message : String(err) },
      }).catch(() => {});
    }
  }

  function processSseBlock(origin: string, block: string): void {
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length === 0) return;
    let payload: unknown;
    try {
      payload = JSON.parse(dataLines.join('\n'));
    } catch {
      return;
    }
    opts.onEvent?.(eventName, payload);
    if (eventName === 'reverse_call' && payload && typeof payload === 'object') {
      void handleReverseCall(origin, payload as ReverseCallEvent);
    } else if (eventName === 'approval_needed' && payload && typeof payload === 'object') {
      opts.onApprovalNeeded?.(payload as ApprovalNeededEvent);
    }
  }

  function scheduleReconnect(origin: string): void {
    if (!wanted || activeOrigin !== origin) return;
    clearReconnect();
    const base = opts.reconnectDelayMs ?? 1500;
    const delay = Math.min(base * 2 ** Math.min(attempt, 4), 15_000);
    attempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      if (wanted && activeOrigin === origin) void connectLoop(origin);
    }, delay);
  }

  async function connectLoop(origin: string): Promise<void> {
    controller?.abort();
    const current = new AbortController();
    controller = current;
    try {
      const headers = await buildHeaders('text/event-stream');
      const res = await fetch(`${origin}/v1/events?role=bridge`, {
        method: 'GET',
        headers,
        signal: current.signal,
        credentials: 'omit',
        cache: 'no-store',
      });
      if (!res.ok) {
        // Non-Dreamwalk servers or unauthorized endpoints should stop cleanly without retry spam.
        if (res.status === 401 || res.status === 403 || res.status === 404 || res.status === 405) {
          stop();
          return;
        }
        throw new Error(`SSE HTTP ${res.status}`);
      }
      attempt = 0;
      const reader = res.body?.pipeThrough(new TextDecoderStream()).getReader();
      if (!reader) throw new Error('Missing SSE stream body');
      let buf = '';
      try {
        while (!current.signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += value;
          let match: RegExpExecArray | null;
          while ((match = /\r?\n\r?\n/.exec(buf)) !== null) {
            const block = buf.slice(0, match.index);
            buf = buf.slice(match.index + match[0].length);
            processSseBlock(origin, block);
          }
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      if (!current.signal.aborted) scheduleReconnect(origin);
    } catch {
      if (!current.signal.aborted) scheduleReconnect(origin);
    }
  }

  function stop(): void {
    wanted = false;
    activeOrigin = null;
    attempt = 0;
    clearReconnect();
    controller?.abort();
    controller = null;
  }

  function sync(isConnected: boolean): void {
    if (!isConnected) {
      stop();
      return;
    }
    const origin = resolveLoopbackOrigin(opts.getServerUrl());
    if (!origin) {
      stop();
      return;
    }
    if (wanted && activeOrigin === origin && controller && !controller.signal.aborted) return;
    stop();
    wanted = true;
    activeOrigin = origin;
    void connectLoop(origin);
  }

  async function resolveApproval(
    id: string,
    payload: { approved: boolean; reason?: string },
  ): Promise<Record<string, unknown>> {
    const origin = activeOrigin ?? resolveLoopbackOrigin(opts.getServerUrl());
    if (!origin) throw new Error('No loopback Dreamwalk daemon connected');
    const res = await postJson(origin, `/v1/approvals/${encodeURIComponent(id)}`, payload);
    if (!res.ok) throw new Error(`Approval request failed (HTTP ${res.status})`);
    return (await res.json()) as Record<string, unknown>;
  }

  return {
    sync,
    stop,
    resolveApproval,
    isActive: () => Boolean(wanted && activeOrigin && controller && !controller.signal.aborted),
  };
}
