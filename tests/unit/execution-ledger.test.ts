import { describe, expect, it, vi } from 'vitest';
import { McpCallError } from '../../packages/core-protocol/src/call-error';
import { ProtocolError } from '../../packages/core-protocol/src/client';
import {
  canonicalJson,
  classifyUnknownReason,
  executeGatedToolCall,
  mapDaemonDuplicateError,
  resolveScopedEnablement,
  sha256Hex,
} from '../../chrome-extension/src/background/daemon-ledger';

describe('daemon-ledger background helper (clean cutover, no chrome.storage ledger)', () => {
  it('canonicalJson deterministically sorts nested keys and matches JSON.stringify rules', () => {
    const a = { z: 1, a: { c: 2, b: [1, undefined, { y: true, x: undefined }] }, skip: undefined };
    const b = { a: { b: [1, undefined, { x: undefined, y: true }], c: 2 }, z: 1 };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(canonicalJson(a)).toBe('{"a":{"b":[1,null,{"y":true}],"c":2},"z":1}');
    expect(canonicalJson({ a: Number.NaN, b: Number.POSITIVE_INFINITY, c: 'hi' })).toBe('{"a":null,"b":null,"c":"hi"}');
  });

  it('sha256Hex computes valid 64-char hex digest via Web Crypto', async () => {
    const digest = await sha256Hex('hello');
    expect(digest).toBe('2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
  });

  it('maps daemon duplicate JSON-RPC errors (-32010, -32011, -32012) to McpCallError', () => {
    expect(mapDaemonDuplicateError(new ProtocolError('done', -32010))).toEqual({
      code: 'duplicate_completed',
      deny: 'duplicateCompleted',
      message: 'done',
    });
    expect(mapDaemonDuplicateError(new ProtocolError('unk', -32011))).toEqual({
      code: 'duplicate_unknown',
      deny: 'duplicateUnknown',
      message: 'unk',
    });
    expect(mapDaemonDuplicateError(new ProtocolError('rep', -32012))).toEqual({
      code: 'duplicate_repeat',
      deny: 'duplicateRepeat',
      message: 'rep',
    });
    expect(mapDaemonDuplicateError(new ProtocolError('other', -32603, { code: 'duplicate_repeat' }))).toEqual({
      code: 'duplicate_repeat',
      deny: 'duplicateRepeat',
      message: 'other',
    });
    expect(mapDaemonDuplicateError(new Error('network'))).toBeNull();
  });

  it('classifies unknown failure reasons and resolves scoped enablement', () => {
    expect(classifyUnknownReason(new Error('Request timed out'))).toBe('timeout');
    expect(classifyUnknownReason(new Error('fetch failed'))).toBe('transport_lost');
    expect(classifyUnknownReason(new Error('Failed to fetch'))).toBe('transport_lost');
    expect(classifyUnknownReason(new Error('socket terminated'))).toBe('transport_lost');
    expect(classifyUnknownReason(new Error('boom'))).toBe('other');

    expect(
      resolveScopedEnablement(
        {
          mcp_tool_enablement: ['a'],
          mcp_tool_preferences_by_scope: { p1: { enabled: ['b'] } },
        },
        'p1',
      ),
    ).toEqual(['b']);
    expect(resolveScopedEnablement({ mcp_tool_enablement: ['a'] }, 'missing')).toEqual(['a']);
  });

  it('executeGatedToolCall forwards execution metadata to daemon and never writes ledger to chrome.storage.local', async () => {
    const setMock = vi.fn(async () => undefined);
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn(async () => ({ mcp_tool_enablement: ['sample.write'] })),
          set: setMock,
        },
      },
    });

    const onDeny = vi.fn();
    let capturedMeta: Record<string, unknown> = {};
    const okResult = await executeGatedToolCall({
      toolName: 'sample.write',
      args: { path: 'a.txt' },
      scopeUrl: 'https://chatgpt.com/c/1',
      providerKey: 'streamable-http:http://127.0.0.1:3006/mcp',
      idempotencyKey: 'call-1',
      effectiveMode: 'automatic',
      derivedAutomated: true,
      isOptionsSender: false,
      bridgeMode: 'streamable-http',
      resolveHints: async () => ({ hints: { readOnly: false }, gateArgs: { path: 'a.txt' } }),
      dispatch: async meta => {
        capturedMeta = meta;
        return { content: [{ type: 'text', text: 'ok' }] };
      },
      isToolError: () => false,
      onDeny,
    });

    expect(okResult).toEqual({ content: [{ type: 'text', text: 'ok' }] });
    expect(setMock).not.toHaveBeenCalled();
    expect(capturedMeta).toMatchObject({
      'dreamwalk/scopeUrl': 'https://chatgpt.com/c/1',
      'dreamwalk/idempotencyKey': 'call-1',
      'dreamwalk/executionMode': 'automatic',
      'dreamwalk/providerKey': 'streamable-http:http://127.0.0.1:3006/mcp',
      'dreamwalk/mutating': true,
    });

    // Daemon duplicate rejection maps cleanly to McpCallError + onDeny
    await expect(
      executeGatedToolCall({
        toolName: 'sample.write',
        args: { path: 'a.txt' },
        scopeUrl: 'https://chatgpt.com/c/1',
        providerKey: 'streamable-http:http://127.0.0.1:3006/mcp',
        idempotencyKey: 'call-1',
        effectiveMode: 'automatic',
        derivedAutomated: true,
        isOptionsSender: false,
        bridgeMode: 'streamable-http',
        resolveHints: async () => ({ hints: { readOnly: false }, gateArgs: { path: 'a.txt' } }),
        dispatch: async () => {
          throw new ProtocolError('Already executed', -32010, { code: 'duplicate_completed' });
        },
        isToolError: () => false,
        onDeny,
      }),
    ).rejects.toBeInstanceOf(McpCallError);
    expect(onDeny).toHaveBeenCalledWith('duplicateCompleted');
  });

  it('sets dreamwalk/confirmUnknown when isOptionsSender is true', async () => {
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn(async () => ({ mcp_tool_enablement: ['sample.echo'] })),
          set: vi.fn(async () => undefined),
        },
      },
    });
    let capturedMeta: Record<string, unknown> = {};
    await executeGatedToolCall({
      toolName: 'sample.echo',
      args: {},
      scopeUrl: 'chrome-extension://ext/options/index.html',
      providerKey: 'loopback',
      effectiveMode: 'manual',
      derivedAutomated: false,
      isOptionsSender: true,
      bridgeMode: 'streamable-http',
      resolveHints: async () => ({ hints: { readOnly: true }, gateArgs: {} }),
      dispatch: async meta => {
        capturedMeta = meta;
        return { content: [] };
      },
      isToolError: () => false,
    });
    expect(capturedMeta['dreamwalk/confirmUnknown']).toBe(true);
  });
});
