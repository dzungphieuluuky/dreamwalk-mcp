import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Validator } from '@cfworker/json-schema';
import * as fc from 'fast-check';
import { Type } from 'typebox';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { defineTool, executeDefinedTool, type ToolTextContent } from '../../packages/core-protocol/src/define-tool';
import {
  normalizeToolRecord,
  sanitizeTools,
  toolDefinitionHash,
} from '../../packages/core-protocol/src/schema-sanitizer';
import type * as ToolArgsModule from '../../packages/core-protocol/src/tool-args';
import type * as BrowserToolsSchemaModule from '../../packages/core-protocol/src/schemas/browser-tools';
import type * as BuiltinToolsSchemaModule from '../../packages/core-protocol/src/schemas/builtin-tools';
import type * as MetaToolsSchemaModule from '../../packages/core-protocol/src/schemas/meta-tools';
import { applyRugPullPinning } from '../../pages/content/src/stores/toolEnablement';
import { executeBuiltinTool } from '../../scripts/proxy/builtin-tools.mjs';
import { runSchemaSyncCheck } from '../../scripts/sync-tool-schemas.mjs';

const REPO_ROOT = resolve(__dirname, '../..');

const BUILTIN_SCHEMA_JSON_PATH = join(REPO_ROOT, 'scripts/proxy/builtin-schemas.json');
const BROWSER_SCHEMA_JSON_PATH = join(REPO_ROOT, 'packages/core-protocol/src/schemas/generated/browser-schemas.json');
const META_SCHEMA_JSON_PATH = join(REPO_ROOT, 'packages/core-protocol/src/schemas/generated/meta-schemas.json');

const V1_BUILTIN_HASHES = {
  'dreamwalk.read': 'df3e535507b7fe76',
  'dreamwalk.edit': '5a9d60996e1c9a3a',
  'dreamwalk.sh': '395629d00c413ea6',
  'dreamwalk.search': 'bd611ac48779403d',
} as const;

const V2_BUILTIN_HASHES = {
  'dreamwalk.read': ['f2587c64479e9678'],
  'dreamwalk.edit': ['392d49bc5ee5f782', 'ee53dd72425e4405'],
  'dreamwalk.sh': ['67ca99b495227122'],
  'dreamwalk.search': ['49f05be2a82c0256'],
} as const;

const V3_BUILTIN_HASHES = {
  'dreamwalk.read': '1544e02f4fd6fbe6',
  'dreamwalk.edit': '3215414971526188',
  'dreamwalk.sh': '9a866183855e2536',
  'dreamwalk.search': '07d4e970dcb66f2c',
} as const;

const SNAPSHOT_TAG_RE = /^[A-F0-9]{12}$/;

interface RawToolSchema {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
    title?: string;
  };
  providerId?: string;
}

interface BrowserSchemaBundle {
  read: RawToolSchema[];
  act: RawToolSchema[];
}

interface ValidationIssue {
  key: string;
  message: string;
}

type ValidateToolOutputFn = (tool: unknown, output: unknown) => ValidationIssue[];

interface ToolResultLike {
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
  structuredContent?: unknown;
}

// Dynamic imports keep Vitest collection alive during RED so every contract reports its own failure.
const loadBuiltinSchemaMod = async (): Promise<typeof BuiltinToolsSchemaModule & Record<string, unknown>> => {
  const modPath = '../../packages/core-protocol/src/schemas/builtin-tools';
  return (await import(/* @vite-ignore */ modPath)) as typeof BuiltinToolsSchemaModule & Record<string, unknown>;
};

const loadBrowserSchemaMod = async (): Promise<typeof BrowserToolsSchemaModule & Record<string, unknown>> => {
  const modPath = '../../packages/core-protocol/src/schemas/browser-tools';
  return (await import(/* @vite-ignore */ modPath)) as typeof BrowserToolsSchemaModule & Record<string, unknown>;
};

const loadMetaSchemaMod = async (): Promise<typeof MetaToolsSchemaModule & Record<string, unknown>> => {
  const modPath = '../../packages/core-protocol/src/schemas/meta-tools';
  return (await import(/* @vite-ignore */ modPath)) as typeof MetaToolsSchemaModule & Record<string, unknown>;
};

const loadToolArgsMod = async (): Promise<typeof ToolArgsModule & { validateToolOutput?: ValidateToolOutputFn }> => {
  const modPath = '../../packages/core-protocol/src/tool-args';
  return (await import(/* @vite-ignore */ modPath)) as typeof ToolArgsModule & {
    validateToolOutput?: ValidateToolOutputFn;
  };
};

const loadProxyGateMod = async (): Promise<{ validateToolOutput?: ValidateToolOutputFn }> => {
  const modPath = '../../scripts/proxy/tool-args-gate.mjs';
  return (await import(/* @vite-ignore */ modPath)) as { validateToolOutput?: ValidateToolOutputFn };
};

function readJsonArtifact<T>(filePath: string): T {
  expect(existsSync(filePath), `Missing generated schema artifact: ${filePath}`).toBe(true);
  return JSON.parse(readFileSync(filePath, 'utf8')) as T;
}

function getToolByName(tools: readonly RawToolSchema[], name: string): RawToolSchema {
  const found = tools.find(t => t.name === name);
  expect(found, `Tool "${name}" missing from schema bundle`).toBeDefined();
  return found!;
}

function requireOutputSchema(tool: RawToolSchema): Record<string, unknown> {
  expect(tool.outputSchema, `${tool.name} must expose outputSchema`).toBeDefined();
  return tool.outputSchema!;
}

function collectDescriptionStrings(value: unknown, path = '$', found: string[] = []): string[] {
  if (value === null || typeof value !== 'object') return found;
  if (Array.isArray(value)) {
    value.forEach((item, idx) => collectDescriptionStrings(item, `${path}[${idx}]`, found));
    return found;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === 'description' && typeof v === 'string') {
      found.push(`${path}.description`);
    } else {
      collectDescriptionStrings(v, `${path}.${k}`, found);
    }
  }
  return found;
}

