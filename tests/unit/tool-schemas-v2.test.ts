import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Validator } from '@cfworker/json-schema';
import * as fc from 'fast-check';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { sanitizeTools, supportsHashline, toolDefinitionHash } from '../../packages/core-protocol/src/schema-sanitizer';
import { applyRugPullPinning } from '../../pages/content/src/stores/toolEnablement';
import type * as BuiltinToolsModule from '../../packages/core-protocol/src/schemas/builtin-tools';
import type * as BrowserToolsModule from '../../packages/core-protocol/src/schemas/browser-tools';

const REPO_ROOT = resolve(__dirname, '../..');

const BUILTIN_SCHEMA_JSON_PATH = join(REPO_ROOT, 'scripts/proxy/builtin-schemas.json');
const BROWSER_SCHEMA_JSON_PATH = join(REPO_ROOT, 'packages/core-protocol/src/schemas/generated/browser-schemas.json');
const ENVELOPE_KEYS_JSON_PATH = join(REPO_ROOT, 'packages/core-protocol/src/schemas/generated/envelope-keys.json');
const LITERAL_COMMAND_PATH = join(REPO_ROOT, 'pages/content/src/render_prescript/src/parser/literalCommand.ts');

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

interface RawToolSchema {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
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

interface SyncToolSchemasModule {
  runSchemaSyncCheck: () => { ok: boolean; errors: string[]; files?: string[]; summary?: string[] };
}

interface BuiltinToolsProxyModule {
  BUILTIN_TOOLS: RawToolSchema[];
}

// Dynamic imports keep Vitest collection alive during RED so every contract reports its own failure.
const loadBuiltinModule = async (): Promise<typeof BuiltinToolsModule> => {
  const modPath = '../../packages/core-protocol/src/schemas/builtin-tools';
  return (await import(/* @vite-ignore */ modPath)) as typeof BuiltinToolsModule;
};

const loadBrowserModule = async (): Promise<typeof BrowserToolsModule> => {
  const modPath = '../../packages/core-protocol/src/schemas/browser-tools';
  return (await import(/* @vite-ignore */ modPath)) as typeof BrowserToolsModule;
};

const loadSyncModule = async (): Promise<SyncToolSchemasModule> => {
  const modPath = '../../scripts/sync-tool-schemas.mjs';
  return (await import(/* @vite-ignore */ modPath)) as SyncToolSchemasModule;
};

const loadProxyBuiltinTools = async (): Promise<BuiltinToolsProxyModule> => {
  const modPath = '../../scripts/proxy/builtin-tools.mjs';
  return (await import(/* @vite-ignore */ modPath)) as BuiltinToolsProxyModule;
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

function makeValidator(tool: RawToolSchema): Validator {
  return new Validator(tool.inputSchema as never, '2020-12');
}

function listFilesByExtensions(dir: string, exts: readonly string[]): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFilesByExtensions(full, exts));
    } else if (entry.isFile() && exts.some(ext => entry.name.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

function findRuntimeTypeboxImports(source: string): string[] {
  const cleaned = stripComments(source);
  const violations: string[] = [];

  // Static import statements targeting typebox (or typebox/*).
  const importRe = /\bimport\s+([\s\S]*?)\s+from\s*['"]typebox(?:\/[^'"]*)?['"]/g;
  for (const match of cleaned.matchAll(importRe)) {
    const clause = match[1].trim();
    if (/^type\b/.test(clause)) continue;
    const namedOnly = /^\{([\s\S]*)\}$/.exec(clause);
    if (namedOnly) {
      const specs = namedOnly[1]
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
      if (specs.length > 0 && specs.every(s => /^type\s+/.test(s))) continue;
    }
    violations.push(match[0]);
  }

  // Side-effect import 'typebox'.
  const sideEffectRe = /\bimport\s*['"]typebox(?:\/[^'"]*)?['"]/g;
  for (const match of cleaned.matchAll(sideEffectRe)) {
    violations.push(match[0]);
  }

  // Re-export from 'typebox' unless strictly `export type`.
  const exportRe = /\bexport\s+(?!type\b)[\s\S]*?\s+from\s*['"]typebox(?:\/[^'"]*)?['"]/g;
  for (const match of cleaned.matchAll(exportRe)) {
    violations.push(match[0]);
  }

  // require('typebox') and dynamic import('typebox').
  const reqRe = /\brequire\s*\(\s*['"]typebox(?:\/[^'"]*)?['"]\s*\)/g;
  for (const match of cleaned.matchAll(reqRe)) {
    violations.push(match[0]);
  }
  const dynImportRe = /\bimport\s*\(\s*['"]typebox(?:\/[^'"]*)?['"]\s*\)/g;
  for (const match of cleaned.matchAll(dynImportRe)) {
    violations.push(match[0]);
  }

  return violations;
}

describe('1. TypeBox authoring modules & compile-time inference', () => {
  it('builtin-tools exports constants, schemas, definitions, envelope keys, and passes sanitizeTools cleanly', async () => {
    const mod = await loadBuiltinModule();

    expect(mod.DEFAULT_READ_MAX_LINES).toBe(250);
    expect(mod.MAX_READ_FILE_BYTES).toBe(10 * 1024 * 1024);
    expect(mod.DEFAULT_READ_MAX_BYTES).toBe(65_536);
    expect(mod.MAX_READ_MAX_BYTES).toBe(262_144);
    expect(mod.MAX_SH_STREAM_BYTES).toBe(131_072);
    expect(mod.DEFAULT_SH_TIMEOUT_MS).toBe(30_000);
    expect(mod.MIN_SH_TIMEOUT_MS).toBe(100);
    expect(mod.MAX_SH_TIMEOUT_MS).toBe(300_000);
    expect(mod.DEFAULT_SEARCH_MAX_RESULTS).toBe(50);
    expect(mod.MAX_SEARCH_RESULTS).toBe(200);

    expect(mod.ReadParamsSchema).toBeDefined();
    expect(mod.EditParamsSchema).toBeDefined();
    expect(mod.EditHashlineBranch).toBeDefined();
    expect(mod.EditContentBranch).toBeDefined();
    expect(mod.EditDiscriminatedSchema).toBeDefined();
    expect(mod.ShParamsSchema).toBeDefined();
    expect(mod.SearchParamsSchema).toBeDefined();

    expect(mod.BUILTIN_TOOL_DEFINITIONS).toHaveLength(6);
    expect(mod.BUILTIN_TOOL_DEFINITIONS.map(d => d.name)).toEqual(['read', 'edit', 'sh', 'search', 'job', 'run']);
    expect(mod.BUILTIN_TOOL_SCHEMAS).toHaveLength(6);
    expect(mod.BUILTIN_TOOL_SCHEMAS.map(s => s.name)).toEqual(['read', 'edit', 'sh', 'search', 'job', 'run']);

    const { tools, warnings } = sanitizeTools(mod.BUILTIN_TOOL_SCHEMAS);
    expect(warnings).toEqual([]);
    expect(tools).toHaveLength(6);

    // Compile-time type checks (verified by tsc; erased at runtime).
    expectTypeOf<BuiltinToolsModule.ReadArgs>().toMatchTypeOf<{
      path: string;
      start?: number;
      end?: number;
      hashline?: boolean;
      max_bytes?: number;
    }>();
    expectTypeOf<{ path: string; snapshot: string; patch: string }>().toMatchTypeOf<BuiltinToolsModule.EditArgs>();
    expectTypeOf<{
      path: string;
      mode: 'hashline';
      snapshot: string;
      patch: string;
    }>().toMatchTypeOf<BuiltinToolsModule.EditArgs>();
    expectTypeOf<{
      path: string;
      mode: 'write' | 'append';
      content: string;
    }>().toMatchTypeOf<BuiltinToolsModule.EditArgs>();
    expectTypeOf<BuiltinToolsModule.ShArgs>().toMatchTypeOf<{
      command: string;
      timeout_ms?: number;
      cwd?: string;
      shell?: string;
    }>();
    expectTypeOf<BuiltinToolsModule.SearchArgs>().toMatchTypeOf<{
      query: string;
      path?: string;
      glob?: string;
      case_sensitive?: boolean;
      fixed_strings?: boolean;
      max_results?: number;
    }>();
  });

  it('browser-tools exports 5 read + 5 act definitions and projected schemas', async () => {
    const mod = await loadBrowserModule();

    expect(mod.READ_BROWSER_TOOL_DEFINITIONS).toHaveLength(5);
    expect(mod.ACT_BROWSER_TOOL_DEFINITIONS).toHaveLength(5);
    expect(mod.BROWSER_TOOL_DEFINITIONS).toHaveLength(10);
    expect(mod.READ_BROWSER_TOOL_SCHEMAS).toHaveLength(5);
    expect(mod.ACT_BROWSER_TOOL_SCHEMAS).toHaveLength(5);
    expect(mod.BROWSER_TOOL_SCHEMAS).toHaveLength(10);

    expect(mod.READ_BROWSER_TOOL_SCHEMAS.map(t => t.name)).toEqual([
      'browser_list_tabs',
      'browser_read_tab',
      'browser_snapshot_tab',
      'browser_get_selection',
      'browser_wait',
    ]);
    expect(mod.ACT_BROWSER_TOOL_SCHEMAS.map(t => t.name)).toEqual([
      'browser_open_tab',
      'browser_navigate',
      'browser_focus_tab',
      'browser_close_tab',
      'browser_interact_tab',
    ]);

    expectTypeOf<BrowserToolsModule.BrowserListTabsArgs>().toBeObject();
    expectTypeOf<BrowserToolsModule.BrowserReadTabArgs>().toMatchTypeOf<{ tabId: number }>();
    expectTypeOf<BrowserToolsModule.BrowserSnapshotTabArgs>().toMatchTypeOf<{ tabId: number }>();
    expectTypeOf<BrowserToolsModule.BrowserGetSelectionArgs>().toBeObject();
    expectTypeOf<BrowserToolsModule.BrowserWaitArgs>().toMatchTypeOf<{ tabId: number }>();
    expectTypeOf<BrowserToolsModule.BrowserOpenTabArgs>().toMatchTypeOf<{ url: string; background?: boolean }>();
    expectTypeOf<BrowserToolsModule.BrowserNavigateArgs>().toMatchTypeOf<{ tabId: number }>();
    expectTypeOf<BrowserToolsModule.BrowserFocusTabArgs>().toMatchTypeOf<{ tabId: number }>();
    expectTypeOf<BrowserToolsModule.BrowserCloseTabArgs>().toMatchTypeOf<{ tabId: number }>();
    expectTypeOf<BrowserToolsModule.BrowserInteractTabArgs>().toMatchTypeOf<{ tabId: number }>();
    expectTypeOf<BrowserToolsModule.BrowserInteractStep>().toMatchTypeOf<{ action: string }>();
  });
});

describe('2. Draft 2020-12 strict schema validation (@cfworker/json-schema)', () => {
  it('scripts/proxy/builtin-schemas.json validates edit discriminated branches and read/sh/search bounds', () => {
    const tools = readJsonArtifact<RawToolSchema[]>(BUILTIN_SCHEMA_JSON_PATH);
    expect(tools.map(t => t.name)).toEqual(['read', 'edit', 'sh', 'search', 'job', 'run']);

    const readV = makeValidator(getToolByName(tools, 'read'));
    const editV = makeValidator(getToolByName(tools, 'edit'));
    const shV = makeValidator(getToolByName(tools, 'sh'));
    const searchV = makeValidator(getToolByName(tools, 'search'));

    // edit: valid calls
    expect(
      editV.validate({ path: 'a.ts', mode: 'hashline', snapshot: 'A7F29C81D402', patch: 'PUT 1.=1:\n+x' }).valid,
    ).toBe(true);
    expect(editV.validate({ path: 'a.ts', snapshot: '0123456789AB', patch: 'CUT 1.=1' }).valid).toBe(true);
    expect(editV.validate({ path: 'a.ts', mode: 'write', content: 'hello' }).valid).toBe(true);
    expect(editV.validate({ path: 'a.ts', mode: 'append', content: '' }).valid).toBe(true);

    // edit: invalid calls
    expect(
      editV.validate({ path: 'a.ts', mode: 'hashline', snapshot: 'A7F29C81D402', patch: 'CUT 1.=1', content: 'bad' })
        .valid,
    ).toBe(false);
    expect(editV.validate({ path: 'a.ts', mode: 'write', content: 'ok', snapshot: 'A7F29C81D402' }).valid).toBe(false);
    expect(editV.validate({ path: 'a.ts', mode: 'write', content: 'ok', patch: 'CUT 1.=1' }).valid).toBe(false);
    expect(editV.validate({ path: 'a.ts', mode: 'append', content: 'ok', snapshot: 'A7F29C81D402' }).valid).toBe(false);
    expect(editV.validate({ path: 'a.ts', mode: 'hashline', snapshot: 'A7F29C81D402' }).valid).toBe(false);
    expect(editV.validate({ path: 'a.ts', mode: 'hashline', patch: 'CUT 1.=1' }).valid).toBe(false);
    expect(editV.validate({ path: 'a.ts', mode: 'hashline', snapshot: 'a7f29c81d402', patch: 'CUT 1.=1' }).valid).toBe(
      false,
    );
    expect(editV.validate({ path: 'a.ts', mode: 'hashline', snapshot: 'A7F29C81D40', patch: 'CUT 1.=1' }).valid).toBe(
      false,
    );
    expect(
      editV.validate({ path: 'a.ts', mode: 'hashline', snapshot: 'A7F29C81D402FF', patch: 'CUT 1.=1' }).valid,
    ).toBe(false);
    expect(editV.validate({ path: '', mode: 'write', content: 'x' }).valid).toBe(false);
    expect(editV.validate({ path: 'a.ts', mode: 'write', content: 'x', extra: true }).valid).toBe(false);

    // Property check for 12-char uppercase hex snapshot pattern.
    const hexUpper = fc.constantFrom(...'0123456789ABCDEF'.split(''));
    const validTagArb = fc.array(hexUpper, { minLength: 12, maxLength: 12 }).map(chars => chars.join(''));
    fc.assert(
      fc.property(validTagArb, tag => {
        expect(editV.validate({ path: 'f.ts', snapshot: tag, patch: 'CUT 1.=1' }).valid).toBe(true);
      }),
      { numRuns: 40 },
    );

    // read
    expect(readV.validate({ path: 'src/index.ts' }).valid).toBe(true);
    expect(readV.validate({ path: 'src/index.ts', start: 1, end: 100, hashline: true, max_bytes: 262_144 }).valid).toBe(
      true,
    );
    expect(readV.validate({ path: '' }).valid).toBe(false);
    expect(readV.validate({ path: 'src/index.ts', start: 0 }).valid).toBe(false);
    expect(readV.validate({ path: 'src/index.ts', max_bytes: 300_000 }).valid).toBe(false);
    expect(readV.validate({ path: 'src/index.ts', extra: 1 }).valid).toBe(false);

    // sh
    expect(shV.validate({ command: 'echo ok' }).valid).toBe(true);
    expect(shV.validate({ command: 'pwd', timeout_ms: 100, cwd: '.', shell: '/bin/sh' }).valid).toBe(true);
    expect(shV.validate({ command: '' }).valid).toBe(false);
    expect(shV.validate({ command: 'echo ok', timeout_ms: 50 }).valid).toBe(false);
    expect(shV.validate({ command: 'echo ok', timeout_ms: 300_001 }).valid).toBe(false);
    expect(shV.validate({ command: 'echo ok', extra: 1 }).valid).toBe(false);

    // search
    expect(searchV.validate({ query: 'foo' }).valid).toBe(true);
    expect(
      searchV.validate({
        query: 'foo',
        path: '.',
        glob: '*.ts',
        case_sensitive: false,
        fixed_strings: true,
        max_results: 200,
      }).valid,
    ).toBe(true);
    expect(searchV.validate({ query: '' }).valid).toBe(false);
    expect(searchV.validate({ query: 'foo', max_results: 201 }).valid).toBe(false);
    expect(searchV.validate({ query: 'foo', extra: true }).valid).toBe(false);
  });

  it('browser-schemas.json validates all 10 tools, destructiveHint exclusivity, and discriminated unions', () => {
    const bundle = readJsonArtifact<BrowserSchemaBundle>(BROWSER_SCHEMA_JSON_PATH);
    expect(bundle.read).toHaveLength(5);
    expect(bundle.act).toHaveLength(5);

    const all = [...bundle.read, ...bundle.act];
    const destructive = all.filter(t => t.annotations?.destructiveHint === true).map(t => t.name);
    expect(destructive).toEqual(['browser_close_tab']);

    // browser_interact_tab
    const interactV = makeValidator(getToolByName(all, 'browser_interact_tab'));
    expect(
      interactV.validate({
        tabId: 1,
        actions: [
          { action: 'click', index: 0 },
          { action: 'hover', selector: '.btn' },
          { action: 'check', index: 1 },
          { action: 'uncheck', selector: '#chk' },
          { action: 'fill', index: 2, value: 'hello' },
          { action: 'select', selector: 'select', value: 'opt1' },
          { action: 'scroll', value: 'bottom' },
          { action: 'press', value: 'Enter', modifiers: ['ctrl', 'shift'] },
          { action: 'press_enter', index: 2 },
          { action: 'get', selector: 'h1', get: 'text' },
          { action: 'get', selector: 'a', get: 'attr', attr: 'href' },
          { action: 'wait', wait: 'selector', value: '.done', timeout: 5000 },
        ],
      }).valid,
    ).toBe(true);
    expect(interactV.validate({ tabId: 1, action: 'click', index: 3 }).valid).toBe(true);

    expect(interactV.validate({ tabId: 1, actions: [{ action: 'click', index: 0 }], action: 'click' }).valid).toBe(
      false,
    );
    expect(interactV.validate({ tabId: 1, actions: [] }).valid).toBe(false);
    expect(
      interactV.validate({
        tabId: 1,
        actions: Array.from({ length: 26 }, () => ({ action: 'click', index: 0 })),
      }).valid,
    ).toBe(false);
    expect(interactV.validate({ tabId: 1, actions: [{ action: 'click', index: 0, attr: 'href' }] }).valid).toBe(false);
    expect(interactV.validate({ tabId: 1, actions: [{ action: 'fill', index: 0 }] }).valid).toBe(false);
    expect(interactV.validate({ tabId: 1, actions: [{ action: 'get', index: 0 }] }).valid).toBe(false);
    expect(interactV.validate({ tabId: 1, actions: [{ action: 'click', index: 0 }], extra: true }).valid).toBe(false);

    // browser_navigate
    const navV = makeValidator(getToolByName(all, 'browser_navigate'));
    expect(navV.validate({ tabId: 1, url: 'https://example.com' }).valid).toBe(true);
    expect(navV.validate({ tabId: 1, action: 'reload' }).valid).toBe(true);
    expect(navV.validate({ tabId: 1, action: 'back' }).valid).toBe(true);
    expect(navV.validate({ tabId: 1, action: 'forward' }).valid).toBe(true);
    expect(navV.validate({ tabId: 1 }).valid).toBe(false);
    expect(navV.validate({ tabId: 1, url: 'https://example.com', action: 'reload' }).valid).toBe(false);

    // browser_wait
    const waitV = makeValidator(getToolByName(all, 'browser_wait'));
    expect(waitV.validate({ tabId: 1 }).valid).toBe(true);
    expect(waitV.validate({ tabId: 1, wait: 'load' }).valid).toBe(true);
    expect(waitV.validate({ tabId: 1, wait: 'ms' }).valid).toBe(true);
    expect(waitV.validate({ tabId: 1, wait: 'ms', value: '500' }).valid).toBe(true);
    expect(waitV.validate({ tabId: 1, wait: 'selector', value: '.x' }).valid).toBe(true);
    expect(waitV.validate({ tabId: 1, wait: 'selector' }).valid).toBe(false);
    expect(waitV.validate({ tabId: 1, wait: 'load', value: 'unexpected' }).valid).toBe(false);
    expect(waitV.validate({ tabId: 1, timeout: 20_001 }).valid).toBe(false);

    // Read & other tools: required fields, bounds, additionalProperties: false
    const listV = makeValidator(getToolByName(all, 'browser_list_tabs'));
    expect(listV.validate({}).valid).toBe(true);
    expect(listV.validate({ extra: true }).valid).toBe(false);

    const readV = makeValidator(getToolByName(all, 'browser_read_tab'));
    expect(readV.validate({ tabId: 1, mode: 'article', maxChars: 8000, include_links: true }).valid).toBe(true);
    expect(readV.validate({}).valid).toBe(false);
    expect(readV.validate({ tabId: 1, extra: 1 }).valid).toBe(false);

    const snapV = makeValidator(getToolByName(all, 'browser_snapshot_tab'));
    expect(snapV.validate({ tabId: 1, maxElements: 60, query: 'save', scope: '#app' }).valid).toBe(true);
    expect(snapV.validate({}).valid).toBe(false);
    expect(snapV.validate({ tabId: 1, extra: 1 }).valid).toBe(false);

    const selV = makeValidator(getToolByName(all, 'browser_get_selection'));
    expect(selV.validate({}).valid).toBe(true);
    expect(selV.validate({ tabId: 2 }).valid).toBe(true);
    expect(selV.validate({ extra: 1 }).valid).toBe(false);

    const openV = makeValidator(getToolByName(all, 'browser_open_tab'));
    expect(openV.validate({ url: 'https://example.com', background: true }).valid).toBe(true);
    expect(openV.validate({}).valid).toBe(false);
    expect(openV.validate({ url: 'https://example.com', extra: 1 }).valid).toBe(false);

    const focusV = makeValidator(getToolByName(all, 'browser_focus_tab'));
    expect(focusV.validate({ tabId: 1 }).valid).toBe(true);
    expect(focusV.validate({}).valid).toBe(false);
    expect(focusV.validate({ tabId: 1, extra: 1 }).valid).toBe(false);

    const closeV = makeValidator(getToolByName(all, 'browser_close_tab'));
    expect(closeV.validate({ tabId: 1 }).valid).toBe(true);
    expect(closeV.validate({}).valid).toBe(false);
    expect(closeV.validate({ tabId: 1, extra: 1 }).valid).toBe(false);
  });
});

describe('3. Single-source sync & parity invariants', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('runSchemaSyncCheck() reports ok: true with no errors across all 4 generated artifacts', async () => {
    const { runSchemaSyncCheck } = await loadSyncModule();
    const result = runSchemaSyncCheck();

    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    const rendered = JSON.stringify(result);
    expect(rendered).toContain('builtin-schemas.json');
    expect(rendered).toContain('browser-schemas.json');
    expect(rendered).not.toContain('meta-schemas.json');
    expect(rendered).not.toContain('envelope-keys.json');
  });

  it('proxy BUILTIN_TOOLS equals builtin-schemas.json and BUILTIN_TOOL_SCHEMAS, and supportsHashline is true', async () => {
    const [{ BUILTIN_TOOLS }, builtinMod] = await Promise.all([loadProxyBuiltinTools(), loadBuiltinModule()]);
    const jsonSchemas = readJsonArtifact<RawToolSchema[]>(BUILTIN_SCHEMA_JSON_PATH);

    expect(BUILTIN_TOOLS).toEqual(jsonSchemas);
    expect(BUILTIN_TOOLS).toEqual(builtinMod.BUILTIN_TOOL_SCHEMAS);

    const readTool = getToolByName(builtinMod.BUILTIN_TOOL_SCHEMAS as RawToolSchema[], 'read');
    const editTool = getToolByName(builtinMod.BUILTIN_TOOL_SCHEMAS as RawToolSchema[], 'edit');
    expect(supportsHashline({ ...readTool, name: 'dreamwalk.read', providerId: 'dreamwalk' } as never)).toBe(true);
    expect(supportsHashline({ ...editTool, name: 'dreamwalk.edit', providerId: 'dreamwalk' } as never)).toBe(true);
  });

  it('V3 literalCommand.ts drops legacy envelope-keys.json and hardcoded duplicate Sets', () => {
    expect(existsSync(ENVELOPE_KEYS_JSON_PATH)).toBe(false);
    const literalSrc = readFileSync(LITERAL_COMMAND_PATH, 'utf8');
    expect(literalSrc).not.toContain('envelope-keys.json');
    expect(literalSrc).not.toContain('READ_ALLOWED_KEYS = new Set([');
    expect(literalSrc).not.toContain('EDIT_HASHLINE_ALLOWED_KEYS = new Set([');
    expect(literalSrc).not.toContain('EDIT_CONTENT_ALLOWED_KEYS = new Set([');
    expect(literalSrc).not.toContain('SEARCH_ALLOWED_KEYS = new Set([');
    expect(literalSrc).not.toContain('SHELL_ALLOWED_KEYS = new Set([');
  });

  it('getBrowserTools() matches browser-schemas.json for read-only (5) and full control (10)', async () => {
    const bundle = readJsonArtifact<BrowserSchemaBundle>(BROWSER_SCHEMA_JSON_PATH);

    for (const browserControlEnabled of [false, true] as const) {
      vi.resetModules();
      vi.stubGlobal('chrome', {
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
                browserControlEnabled,
                domainDenylist: [],
              },
            })),
            set: vi.fn(async () => {}),
            onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
          },
          onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
        },
      });

      const { getBrowserTools } = await import('../../chrome-extension/src/background/browser-tools/index');
      const liveTools = await getBrowserTools();
      const expected = browserControlEnabled ? [...bundle.read, ...bundle.act] : bundle.read;

      expect(liveTools).toHaveLength(browserControlEnabled ? 10 : 5);
      expect(liveTools.map(t => t.name)).toEqual(expected.map(t => t.name));

      for (let i = 0; i < expected.length; i++) {
        expect(liveTools[i].description).toBe(expected[i].description);
        expect(liveTools[i].input_schema).toEqual(expected[i].inputSchema);
        expect(liveTools[i].schema).toBe(JSON.stringify(expected[i].inputSchema));
        expect(liveTools[i].annotations).toEqual(expected[i].annotations);
      }
    }
  });
});

