import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import * as fc from 'fast-check';
import { Type, type Static } from 'typebox';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  StringEnum,
  defineTool,
  executeDefinedTool,
  projectToolSchema,
  projectToolSchemas,
  type DefinedTool,
  type DefinedToolConfig,
  type ExecutedToolResult,
  type ProjectedToolSchema,
  type StringEnumOptions,
  type ToolAnnotations,
  type ToolOutputContract,
  type ToolTextContent,
} from '../../packages/core-protocol/src/define-tool';
import {
  normalizeToolRecord,
  sanitizeTools,
  stripInvisibleUnicode,
  toolDefinitionHash,
} from '../../packages/core-protocol/src/schema-sanitizer';
import { coerceToolArgs, validateToolArgs } from '../../packages/core-protocol/src/tool-args';
import { formatToolSignature } from '../../packages/core-protocol/src/tool-signature';

const REPO_ROOT = resolve(__dirname, '../..');

function collectAllKeysAndSymbols(
  value: unknown,
  seen = new Set<object>(),
): { propNames: string[]; symbols: symbol[]; hasUndefined: boolean } {
  const propNames: string[] = [];
  const symbols: symbol[] = [];
  let hasUndefined = false;

  const visit = (node: unknown) => {
    if (node === undefined) {
      hasUndefined = true;
      return;
    }
    if (node === null || typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);

    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }

    const record = node as Record<string, unknown>;
    for (const key of Object.getOwnPropertyNames(record)) {
      propNames.push(key);
      visit(record[key]);
    }
    for (const sym of Object.getOwnPropertySymbols(record)) {
      symbols.push(sym);
      visit((record as Record<symbol, unknown>)[sym]);
    }
  };

  visit(value);
  return { propNames, symbols, hasUndefined };
}

function listMjsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listMjsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.mjs')) {
      out.push(full);
    }
  }
  return out;
}

describe('StringEnum', () => {
  it('emits a JSON Schema string enum with only defined options', () => {
    const basic = StringEnum(['read', 'write']);
    expect(basic).toEqual({
      type: 'string',
      enum: ['read', 'write'],
    });
    expect(Object.keys(basic).sort()).toEqual(['enum', 'type']);

    const opts: StringEnumOptions<'asc' | 'desc'> = {
      description: 'Sort order',
      default: 'asc',
      title: 'Order',
    };
    const withOpts = StringEnum(['asc', 'desc'], opts);
    expect(withOpts).toEqual({
      type: 'string',
      enum: ['asc', 'desc'],
      description: 'Sort order',
      default: 'asc',
      title: 'Order',
    });

    const withUndefinedOpts = StringEnum(['a', 'b'], {
      description: undefined,
      default: undefined,
      title: 'Pick one',
    });
    expect(Object.keys(withUndefinedOpts).sort()).toEqual(['enum', 'title', 'type']);
    expect('description' in withUndefinedOpts).toBe(false);
    expect('default' in withUndefinedOpts).toBe(false);

    type SortOrder = Static<typeof withOpts>;
    expectTypeOf<SortOrder>().toEqualTypeOf<'asc' | 'desc'>();
  });

  it('clones input values defensively so later mutation cannot corrupt the schema', () => {
    const values = ['fast', 'accurate'] as ['fast', 'accurate'];
    const schema = StringEnum(values);
    values[0] = 'corrupted' as 'fast';
    expect(schema.enum).toEqual(['fast', 'accurate']);
  });

  it('composes cleanly with Type.Optional and Type.Object', () => {
    const params = Type.Object({
      mode: StringEnum(['summary', 'full'], { default: 'summary' }),
      format: Type.Optional(StringEnum(['json', 'markdown'])),
    });

    type Params = Static<typeof params>;
    expectTypeOf<Params>().toEqualTypeOf<{
      mode: 'summary' | 'full';
      format?: 'json' | 'markdown';
    }>();

    expect(params.properties.mode).toEqual({
      type: 'string',
      enum: ['summary', 'full'],
      default: 'summary',
    });
    expect(params.properties.format.type).toBe('string');
    expect(params.properties.format.enum).toEqual(['json', 'markdown']);
    expect(params.required).toEqual(['mode']);
  });

  it('rejects empty, non-string, duplicate, and out-of-enum default values at authoring time', () => {
    expect(() => StringEnum([] as unknown as readonly [string, ...string[]])).toThrow();
    expect(() => StringEnum(['ok', 42] as unknown as readonly [string, ...string[]])).toThrow();
    expect(() => StringEnum(['dup', 'dup'])).toThrow();
    expect(() => StringEnum(['a', 'b'], { default: 'c' as 'a' })).toThrow();
  });
});

