import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as schemaSanitizer from '../../packages/core-protocol/src/schema-sanitizer';
import * as callGate from '../../chrome-extension/src/background/callGate';
import { normalizeToolsFromPrimitives } from '../../chrome-extension/src/mcpclient/index';
import { updateToolEnablement } from '../../chrome-extension/src/background/tool-enablement';
import { BUILTIN_TOOLS } from '../../scripts/proxy/builtin-tools.mjs';

type NormalizeToolRecordFn = (raw: unknown) => Record<string, unknown> | null;
type DescribeBridgePolicyStateFn = (input: {
  bridgeMode?: string;
  bridgePolicies?: unknown;
  trustedBridges?: unknown;
  allowedTools?: unknown;
}) => string;

const SERVER_A = 'sse:http://127.0.0.1:3006/sse';
const SERVER_B = 'sse:http://127.0.0.1:4000/sse';
const HASH_A = 'a'.repeat(16);
const HASH_B = 'b'.repeat(16);
const HASH_BROWSER = 'c'.repeat(16);

describe('Phase 6 · #8 Canonical tool definitions & outputSchema hashing', () => {
  it('keeps the exact existing hash without outputSchema and changes when outputSchema is added or mutated', () => {
    const base = { name: 'echo', description: 'Việt 🦀' };
    expect(schemaSanitizer.toolDefinitionHash(base)).toBe('8b2cea1685c6a406');

    const withOutputV1 = {
      ...base,
      outputSchema: { type: 'object', properties: { text: { type: 'string' } } },
    };
    const withOutputV2 = {
      ...base,
      outputSchema: { type: 'object', properties: { text: { type: 'number' } } },
    };

    const hBase = schemaSanitizer.toolDefinitionHash(base);
    const hV1 = schemaSanitizer.toolDefinitionHash(
      withOutputV1 as Parameters<typeof schemaSanitizer.toolDefinitionHash>[0],
    );
    const hV2 = schemaSanitizer.toolDefinitionHash(
      withOutputV2 as Parameters<typeof schemaSanitizer.toolDefinitionHash>[0],
    );

    expect(hV1).not.toBe(hBase);
    expect(hV2).not.toBe(hV1);
    expect(hV2).not.toBe(hBase);
  });

  it('normalizeToolRecord normalizes inputSchema, input_schema, and JSON-string schema into canonical object + JSON string', () => {
    const normalizeToolRecord = (schemaSanitizer as Record<string, unknown>).normalizeToolRecord as
      NormalizeToolRecordFn | undefined;
    expect(typeof normalizeToolRecord).toBe('function');

    const schemaObj = { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] };
    const outputObj = { type: 'object', properties: { echoed: { type: 'string' } } };
    const annotations = { readOnlyHint: true };

    const fromInputSchema = normalizeToolRecord!({
      name: 'sample.echo',
      description: 'Echoes text',
      inputSchema: schemaObj,
      outputSchema: outputObj,
      annotations,
      providerId: 'sample',
    });
    expect(fromInputSchema).toEqual({
      name: 'sample.echo',
      description: 'Echoes text',
      input_schema: schemaObj,
      schema: JSON.stringify(schemaObj),
      outputSchema: outputObj,
      annotations,
      providerId: 'sample',
    });

    const fromSnakeCase = normalizeToolRecord!({
      name: 'sample.echo',
      description: 'Echoes text',
      input_schema: schemaObj,
    });
    expect(fromSnakeCase?.input_schema).toEqual(schemaObj);
    expect(typeof fromSnakeCase?.input_schema).toBe('object');
    expect(fromSnakeCase?.schema).toBe(JSON.stringify(schemaObj));

    const fromJsonString = normalizeToolRecord!({
      name: 'sample.echo',
      description: 'Echoes text',
      schema: JSON.stringify(schemaObj),
    });
    expect(fromJsonString?.input_schema).toEqual(schemaObj);
    expect(typeof fromJsonString?.input_schema).toBe('object');
    expect(fromJsonString?.schema).toBe(JSON.stringify(schemaObj));

    const fromMalformedString = normalizeToolRecord!({
      name: 'sample.echo',
      description: 'Bad schema',
      schema: '{not valid json',
    });
    expect(typeof fromMalformedString?.input_schema).toBe('object');
    expect(fromMalformedString?.input_schema).not.toBe('{not valid json');
  });

  it('normalizeToolsFromPrimitives preserves outputSchema on normalized tools', () => {
    const outputSchema = {
      type: 'object',
      properties: { result: { type: 'string' } },
      required: ['result'],
    };
    const [tool] = normalizeToolsFromPrimitives([
      {
        type: 'tool',
        value: {
          name: 'sample.echo',
          description: 'Echo tool',
          inputSchema: { type: 'object', properties: { message: { type: 'string' } } },
          outputSchema,
          annotations: { readOnlyHint: true },
        },
      },
    ]);

    expect(tool.name).toBe('sample.echo');
    expect(tool.outputSchema).toEqual(outputSchema);
    expect(typeof tool.input_schema).toBe('object');
    expect(tool.schema).toBe(JSON.stringify(tool.input_schema));
  });
});

