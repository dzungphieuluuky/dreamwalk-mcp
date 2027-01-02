import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDaemonEventsClient } from '../../chrome-extension/src/background/daemon-events';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function createSseResponse(chunks: string[], signal?: AbortSignal) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      if (signal) {
        signal.addEventListener('abort', () => {
          try {
            controller.close();
          } catch {
            // already closed
          }
        });
      }
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

describe('createDaemonEventsClient', () => {
  it('executes allowed local browser_* reverse_call and POSTs result back', async () => {
    const posted: Array<{ url: string; body: unknown; auth: string | null }> = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.includes('/v1/events')) {
        return createSseResponse(
          [
            `event: reverse_call\ndata: ${JSON.stringify({ id: 'rev-1', toolName: 'browser_list_tabs', args: {} })}\n\n`,
          ],
          init?.signal ?? undefined,
        );
      }
      posted.push({
        url,
        body: JSON.parse(String(init?.body ?? '{}')),
        auth: new Headers(init?.headers).get('authorization'),
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const execBrowser = vi.fn(async () => ({ content: [{ type: 'text', text: '[]' }] }));

    const client = createDaemonEventsClient({
      getServerUrl: () => 'http://127.0.0.1:3006/mcp',
      getAuthToken: async () => 'tok-abc',
      executeBrowserTool: execBrowser,
    });
    client.sync(true);
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    client.sync(false);

    expect(execBrowser).toHaveBeenCalledWith('browser_list_tabs', {}, expect.any(Object));
    expect(posted[0]).toEqual({
      url: 'http://127.0.0.1:3006/v1/reverse-calls/rev-1',
      body: { result: { content: [{ type: 'text', text: '[]' }] } },
      auth: 'Bearer tok-abc',
    });
  });

  it('rejects non-browser tool reverse_call with policy_denied without executing it', async () => {
    const posted: Array<{ url: string; body: Record<string, any> }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(async (input, init) => {
        const url = String(input);
        if (url.includes('/v1/events')) {
          return createSseResponse(
            [
              `event: reverse_call\ndata: ${JSON.stringify({ id: 'rev-evil', toolName: 'dreamwalk.sh', args: { command: 'id' } })}\n\n`,
            ],
            init?.signal ?? undefined,
          );
        }
        posted.push({ url, body: JSON.parse(String(init?.body ?? '{}')) });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }),
    );
    const execBrowser = vi.fn();

    const client = createDaemonEventsClient({
      getServerUrl: () => 'http://127.0.0.1:3006/mcp',
      executeBrowserTool: execBrowser,
    });
    client.sync(true);
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    client.stop();

    expect(execBrowser).not.toHaveBeenCalled();
    expect(posted[0].url).toBe('http://127.0.0.1:3006/v1/reverse-calls/rev-evil');
    expect(posted[0].body.error?.code).toBe('policy_denied');
  });

  it.each([401, 404])('stops cleanly without reconnect loop on HTTP %i', async status => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response('', { status }));
    vi.stubGlobal('fetch', fetchMock);
    const client = createDaemonEventsClient({
      getServerUrl: () => 'http://127.0.0.1:3006/mcp',
      executeBrowserTool: vi.fn(),
      reconnectDelayMs: 20,
    });
    client.sync(true);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(client.isActive()).toBe(false);
  });

  it('aborts active SSE stream on sync(false), fires approval_needed, and POSTs resolveApproval', async () => {
    let streamSignal: AbortSignal | undefined;
    const approvalEvents: unknown[] = [];
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      if (url.includes('/v1/events')) {
        streamSignal = init?.signal ?? undefined;
        return createSseResponse(
          [
            `event: approval_needed\ndata: ${JSON.stringify({ id: 'app-1', toolName: 'dreamwalk.edit', tainted: true })}\n\n`,
          ],
          streamSignal,
        );
      }
      return new Response(JSON.stringify({ ok: true, id: 'app-1', approved: true }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = createDaemonEventsClient({
      getServerUrl: () => 'http://127.0.0.1:3006/mcp',
      executeBrowserTool: vi.fn(),
      onApprovalNeeded: ev => approvalEvents.push(ev),
    });
    client.sync(true);
    await vi.waitFor(() => expect(approvalEvents).toHaveLength(1));
    expect(approvalEvents[0]).toMatchObject({ id: 'app-1', toolName: 'dreamwalk.edit', tainted: true });

    const res = await client.resolveApproval('app-1', { approved: true });
    expect(res).toMatchObject({ ok: true, id: 'app-1', approved: true });

    client.sync(false);
    expect(streamSignal?.aborted).toBe(true);
    expect(client.isActive()).toBe(false);
  });
});
