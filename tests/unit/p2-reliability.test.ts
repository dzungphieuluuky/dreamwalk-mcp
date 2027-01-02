import { afterEach, describe, expect, it, vi } from 'vitest';
import { StreamableHttpTransport } from '../../packages/core-protocol/src/streamable-http';
import { ProtocolError } from '../../packages/core-protocol/src/client';
import { DaemonStore } from '../../scripts/proxy/daemon/store.mjs';
import { executeGatedToolCall } from '../../chrome-extension/src/background/daemon-ledger';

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

describe('P2 Flaw 5: executeGatedToolCall forwards daemon duplicate_repeat error message accurately', () => {
  it('propagates the daemon semantic status instead of stale unknown', async () => {
    const scopeUrl = `https://chatgpt.com/c/p2-toctou-${Date.now()}`;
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

    const store = new DaemonStore(':memory:');
    try {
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
          const claim = store.claimExecution({
            scopeUrl,
            providerKey,
            toolName,
            args,
            callId: 'call-1',
            mutating: true,
            mode: 'automatic',
          });
          if (claim.allowed) store.markSettled(claim.record.recordId, 'succeeded');
          return { hints: { readOnly: false }, gateArgs: args };
        },
        dispatch: async meta => {
          const claim = store.claimExecution({
            scopeUrl: String(meta['dreamwalk/scopeUrl']),
            providerKey: String(meta['dreamwalk/providerKey']),
            toolName,
            args,
            callId: String(meta['dreamwalk/idempotencyKey']),
            mutating: Boolean(meta['dreamwalk/mutating']),
            mode: 'automatic',
          });
          if (!claim.allowed) {
            throw new ProtocolError(
              `Repeated model command blocked — identical command already ran (${claim.priorRecord?.status ?? 'unknown'}).`,
              -32012,
              { code: claim.verdict },
            );
          }
          return { content: [] };
        },
        isToolError: () => false,
      }).catch((err: Error) => err.message);

      expect(String(outcome)).toContain('(succeeded)');
      expect(String(outcome)).not.toContain('(unknown)');
    } finally {
      store.close();
    }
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