describe('Phase 6 · #9 Provider/endpoint-scoped enablement & rug-pull pinning', () => {
  let data: Record<string, unknown>;

  beforeEach(() => {
    data = {};
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: async (keys?: string | string[] | Record<string, unknown>) => {
            if (!keys) return { ...data };
            if (typeof keys === 'string') return keys in data ? { [keys]: data[keys] } : {};
            if (Array.isArray(keys)) {
              return Object.fromEntries(keys.filter(k => k in data).map(k => [k, data[k]]));
            }
            const out: Record<string, unknown> = { ...keys };
            for (const k of Object.keys(keys)) {
              if (k in data) out[k] = data[k];
            }
            return out;
          },
          set: vi.fn(async (values: Record<string, unknown>) => {
            Object.assign(data, values);
          }),
          remove: vi.fn(async (keys: string | string[]) => {
            for (const k of Array.isArray(keys) ? keys : [keys]) {
              delete data[k];
            }
          }),
        },
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('isolates disabled state and rug-pull hashes per remote scopeKey', async () => {
    await updateToolEnablement({ scopeKey: SERVER_A, hashes: { 'sample.echo': HASH_A } });
    const afterDisableA = await updateToolEnablement({
      scopeKey: SERVER_A,
      names: ['sample.echo'],
      enabled: false,
    });
    expect(afterDisableA).not.toContain('sample.echo');

    // Switch to Server B with a different hash for the same tool name: must NOT rug-pull disable.
    const onServerB = await updateToolEnablement({
      scopeKey: SERVER_B,
      hashes: { 'sample.echo': HASH_B },
    });
    expect(onServerB).toContain('sample.echo');

    // Switch back to Server A: sample.echo must remain disabled.
    const backOnServerA = await updateToolEnablement({
      scopeKey: SERVER_A,
      hashes: { 'sample.echo': HASH_A },
    });
    expect(backOnServerA).not.toContain('sample.echo');
  });

  it('keeps local browser tools in local:browser scope across remote MCP server switches', async () => {
    await updateToolEnablement({
      scopeKey: SERVER_A,
      hashes: { 'sample.echo': HASH_A, browser_list_tabs: HASH_BROWSER },
    });
    const afterDisableBrowser = await updateToolEnablement({
      scopeKey: SERVER_A,
      names: ['browser_list_tabs'],
      enabled: false,
    });
    expect(afterDisableBrowser).not.toContain('browser_list_tabs');
    expect(afterDisableBrowser).toContain('sample.echo');

    // Switch to Server B: browser_list_tabs stays disabled, while remote sample.echo is enabled.
    const onServerB = await updateToolEnablement({
      scopeKey: SERVER_B,
      hashes: { 'sample.echo': HASH_B, browser_list_tabs: HASH_BROWSER },
    });
    expect(onServerB).not.toContain('browser_list_tabs');
    expect(onServerB).toContain('sample.echo');

    const byScope = data.mcp_tool_preferences_by_scope as Record<string, unknown> | undefined;
    expect(byScope?.['local:browser']).toBeDefined();
    expect(byScope?.[SERVER_A]).toBeDefined();
    expect(byScope?.[SERVER_B]).toBeDefined();
  });

  it('migrates legacy flat keys into the first remote scope without breaking flat-mode callers', async () => {
    data = {
      mcp_tool_enablement: ['sample.keep'],
      mcp_tool_known: ['sample.keep', 'sample.echo'],
      mcp_tool_hashes: { 'sample.keep': HASH_A, 'sample.echo': HASH_A },
    };

    // First scoped refresh inherits legacy flat state for Server A.
    const onServerA = await updateToolEnablement({
      scopeKey: SERVER_A,
      hashes: { 'sample.keep': HASH_A, 'sample.echo': HASH_A },
    });
    expect(onServerA).toContain('sample.keep');
    expect(onServerA).not.toContain('sample.echo');

    // A different Server B must NOT inherit Server A's legacy disabled state or rug-pull hashes.
    const onServerB = await updateToolEnablement({
      scopeKey: SERVER_B,
      hashes: { 'sample.echo': HASH_B },
    });
    expect(onServerB).toContain('sample.echo');

    // Flat-mode caller (no scopeKey) still works.
    const flatResult = await updateToolEnablement({ names: ['flat_tool'], enabled: true });
    expect(flatResult).toContain('flat_tool');
  });

  it('preserves known: null on legacy migration without mcp_tool_known so disabled remote tools stay disabled', async () => {
    data = {
      mcp_tool_enablement: ['toolA'],
    };

    const enabled = await updateToolEnablement({
      scopeKey: SERVER_A,
      hashes: { toolA: HASH_A, toolB: HASH_B },
    });
    expect(enabled).toEqual(['toolA']);

    const byScope = data.mcp_tool_preferences_by_scope as Record<
      string,
      { enabled: string[]; known: string[] | null; hashes: Record<string, string> }
    >;
    expect(byScope[SERVER_A].known).toEqual(expect.arrayContaining(['toolA', 'toolB']));
    expect(byScope[SERVER_A].known).toHaveLength(2);
    expect(byScope['local:browser'].known).toBeNull();
  });

  it('preserves known: null for local:browser migration without mcp_tool_known so disabled browser tools stay disabled', async () => {
    data = {
      mcp_tool_enablement: ['browser_list_tabs'],
    };

    // First scoped refresh only lists remote tools: local:browser must retain known: null.
    await updateToolEnablement({
      scopeKey: SERVER_A,
      hashes: { 'sample.echo': HASH_A },
    });
    const byScopeBefore = data.mcp_tool_preferences_by_scope as Record<
      string,
      { enabled: string[]; known: string[] | null; hashes: Record<string, string> }
    >;
    expect(byScopeBefore['local:browser'].known).toBeNull();

    // Later browser tool refresh treats overlapping stored browser_list_tabs as explicit subset.
    const afterBrowserRefresh = await updateToolEnablement({
      scopeKey: SERVER_A,
      hashes: { browser_list_tabs: HASH_BROWSER, browser_read_tab: HASH_B },
    });
    expect(afterBrowserRefresh).toContain('browser_list_tabs');
    expect(afterBrowserRefresh).not.toContain('browser_read_tab');

    const byScopeAfter = data.mcp_tool_preferences_by_scope as Record<
      string,
      { enabled: string[]; known: string[] | null; hashes: Record<string, string> }
    >;
    expect(byScopeAfter['local:browser'].known).toEqual(
      expect.arrayContaining(['browser_list_tabs', 'browser_read_tab']),
    );
    expect(byScopeAfter['local:browser'].known).toHaveLength(2);
  });

  it('awaits waitForInitialization() before reading activeRemoteScopeKey() in mcp:tool-enablement handler', () => {
    const src = readFileSync(resolve(process.cwd(), 'chrome-extension/src/background/index.ts'), 'utf8');
    const match = src.match(/if \(message\.type === 'mcp:tool-enablement'\) \{[\s\S]*?return true;\s*\}/);
    expect(match).not.toBeNull();
    const handler = match![0];
    const initIdx = handler.indexOf('waitForInitialization()');
    const scopeIdx = handler.indexOf('activeRemoteScopeKey()');
    expect(initIdx).toBeGreaterThan(-1);
    expect(scopeIdx).toBeGreaterThan(initIdx);
    expect(handler).toMatch(
      /waitForInitialization\(\)\s*\.then\(\(\) => updateToolEnablement\(message\.change,\s*activeRemoteScopeKey\(\)\)\)/,
    );
  });

  it('upgrades pinned v1 builtin hashes to v2 on legacy migration and scoped refresh while disabling mutated third-party tools', async () => {
    const v1Hashes = {
      'dreamwalk.read': 'df3e535507b7fe76',
      'dreamwalk.edit': '5a9d60996e1c9a3a',
      'dreamwalk.sh': '395629d00c413ea6',
      'dreamwalk.search': 'bd611ac48779403d',
    };
    const liveV2Hashes = Object.fromEntries(
      BUILTIN_TOOLS.map(t => [
        `dreamwalk.${t.name}`,
        schemaSanitizer.toolDefinitionHash({
          name: `dreamwalk.${t.name}`,
          description: t.description,
          inputSchema: t.inputSchema,
          annotations: t.annotations,
          ...(t.outputSchema ? { outputSchema: t.outputSchema } : {}),
        }),
      ]),
    );
    const incoming = { ...liveV2Hashes, 'sample.echo': HASH_B };
    const storedEnabled = ['dreamwalk.read', 'dreamwalk.edit', 'dreamwalk.search', 'sample.echo'];
    const storedKnown = ['dreamwalk.read', 'dreamwalk.edit', 'dreamwalk.sh', 'dreamwalk.search', 'sample.echo'];
    const storedHashes = { ...v1Hashes, 'sample.echo': HASH_A };

    // Case 1: scoped legacy migration from flat keys
    data = {
      mcp_tool_enablement: [...storedEnabled],
      mcp_tool_known: [...storedKnown],
      mcp_tool_hashes: { ...storedHashes },
    };
    const migrated = await updateToolEnablement({ scopeKey: SERVER_A, hashes: incoming });
    expect(migrated).toEqual(expect.arrayContaining(['dreamwalk.read', 'dreamwalk.edit', 'dreamwalk.search']));
    expect(migrated).not.toContain('dreamwalk.sh');
    expect(migrated).not.toContain('sample.echo');
    const migratedPrefs = data.mcp_tool_preferences_by_scope as Record<
      string,
      { enabled: string[]; known: string[] | null; hashes: Record<string, string> }
    >;
    expect(migratedPrefs[SERVER_A].hashes).toMatchObject(liveV2Hashes);

    // Case 2: already-scoped refresh
    data = {
      mcp_tool_migrated_scope: SERVER_A,
      mcp_tool_active_scope: SERVER_A,
      mcp_tool_preferences_by_scope: {
        [SERVER_A]: {
          enabled: [...storedEnabled],
          known: [...storedKnown],
          hashes: { ...storedHashes },
        },
      },
    };
    const refreshed = await updateToolEnablement({ scopeKey: SERVER_A, hashes: incoming });
    expect(refreshed).toEqual(expect.arrayContaining(['dreamwalk.read', 'dreamwalk.edit', 'dreamwalk.search']));
    expect(refreshed).not.toContain('dreamwalk.sh');
    expect(refreshed).not.toContain('sample.echo');
    const refreshedPrefs = data.mcp_tool_preferences_by_scope as Record<
      string,
      { enabled: string[]; known: string[] | null; hashes: Record<string, string> }
    >;
    expect(refreshedPrefs[SERVER_A].hashes).toMatchObject(liveV2Hashes);
  });
});

describe('Phase 6 · #10 Explicit grant state & cross-mode prefix isolation', () => {
  it('describeBridgePolicyState distinguishes explicit_policy, legacy_policy, local_default_deny, and no_policy', () => {
    const describeBridgePolicyState = (callGate as Record<string, unknown>).describeBridgePolicyState as
      DescribeBridgePolicyStateFn | undefined;
    expect(typeof describeBridgePolicyState).toBe('function');

    expect(
      describeBridgePolicyState!({
        bridgeMode: 'sse',
        bridgePolicies: { sse: { trusted: false, allowedTools: [] } },
      }),
    ).toBe('explicit_policy');

    expect(
      describeBridgePolicyState!({
        bridgeMode: 'loopback',
        bridgePolicies: { loopback: { trusted: true, allowedTools: ['sample.echo'] } },
      }),
    ).toBe('explicit_policy');

    expect(
      describeBridgePolicyState!({
        bridgeMode: 'sse',
        trustedBridges: ['sse'],
      }),
    ).toBe('legacy_policy');

    expect(
      describeBridgePolicyState!({
        bridgeMode: 'loopback',
      }),
    ).toBe('local_default_deny');

    expect(
      describeBridgePolicyState!({
        bridgeMode: 'native',
      }),
    ).toBe('local_default_deny');

    expect(
      describeBridgePolicyState!({
        bridgeMode: 'sse',
      }),
    ).toBe('no_policy');
  });

  it('rejects wrong-mode allowlist prefixes in normalizeBridgePolicy and evaluateCallGate', () => {
    const normalized = (
      callGate.normalizeBridgePolicy as (raw: unknown, mode?: string) => callGate.BridgePolicy | undefined
    )({ trusted: false, allowedTools: ['sse:sample.echo', 'loopback:sample.ok', 'sample.bare'] }, 'loopback');
    expect(normalized?.allowedTools).not.toContain('sse:sample.echo');
    expect(normalized?.allowedTools).toEqual(expect.arrayContaining(['loopback:sample.ok', 'sample.bare']));

    const base = {
      toolName: 'sample.echo',
      automated: true,
      commandGuardrail: true,
      readOnly: true,
      destructive: false,
      bridgeMode: 'loopback',
      storedEnablement: ['sample.echo'],
    };

    expect(
      callGate.evaluateCallGate({
        ...base,
        bridgePolicies: { loopback: { trusted: false, allowedTools: ['sse:sample.echo'] } },
      }).ok,
    ).toBe(false);

    expect(
      callGate.evaluateCallGate({
        ...base,
        bridgePolicies: { loopback: { trusted: false, allowedTools: ['sample.echo'] } },
      }).ok,
    ).toBe(true);

    expect(
      callGate.evaluateCallGate({
        ...base,
        bridgePolicies: { loopback: { trusted: false, allowedTools: ['loopback:sample.echo'] } },
      }).ok,
    ).toBe(true);
  });

  it('blocks automated read-only calls under explicit deny-all on sse, but permits them under no_policy', () => {
    const base = {
      toolName: 'sample.echo',
      automated: true,
      commandGuardrail: true,
      readOnly: true,
      destructive: false,
      bridgeMode: 'sse',
      storedEnablement: ['sample.echo'],
    };

    const explicitDeny = callGate.evaluateCallGate({
      ...base,
      bridgePolicies: { sse: { trusted: false, allowedTools: [] } },
    });
    expect(explicitDeny.ok).toBe(false);

    const noPolicy = callGate.evaluateCallGate(base);
    expect(noPolicy.ok).toBe(true);
  });
});