describe('defineTool', () => {
  it('infers parameter, output, and context types across nested objects, optionals, StringEnum, and discriminated unions', () => {
    interface ToolCtx {
      cwd: string;
      userId: string;
    }

    const editParams = Type.Union([
      Type.Object({
        mode: Type.Literal('hashline'),
        path: Type.String(),
        snapshot: Type.String(),
        patch: Type.String(),
        flags: Type.Optional(
          Type.Object({
            dryRun: Type.Optional(Type.Boolean()),
            severity: StringEnum(['strict', 'warn']),
          }),
        ),
      }),
      Type.Object({
        mode: StringEnum(['write', 'append']),
        path: Type.String(),
        content: Type.String(),
        tags: Type.Optional(Type.Array(Type.String())),
      }),
    ]);

    const editOutput = Type.Object({
      ok: Type.Boolean(),
      bytesWritten: Type.Integer(),
    });

    const outputContract: ToolOutputContract<typeof editParams, typeof editOutput> = {
      schema: editOutput,
      render(args, value) {
        expectTypeOf(args).toEqualTypeOf<Static<typeof editParams>>();
        expectTypeOf(value).toEqualTypeOf<{ ok: boolean; bytesWritten: number }>();
        const content: ToolTextContent[] = [{ type: 'text', text: `${args.mode}:${args.path}:${value.bytesWritten}` }];
        return content;
      },
    };

    const config: DefinedToolConfig<typeof editParams, typeof editOutput, ToolCtx> = {
      name: 'workspace.edit',
      description: 'Edit a file using hashline patching, write, or append.',
      providerId: 'workspace',
      parameters: editParams,
      output: outputContract,
      annotations: {
        title: 'Edit File',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      timeoutMs: 5_000,
      isConcurrencySafe: false,
      async execute(args, ctx) {
        expectTypeOf(args).toEqualTypeOf<Static<typeof editParams>>();
        expectTypeOf(ctx).toEqualTypeOf<ToolCtx>();
        if (args.mode === 'hashline') {
          expectTypeOf(args.patch).toBeString();
          expectTypeOf(args.snapshot).toBeString();
        } else {
          expectTypeOf(args.content).toBeString();
        }
        return { ok: true, bytesWritten: args.path.length + ctx.cwd.length };
      },
    };

    const tool = defineTool(config);
    expectTypeOf(tool).toEqualTypeOf<DefinedTool<typeof editParams, typeof editOutput, ToolCtx>>();
    expect(Object.isFrozen(tool)).toBe(true);
  });

  it('allows Dreamwalk local and reserved tool names', () => {
    for (const name of ['browser_read_tab', 'tool_lookup', 'read']) {
      const def = defineTool({
        name,
        description: `Local tool ${name}`,
        parameters: Type.Object({ query: Type.Optional(Type.String()) }),
        execute: () => 'ok',
      });
      expect(def.name).toBe(name);
      expect(Object.isFrozen(def)).toBe(true);
    }
  });

  it('throws on invalid names, descriptions, providerId, execute, timeoutMs, and annotations', () => {
    const validParams = Type.Object({ id: Type.String() });
    const noop = () => 'ok';

    // Invalid names
    for (const badName of ['', '   ', ' leading', 'trailing ', 'a\u200Bb', '\u202Etool', '\uFEFFname']) {
      expect(() =>
        defineTool({ name: badName, description: 'Valid', parameters: validParams, execute: noop }),
      ).toThrow();
    }

    // Invalid descriptions
    for (const badDesc of ['', '   ', 'bad\u200Bdesc', 'bidi\u202Eoverride', '\uFEFFbom']) {
      expect(() =>
        defineTool({ name: 'valid_tool', description: badDesc, parameters: validParams, execute: noop }),
      ).toThrow();
    }

    // Invalid providerId
    expect(() =>
      defineTool({
        name: 'foo.bar',
        providerId: '',
        description: 'Valid',
        parameters: validParams,
        execute: noop,
      }),
    ).toThrow();
    expect(() =>
      defineTool({
        name: 'bar.baz',
        providerId: 'foo',
        description: 'Valid',
        parameters: validParams,
        execute: noop,
      }),
    ).toThrow();
    expect(() =>
      defineTool({
        name: 'foo.',
        providerId: 'foo',
        description: 'Valid',
        parameters: validParams,
        execute: noop,
      }),
    ).toThrow();

    // Non-function execute
    expect(() =>
      defineTool({
        name: 'valid_tool',
        description: 'Valid',
        parameters: validParams,
        execute: 'not-a-fn' as unknown as () => string,
      }),
    ).toThrow();

    // Invalid timeoutMs
    for (const timeoutMs of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        defineTool({
          name: 'valid_tool',
          description: 'Valid',
          parameters: validParams,
          timeoutMs,
          execute: noop,
        }),
      ).toThrow();
    }

    // Invalid annotations
    expect(() =>
      defineTool({
        name: 'valid_tool',
        description: 'Valid',
        parameters: validParams,
        annotations: 'nope' as unknown as ToolAnnotations,
        execute: noop,
      }),
    ).toThrow();
    for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const) {
      expect(() =>
        defineTool({
          name: 'valid_tool',
          description: 'Valid',
          parameters: validParams,
          annotations: { [hint]: 'yes' } as unknown as ToolAnnotations,
          execute: noop,
        }),
      ).toThrow();
    }
    expect(() =>
      defineTool({
        name: 'valid_tool',
        description: 'Valid',
        parameters: validParams,
        annotations: { title: 123 } as unknown as ToolAnnotations,
        execute: noop,
      }),
    ).toThrow();
  });

  it('throws on non-object schemas, empty/mixed unions, invalid output contracts, and Unicode key collisions', () => {
    const validParams = Type.Object({ ok: Type.Boolean() });
    const noop = () => ({ ok: true });

    // Non-object parameters
    for (const badParams of [Type.String(), Type.Array(Type.String()), Type.Number()]) {
      expect(() =>
        defineTool({
          name: 'bad_params',
          description: 'Bad params',
          parameters: badParams,
          execute: noop,
        }),
      ).toThrow();
    }

    // Empty and mixed unions for parameters
    expect(() =>
      defineTool({
        name: 'empty_anyof',
        description: 'Empty union',
        parameters: Type.Unsafe<Record<string, unknown>>({ anyOf: [] }),
        execute: noop,
      }),
    ).toThrow();
    expect(() =>
      defineTool({
        name: 'empty_oneof',
        description: 'Empty oneOf',
        parameters: Type.Unsafe<Record<string, unknown>>({ oneOf: [] }),
        execute: noop,
      }),
    ).toThrow();
    expect(() =>
      defineTool({
        name: 'mixed_union',
        description: 'Mixed union',
        parameters: Type.Union([Type.Object({ a: Type.String() }), Type.String()]),
        execute: noop,
      }),
    ).toThrow();

    // Post-sanitization colliding keys
    expect(() =>
      defineTool({
        name: 'colliding_keys',
        description: 'Colliding keys',
        parameters: Type.Unsafe<Record<string, unknown>>({
          type: 'object',
          properties: {
            a: { type: 'string' },
            'a\u200B': { type: 'string' },
          },
        }),
        execute: noop,
      }),
    ).toThrow();

    // Invalid output contracts
    expect(() =>
      defineTool({
        name: 'bad_render',
        description: 'Bad render',
        parameters: validParams,
        output: {
          schema: Type.Object({ ok: Type.Boolean() }),
          render: null as unknown as () => ToolTextContent[],
        },
        execute: noop,
      }),
    ).toThrow();

    for (const badOutputSchema of [
      Type.String(),
      Type.Unsafe<Record<string, unknown>>({ anyOf: [] }),
      Type.Unsafe<Record<string, unknown>>({ oneOf: [] }),
      Type.Union([Type.Object({ a: Type.Number() }), Type.Number()]),
    ]) {
      expect(() =>
        defineTool({
          name: 'bad_output_schema',
          description: 'Bad output schema',
          parameters: validParams,
          output: {
            schema: badOutputSchema,
            render: () => [{ type: 'text', text: 'ok' }],
          },
          execute: noop,
        }),
      ).toThrow();
    }
  });
});