function assertRendererParity(
  renderer: unknown,
  args: Record<string, unknown>,
  result: ToolResultLike,
  label: string,
): void {
  expect(typeof renderer, `${label}: renderer must be a function`).toBe('function');
  const rendered = (renderer as (a: Record<string, unknown>, v: unknown) => ToolTextContent[])(
    args,
    result.structuredContent,
  );
  expect(Array.isArray(rendered), `${label}: renderer must return content array`).toBe(true);
  expect(rendered.length, `${label}: renderer must return at least one text block`).toBeGreaterThan(0);
  expect(rendered[0].type, `${label}: renderer block type`).toBe('text');
  expect(rendered[0].text, `${label}: renderer parity mismatch`).toBe(result.content[0].text);
}

function assertValidStructuredOutput(
  tool: RawToolSchema,
  validateToolOutput: ValidateToolOutputFn | undefined,
  validator: Validator,
  result: ToolResultLike,
  label: string,
): void {
  expect(result.isError, `${label}: expected success result`).not.toBe(true);
  expect(result.structuredContent, `${label}: missing structuredContent`).toBeDefined();
  const schemaCheck = validator.validate(result.structuredContent as never);
  expect(
    schemaCheck.valid,
    `${label}: Draft 2020-12 outputSchema validation failed: ${JSON.stringify(schemaCheck.errors)}`,
  ).toBe(true);
  expect(typeof validateToolOutput, 'validateToolOutput must be exported').toBe('function');
  expect(validateToolOutput!(tool, result.structuredContent), `${label}: validateToolOutput reported issues`).toEqual(
    [],
  );
}

