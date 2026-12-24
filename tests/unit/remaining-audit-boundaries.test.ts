// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://aistudio.google.com/prompts/disposable"}
import { afterEach, describe, expect, it, vi } from 'vitest';
import { McpCallError } from '../../packages/core-protocol/src/call-error';
import { McpClient, ProtocolError, type RpcRequest, type Transport } from '../../packages/core-protocol/src/client';
import { AutomationStateMachine } from '../../packages/core-automation/src/automation-machine';
import { toResultMarkdown } from '../../pages/content/src/services/result-markdown';
import { inventory, sameHistory } from '../../pages/content/src/plugins/adapters/aistudio-cleanup';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete (globalThis as Record<string, unknown>).chrome;
});

function setupAiStudioDom() {
  document.body.innerHTML = `
    <div class="token-count-container"><span class="v3-token-count-value"></span></div>
    <main class="chat-session-content">${[1, 2]
      .map(
        i => `
      <div class="chat-turn-exchange ${i === 1 ? 'first-exchange' : ''}" data-exchange-id="e${i}">
        <ms-chat-turn id="turn-u${i}" class="user-turn"><div class="chat-turn-container"><div data-turn-role="User"><ms-text-chunk></ms-text-chunk></div></div></ms-chat-turn>
        <ms-chat-turn id="turn-a${i}" class="agent-turn"><div class="chat-turn-container"><div data-turn-role="Model"><ms-text-chunk></ms-text-chunk></div></div></ms-chat-turn>
      </div>`,
      )
      .join('')}</main>`;
  document.querySelector<HTMLElement>('span')!.innerText = '120000 tokens';
  for (const node of document.querySelectorAll('span, main')) {
    node.checkVisibility = () => true;
    node.getClientRects = () => [new DOMRect()] as unknown as DOMRectList;
  }
}

describe('Phase 9 · #37 Native framing & request identity', () => {
  it('buildNativeErrorReply preserves valid request id and normalizes missing/invalid id to null', async () => {
    const { extractRequestId, buildNativeErrorReply } = await import('../../apps/native-host/src/framing');

    expect(extractRequestId({ jsonrpc: '2.0', id: 42, method: 'tools/list' })).toBe(42);
    expect(extractRequestId({ jsonrpc: '2.0', id: 'req-7', method: 'tools/list' })).toBe('req-7');
    expect(extractRequestId({ jsonrpc: '2.0', id: { nested: 1 } })).toBeNull();
    expect(extractRequestId({ jsonrpc: '2.0' })).toBeNull();
    expect(extractRequestId(null)).toBeNull();

    const invalidMethodErr = Object.assign(new Error('Invalid JSON-RPC'), { code: -32600 });
    expect(buildNativeErrorReply({ jsonrpc: '2.0', id: 42, method: 123 }, invalidMethodErr)).toEqual({
      jsonrpc: '2.0',
      id: 42,
      error: { code: -32600, message: 'Invalid JSON-RPC' },
    });

    const missingIdReply = buildNativeErrorReply({ jsonrpc: '2.0', method: 123 }, invalidMethodErr);
    expect(missingIdReply.id).toBeNull();
    expect(missingIdReply.id).not.toBeUndefined();

    const invalidIdReply = buildNativeErrorReply({ jsonrpc: '2.0', id: ['bad'], method: 123 }, invalidMethodErr);
    expect(invalidIdReply.id).toBeNull();
  });

  it('formatNativeReply falls back to a -32603 error reply preserving id: 42 when reply exceeds maxBytes', async () => {
    const { formatNativeReply } = await import('../../apps/native-host/src/framing');

    const oversized = { jsonrpc: '2.0', id: 42, result: { text: 'x'.repeat(2048) } };
    const formatted = formatNativeReply(oversized, 42, 256);
    const parsed = JSON.parse(formatted.toString('utf8')) as {
      jsonrpc: string;
      id: unknown;
      error: { code: number; message: string };
    };

    expect(parsed.jsonrpc).toBe('2.0');
    expect(parsed.id).toBe(42);
    expect(parsed.error.code).toBe(-32603);
    expect(formatted.byteLength).toBeLessThanOrEqual(256);
  });

  it('NativeMessagingTransport correlates missing-id error frames like id: null and rejects ambiguous/timed-out calls with McpCallError', async () => {
    vi.useFakeTimers();
    let messageListener: ((msg: unknown) => void) | undefined;
    const disconnect = vi.fn();
    const postMessage = vi.fn();
    const onDisconnect = vi.fn();

    (globalThis as Record<string, unknown>).chrome = {
      runtime: {
        connectNative: () => ({
          postMessage,
          disconnect,
          onMessage: { addListener: (fn: (msg: unknown) => void) => (messageListener = fn) },
          onDisconnect: { addListener: () => {} },
        }),
      },
    };

    const { NativeMessagingTransport } = await import('../../apps/extension/src/background/native-transport');

    // 1. Sole pending call with missing id (id: undefined) correlates cleanly.
    const single = new NativeMessagingTransport(onDisconnect);
    const p0 = single.exchange({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    messageListener!({ jsonrpc: '2.0', error: { code: -32600, message: 'missing id error' } });
    await expect(p0).resolves.toMatchObject({ id: 1, error: { code: -32600, message: 'missing id error' } });
    expect(disconnect).not.toHaveBeenCalled();

    // 2. Two concurrent pending calls with missing id reject with McpCallError('unknown_outcome') and tear down port.
    const multi = new NativeMessagingTransport(onDisconnect);
    const p1 = multi.exchange({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'a' } });
    const p2 = multi.exchange({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'b' } });
    messageListener!({ jsonrpc: '2.0', error: { code: -32600, message: 'ambiguous missing id' } });

    await expect(p1).rejects.toSatisfy(
      (err: unknown) => err instanceof McpCallError && (err as { code: string }).code === 'unknown_outcome',
    );
    await expect(p2).rejects.toSatisfy(
      (err: unknown) => err instanceof McpCallError && (err as { code: string }).code === 'unknown_outcome',
    );
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(onDisconnect).toHaveBeenCalledTimes(1);

    // 3. Timed-out call rejects with McpCallError('timeout').
    const slow = new NativeMessagingTransport(onDisconnect);
    const pSlow = slow.exchange({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'hang' } });
    const assertion = expect(pSlow).rejects.toSatisfy(
      (err: unknown) => err instanceof McpCallError && (err as { code: string }).code === 'timeout',
    );
    await vi.advanceTimersByTimeAsync(300_001);
    await assertion;
  });
});