describe('projectToolSchema and projectToolSchemas', () => {
  it('projects only allowlisted fields and leaks zero private, symbol, prototype, or TypeBox internal metadata', () => {
    const secretSym = Symbol('secret');
    const proto = { protoLeak: 'should-not-appear' };

    const def = defineTool({
      name: 'notes.create',
      description: 'Create a note',
      providerId: 'notes',
      parameters: Type.Object({
        title: Type.String({ description: 'Title\u200B' }),
        visibility: Type.Optional(StringEnum(['private', 'team'])),
      }),
      output: {
        schema: Type.Object({ id: Type.String({ description: 'Note\uFEFF ID' }) }),
        render: (_args, value) => [{ type: 'text', text: value.id }],
      },
      annotations: { readOnlyHint: false, title: 'Create Note' },
      timeoutMs: 12_345,
      isConcurrencySafe: false,
      execute: async () => ({ id: 'n1' }),
    });

    // Attach extra properties, symbols, undefined fields, and a custom prototype to a copy.
    const polluted = Object.create(proto) as Record<string | symbol, unknown>;
    Object.assign(polluted, def, {
      extraCustom: 'leaked',
      maybeUndef: undefined,
      [secretSym]: 'secret-val',
    });

    const projected = projectToolSchema(polluted as unknown as typeof def);
    expectTypeOf(projected).toEqualTypeOf<ProjectedToolSchema>();

    expect(Object.keys(projected).sort()).toEqual([
      'annotations',
      'description',
      'inputSchema',
      'name',
      'outputSchema',
      'providerId',
    ]);

    for (const forbidden of [
      'execute',
      'output',
      'render',
      'timeoutMs',
      'isConcurrencySafe',
      'extraCustom',
      'protoLeak',
      'maybeUndef',
    ]) {
      expect(forbidden in projected).toBe(false);
    }

    expect(projected.inputSchema.properties).toEqual({
      title: { type: 'string', description: 'Title' },
      visibility: { type: 'string', enum: ['private', 'team'] },
    });
    expect(projected.outputSchema).toEqual({
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Note ID' },
      },
    });

    const inspection = collectAllKeysAndSymbols(projected);
    expect(inspection.symbols).toEqual([]);
    expect(inspection.hasUndefined).toBe(false);
    for (const internal of ['~kind', '~unsafe', '~optional']) {
      expect(inspection.propNames).not.toContain(internal);
    }
  });

  it('omits optional outputSchema, annotations, and providerId when not provided', () => {
    const def = defineTool({
      name: 'ping',
      description: 'Ping server',
      parameters: Type.Object({}),
      execute: () => 'pong',
    });

    const projected = projectToolSchema(def);
    expect(Object.keys(projected).sort()).toEqual(['description', 'inputSchema', 'name']);
    expect('outputSchema' in projected).toBe(false);
    expect('annotations' in projected).toBe(false);
    expect('providerId' in projected).toBe(false);
  });

  it('lifts type: "object" onto projected root anyOf/oneOf object unions for inputSchema and outputSchema', () => {
    const def = defineTool({
      name: 'fs.edit',
      description: 'Edit file',
      providerId: 'fs',
      parameters: Type.Union([
        Type.Object({ mode: Type.Literal('hashline'), snapshot: Type.String(), patch: Type.String() }),
        Type.Object({ mode: Type.Literal('write'), content: Type.String() }),
      ]),
      output: {
        schema: Type.Unsafe<Record<string, unknown>>({
          oneOf: [
            { type: 'object', properties: { applied: { type: 'boolean' } }, required: ['applied'] },
            { type: 'object', properties: { error: { type: 'string' } }, required: ['error'] },
          ],
        }),
        render: () => [{ type: 'text', text: 'done' }],
      },
      execute: () => ({ applied: true }),
    });

    const projected = projectToolSchema(def);
    expect(projected.inputSchema.type).toBe('object');
    expect(Array.isArray(projected.inputSchema.anyOf)).toBe(true);
    expect(projected.outputSchema?.type).toBe('object');
    expect(Array.isArray(projected.outputSchema?.oneOf)).toBe(true);
  });

  it('deep-clones projected output so mutations cannot affect the definition or later projections', () => {
    const def = defineTool({
      name: 'items.list',
      description: 'List items',
      parameters: Type.Object({
        filter: Type.Optional(Type.Object({ tag: Type.String() })),
      }),
      output: {
        schema: Type.Object({ items: Type.Array(Type.String()) }),
        render: (_a, v) => [{ type: 'text', text: String(v.items.length) }],
      },
      annotations: { readOnlyHint: true, title: 'List Items' },
      execute: () => ({ items: [] }),
    });

    const first = projectToolSchema(def);
    (first.inputSchema.properties as Record<string, unknown>).injected = { type: 'boolean' };
    if (first.outputSchema) first.outputSchema.title = 'MUTATED';
    if (first.annotations) (first.annotations as { title?: string }).title = 'MUTATED';

    const second = projectToolSchema(def);
    expect('injected' in (second.inputSchema.properties as Record<string, unknown>)).toBe(false);
    expect(second.outputSchema?.title).toBeUndefined();
    expect(second.annotations?.title).toBe('List Items');
  });

  it('throws when nested schema keys collide after stripping invisible Unicode', () => {
    const def = defineTool({
      name: 'nested_collision',
      description: 'Nested collision test',
      parameters: Type.Object({ ok: Type.Boolean() }),
      execute: () => 'ok',
    });

    const tampered = {
      ...def,
      parameters: {
        type: 'object',
        properties: {
          outer: {
            type: 'object',
            properties: {
              k: { type: 'string' },
              'k\u200B': { type: 'string' },
            },
          },
        },
      },
    };

    expect(() => projectToolSchema(tampered as unknown as typeof def)).toThrow();
  });

  it('projects arrays of tools and rejects duplicate names', () => {
    const a = defineTool({
      name: 'alpha',
      description: 'Alpha',
      parameters: Type.Object({}),
      execute: () => 'a',
    });
    const b = defineTool({
      name: 'beta',
      description: 'Beta',
      parameters: Type.Object({}),
      execute: () => 'b',
    });
    const aDup = defineTool({
      name: 'alpha',
      description: 'Alpha duplicate',
      parameters: Type.Object({}),
      execute: () => 'a2',
    });

    const list = projectToolSchemas([a, b]);
    expect(list.map(t => t.name)).toEqual(['alpha', 'beta']);
    expect(() => projectToolSchemas([a, aDup])).toThrow();
  });
});