describe('5. Rug-pull hash upgrade migration (v1->v3 and v2->v3)', () => {
  function getLiveV3Hashes(): Record<string, string> {
    const tools = readJsonArtifact<RawToolSchema[]>(BUILTIN_SCHEMA_JSON_PATH);
    return Object.fromEntries(
      tools.map(t => {
        const name = `dreamwalk.${t.name}`;
        const { outputSchema: _outputSchema, ...rest } = t as RawToolSchema & { outputSchema?: unknown };
        return [name, toolDefinitionHash({ ...rest, name })];
      }),
    );
  }

  it('upgrades v1 builtin hashes to live v3 hashes with mutated: [] preserving enabled/disabled state', () => {
    const currentHashes = getLiveV3Hashes();
    const enabled = new Set(['dreamwalk.read', 'dreamwalk.sh']);

    const res = applyRugPullPinning(enabled, { ...V1_BUILTIN_HASHES }, currentHashes);
    expect(res.mutated).toEqual([]);
    expect(res.enabled).toEqual(enabled);
    expect(res.nextHashes).toEqual(currentHashes);
  });

  it('upgrades all v2 builtin hashes (including both edit hashes) to live v3 hashes preserving state', () => {
    const currentHashes = getLiveV3Hashes();
    const enabled = new Set(['dreamwalk.edit', 'dreamwalk.search']);

    for (const editHash of V2_BUILTIN_HASHES['dreamwalk.edit']) {
      const storedV2: Record<string, string> = {
        'dreamwalk.read': V2_BUILTIN_HASHES['dreamwalk.read'][0],
        'dreamwalk.edit': editHash,
        'dreamwalk.sh': V2_BUILTIN_HASHES['dreamwalk.sh'][0],
        'dreamwalk.search': V2_BUILTIN_HASHES['dreamwalk.search'][0],
      };

      const res = applyRugPullPinning(enabled, storedV2, currentHashes);
      expect(res.mutated, `v2 edit hash ${editHash} should upgrade cleanly`).toEqual([]);
      expect(res.enabled).toEqual(enabled);
      expect(res.nextHashes).toEqual(currentHashes);
    }
  });

  it('still blocks unapproved mutation (deadbeefdeadbeef) from v1, v2, or v3 hashes', () => {
    const currentHashes = getLiveV3Hashes();
    const toolNames = Object.keys(currentHashes);

    for (const name of toolNames) {
      const tampered = { ...currentHashes, [name]: 'deadbeefdeadbeef' };
      const origins: Array<Record<string, string>> = [
        { ...V1_BUILTIN_HASHES },
        {
          'dreamwalk.read': V2_BUILTIN_HASHES['dreamwalk.read'][0],
          'dreamwalk.edit': V2_BUILTIN_HASHES['dreamwalk.edit'][0],
          'dreamwalk.sh': V2_BUILTIN_HASHES['dreamwalk.sh'][0],
          'dreamwalk.search': V2_BUILTIN_HASHES['dreamwalk.search'][0],
        },
        {
          'dreamwalk.read': V2_BUILTIN_HASHES['dreamwalk.read'][0],
          'dreamwalk.edit': V2_BUILTIN_HASHES['dreamwalk.edit'][1],
          'dreamwalk.sh': V2_BUILTIN_HASHES['dreamwalk.sh'][0],
          'dreamwalk.search': V2_BUILTIN_HASHES['dreamwalk.search'][0],
        },
        { ...currentHashes },
      ];

      for (const stored of origins) {
        if (!(name in stored)) continue;
        const res = applyRugPullPinning(new Set(toolNames), stored, tampered);
        expect(res.mutated).toContain(name);
        expect(res.enabled.has(name)).toBe(false);
      }
    }
  });
});

describe('6. Option-1 runtime isolation guardrails', () => {
  it('has zero runtime imports of typebox in proxy, extension background/src, and content src', () => {
    const targets = [
      ...listFilesByExtensions(join(REPO_ROOT, 'scripts/proxy'), ['.mjs']),
      ...listFilesByExtensions(join(REPO_ROOT, 'chrome-extension/src'), ['.ts', '.tsx', '.js', '.mjs']),
      ...listFilesByExtensions(join(REPO_ROOT, 'pages/content/src'), ['.ts', '.tsx', '.js', '.mjs']),
    ];
    expect(targets.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of targets) {
      const found = findRuntimeTypeboxImports(readFileSync(file, 'utf8'));
      for (const hit of found) {
        violations.push(`${file.slice(REPO_ROOT.length + 1)}: ${hit}`);
      }
    }
    expect(violations).toEqual([]);
  });
});