describe('Phase 9 · #26 Timeout vs. cancellation', () => {
  it('McpClient emits best-effort notifications/cancelled on timeout and swallows late transport rejection', async () => {
    vi.useFakeTimers();
    const sent: RpcRequest[] = [];
    let rejectLate!: (err: Error) => void;
    let callId: number | undefined;

    const transport: Transport = {
      exchange: async request => {
        sent.push(request);
        if (request.method === 'server/discover') {
          return {
            jsonrpc: '2.0',
            id: request.id,
            result: { supportedVersions: ['2026-07-28'] },
          };
        }
        if (request.method === 'tools/call') {
          callId = request.id;
          return new Promise((_resolve, reject) => {
            rejectLate = reject;
          });
        }
        return undefined;
      },
    };

    const client = new McpClient('test-server', transport, undefined, { requestTimeoutMs: 50 });
    await client.connect();

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const pending = client.callTool('sample.hang', {});
      const rejection = expect(pending).rejects.toSatisfy(
        (err: unknown) => err instanceof ProtocolError && err.code === -32001,
      );
      await vi.advanceTimersByTimeAsync(60);
      await rejection;

      const cancelNote = sent.find(msg => msg.method === 'notifications/cancelled');
      expect(cancelNote).toBeDefined();
      expect(cancelNote!.params).toMatchObject({ requestId: callId });

      // Late rejection of the abandoned exchange must not become an unhandledRejection.
      rejectLate(new Error('late transport failure'));
      await Promise.resolve();
      await Promise.resolve();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('AutomationStateMachine.enqueueAttachment marks effectSettled: false on timeout, holds slot until settlement, and never reopens turn', async () => {
    vi.useFakeTimers();
    const machine = new AutomationStateMachine({ budgets: { attachMs: 50 } });
    const turn = machine.beginTurn('https://chatgpt.com/c/timeout-test', { turnId: 't-timeout' });

    let settleWork!: (value: string) => void;
    const work = () =>
      new Promise<string>(resolve => {
        settleWork = resolve;
      });

    const attachmentPromise = machine.enqueueAttachment('c1', work, 50);
    await vi.advanceTimersByTimeAsync(60);
    const result = await attachmentPromise;

    expect(result).toEqual({
      status: 'timed_out',
      reason: 'attachment_timeout',
      effectSettled: false,
    });
    expect(machine.isAttachmentSlotHeld).toBe(true);
    expect(turn.outcome).toBe('review_needed');

    // Once the underlying work finally settles, the slot releases but the timed-out turn stays settled.
    settleWork('late-done');
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);

    expect(machine.isAttachmentSlotHeld).toBe(false);
    expect(turn.outcome).toBe('review_needed');
    expect(turn.reason).toBe('attachment_timeout');
  });
});

describe('Phase 9 · #24 Markdown test-summary inference', () => {
  it('does not fabricate ## Summary or Tests: for release-note banners or section headings', () => {
    const releaseNotes = toResultMarkdown('==== RELEASE NOTES ====\nAll good\n');
    expect(releaseNotes).not.toContain('## Summary');
    expect(releaseNotes).not.toContain('Tests:');
    expect(releaseNotes).toContain('==== RELEASE NOTES ====');

    const setup = toResultMarkdown('=== Setup ===\nStep 1');
    expect(setup).not.toContain('## Summary');
    expect(setup).not.toContain('Tests:');
  });

  it('still emits ## Summary for real pytest summary lines', () => {
    const pytest = toResultMarkdown('==== 3 passed in 0.12s ====');
    expect(pytest).toContain('## Summary\n\n- Tests: 3 passed in 0.12s');
  });

  it('preserves raw body without stripping PID lines or splitting headings when structured is false', () => {
    const raw = 'Process started with PID 9 (shell: bash)\n=== Foo ===\nbar';
    const md = toResultMarkdown(raw, { structured: false } as Parameters<typeof toResultMarkdown>[1]);
    expect(md).toContain('Process started with PID 9 (shell: bash)');
    expect(md).toContain('=== Foo ===');
    expect(md).not.toContain('| PID | 9 |');
    expect(md).not.toContain('## Foo');
  });
});

describe('Phase 9 · #14 Turn provenance & expectedTurnId', () => {
  it('marks explicit beginTurn as origin explicit and lazy registerCall turn as origin implicit', () => {
    const machine = new AutomationStateMachine();

    const explicitTurn = machine.beginTurn('https://chatgpt.com/c/explicit-1', { turnId: 't-exp' });
    expect((explicitTurn as { origin?: string }).origin).toBe('explicit');

    machine.reset();
    machine.registerCall('c-implicit');
    expect((machine.activeTurn as { origin?: string } | undefined)?.origin).toBe('implicit');
  });

  it('enqueueAttachment with stale expectedTurnId returns turn_mismatch without creating a turn or invoking work', async () => {
    const machine = new AutomationStateMachine();
    const work = vi.fn(async () => 'should-not-run');

    const result = await (
      machine.enqueueAttachment as (
        callKey: string,
        work: (signal: AbortSignal) => Promise<string>,
        timeoutMs?: number,
        expectedTurnId?: string,
      ) => Promise<unknown>
    )('c1', work, 5000, 'stale-turn-id');

    expect(result).toEqual({ status: 'aborted', reason: 'turn_mismatch' });
    expect(machine.activeTurn).toBeUndefined();
    expect(work).not.toHaveBeenCalled();
  });
});

describe('Phase 9 · #29 AI Studio snapshot durability', () => {
  it('inventory attaches canonical conversationKey and sameHistory returns false cleanly when root is detached', () => {
    setupAiStudioDom();

    const snapshot = inventory() as ReturnType<typeof inventory> & { conversationKey?: string };
    expect(snapshot.conversationKey).toBe('https://aistudio.google.com/prompts/disposable');
    expect(sameHistory(snapshot)).toBe(true);

    snapshot.root.remove();
    expect(() => sameHistory(snapshot)).not.toThrow();
    expect(sameHistory(snapshot)).toBe(false);
  });
});
