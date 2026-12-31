import { afterEach, describe, expect, it, vi } from 'vitest';
import { StreamableHttpTransport } from '../../packages/core-protocol/src/streamable-http';
import { ProtocolError } from '../../packages/core-protocol/src/client';
import {
  executionLedger,
  executeGatedToolCall,
  computeExecutionKeys,
} from '../../chrome-extension/src/background/executionLedger';

const LEGACY = '2025-03-26' as const;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('P2 Flaw 6: StreamableHttpTransport connection state on AbortError timeout', () => {
  it('stays connected when a single request times out with AbortError', async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockImplementationOnce(
        (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('The operation was aborted.', 'AbortError'));
            });
          }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const transport = new StreamableHttpTransport('http://localhost:3006/mcp');
    await transport.exchange({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, LEGACY);
    expect(transport.isConnected()).toBe(true);

    const pending = transport.exchange(
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'slow' } },
      LEGACY,
    );
    const assertion = expect(pending).rejects.toBeInstanceOf(ProtocolError);
    await vi.advanceTimersByTimeAsync(300_000);
    await assertion;
    expect(transport.isConnected()).toBe(true);
  });
});

describe('P2 Flaw 5: executeGatedToolCall refreshes semantic status on TOCTOU deny', () => {
  it('reports the refreshed semantic status instead of stale unknown', async () => {
    const scopeUrl = `[https://chatgpt.com/c/p2-toctou-$](https://chatgpt.com/c/p2-toctou-$){Date.now()}`;
    const providerKey = 'bridge:native';
    const toolName = 'dreamwalk.edit';
    const args = { path: 'demo.ts', mode: 'write', content: 'x' };

    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn(async () => ({
            mcpBridgePolicies: {},
            mcpTrustedBridges: [],
            mcpAllowedTools: [toolName],
            mcp_tool_enablement: [toolName],
          })),
          set: vi.fn(async () => undefined),
        },
        session: {
          get: vi.fn(async () => ({})),
          set: vi.fn(async () => undefined),
        },
      },
    });

    await executionLedger.ready;
    const keys = await computeExecutionKeys({
      scopeUrl,
      providerKey,
      toolName,
      args,
      idempotencyKey: 'call-1',
    });

    const outcome = await executeGatedToolCall({
      toolName,
      args,
      scopeUrl,
      providerKey,
      idempotencyKey: 'call-2',
      effectiveMode: 'automatic',
      derivedAutomated: true,
      isOptionsSender: false,
      bridgeMode: 'streamable-http',
      resolveHints: async () => {
        // Simulate an identical call completing while resolveHints was awaited.
        const claim = await executionLedger.claim({
          ...keys,
          mutating: true,
          mode: 'automatic',
        });
        await executionLedger.markSettled(claim.recordId, 'succeeded');
        return { hints: { readOnlyHint: false }, gateArgs: args };
      },
      dispatch: async () => ({ content: [] }),
      isToolError: () => false,
    }).catch((err: Error) => err.message);

    expect(String(outcome)).toContain('(succeeded)');
    expect(String(outcome)).not.toContain('(unknown)');
  });
});

describe('P2 Flaw 7: resolveBridgeExecutionMode honors explicit manual/automated flags', () => {
  it('forces manual for options senders, defaults automatic for content senders, and honors explicit overrides', async () => {
    vi.stubGlobal('chrome', {
      storage: { onChanged: { addListener: vi.fn() } },
    });
    const { resolveBridgeExecutionMode } = await import('../../chrome-extension/src/background/protocol-service');
    expect(resolveBridgeExecutionMode({ executionMode: 'automatic', automated: true }, true)).toEqual({
      effectiveMode: 'manual',
      derivedAutomated: false,
    });
    expect(resolveBridgeExecutionMode({}, false)).toEqual({
      effectiveMode: 'automatic',
      derivedAutomated: true,
    });
    expect(resolveBridgeExecutionMode({ executionMode: 'manual' }, false)).toEqual({
      effectiveMode: 'manual',
      derivedAutomated: false,
    });
    expect(resolveBridgeExecutionMode({ automated: false }, false)).toEqual({
      effectiveMode: 'manual',
      derivedAutomated: false,
    });
  });
});