describe('executeDefinedTool', () => {
  it('wraps output-contract tools into { content, structuredContent } and passes args and value to render', async () => {
    let seenArgs: unknown;
    let seenValue: unknown;

    const def = defineTool({
      name: 'math.add',
      description: 'Add two numbers',
      parameters: Type.Object({ a: Type.Number(), b: Type.Number() }),
      output: {
        schema: Type.Object({ sum: Type.Number() }),
        render(args, value) {
          seenArgs = args;
          seenValue = value;
          return [{ type: 'text', text: `${args.a} + ${args.b} = ${value.sum}` }];
        },
      },
      async execute(args, ctx: { offset: number }) {
        return { sum: args.a + args.b + ctx.offset };
      },
    });

    const result = await executeDefinedTool(def, { a: 2, b: 3 }, { offset: 10 });
    expectTypeOf(result).toMatchTypeOf<ExecutedToolResult<{ sum: number }> | { sum: number }>();
    expect(result).toEqual({
      content: [{ type: 'text', text: '2 + 3 = 15' }],
      structuredContent: { sum: 15 },
    });
    expect(seenArgs).toEqual({ a: 2, b: 3 });
    expect(seenValue).toEqual({ sum: 15 });
  });

  it('supports synchronous execute both with and without output contract', async () => {
    const rawSync = defineTool({
      name: 'sync_raw',
      description: 'Sync raw tool',
      parameters: Type.Object({ x: Type.Integer() }),
      execute: (args, ctx: { mul: number }) => ({ doubled: args.x * ctx.mul }),
    });
    expect(await executeDefinedTool(rawSync, { x: 4 }, { mul: 2 })).toEqual({ doubled: 8 });

    const contractSync = defineTool({
      name: 'sync_contract',
      description: 'Sync contract tool',
      parameters: Type.Object({ x: Type.Integer() }),
      output: {
        schema: Type.Object({ val: Type.Integer() }),
        render: (_args, value) => [{ type: 'text', text: String(value.val) }],
      },
      execute: (args, ctx: { mul: number }) => ({ val: args.x * ctx.mul }),
    });
    expect(await executeDefinedTool(contractSync, { x: 4 }, { mul: 3 })).toEqual({
      content: [{ type: 'text', text: '12' }],
      structuredContent: { val: 12 },
    });
  });

  it('rejects malformed render output', async () => {
    const badOutputs: unknown[] = [
      'not-an-array',
      [{ text: 'missing type' }],
      [{ type: 'text', text: 123 }],
      [{ type: 'image', text: 'unexpected type' }],
    ];

    for (const bad of badOutputs) {
      const def = defineTool({
        name: 'bad_render_runtime',
        description: 'Returns invalid content',
        parameters: Type.Object({}),
        output: {
          schema: Type.Object({ ok: Type.Boolean() }),
          render: () => bad as ToolTextContent[],
        },
        execute: () => ({ ok: true }),
      });

      await expect(executeDefinedTool(def, {}, undefined)).rejects.toThrow();
    }
  });
});