function setupBrowserToolsChrome(options: {
  browserControlEnabled?: boolean;
  denylist?: string[];
  tabsGetImpl?: (tabId: number) => Promise<Partial<chrome.tabs.Tab>>;
  tabsQueryImpl?: (queryInfo: chrome.tabs.QueryInfo) => Promise<Array<Partial<chrome.tabs.Tab>>>;
  tabsCreateImpl?: (props: chrome.tabs.CreateProperties) => Promise<Partial<chrome.tabs.Tab>>;
  tabsUpdateImpl?: (tabId: number, props: chrome.tabs.UpdateProperties) => Promise<Partial<chrome.tabs.Tab>>;
  tabsReloadImpl?: (tabId: number) => Promise<void>;
  tabsRemoveImpl?: (tabId: number) => Promise<void>;
  windowsUpdateImpl?: (windowId: number, props: chrome.windows.UpdateInfo) => Promise<Partial<chrome.windows.Window>>;
  executeScriptImpl?: (details: unknown) => Promise<Array<{ result: unknown }>>;
}) {
  const executeScript = vi.fn(options.executeScriptImpl ?? (async () => [{ result: null }]));
  const tabsGet = vi.fn(
    options.tabsGetImpl ?? (async (tabId: number) => ({ id: tabId, url: 'https://example.com/', status: 'complete' })),
  );
  const tabsQuery = vi.fn(options.tabsQueryImpl ?? (async () => []));
  const tabsCreate = vi.fn(
    options.tabsCreateImpl ?? (async (props: chrome.tabs.CreateProperties) => ({ id: 99, url: props.url })),
  );
  const tabsUpdate = vi.fn(
    options.tabsUpdateImpl ??
      (async (tabId: number, props: chrome.tabs.UpdateProperties) => ({
        id: tabId,
        url: props.url ?? 'https://example.com/',
        active: props.active ?? true,
        windowId: 1,
      })),
  );
  const tabsReload = vi.fn(options.tabsReloadImpl ?? (async () => {}));
  const tabsRemove = vi.fn(options.tabsRemoveImpl ?? (async () => {}));
  const windowsUpdate = vi.fn(options.windowsUpdateImpl ?? (async (windowId: number) => ({ id: windowId })));

  vi.stubGlobal('chrome', {
    permissions: {
      contains: vi.fn(async () => true),
    },
    storage: {
      local: {
        get: vi.fn(async () => ({
          'browser-bridge-settings': {
            defaultAiPlatform: 'gemini',
            openBehavior: 'focus-existing',
            captureMode: 'article',
            captureTemplate: '{content}',
            autoSubmitCapture: false,
            browserToolsEnabled: true,
            browserControlEnabled: options.browserControlEnabled ?? true,
            domainDenylist: options.denylist ?? [],
          },
        })),
        set: vi.fn(async () => {}),
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
      onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    tabs: {
      get: tabsGet,
      query: tabsQuery,
      create: tabsCreate,
      update: tabsUpdate,
      reload: tabsReload,
      remove: tabsRemove,
    },
    windows: {
      update: windowsUpdate,
    },
    scripting: {
      executeScript,
    },
  });

  return { executeScript, tabsGet, tabsQuery, tabsCreate, tabsUpdate, tabsReload, tabsRemove, windowsUpdate };
}

describe('1. TypeBox output schemas, static types, pure renderers, and projection', () => {
  it('builtin-tools exports output schemas, types, renderers, and projects outputSchema cleanly', async () => {
    const mod = await loadBuiltinSchemaMod();

    for (const exportName of [
      'ReadOutputSchema',
      'EditOutputSchema',
      'EditHashlineOutputBranch',
      'EditWriteAppendOutputBranch',
      'EditOutputDiscriminatedSchema',
      'ShOutputSchema',
      'SearchOutputSchema',
    ]) {
      expect(mod[exportName], `builtin-tools missing export ${exportName}`).toBeDefined();
    }

    for (const rendererName of ['renderReadOutput', 'renderEditOutput', 'renderShOutput', 'renderSearchOutput']) {
      expect(typeof mod[rendererName], `builtin-tools missing renderer ${rendererName}`).toBe('function');
    }

    expect(mod.BUILTIN_TOOL_SCHEMAS).toHaveLength(5);
    for (const tool of mod.BUILTIN_TOOL_SCHEMAS as RawToolSchema[]) {
      const outputSchema = requireOutputSchema(tool);
      expect(outputSchema.type).toBe('object');
      const normalized = normalizeToolRecord(tool);
      expect(normalized, `normalizeToolRecord failed for ${tool.name}`).not.toBeNull();
      expect(normalized?.outputSchema).toEqual(outputSchema);
    }

    const { tools, warnings } = sanitizeTools(mod.BUILTIN_TOOL_SCHEMAS);
    expect(warnings).toEqual([]);
    expect(tools).toHaveLength(5);
    for (const tool of tools) {
      expect(tool.outputSchema).toBeDefined();
    }

    // Compile-time static type checks (erased at runtime).
    expectTypeOf<BuiltinToolsSchemaModule.ReadOutput>().toBeObject();
    expectTypeOf<BuiltinToolsSchemaModule.EditOutput>().toBeObject();
    expectTypeOf<BuiltinToolsSchemaModule.ShOutput>().toBeObject();
    expectTypeOf<BuiltinToolsSchemaModule.SearchOutput>().toBeObject();
  });

  it('browser-tools exports all 10 output schemas, types, renderers, with zero descriptions inside outputSchema', async () => {
    const mod = await loadBrowserSchemaMod();

    const expectedExports = [
      'BrowserListTabsOutputSchema',
      'BrowserReadTabOutputSchema',
      'BrowserSnapshotTabOutputSchema',
      'BrowserGetSelectionOutputSchema',
      'BrowserWaitOutputSchema',
      'BrowserOpenTabOutputSchema',
      'BrowserNavigateOutputSchema',
      'BrowserFocusTabOutputSchema',
      'BrowserCloseTabOutputSchema',
      'BrowserInteractTabOutputSchema',
    ] as const;
    const expectedRenderers = [
      'renderBrowserListTabsOutput',
      'renderBrowserReadTabOutput',
      'renderBrowserSnapshotTabOutput',
      'renderBrowserGetSelectionOutput',
      'renderBrowserWaitOutput',
      'renderBrowserOpenTabOutput',
      'renderBrowserNavigateOutput',
      'renderBrowserFocusTabOutput',
      'renderBrowserCloseTabOutput',
      'renderBrowserInteractTabOutput',
    ] as const;

    for (const name of expectedExports) {
      expect(mod[name], `browser-tools missing export ${name}`).toBeDefined();
    }
    for (const name of expectedRenderers) {
      expect(typeof mod[name], `browser-tools missing renderer ${name}`).toBe('function');
    }

    expect(mod.BROWSER_TOOL_SCHEMAS).toHaveLength(10);
    for (const tool of mod.BROWSER_TOOL_SCHEMAS as RawToolSchema[]) {
      const outputSchema = requireOutputSchema(tool);
      expect(outputSchema.type).toBe('object');
      expect(
        collectDescriptionStrings(outputSchema),
        `${tool.name}.outputSchema must not include description strings`,
      ).toEqual([]);
      const normalized = normalizeToolRecord(tool);
      expect(normalized, `normalizeToolRecord failed for ${tool.name}`).not.toBeNull();
      expect(normalized?.outputSchema).toEqual(outputSchema);
    }

    // Compile-time static type checks (erased at runtime).
    expectTypeOf<BrowserToolsSchemaModule.BrowserListTabsOutput>().toBeObject();
    expectTypeOf<BrowserToolsSchemaModule.BrowserReadTabOutput>().toBeObject();
    expectTypeOf<BrowserToolsSchemaModule.BrowserSnapshotTabOutput>().toBeObject();
    expectTypeOf<BrowserToolsSchemaModule.BrowserGetSelectionOutput>().toBeObject();
    expectTypeOf<BrowserToolsSchemaModule.BrowserWaitOutput>().toBeObject();
    expectTypeOf<BrowserToolsSchemaModule.BrowserOpenTabOutput>().toBeObject();
    expectTypeOf<BrowserToolsSchemaModule.BrowserNavigateOutput>().toBeObject();
    expectTypeOf<BrowserToolsSchemaModule.BrowserFocusTabOutput>().toBeObject();
    expectTypeOf<BrowserToolsSchemaModule.BrowserCloseTabOutput>().toBeObject();
    expectTypeOf<BrowserToolsSchemaModule.BrowserInteractTabOutput>().toBeObject();
  });

  it('meta-tools exports BatchCallOutputSchema, BatchCallOutput, renderBatchCallOutput, and batch_call outputSchema', async () => {
    const mod = await loadMetaSchemaMod();

    expect(mod.BatchCallOutputSchema, 'meta-tools missing BatchCallOutputSchema').toBeDefined();
    expect(typeof mod.renderBatchCallOutput, 'meta-tools missing renderBatchCallOutput').toBe('function');

    const batchCall = (mod.META_TOOL_SCHEMAS as RawToolSchema[]).find(t => t.name === 'batch_call');
    expect(batchCall).toBeDefined();
    const outputSchema = requireOutputSchema(batchCall!);
    expect(outputSchema.type).toBe('object');

    const normalized = normalizeToolRecord(batchCall!);
    expect(normalized?.outputSchema).toEqual(outputSchema);

    expectTypeOf<MetaToolsSchemaModule.BatchCallOutput>().toBeObject();
  });

  it('executeDefinedTool integrates with output contracts returning { content, structuredContent }', async () => {
    const def = defineTool({
      name: 'demo.ping',
      description: 'Return ping status.',
      parameters: Type.Object({ host: Type.String() }, { additionalProperties: false }),
      output: {
        schema: Type.Object({ host: Type.String(), ok: Type.Boolean() }, { additionalProperties: false }),
        render: (args, value) => [{ type: 'text', text: `${args.host}: ${value.ok ? 'up' : 'down'}` }],
      },
      execute: args => ({ host: args.host, ok: true }),
    });

    const out = await executeDefinedTool(def, { host: 'localhost' }, undefined);
    expect(out).toEqual({
      content: [{ type: 'text', text: 'localhost: up' }],
      structuredContent: { host: 'localhost', ok: true },
    });
  });
});

describe('2. Live proxy built-in outputs -> Draft 2020-12 + validateToolOutput + renderer parity', () => {
  const tempDirs: string[] = [];

  const makeTempDir = (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('read outputs validate and match renderReadOutput byte-for-byte across all modes and truncation cases', async () => {
    const [builtinMod, toolArgsMod] = await Promise.all([loadBuiltinSchemaMod(), loadToolArgsMod()]);
    const jsonSchemas = readJsonArtifact<RawToolSchema[]>(BUILTIN_SCHEMA_JSON_PATH);
    const readTool = getToolByName(jsonSchemas, 'read');
    const validator = new Validator(requireOutputSchema(readTool) as never, '2020-12');
    const dir = makeTempDir('dw-out-read-');

    const normalFile = join(dir, 'normal.txt');
    writeFileSync(normalFile, 'alpha\nbeta\ngamma\ndelta\n', 'utf8');

    const emptyFile = join(dir, 'empty.txt');
    writeFileSync(emptyFile, '', 'utf8');

    const longFile = join(dir, 'long.txt');
    writeFileSync(
      longFile,
      Array.from({ length: 280 }, (_, i) => `line-${i + 1}-padding-data`).join('\n') + '\n',
      'utf8',
    );

    const cases: Array<{
      label: string;
      args: Record<string, unknown>;
      check?: (sc: Record<string, unknown>) => void;
    }> = [
      { label: 'normal read', args: { path: normalFile, start: 1, end: 3 } },
      {
        label: 'hashline read',
        args: { path: normalFile, hashline: true },
        check: sc => {
          expect(typeof sc.snapshot).toBe('string');
          expect(sc.snapshot as string).toMatch(SNAPSHOT_TAG_RE);
        },
      },
      { label: 'empty file', args: { path: emptyFile } },
      { label: 'start > totalLines', args: { path: normalFile, start: 99 } },
      { label: 'byte truncation', args: { path: longFile, start: 1, max_bytes: 120 } },
      { label: 'line cap (>250 lines)', args: { path: longFile, start: 1 } },
    ];

    for (const c of cases) {
      const res = (await executeBuiltinTool('read', c.args)) as ToolResultLike;
      assertValidStructuredOutput(readTool, toolArgsMod.validateToolOutput, validator, res, c.label);
      assertRendererParity(builtinMod.renderReadOutput, c.args, res, c.label);
      c.check?.(res.structuredContent as Record<string, unknown>);
    }
  });

  it('edit outputs validate and match renderEditOutput for write, append, and hashline; errors preserve EDIT_* codes', async () => {
    const [builtinMod, toolArgsMod] = await Promise.all([loadBuiltinSchemaMod(), loadToolArgsMod()]);
    const jsonSchemas = readJsonArtifact<RawToolSchema[]>(BUILTIN_SCHEMA_JSON_PATH);
    const editTool = getToolByName(jsonSchemas, 'edit');
    const validator = new Validator(requireOutputSchema(editTool) as never, '2020-12');
    const dir = makeTempDir('dw-out-edit-');
    const file = join(dir, 'sample.txt');

    // write
    const writeArgs = { path: file, mode: 'write', content: 'one\ntwo\nthree\nfour\n' };
    const writeRes = (await executeBuiltinTool('edit', writeArgs)) as ToolResultLike;
    assertValidStructuredOutput(editTool, toolArgsMod.validateToolOutput, validator, writeRes, 'edit write');
    assertRendererParity(builtinMod.renderEditOutput, writeArgs, writeRes, 'edit write');

    // append
    const appendArgs = { path: file, mode: 'append', content: 'five\n' };
    const appendRes = (await executeBuiltinTool('edit', appendArgs)) as ToolResultLike;
    assertValidStructuredOutput(editTool, toolArgsMod.validateToolOutput, validator, appendRes, 'edit append');
    assertRendererParity(builtinMod.renderEditOutput, appendArgs, appendRes, 'edit append');

    // read with hashline to get initial snapshot tag
    const readRes1 = (await executeBuiltinTool('read', { path: file, hashline: true })) as ToolResultLike;
    const tag1 =
      (readRes1.structuredContent as { snapshot?: string } | undefined)?.snapshot ??
      /#([A-F0-9]{12})\b/.exec(readRes1.content[0].text)?.[1];
    expect(tag1, 'expected snapshot tag from hashline read').toMatch(SNAPSHOT_TAG_RE);

    // hashline single hunk (same line count)
    const singleArgs = { path: file, mode: 'hashline', snapshot: tag1!, patch: 'PUT 2.=2:\n+TWO' };
    const singleRes = (await executeBuiltinTool('edit', singleArgs)) as ToolResultLike;
    assertValidStructuredOutput(editTool, toolArgsMod.validateToolOutput, validator, singleRes, 'edit hashline single');
    assertRendererParity(builtinMod.renderEditOutput, singleArgs, singleRes, 'edit hashline single');

    // hashline shifted hunk (expands 1 line -> 3 lines)
    const tag2 =
      (singleRes.structuredContent as { snapshot?: string } | undefined)?.snapshot ??
      /#([A-F0-9]{12})\b/.exec(singleRes.content[0].text)?.[1];
    expect(tag2, 'expected chained snapshot tag from hashline edit').toMatch(SNAPSHOT_TAG_RE);

    const shiftedArgs = {
      path: file,
      mode: 'hashline',
      snapshot: tag2!,
      patch: 'PUT 3.=3:\n+three-a\n+three-b\n+three-c',
    };
    const shiftedRes = (await executeBuiltinTool('edit', shiftedArgs)) as ToolResultLike;
    assertValidStructuredOutput(
      editTool,
      toolArgsMod.validateToolOutput,
      validator,
      shiftedRes,
      'edit hashline shifted',
    );
    assertRendererParity(builtinMod.renderEditOutput, shiftedArgs, shiftedRes, 'edit hashline shifted');

    // EDIT_UNKNOWN_SNAPSHOT error preserves isError + structuredContent.code
    const unknownRes = (await executeBuiltinTool('edit', {
      path: file,
      mode: 'hashline',
      snapshot: 'FFFFFFFFFFFF',
      patch: 'CUT 1.=1',
    })) as ToolResultLike;
    expect(unknownRes.isError).toBe(true);
    expect((unknownRes.structuredContent as { code?: string } | undefined)?.code).toBe('EDIT_UNKNOWN_SNAPSHOT');

    // EDIT_STALE_SNAPSHOT error after out-of-band file change
    writeFileSync(file, 'modified-externally\n', 'utf8');
    const staleRes = (await executeBuiltinTool('edit', {
      path: file,
      mode: 'hashline',
      snapshot: tag2!,
      patch: 'CUT 1.=1',
    })) as ToolResultLike;
    expect(staleRes.isError).toBe(true);
    expect((staleRes.structuredContent as { code?: string } | undefined)?.code).toBe('EDIT_STALE_SNAPSHOT');
  });

  it('sh outputs validate and match renderShOutput across exit 0, non-zero exit, and timeout', async () => {
    const [builtinMod, toolArgsMod] = await Promise.all([loadBuiltinSchemaMod(), loadToolArgsMod()]);
    const jsonSchemas = readJsonArtifact<RawToolSchema[]>(BUILTIN_SCHEMA_JSON_PATH);
    const shTool = getToolByName(jsonSchemas, 'sh');
    const validator = new Validator(requireOutputSchema(shTool) as never, '2020-12');

    const okArgs = { command: 'printf "out-line\\n"; printf "err-line\\n" >&2' };
    const okRes = (await executeBuiltinTool('sh', okArgs)) as ToolResultLike;
    assertValidStructuredOutput(shTool, toolArgsMod.validateToolOutput, validator, okRes, 'sh exit 0');
    assertRendererParity(builtinMod.renderShOutput, okArgs, okRes, 'sh exit 0');
    const okDur = (okRes.structuredContent as { durationMs?: number }).durationMs;
    expect(okRes.content[0].text).toContain(`${okDur}ms`);

    const failArgs = { command: 'printf "boom\\n" >&2; exit 7' };
    const failRes = (await executeBuiltinTool('sh', failArgs)) as ToolResultLike;
    expect(failRes.isError).toBe(true);
    expect(failRes.structuredContent).toBeDefined();
    expect(validator.validate(failRes.structuredContent as never).valid).toBe(true);
    expect(toolArgsMod.validateToolOutput!(shTool, failRes.structuredContent)).toEqual([]);
    assertRendererParity(builtinMod.renderShOutput, failArgs, failRes, 'sh non-zero');
    const failDur = (failRes.structuredContent as { durationMs?: number }).durationMs;
    expect(failRes.content[0].text).toContain(`${failDur}ms`);

    const stallArgs = { command: 'sleep 2', stall_timeout_ms: 150 };
    const stallRes = (await executeBuiltinTool('sh', stallArgs)) as ToolResultLike;
    expect(validator.validate(stallRes.structuredContent as never).valid).toBe(true);
    assertRendererParity(builtinMod.renderShOutput, stallArgs, stallRes, 'sh stall');

    const timeoutArgs = { command: 'sleep 2', timeout_ms: 150 };
    const timeoutRes = (await executeBuiltinTool('sh', timeoutArgs)) as ToolResultLike;
    expect(timeoutRes.isError).toBe(true);
    expect(timeoutRes.structuredContent).toBeDefined();
    expect(validator.validate(timeoutRes.structuredContent as never).valid).toBe(true);
    expect(toolArgsMod.validateToolOutput!(shTool, timeoutRes.structuredContent)).toEqual([]);
    assertRendererParity(builtinMod.renderShOutput, timeoutArgs, timeoutRes, 'sh timeout');
    const timeoutDur = (timeoutRes.structuredContent as { durationMs?: number }).durationMs;
    expect(timeoutRes.content[0].text).toContain(`${timeoutDur}ms`);
  });

  it('search outputs validate and match renderSearchOutput for 0 matches, glob hits, and max_results truncation', async () => {
    const [builtinMod, toolArgsMod] = await Promise.all([loadBuiltinSchemaMod(), loadToolArgsMod()]);
    const jsonSchemas = readJsonArtifact<RawToolSchema[]>(BUILTIN_SCHEMA_JSON_PATH);
    const searchTool = getToolByName(jsonSchemas, 'search');
    const validator = new Validator(requireOutputSchema(searchTool) as never, '2020-12');
    const dir = makeTempDir('dw-out-search-');

    writeFileSync(join(dir, 'one.ts'), 'const needle = 1;\nconst needle = 2;\nconst needle = 3;\n', 'utf8');
    writeFileSync(join(dir, 'two.ts'), 'export const needle = 4;\n', 'utf8');
    writeFileSync(join(dir, 'skip.md'), 'needle in markdown should be filtered\n', 'utf8');

    const cases = [
      { label: '0 matches', args: { query: 'DEFINITELY_NOT_HERE_XYZ', path: dir } },
      { label: 'glob matches', args: { query: 'needle', path: dir, glob: '*.ts' } },
      { label: 'max_results truncation', args: { query: 'needle', path: dir, glob: '*.ts', max_results: 2 } },
    ];

    for (const c of cases) {
      const res = (await executeBuiltinTool('search', c.args)) as ToolResultLike;
      assertValidStructuredOutput(searchTool, toolArgsMod.validateToolOutput, validator, res, c.label);
      assertRendererParity(builtinMod.renderSearchOutput, c.args, res, c.label);
    }
  });
});

describe('3. Live browser tool outputs -> Draft 2020-12 + validateToolOutput + renderer parity + denylist redaction', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('getBrowserTools() exposes outputSchema on 5 read tools and all 10 tools when control is enabled', async () => {
    const bundle = readJsonArtifact<BrowserSchemaBundle>(BROWSER_SCHEMA_JSON_PATH);

    for (const browserControlEnabled of [false, true] as const) {
      vi.resetModules();
      setupBrowserToolsChrome({ browserControlEnabled });

      const { getBrowserTools } = await import('../../chrome-extension/src/background/browser-tools/index');
      const liveTools = (await getBrowserTools()) as Array<{
        name: string;
        outputSchema?: Record<string, unknown>;
      }>;
      const expected = browserControlEnabled ? [...bundle.read, ...bundle.act] : bundle.read;

      expect(liveTools).toHaveLength(browserControlEnabled ? 10 : 5);
      for (let i = 0; i < expected.length; i++) {
        expect(liveTools[i].name).toBe(expected[i].name);
        expect(liveTools[i].outputSchema, `${liveTools[i].name} missing outputSchema`).toEqual(
          requireOutputSchema(expected[i]),
        );
      }
    }
  });

  it('executes all 10 browser tools with valid structuredContent and byte-for-byte renderer parity', async () => {
    const [browserMod, toolArgsMod] = await Promise.all([loadBrowserSchemaMod(), loadToolArgsMod()]);
    const bundle = readJsonArtifact<BrowserSchemaBundle>(BROWSER_SCHEMA_JSON_PATH);
    const allTools = [...bundle.read, ...bundle.act];
    const validatorFor = (name: string) =>
      new Validator(requireOutputSchema(getToolByName(allTools, name)) as never, '2020-12');
    const sender = { tab: { id: 100, url: 'https://chatgpt.com/c/test' } } as chrome.runtime.MessageSender;

    vi.resetModules();
    const snapshotElements = [
      { index: 0, tag: 'button', type: 'button', label: 'Save' },
      { index: 1, tag: 'input', type: 'textbox', label: 'Search' },
    ];
    let interactStep = 0;
    const mock = setupBrowserToolsChrome({
      browserControlEnabled: true,
      tabsQueryImpl: async () => [
        { id: 1, title: 'Example', url: 'https://example.com/', active: true, windowId: 10, pinned: false },
        { id: 2, title: 'Settings', url: 'chrome://settings', active: false, windowId: 10, pinned: false },
      ],
      tabsGetImpl: async (tabId: number) => ({
        id: tabId,
        title: 'Example Page',
        url: 'https://example.com/page',
        status: 'complete',
        windowId: 10,
      }),
      executeScriptImpl: async (details: unknown) => {
        const d = details as { func?: { name?: string }; args?: unknown[] };
        const fnName = d.func?.name ?? '';
        if (fnName === 'extractReadableContent') {
          return [
            { result: { title: 'Doc', url: 'https://example.com/doc', content: 'Hello world', truncated: false } },
          ];
        }
        if (fnName === 'snapshotInteractive') {
          return [{ result: { title: 'App', url: 'https://example.com/app', elements: snapshotElements } }];
        }
        if (fnName === 'extractSelection') {
          return [{ result: { title: 'Article', url: 'https://example.com/article', selection: 'selected quote' } }];
        }
        if (fnName === 'waitInPage') {
          return [
            {
              result: {
                ok: true,
                matched: true,
                note: 'matched selector',
                url: 'https://example.com/page',
                title: 'Example Page',
              },
            },
          ];
        }
        if (fnName === 'doInteract') {
          interactStep++;
          return [
            {
              result:
                interactStep === 1
                  ? { ok: true, note: 'fill on [1] Search', url: 'https://example.com/page', title: 'Example Page' }
                  : {
                      ok: true,
                      note: 'click on [0] Save',
                      url: 'https://example.com/page',
                      title: 'Example Page',
                      urlChanged: false,
                    },
            },
          ];
        }
        return [{ result: null }];
      },
    });

    const { executeBrowserTool, clearSnapshotCacheForTests } =
      await import('../../chrome-extension/src/background/browser-tools/index');
    clearSnapshotCacheForTests();

    const cases: Array<{ name: string; args: Record<string, unknown>; renderer: unknown; label?: string }> = [
      { name: 'browser_list_tabs', args: {}, renderer: browserMod.renderBrowserListTabsOutput },
      {
        name: 'browser_read_tab',
        args: { tabId: 1, mode: 'article' },
        renderer: browserMod.renderBrowserReadTabOutput,
      },
      {
        name: 'browser_snapshot_tab',
        args: { tabId: 1 },
        renderer: browserMod.renderBrowserSnapshotTabOutput,
        label: 'browser_snapshot_tab (fresh)',
      },
      {
        name: 'browser_snapshot_tab',
        args: { tabId: 1 },
        renderer: browserMod.renderBrowserSnapshotTabOutput,
        label: 'browser_snapshot_tab (unchanged cache hit)',
      },
      {
        name: 'browser_get_selection',
        args: { tabId: 1 },
        renderer: browserMod.renderBrowserGetSelectionOutput,
      },
      {
        name: 'browser_wait',
        args: { tabId: 1, wait: 'selector', value: '#ready', timeout: 500 },
        renderer: browserMod.renderBrowserWaitOutput,
      },
      {
        name: 'browser_open_tab',
        args: { url: 'https://example.com/new', background: true },
        renderer: browserMod.renderBrowserOpenTabOutput,
      },
      {
        name: 'browser_navigate',
        args: { tabId: 1, url: 'https://example.com/next' },
        renderer: browserMod.renderBrowserNavigateOutput,
        label: 'browser_navigate (url)',
      },
      {
        name: 'browser_navigate',
        args: { tabId: 1, action: 'reload' },
        renderer: browserMod.renderBrowserNavigateOutput,
        label: 'browser_navigate (reload)',
      },
      { name: 'browser_focus_tab', args: { tabId: 1 }, renderer: browserMod.renderBrowserFocusTabOutput },
      { name: 'browser_close_tab', args: { tabId: 1 }, renderer: browserMod.renderBrowserCloseTabOutput },
      {
        name: 'browser_interact_tab',
        args: {
          tabId: 1,
          actions: [
            { action: 'fill', index: 1, value: 'hello' },
            { action: 'click', index: 0 },
          ],
        },
        renderer: browserMod.renderBrowserInteractTabOutput,
      },
    ];

    for (const c of cases) {
      const tool = getToolByName(allTools, c.name);
      const res = (await executeBrowserTool(c.name, c.args, sender)) as ToolResultLike;
      const label = c.label ?? c.name;
      assertValidStructuredOutput(tool, toolArgsMod.validateToolOutput, validatorFor(c.name), res, label);
      assertRendererParity(c.renderer, c.args, res, label);
    }

    expect(mock.tabsReload).toHaveBeenCalledWith(1);
    expect(mock.tabsRemove).toHaveBeenCalledWith(1);
    expect(mock.windowsUpdate).toHaveBeenCalledWith(10, { focused: true });
  });

  it('redacts denylisted final URLs to "(restricted)" in structuredContent for browser_interact_tab and browser_wait', async () => {
    const [browserMod, toolArgsMod] = await Promise.all([loadBrowserSchemaMod(), loadToolArgsMod()]);
    const bundle = readJsonArtifact<BrowserSchemaBundle>(BROWSER_SCHEMA_JSON_PATH);
    const allTools = [...bundle.read, ...bundle.act];
    const sender = { tab: { id: 100, url: 'https://chatgpt.com/c/test' } } as chrome.runtime.MessageSender;

    // browser_interact_tab: final tabs.get lands on denylisted host
    vi.resetModules();
    let interactGets = 0;
    setupBrowserToolsChrome({
      browserControlEnabled: true,
      denylist: ['bank.example'],
      tabsGetImpl: async () => {
        interactGets++;
        if (interactGets === 1) return { id: 5, url: 'https://example.com/start', status: 'complete' };
        return { id: 5, url: 'https://bank.example/secret-account', status: 'complete' };
      },
      executeScriptImpl: async () => [
        {
          result: {
            ok: true,
            note: 'click on [0] Go',
            url: 'https://example.com/start',
            title: 'Start',
            urlChanged: false,
          },
        },
      ],
    });
    const mod1 = await import('../../chrome-extension/src/background/browser-tools/index');
    const interactArgs = { tabId: 5, action: 'click', index: 0 };
    const interactRes = (await mod1.executeBrowserTool('browser_interact_tab', interactArgs, sender)) as ToolResultLike;
    expect(interactRes.content[0].text).toContain('Final URL: (restricted)');
    expect(interactRes.content[0].text).not.toContain('bank.example');
    expect(interactRes.content[0].text).not.toContain('secret-account');
    expect((interactRes.structuredContent as { finalUrl?: string } | undefined)?.finalUrl).toBe('(restricted)');
    expect(JSON.stringify(interactRes.structuredContent)).not.toContain('bank.example');
    expect(JSON.stringify(interactRes.structuredContent)).not.toContain('secret-account');
    assertValidStructuredOutput(
      getToolByName(allTools, 'browser_interact_tab'),
      toolArgsMod.validateToolOutput,
      new Validator(requireOutputSchema(getToolByName(allTools, 'browser_interact_tab')) as never, '2020-12'),
      interactRes,
      'browser_interact_tab redacted',
    );
    assertRendererParity(
      browserMod.renderBrowserInteractTabOutput,
      interactArgs,
      interactRes,
      'browser_interact_tab redacted',
    );

    // browser_wait: final tabs.get after wait resolves lands on denylisted host
    vi.resetModules();
    let waitGets = 0;
    setupBrowserToolsChrome({
      browserControlEnabled: true,
      denylist: ['bank.example'],
      tabsGetImpl: async () => {
        waitGets++;
        if (waitGets <= 3) return { id: 6, url: 'https://example.com/wait', status: 'complete' };
        return { id: 6, url: 'https://bank.example/secret-token', status: 'complete' };
      },
      executeScriptImpl: async () => [
        {
          result: { ok: true, matched: true, note: 'matched selector', url: 'https://example.com/wait', title: 'Wait' },
        },
      ],
    });
    const mod2 = await import('../../chrome-extension/src/background/browser-tools/index');
    const waitArgs = { tabId: 6, wait: 'selector', value: '.done', timeout: 500 };
    const waitRes = (await mod2.executeBrowserTool('browser_wait', waitArgs, sender)) as ToolResultLike;
    expect(waitRes.content[0].text).toContain('URL: (restricted)');
    expect(waitRes.content[0].text).not.toContain('bank.example');
    expect(waitRes.content[0].text).not.toContain('secret-token');
    expect((waitRes.structuredContent as { url?: string } | undefined)?.url).toBe('(restricted)');
    expect(JSON.stringify(waitRes.structuredContent)).not.toContain('bank.example');
    expect(JSON.stringify(waitRes.structuredContent)).not.toContain('secret-token');
    assertValidStructuredOutput(
      getToolByName(allTools, 'browser_wait'),
      toolArgsMod.validateToolOutput,
      new Validator(requireOutputSchema(getToolByName(allTools, 'browser_wait')) as never, '2020-12'),
      waitRes,
      'browser_wait redacted',
    );
    assertRendererParity(browserMod.renderBrowserWaitOutput, waitArgs, waitRes, 'browser_wait redacted');
  });
});

describe('4. validateToolOutput, fast-check differential oracle, and CSP check', () => {
  const sampleTool: RawToolSchema = {
    name: 'sample.out',
    description: 'Sample tool with strict outputSchema.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    outputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['snapshot', 'count', 'ok'],
      properties: {
        snapshot: { type: 'string', pattern: '^[A-F0-9]{12}$' },
        count: { type: 'integer', minimum: 0, maximum: 100 },
        ok: { type: 'boolean' },
        note: { type: 'string' },
      },
    },
  };

  it('accepts valid outputs and rejects invalid shapes without echoing secret values', async () => {
    const [toolArgsMod, gateMod] = await Promise.all([loadToolArgsMod(), loadProxyGateMod()]);

    for (const [label, fn] of [
      ['core tool-args', toolArgsMod.validateToolOutput],
      ['proxy tool-args-gate', gateMod.validateToolOutput],
    ] as const) {
      expect(typeof fn, `${label}: validateToolOutput must be exported`).toBe('function');

      expect(fn!(sampleTool, { snapshot: 'A1B2C3D4E5F6', count: 3, ok: true })).toEqual([]);
      expect(fn!(sampleTool, { snapshot: '000000000000', count: 0, ok: false, note: 'hi' })).toEqual([]);

      const badCases: Array<[string, unknown]> = [
        ['null output', null],
        ['array output', ['SECRET_OUT_999']],
        ['string output', 'SECRET_OUT_999'],
        ['missing required', { snapshot: 'A1B2C3D4E5F6', ok: true }],
        ['wrong type', { snapshot: 'A1B2C3D4E5F6', count: '3', ok: true }],
        ['extra key', { snapshot: 'A1B2C3D4E5F6', count: 1, ok: true, leak: 'SECRET_OUT_999' }],
        ['invalid snapshot pattern', { snapshot: 'SECRET_OUT_999', count: 1, ok: true }],
        ['out of range integer', { snapshot: 'A1B2C3D4E5F6', count: 999, ok: true }],
      ];

      for (const [caseName, value] of badCases) {
        const issues = fn!(sampleTool, value);
        expect(issues.length, `${label} (${caseName}) should fail`).toBeGreaterThan(0);
        expect(JSON.stringify(issues), `${label} (${caseName}) must not echo secret value`).not.toContain(
          'SECRET_OUT_999',
        );
      }
    }
  });

  it('agrees with Draft 2020-12 @cfworker/json-schema on generated valid and mutated outputs', async () => {
    const toolArgsMod = await loadToolArgsMod();
    expect(typeof toolArgsMod.validateToolOutput, 'validateToolOutput must be exported').toBe('function');
    const validateToolOutput = toolArgsMod.validateToolOutput!;
    const validator = new Validator(sampleTool.outputSchema! as never, '2020-12');

    const hexChar = fc.constantFrom(...'0123456789ABCDEF'.split(''));
    const validSnap = fc.array(hexChar, { minLength: 12, maxLength: 12 }).map(cs => cs.join(''));
    const validOutArb = fc.record(
      {
        snapshot: validSnap,
        count: fc.integer({ min: 0, max: 100 }),
        ok: fc.boolean(),
        note: fc.string({ maxLength: 20 }),
      },
      { requiredKeys: ['snapshot', 'count', 'ok'] },
    );

    const invalidOutArb = fc.oneof(
      fc.constant(null),
      fc.constant('bad'),
      fc.integer(),
      fc.array(fc.string()),
      validOutArb.map(o => ({ ...o, snapshot: 'not-a-tag' })),
      validOutArb.map(o => ({ ...o, count: -1 })),
      validOutArb.map(o => ({ ...o, count: 101 })),
      validOutArb.map(o => ({ ...o, count: '5' })),
      validOutArb.map(o => ({ ...o, extraKey: true })),
      validOutArb.map(({ ok: _drop, ...rest }) => rest),
    );

    await fc.assert(
      fc.property(fc.oneof(validOutArb, invalidOutArb), candidate => {
        const expectedValid = validator.validate(candidate as never).valid;
        const actualValid = validateToolOutput(sampleTool, candidate).length === 0;
        expect(actualValid).toBe(expectedValid);
      }),
      { numRuns: 150 },
    );
  });

  it('runs validateToolOutput from scripts/proxy/tool-args-gate.mjs under --disallow-code-generation-from-strings', () => {
    const gateUrl = pathToFileURL(join(REPO_ROOT, 'scripts/proxy/tool-args-gate.mjs')).href;
    const toolJson = JSON.stringify(sampleTool);

    const script = `
      import assert from 'node:assert/strict';
      import * as gate from ${JSON.stringify(gateUrl)};

      assert.throws(() => Function('return 1'), EvalError);
      assert.equal(typeof gate.validateToolOutput, 'function', 'validateToolOutput must be exported from tool-args-gate.mjs');

      const tool = ${toolJson};
      assert.deepEqual(gate.validateToolOutput(tool, { snapshot: 'A1B2C3D4E5F6', count: 2, ok: true }), []);
      const bad = gate.validateToolOutput(tool, { snapshot: 'SECRET_OUT_999', count: 2, ok: true, extra: 1 });
      assert.ok(bad.length > 0);
      assert.ok(!JSON.stringify(bad).includes('SECRET_OUT_999'));
    `;

    expect(() =>
      execFileSync(process.execPath, ['--disallow-code-generation-from-strings', '--input-type=module', '-e', script]),
    ).not.toThrow();
  });
});

describe('5. Rug-pull hash upgrade migration (v1->v4, v2->v4, v3->v4)', () => {
  const computeLiveBuiltinHashes = (): Record<string, string> => {
    const tools = readJsonArtifact<RawToolSchema[]>(BUILTIN_SCHEMA_JSON_PATH);
    return Object.fromEntries(
      tools.map(t => {
        const { outputSchema, ...rest } = t;
        return [`dreamwalk.${t.name}`, toolDefinitionHash({ ...rest, name: `dreamwalk.${t.name}` })];
      }),
    );
  };

  it('live v4 builtin hashes all differ from v3 hashes', () => {
    const live = computeLiveBuiltinHashes();
    for (const [name, v3Hash] of Object.entries(V3_BUILTIN_HASHES)) {
      expect(live[name], `${name} live hash must change from v3 (${v3Hash})`).toBeDefined();
      expect(live[name], `${name} live hash still equals v3`).not.toBe(v3Hash);
    }
  });

  it('applyRugPullPinning upgrades v1, v2 (both edit hashes), and v3 to live v4 preserving enablement state', () => {
    const live = computeLiveBuiltinHashes();
    const initialEnabled = new Set(['dreamwalk.read', 'dreamwalk.edit', 'dreamwalk.search']); // dreamwalk.sh disabled

    // v1 -> v4
    const v1 = applyRugPullPinning(initialEnabled, { ...V1_BUILTIN_HASHES }, live);
    expect(v1.mutated).toEqual([]);
    expect([...v1.enabled].sort()).toEqual([...initialEnabled].sort());
    expect(v1.nextHashes).toEqual(live);

    // v2 -> v4 (both edit hashes)
    for (const editHash of V2_BUILTIN_HASHES['dreamwalk.edit']) {
      const v2Stored = {
        'dreamwalk.read': V2_BUILTIN_HASHES['dreamwalk.read'][0],
        'dreamwalk.edit': editHash,
        'dreamwalk.sh': V2_BUILTIN_HASHES['dreamwalk.sh'][0],
        'dreamwalk.search': V2_BUILTIN_HASHES['dreamwalk.search'][0],
      };
      const v2 = applyRugPullPinning(initialEnabled, v2Stored, live);
      expect(v2.mutated, `v2 edit hash ${editHash}`).toEqual([]);
      expect([...v2.enabled].sort()).toEqual([...initialEnabled].sort());
      expect(v2.nextHashes).toEqual(live);
    }

    // v3 -> v4
    const v3 = applyRugPullPinning(initialEnabled, { ...V3_BUILTIN_HASHES }, live);
    expect(v3.mutated).toEqual([]);
    expect([...v3.enabled].sort()).toEqual([...initialEnabled].sort());
    expect(v3.nextHashes).toEqual(live);
  });

  it('blocks unapproved mutation (deadbeefdeadbeef) from v1, v2, v3, or v4', () => {
    const live = computeLiveBuiltinHashes();
    const origins: Array<[string, Record<string, string>]> = [
      ['v1', { ...V1_BUILTIN_HASHES }],
      [
        'v2',
        {
          'dreamwalk.read': V2_BUILTIN_HASHES['dreamwalk.read'][0],
          'dreamwalk.edit': V2_BUILTIN_HASHES['dreamwalk.edit'][0],
          'dreamwalk.sh': V2_BUILTIN_HASHES['dreamwalk.sh'][0],
          'dreamwalk.search': V2_BUILTIN_HASHES['dreamwalk.search'][0],
        },
      ],
      ['v3', { ...V3_BUILTIN_HASHES }],
      ['v4', { ...live }],
    ];

    for (const [label, stored] of origins) {
      const enabled = new Set(Object.keys(stored));
      const tampered = { ...live, 'dreamwalk.read': 'deadbeefdeadbeef' };
      const res = applyRugPullPinning(enabled, stored, tampered);
      expect(res.mutated, `${label} -> deadbeefdeadbeef must be blocked`).toEqual(['dreamwalk.read']);
      expect(res.enabled.has('dreamwalk.read'), `${label}: dreamwalk.read must be disabled`).toBe(false);
    }
  });
});

describe('6. Single-source schema sync', () => {
  it('runSchemaSyncCheck() returns ok: true with zero errors across all 5 artifacts', () => {
    const result = runSchemaSyncCheck();
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.files).toHaveLength(6);
    expect(existsSync(META_SCHEMA_JSON_PATH)).toBe(true);
  });
});
