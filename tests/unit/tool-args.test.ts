import { afterEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { formatToolSignature } from '../../packages/core-protocol/src/tool-signature';
import { McpCallError } from '../../packages/core-protocol/src/call-error';
import {
  invokeToolCall,
  type McpClientLike,
} from '../../pages/content/src/render_prescript/src/renderer/executionRunner';

type ToolArgsModule = {
  coerceToolArgs: (
    tool: { name: string; input_schema?: unknown; inputSchema?: unknown; schema?: unknown } | undefined,
    args: unknown,
  ) => Record<string, unknown>;
  validateToolArgs: (
    tool: { name: string; input_schema?: unknown; inputSchema?: unknown; schema?: unknown } | undefined,
    args: Record<string, unknown>,
  ) => Array<{ key: string; message: string }>;
  formatValidationError: (
    tool: { name: string; input_schema?: unknown; inputSchema?: unknown; schema?: unknown },
    issues: Array<{ key: string; message: string }>,
  ) => string;
};

const loadToolArgs = async (): Promise<ToolArgsModule> => {
  // Dynamic import so every test reports a clear Red-phase failure while tool-args.ts is absent.
  const modPath = '../../packages/core-protocol/src/tool-args';
  return (await import(/* @vite-ignore */ modPath)) as ToolArgsModule;
};

describe('coerceToolArgs', () => {
  it('returns {} for non-record args', async () => {
    const { coerceToolArgs } = await loadToolArgs();
    const tool = { name: 't.echo', input_schema: { type: 'object', properties: { a: { type: 'string' } } } };

    expect(coerceToolArgs(tool, null)).toEqual({});
    expect(coerceToolArgs(tool, undefined)).toEqual({});
    expect(coerceToolArgs(tool, 'hello')).toEqual({});
    expect(coerceToolArgs(tool, 42)).toEqual({});
    expect(coerceToolArgs(tool, [1, 2])).toEqual({});
  });

  it('shallow-copies args and drops undefined when schema or properties are missing', async () => {
    const { coerceToolArgs } = await loadToolArgs();
    const input = { a: 1, b: undefined, c: null, d: 'ok' };

    const outMissingTool = coerceToolArgs(undefined, input);
    expect(outMissingTool).toEqual({ a: 1, c: null, d: 'ok' });
    expect('b' in outMissingTool).toBe(false);
    expect(outMissingTool).not.toBe(input);

    const outNoProps = coerceToolArgs({ name: 't.raw', input_schema: { type: 'object' } }, input);
    expect(outNoProps).toEqual({ a: 1, c: null, d: 'ok' });
    expect('b' in outNoProps).toBe(false);
  });

  it('Pass 1: drops null on optional non-nullable properties, keeps null on required/nullable, always drops undefined', async () => {
    const { coerceToolArgs } = await loadToolArgs();
    const tool = {
      name: 't.nulls',
      input_schema: {
        type: 'object',
        required: ['reqStr'],
        properties: {
          optStr: { type: 'string' },
          reqStr: { type: 'string' },
          nullableType: { type: ['string', 'null'] },
          nullableAnyOf: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          nullableOneOf: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
          undefOpt: { type: 'string' },
        },
      },
    };

    const result = coerceToolArgs(tool, {
      optStr: null,
      reqStr: null,
      nullableType: null,
      nullableAnyOf: null,
      nullableOneOf: null,
      undefOpt: undefined,
      unknownNull: null,
      unknownUndef: undefined,
    });

    expect('optStr' in result).toBe(false);
    expect('undefOpt' in result).toBe(false);
    expect('unknownUndef' in result).toBe(false);
    expect(result.reqStr).toBeNull();
    expect(result.nullableType).toBeNull();
    expect(result.nullableAnyOf).toBeNull();
    expect(result.nullableOneOf).toBeNull();
    expect(result.unknownNull).toBeNull();
  });

  it('Pass 2: coerces valid scalar strings and finite numbers/booleans', async () => {
    const { coerceToolArgs } = await loadToolArgs();
    const tool = {
      name: 't.scalars',
      input_schema: {
        type: 'object',
        properties: {
          i1: { type: 'integer' },
          i2: { type: 'integer' },
          i3: { type: 'integer' },
          i4: { type: 'integer' },
          n1: { type: 'number' },
          n2: { type: 'number' },
          n3: { type: 'number' },
          n4: { type: 'number' },
          b1: { type: 'boolean' },
          b2: { type: 'boolean' },
          s1: { type: 'string' },
          s2: { type: 'string' },
          s3: { type: 'string' },
        },
      },
    };

    const out = coerceToolArgs(tool, {
      i1: '42',
      i2: '-7',
      i3: ' 12 ',
      i4: '+5',
      n1: ' 3.14 ',
      n2: '.5',
      n3: '-2e3',
      n4: '42.',
      b1: ' true ',
      b2: 'FALSE',
      s1: 42,
      s2: true,
      s3: false,
    });

    expect(out).toEqual({
      i1: 42,
      i2: -7,
      i3: 12,
      i4: 5,
      n1: 3.14,
      n2: 0.5,
      n3: -2000,
      n4: 42,
      b1: true,
      b2: false,
      s1: '42',
      s2: 'true',
      s3: 'false',
    });
  });

  it('Pass 2: refuses unsafe or ambiguous scalar coercions', async () => {
    const { coerceToolArgs } = await loadToolArgs();
    const tool = {
      name: 't.unsafe',
      input_schema: {
        type: 'object',
        required: ['sNull'],
        properties: {
          iEmpty: { type: 'integer' },
          iFloat: { type: 'integer' },
          iUnit: { type: 'integer' },
          iInf: { type: 'integer' },
          iNaN: { type: 'integer' },
          iBig: { type: 'integer' },
          nEmpty: { type: 'number' },
          nSpace: { type: 'number' },
          nHex: { type: 'number' },
          nNaN: { type: 'number' },
          nInf: { type: 'number' },
          bEmpty: { type: 'boolean' },
          bZero: { type: 'boolean' },
          bOne: { type: 'boolean' },
          bYes: { type: 'boolean' },
          sNull: { type: 'string' },
          sObj: { type: 'string' },
          sArr: { type: 'string' },
          sNaN: { type: 'string' },
          sInf: { type: 'string' },
        },
      },
    };

    const obj = { a: 1 };
    const arr = [1];
    const out = coerceToolArgs(tool, {
      iEmpty: '',
      iFloat: '42.5',
      iUnit: '42px',
      iInf: 'Infinity',
      iNaN: 'NaN',
      iBig: '9007199254740993',
      nEmpty: '',
      nSpace: '   ',
      nHex: '0x10',
      nNaN: 'NaN',
      nInf: 'Infinity',
      bEmpty: '',
      bZero: '0',
      bOne: '1',
      bYes: 'yes',
      sNull: null,
      sObj: obj,
      sArr: arr,
      sNaN: Number.NaN,
      sInf: Number.POSITIVE_INFINITY,
    });

    expect(out.iEmpty).toBe('');
    expect(out.iFloat).toBe('42.5');
    expect(out.iUnit).toBe('42px');
    expect(out.iInf).toBe('Infinity');
    expect(out.iNaN).toBe('NaN');
    expect(out.iBig).toBe('9007199254740993');
    expect(out.nEmpty).toBe('');
    expect(out.nSpace).toBe('   ');
    expect(out.nHex).toBe('0x10');
    expect(out.nNaN).toBe('NaN');
    expect(out.nInf).toBe('Infinity');
    expect(out.bEmpty).toBe('');
    expect(out.bZero).toBe('0');
    expect(out.bOne).toBe('1');
    expect(out.bYes).toBe('yes');
    expect(out.sNull).toBeNull();
    expect(out.sObj).toBe(obj);
    expect(out.sArr).toBe(arr);
    expect(Number.isNaN(out.sNaN)).toBe(true);
    expect(out.sInf).toBe(Number.POSITIVE_INFINITY);
  });

  it('Pass 3: wraps non-array non-null values and coerces concrete scalar items', async () => {
    const { coerceToolArgs } = await loadToolArgs();
    const tool = {
      name: 't.arrays',
      input_schema: {
        type: 'object',
        properties: {
          ids: { type: 'array', items: { type: 'integer' } },
          tags: { type: 'array', items: { type: 'string' } },
          flags: { type: 'array', items: { type: 'boolean' } },
          mixed: { type: 'array', items: { anyOf: [{ type: 'integer' }, { type: 'string' }] } },
          optArr: { type: 'array', items: { type: 'string' } },
        },
      },
    };

    const out = coerceToolArgs(tool, {
      ids: '7',
      tags: [1, true, 'x'],
      flags: 'false',
      mixed: ['5', 'hi'],
      optArr: null,
    });

    expect(out).toEqual({
      ids: [7],
      tags: ['1', 'true', 'x'],
      flags: [false],
      mixed: ['5', 'hi'],
    });
    expect('optArr' in out).toBe(false);
  });

  it('skips coercion for union types (anyOf, oneOf, multi-type array)', async () => {
    const { coerceToolArgs } = await loadToolArgs();
    const tool = {
      name: 't.unions',
      input_schema: {
        type: 'object',
        properties: {
          a: { anyOf: [{ type: 'integer' }, { type: 'string' }] },
          b: { oneOf: [{ type: 'boolean' }, { type: 'string' }] },
          c: { type: ['string', 'number'] },
          d: { type: 'array', anyOf: [{ type: 'string' }, { type: 'array' }] },
        },
      },
    };

    const out = coerceToolArgs(tool, { a: '42', b: 'true', c: 123, d: 'single' });
    expect(out).toEqual({ a: '42', b: 'true', c: 123, d: 'single' });
  });

  it('passes through unknown keys safely without mutating prototypes, input, or losing idempotence', async () => {
    const { coerceToolArgs } = await loadToolArgs();
    const tool = {
      name: 't.safe',
      input_schema: {
        type: 'object',
        properties: {
          count: { type: 'integer' },
          tags: { type: 'array', items: { type: 'integer' } },
        },
      },
    };

    const raw = JSON.parse('{"count":"3","tags":"9","extra":"keep","__proto__":{"polluted":true}}');
    const snapshot = JSON.stringify(raw);
    const once = coerceToolArgs(tool, raw);
    const twice = coerceToolArgs(tool, once);

    expect(JSON.stringify(raw)).toBe(snapshot);
    expect(twice).toEqual(once);
    expect(once.count).toBe(3);
    expect(once.tags).toEqual([9]);
    expect(once.extra).toBe('keep');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(once, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(once, '__proto__')?.value).toEqual({ polluted: true });
  });
});

describe('validateToolArgs and formatValidationError', () => {
  it('validates missing required keys, shallow types, and enums without echoing raw values', async () => {
    const { validateToolArgs } = await loadToolArgs();
    const tool = {
      name: 'dreamwalk.edit',
      input_schema: {
        type: 'object',
        required: ['path', 'count'],
        properties: {
          path: { type: 'string' },
          count: { type: 'integer' },
          mode: { type: 'string', enum: ['replace', 'write', 'append', 'hashline'] },
          tag: { type: ['string', 'null'] },
          meta: { type: 'object' },
          flex: { anyOf: [{ type: 'string' }, { type: 'number' }], enum: ['a', 'b'] },
          flexOne: { oneOf: [{ type: 'boolean' }, { type: 'string' }] },
        },
      },
    };

    expect(
      validateToolArgs(tool, { path: '/tmp/a.txt', count: 2, mode: 'replace', tag: null, flex: 'a', flexOne: true }),
    ).toEqual([]);
    expect(validateToolArgs(tool, { path: '/tmp/a.txt', count: 2, flex: 99, flexOne: 123 })).toEqual([
      expect.objectContaining({ key: 'flex' }),
      expect.objectContaining({ key: 'flexOne' }),
    ]);

    const missing = validateToolArgs(tool, { count: undefined });
    expect(missing.map(i => i.message)).toEqual([
      'Provide required parameter "path".',
      'Provide required parameter "count".',
    ]);

    expect(validateToolArgs(tool, { path: { secret: 'SECRET_OBJ' }, count: 1.5 })).toEqual([
      expect.objectContaining({ key: 'path', message: 'Pass "path" as string (received object).' }),
      expect.objectContaining({ key: 'count', message: 'Pass "count" as integer (received number).' }),
    ]);

    expect(validateToolArgs(tool, { path: null, count: 'abc', meta: [] })).toEqual([
      expect.objectContaining({ key: 'path', message: 'Pass "path" as string (received null).' }),
      expect.objectContaining({ key: 'count', message: 'Pass "count" as integer (received string).' }),
      expect.objectContaining({ key: 'meta', message: 'Pass "meta" as object (received array).' }),
    ]);

    // Multi-type union allows string & null, rejects number.
    expect(validateToolArgs(tool, { path: 'a', count: 1, tag: 'ok' })).toEqual([]);
    expect(validateToolArgs(tool, { path: 'a', count: 1, tag: null })).toEqual([]);
    expect(validateToolArgs(tool, { path: 'a', count: 1, tag: 77 })).toEqual([
      expect.objectContaining({ key: 'tag', message: 'Pass "tag" as string or null (received number).' }),
    ]);

    // Type failure skips enum check.
    const typeAndEnum = validateToolArgs(tool, { path: 'a', count: 1, mode: 999 });
    expect(typeAndEnum.map(i => i.message)).toEqual(['Pass "mode" as string (received number).']);

    // Enum mismatch uses exact JSON.stringify choices and never echoes bad value.
    const badEnum = validateToolArgs(tool, { path: 'a', count: 1, mode: 'SECRET_BAD_MODE_999' });
    expect(badEnum.map(i => i.message)).toEqual(['Set "mode" to one of: "replace", "write", "append", "hashline".']);
    expect(badEnum[0]!.message).not.toContain('SECRET_BAD_MODE_999');
  });

  it('truncates enum hints after 6 values and formats errors with compact signature', async () => {
    const { validateToolArgs, formatValidationError } = await loadToolArgs();
    const manyTool = {
      name: 't.many',
      input_schema: {
        type: 'object',
        required: ['pick'],
        properties: {
          pick: { type: 'string', enum: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'] },
          num: { type: 'number', enum: [0] },
        },
      },
    };

    const issues = validateToolArgs(manyTool, { pick: 'SECRET_VAL_999' + 'x'.repeat(200), num: -0 });
    expect(issues.map(i => i.message)).toEqual([
      'Set "pick" to one of: "a", "b", "c", "d", "e", "f", ….',
      'Set "num" to one of: 0.',
    ]);

    const formatted = formatValidationError(manyTool, issues);
    expect(formatted).toBe(
      `Invalid arguments for t.many: ${issues.map(i => i.message).join(' ')}\n\nExpected signature: ${formatToolSignature(manyTool)}`,
    );
    expect(formatted).not.toContain('SECRET_VAL_999');
    expect(formatted).not.toContain('"properties": {');
  });
});

describe('runtimeBridge and invokeToolCall coercion/validation integration', () => {
  async function withRuntimeBridge(
    run: (ctx: {
      runtimeBridge: {
        isInitialized: boolean;
        prepareToolArgs?: (toolName: string, args: Record<string, unknown>) => Record<string, unknown>;
        callTool: (
          name: string,
          args: Record<string, unknown>,
          callId?: string,
          options?: Record<string, unknown>,
        ) => Promise<unknown>;
        cleanup?: () => void;
      };
      sendSpy: MockInstance<(...args: any[]) => any>;
      startExecSpy: MockInstance<(...args: any[]) => any>;
    }) => Promise<void>,
  ): Promise<void> {
    const globals = globalThis as Record<string, unknown>;
    const prevWindow = globals.window;
    const prevLocation = globals.location;
    const prevDocument = globals.document;
    const prevChrome = globals.chrome;
    const prevMutationObserver = globals.MutationObserver;
    const fakeLocation = { href: 'https://chatgpt.com/c/test-tool-args', hostname: 'chatgpt.com' };
    globals.MutationObserver = class {
      observe() {}
      disconnect() {}
    };
    globals.chrome = {
      runtime: {
        id: 'test-ext',
        getManifest: () => ({ version: '0.7.3' }),
        onMessage: { addListener: () => {} },
        sendMessage: () => {},
      },
      storage: {
        local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
        onChanged: { addListener: () => {} },
      },
    };
    globals.location = fakeLocation;
    globals.window = {
      location: fakeLocation,
      setInterval,
      clearInterval,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    globals.document = {
      addEventListener: () => {},
      removeEventListener: () => {},
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    try {
      const { runtimeBridge } = await import('../../pages/content/src/core/runtime-bridge');
      const { useAppState } = await import('../../pages/content/src/stores/appState');
      const client = runtimeBridge as unknown as {
        isInitialized: boolean;
        prepareToolArgs?: (toolName: string, args: Record<string, unknown>) => Record<string, unknown>;
        callTool: (
          name: string,
          args: Record<string, unknown>,
          callId?: string,
          options?: Record<string, unknown>,
        ) => Promise<unknown>;
        cleanup?: () => void;
      };
      client.isInitialized = true;

      useAppState.getState().setConnected(Date.now());
      useAppState.setState({
        isLoadingEnablement: true,
        availableTools: [
          {
            name: 'sample.echo',
            providerId: 'sample',
            input_schema: {
              type: 'object',
              properties: {
                message: { type: 'string' },
                command: { type: 'string' },
                timeout_ms: { type: 'number' },
              },
            },
          },
          {
            name: 'dreamwalk.edit',
            providerId: 'dreamwalk',
            input_schema: {
              type: 'object',
              required: ['path'],
              properties: {
                path: { type: 'string' },
                mode: { type: 'string', enum: ['replace', 'write', 'append', 'hashline'] },
              },
            },
          },
        ],
      } as never);

      const sendSpy = vi
        .spyOn(runtimeBridge, 'sendMessage')
        .mockRejectedValue(new Error('unexpected sendMessage call'));
      const startExecSpy = vi.spyOn(useAppState.getState(), 'startToolExecution');
      try {
        await run({ runtimeBridge: client, sendSpy, startExecSpy });
      } finally {
        sendSpy.mockRestore();
        startExecSpy.mockRestore();
        client.cleanup?.();
      }
    } finally {
      if (prevChrome === undefined) delete globals.chrome;
      else globals.chrome = prevChrome;
      if (prevWindow === undefined) delete globals.window;
      else globals.window = prevWindow;
      if (prevLocation === undefined) delete globals.location;
      else globals.location = prevLocation;
      if (prevDocument === undefined) delete globals.document;
      else globals.document = prevDocument;
      if (prevMutationObserver === undefined) delete globals.MutationObserver;
      else globals.MutationObserver = prevMutationObserver;
    }
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('prepareToolArgs returns raw args for meta/unknown tools and coerced args for catalog tools', async () => {
    await withRuntimeBridge(async ({ runtimeBridge }) => {
      expect(typeof runtimeBridge.prepareToolArgs).toBe('function');

      const metaArgs = { query: 'echo', limit: '5' };
      expect(runtimeBridge.prepareToolArgs!('tool_lookup', metaArgs)).toEqual(metaArgs);

      const unknownArgs = { x: '1', y: null };
      expect(runtimeBridge.prepareToolArgs!('unknown.tool', unknownArgs)).toEqual(unknownArgs);

      expect(runtimeBridge.prepareToolArgs!('sample.echo', { message: 42, timeout_ms: '1500', command: null })).toEqual(
        { message: '42', timeout_ms: 1500 },
      );
    });
  });

  it('reports model validation consistently for manually started and automatic batches', async () => {
    await withRuntimeBridge(async ({ runtimeBridge }) => {
      const metrics = vi.spyOn(chrome.runtime, 'sendMessage');
      const batch = { calls: [{ name: 'dreamwalk.edit', arguments: {} }] };
      for (const options of [{ executionMode: 'manual' }, { automated: true }]) {
        await runtimeBridge.callTool('batch_call', batch, crypto.randomUUID(), options).catch(() => {});
      }
      expect(metrics.mock.calls.map(([msg]) => msg)).toEqual(
        ['valid', 'invalid_args', 'valid', 'invalid_args'].map(outcome => ({
          type: 'mcp:metrics',
          event: { kind: 'model_call', outcome },
        })),
      );
    });
  });

  it('reports model validation once before execution, excluding reruns and sidebar calls', async () => {
    await withRuntimeBridge(async ({ runtimeBridge, sendSpy }) => {
      const metrics = vi.spyOn(chrome.runtime, 'sendMessage');
      const auto = { automated: true };
      await expect(runtimeBridge.callTool('dreamwalk.edit', {}, '1', auto)).rejects.toMatchObject({
        code: 'validation_error',
      });
      await expect(runtimeBridge.callTool('missing.tool', {}, '2', auto)).rejects.toThrow();
      sendSpy.mockRejectedValue(new Error('missing venv'));
      for (const options of [auto, { executionMode: 'manual' }, { executionMode: 'rerun' }, {}]) {
        await expect(runtimeBridge.callTool('sample.echo', {}, '3', options)).rejects.toThrow();
      }
      expect(metrics.mock.calls.map(([msg]) => msg)).toEqual(
        ['invalid_args', 'unknown_tool', 'valid', 'valid'].map(outcome => ({
          type: 'mcp:metrics',
          event: { kind: 'model_call', outcome },
        })),
      );
    });
  });

  it('runtimeBridge.callTool coerces arguments before startToolExecution and sendMessage', async () => {
    await withRuntimeBridge(async ({ runtimeBridge, sendSpy, startExecSpy }) => {
      sendSpy.mockResolvedValueOnce({ content: [{ type: 'text', text: '42' }] });

      await runtimeBridge.callTool('sample.echo', { message: 42, timeout_ms: '1500', command: null });

      expect(startExecSpy).toHaveBeenCalledWith('sample.echo', { message: '42', timeout_ms: 1500 });
      expect(sendSpy).toHaveBeenCalledTimes(1);
      const sentPayload = sendSpy.mock.calls[0]?.[2] as { toolName: string; args: Record<string, unknown> };
      expect(sentPayload.toolName).toBe('sample.echo');
      expect(sentPayload.args).toEqual({ message: '42', timeout_ms: 1500 });
      expect('command' in sentPayload.args).toBe(false);
    });
  });

  it('runtimeBridge.callTool rejects invalid args locally with McpCallError(validation_error) without sendMessage', async () => {
    await withRuntimeBridge(async ({ runtimeBridge, sendSpy }) => {
      let caught: unknown;
      try {
        await runtimeBridge.callTool('dreamwalk.edit', {
          path: '/tmp/file.txt',
          mode: 'SECRET_BAD_MODE_999',
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(McpCallError);
      expect((caught as McpCallError).code).toBe('validation_error');
      expect((caught as McpCallError).message).toContain('Set "mode" to one of:');
      expect((caught as McpCallError).message).toContain('Expected signature: dreamwalk.edit(');
      expect((caught as McpCallError).message).not.toContain('SECRET_BAD_MODE_999');
      expect((caught as McpCallError).message).not.toContain('"properties": {');
      expect(sendSpy).not.toHaveBeenCalled();
    });
  });

  it('invokeToolCall (manual mode) prepares args before mintManualApprovalToken and passes identical coerced args to both', async () => {
    const globals = globalThis as Record<string, unknown>;
    const prevChrome = globals.chrome;
    const callOrder: string[] = [];
    const sendMessage = vi.fn(
      async (msg: { type: string; payload: { toolName: string; args: Record<string, unknown> } }) => {
        callOrder.push(`mint:${msg.type}`);
        return { ok: true, token: 'tok-123' };
      },
    );
    globals.chrome = { runtime: { sendMessage } };

    try {
      const coerced = { message: '42', timeout_ms: 1500 };
      const prepareToolArgs = vi.fn(() => {
        callOrder.push('prepare');
        return coerced;
      });
      const callTool = vi.fn(async () => {
        callOrder.push('callTool');
        return { content: [{ type: 'text', text: 'ok' }] };
      });
      const mcpClient: McpClientLike & { prepareToolArgs: typeof prepareToolArgs } = {
        resolveToolName: name => name,
        prepareToolArgs,
        callTool,
      };

      await invokeToolCall({
        mcpClient,
        functionName: 'sample.echo',
        parameters: { message: 42, timeout_ms: '1500', command: null },
        callId: 'call-1',
        isAutomated: false,
        mode: 'manual',
        confirmUnknown: false,
      });

      expect(callOrder).toEqual(['prepare', 'mint:mcp:mint-manual-approval', 'callTool']);
      expect(sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'mcp:mint-manual-approval',
          payload: expect.objectContaining({
            toolName: 'sample.echo',
            args: coerced,
          }),
        }),
      );
      expect(callTool).toHaveBeenCalledWith(
        'sample.echo',
        coerced,
        'call-1',
        expect.objectContaining({ manualApprovalToken: 'tok-123' }),
      );
    } finally {
      if (prevChrome === undefined) delete globals.chrome;
      else globals.chrome = prevChrome;
    }
  });

  it('batch_call subcalls through runtimeBridge.callTool coerce valid calls and reject invalid calls locally', async () => {
    await withRuntimeBridge(async ({ runtimeBridge, sendSpy }) => {
      sendSpy.mockResolvedValueOnce({ content: [{ type: 'text', text: '42' }] });

      let caught: unknown;
      try {
        await runtimeBridge.callTool('batch_call', {
          calls: [
            { name: 'sample.echo', arguments: { message: 42, timeout_ms: '1500', command: null } },
            { name: 'dreamwalk.edit', arguments: { path: '/tmp/a.txt', mode: 'SECRET_BAD_BATCH_999' } },
          ],
        });
      } catch (err) {
        caught = err;
      }

      expect(sendSpy).toHaveBeenCalledTimes(1);
      const sentPayload = sendSpy.mock.calls[0]?.[2] as { toolName: string; args: Record<string, unknown> };
      expect(sentPayload.toolName).toBe('sample.echo');
      expect(sentPayload.args).toEqual({ message: '42', timeout_ms: 1500 });
      expect('command' in sentPayload.args).toBe(false);

      expect(caught).toBeInstanceOf(Error);
      const text = (caught as Error).message;
      expect(text).toContain('Set "mode" to one of:');
      expect(text).toContain('Expected signature: dreamwalk.edit(');
      expect(text).not.toContain('SECRET_BAD_BATCH_999');
    });
  });
});