describe('core-protocol interop', () => {
  it('passes sanitizeTools with zero warnings for standard and root-union tools', () => {
    const standard = defineTool({
      name: 'dreamwalk.read',
      description: 'Read a document',
      providerId: 'dreamwalk',
      parameters: Type.Object({
        path: Type.String(),
        mode: Type.Optional(StringEnum(['plain', 'hashline'], { default: 'plain' })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
      }),
      output: {
        schema: Type.Object({ text: Type.String() }),
        render: (_a, v) => [{ type: 'text', text: v.text }],
      },
      annotations: { readOnlyHint: true },
      execute: () => ({ text: '' }),
    });

    const unionTool = defineTool({
      name: 'dreamwalk.edit',
      description: 'Edit a document',
      providerId: 'dreamwalk',
      parameters: Type.Union([
        Type.Object({ mode: Type.Literal('hashline'), patch: Type.String() }),
        Type.Object({ mode: Type.Literal('write'), content: Type.String() }),
      ]),
      output: {
        schema: Type.Union([
          Type.Object({ ok: Type.Literal(true), lines: Type.Integer() }),
          Type.Object({ ok: Type.Literal(false), reason: Type.String() }),
        ]),
        render: () => [{ type: 'text', text: 'done' }],
      },
      execute: () => ({ ok: true as const, lines: 1 }),
    });

    const projected = projectToolSchemas([standard, unionTool]);
    const sanitized = sanitizeTools(projected);
    expect(sanitized.warnings).toEqual([]);
    expect(sanitized.tools).toHaveLength(2);
    expect(sanitized.tools[0]?.providerId).toBe('dreamwalk');
    expect(sanitized.tools[0]?.annotations).toEqual({ readOnlyHint: true });
    expect(sanitized.tools[1]?.inputSchema.type).toBe('object');
    expect(sanitized.tools[1]?.outputSchema?.type).toBe('object');
  });

  it('normalizes both reserved and non-reserved projected tools', () => {
    const reserved = defineTool({
      name: 'browser_read_tab',
      description: 'Read tab',
      parameters: Type.Object({ tabId: Type.Integer() }),
      execute: () => 'ok',
    });
    const custom = defineTool({
      name: 'my_tool',
      description: 'Custom tool',
      parameters: Type.Object({ input: Type.String() }),
      execute: () => 'ok',
    });

    for (const def of [reserved, custom]) {
      const projected = projectToolSchema(def);
      const norm = normalizeToolRecord(projected);
      expect(norm).not.toBeNull();
      expect(norm?.name).toBe(def.name);
      expect(JSON.parse(norm!.schema)).toEqual(norm!.input_schema);
    }
  });

  it('produces deterministic toolDefinitionHash across round-trips and detects contract mutations', () => {
    const base = defineTool({
      name: 'search.docs',
      description: 'Search docs',
      parameters: Type.Object({ query: Type.String() }),
      output: {
        schema: Type.Object({ count: Type.Integer() }),
        render: (_a, v) => [{ type: 'text', text: String(v.count) }],
      },
      annotations: { readOnlyHint: true },
      execute: () => ({ count: 0 }),
    });

    const pBase = projectToolSchema(base);
    const pRoundTrip = JSON.parse(JSON.stringify(pBase)) as ProjectedToolSchema;
    expect(toolDefinitionHash(pBase)).toBe(toolDefinitionHash(pRoundTrip));
    expect(toolDefinitionHash(pBase)).toBe(toolDefinitionHash(projectToolSchema(base)));

    const diffDesc = projectToolSchema(defineTool({ ...base, description: 'Search documentation' }));
    const diffInput = projectToolSchema(
      defineTool({
        ...base,
        parameters: Type.Object({ query: Type.String(), topK: Type.Optional(Type.Integer()) }),
      }),
    );
    const diffOutput = projectToolSchema(
      defineTool({
        ...base,
        output: {
          schema: Type.Object({ total: Type.Integer() }),
          render: (_a, v) => [{ type: 'text', text: String(v.total) }],
        },
        execute: () => ({ total: 0 }),
      }),
    );
    const diffAnnotations = projectToolSchema(defineTool({ ...base, annotations: { readOnlyHint: false } }));

    const hBase = toolDefinitionHash(pBase);
    expect(toolDefinitionHash(diffDesc)).not.toBe(hBase);
    expect(toolDefinitionHash(diffInput)).not.toBe(hBase);
    expect(toolDefinitionHash(diffOutput)).not.toBe(hBase);
    expect(toolDefinitionHash(diffAnnotations)).not.toBe(hBase);
  });

  it('integrates cleanly with coerceToolArgs, validateToolArgs, and formatToolSignature', () => {
    const def = defineTool({
      name: 'report.generate',
      description: 'Generate a report',
      parameters: Type.Object({
        format: StringEnum(['pdf', 'csv'], { default: 'pdf', description: 'Output format' }),
        limit: Type.Integer({ minimum: 1, maximum: 100 }),
        includeEmpty: Type.Optional(Type.Boolean()),
      }),
      execute: () => 'ok',
    });

    const projected = projectToolSchema(def);
    const coerced = coerceToolArgs(projected, { format: 'csv', limit: '25', includeEmpty: 'true' });
    expect(coerced).toEqual({ format: 'csv', limit: 25, includeEmpty: true });
    expect(validateToolArgs(projected, coerced)).toEqual([]);

    const invalid = validateToolArgs(projected, { format: 'xml', limit: 10 });
    expect(invalid.map(i => i.key)).toEqual(['format']);

    const sig = formatToolSignature(projected);
    expect(sig).toContain('report.generate(');
    expect(sig).toContain('pdf|csv');
    expect(sig).toContain('[1..100]');
    expect(sig).toContain('="pdf"');
  });
});

describe('property-based invariants', () => {
  it('survives projectToolSchema -> JSON round-trip -> sanitizeTools with zero leaks and deterministic hash', () => {
    const identArb = fc
      .stringMatching(/^[a-z][a-z0-9_]{1,12}$/)
      .filter(
        s =>
          !s.startsWith('browser_') &&
          !['get_tool_schema', 'tool_lookup', 'get_tool_result_range', 'batch_call', 'describe_tool'].includes(s),
      );
    const descArb = fc.stringMatching(/^[A-Za-z0-9 .,_-]{1,32}$/).filter(s => s.trim().length > 0);
    const propKeyArb = fc
      .stringMatching(/^[a-z][a-z0-9_]{0,10}$/)
      .filter(k => !['__proto__', 'constructor', 'prototype'].includes(k));
    const enumChoiceArb = fc.stringMatching(/^[a-z]{1,8}$/);

    fc.assert(
      fc.property(
        identArb,
        descArb,
        fc.uniqueArray(propKeyArb, { minLength: 0, maxLength: 5 }),
        fc.uniqueArray(enumChoiceArb, { minLength: 1, maxLength: 4 }),
        fc.boolean(),
        (name, description, keys, enumValues, withOutput) => {
          const props: Record<string, ReturnType<typeof Type.String> | ReturnType<typeof StringEnum>> = {};
          keys.forEach((key, idx) => {
            props[key] = idx === 0 ? StringEnum(enumValues as [string, ...string[]]) : Type.String();
          });

          const def = defineTool({
            name,
            description,
            parameters: Type.Object(props),
            ...(withOutput
              ? {
                  output: {
                    schema: Type.Object({ ok: Type.Boolean() }),
                    render: () => [{ type: 'text' as const, text: 'ok' }],
                  },
                }
              : {}),
            timeoutMs: 1000,
            isConcurrencySafe: true,
            execute: () => ({ ok: true }),
          });

          const projected = projectToolSchema(def);
          const roundTripped = JSON.parse(JSON.stringify(projected)) as ProjectedToolSchema;
          const { tools, warnings } = sanitizeTools([roundTripped]);

          expect(warnings).toEqual([]);
          expect(tools).toHaveLength(1);
          expect(stripInvisibleUnicode(name)).toBe(name);

          for (const privateKey of ['execute', 'output', 'render', 'timeoutMs', 'isConcurrencySafe']) {
            expect(privateKey in projected).toBe(false);
            expect(privateKey in roundTripped).toBe(false);
          }

          expect(toolDefinitionHash(projected)).toBe(toolDefinitionHash(roundTripped));
        },
      ),
      { numRuns: 50 },
    );
  });
});

describe('CSP and Option-1 isolation guardrails', () => {
  it('runs bundled define-tool.ts with string code generation disabled at process startup', async () => {
    const entry = resolve(REPO_ROOT, 'packages/core-protocol/src/define-tool.ts');
    const result = await build({
      entryPoints: [entry],
      bundle: true,
      format: 'esm',
      platform: 'node',
      write: false,
    });
    const code = result.outputFiles[0]?.text;
    expect(typeof code).toBe('string');

    const tmpDir = mkdtempSync(join(tmpdir(), 'dw-define-tool-csp-'));
    try {
      const bundlePath = join(tmpDir, 'define-tool.mjs');
      writeFileSync(bundlePath, code!, 'utf8');
      const bundleUrl = pathToFileURL(bundlePath).href;

      const script = `
        import assert from 'node:assert/strict';
        import { StringEnum, defineTool, executeDefinedTool, projectToolSchema, projectToolSchemas } from ${JSON.stringify(bundleUrl)};
        assert.throws(() => Function('return 1'), EvalError);
        const tool = defineTool({
          name: 'csp.check',
          description: 'CSP runtime check',
          providerId: 'csp',
          parameters: {
            type: 'object',
            properties: {
              mode: StringEnum(['a', 'b'], { default: 'a' }),
            },
            required: ['mode'],
          },
          output: {
            schema: {
              type: 'object',
              properties: { ok: { type: 'boolean' } },
              required: ['ok'],
            },
            render: (_args, value) => [{ type: 'text', text: String(value.ok) }],
          },
          execute: (args) => ({ ok: args.mode === 'a' }),
        });
        const projected = projectToolSchema(tool);
        assert.equal(projected.name, 'csp.check');
        assert.equal(projectToolSchemas([tool]).length, 1);
        const res = await executeDefinedTool(tool, { mode: 'a' }, undefined);
        assert.deepEqual(res, {
          content: [{ type: 'text', text: 'true' }],
          structuredContent: { ok: true },
        });
      `;

      expect(() =>
        execFileSync(process.execPath, [
          '--disallow-code-generation-from-strings',
          '--input-type=module',
          '-e',
          script,
        ]),
      ).not.toThrow();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('keeps typebox out of chrome-extension/package.json and scripts/proxy/**/*.mjs', () => {
    const extPkg = JSON.parse(readFileSync(resolve(REPO_ROOT, 'chrome-extension/package.json'), 'utf8')) as Record<
      string,
      Record<string, string> | undefined
    >;
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      expect(extPkg[field]?.typebox).toBeUndefined();
    }

    const proxyFiles = listMjsFiles(resolve(REPO_ROOT, 'scripts/proxy'));
    expect(proxyFiles.length).toBeGreaterThan(0);
    for (const file of proxyFiles) {
      const src = readFileSync(file, 'utf8');
      expect(src).not.toMatch(/from\s+['"]typebox(?:\/[^'"]*)?['"]|import\(\s*['"]typebox(?:\/[^'"]*)?['"]\s*\)/);
    }
  });
});
