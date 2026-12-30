import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Validator } from '@cfworker/json-schema';
import esbuild from 'esbuild';
import * as fc from 'fast-check';
import { Type } from 'typebox';
import { describe, expect, it, vi } from 'vitest';
import { defineTool, projectToolSchema } from '../../packages/core-protocol/src/define-tool';
import { EditDiscriminatedSchema } from '../../packages/core-protocol/src/schemas/builtin-tools';
import browserSchemasRaw from '../../packages/core-protocol/src/schemas/generated/browser-schemas.json';
import metaSchemasRaw from '../../packages/core-protocol/src/schemas/generated/meta-schemas.json';
import {
  coerceToolArgs,
  formatValidationError,
  validateToolArgs,
  type ArgToolLike,
} from '../../packages/core-protocol/src/tool-args';
import { formatToolSignature } from '../../packages/core-protocol/src/tool-signature';
import builtinSchemasRaw from '../../scripts/proxy/builtin-schemas.json';
import { DreamwalkServerManager } from '../../scripts/proxy/server-manager.mjs';
import { runSchemaSyncCheck } from '../../scripts/sync-tool-schemas.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');

type RawSchemaTool = {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
};

const builtinTools = builtinSchemasRaw as RawSchemaTool[];
const browserTools = [
  ...(browserSchemasRaw as { read: RawSchemaTool[]; act: RawSchemaTool[] }).read,
  ...(browserSchemasRaw as { read: RawSchemaTool[]; act: RawSchemaTool[] }).act,
];
const metaTools = metaSchemasRaw as RawSchemaTool[];

function getTool(list: RawSchemaTool[], name: string): ArgToolLike {
  const found = list.find(t => t.name === name);
  if (!found) throw new Error(`Missing fixture schema for tool "${name}"`);
  return found;
}

const editTool = getTool(builtinTools, 'edit');
const readTool = getTool(builtinTools, 'read');
const shTool = getTool(builtinTools, 'sh');
const searchTool = getTool(builtinTools, 'search');
const browserNavigateTool = getTool(browserTools, 'browser_navigate');
const browserWaitTool = getTool(browserTools, 'browser_wait');
const browserInteractTool = getTool(browserTools, 'browser_interact_tab');
const toolLookupTool = getTool(metaTools, 'tool_lookup');
const getToolSchemaTool = getTool(metaTools, 'get_tool_schema');
const getToolResultRangeTool = getTool(metaTools, 'get_tool_result_range');
const batchCallTool = getTool(metaTools, 'batch_call');

function projectedEditUnionTool(): ArgToolLike {
  const def = defineTool({
    name: 'edit_union',
    description: 'Edit tool backed by a pure root union schema.',
    parameters: EditDiscriminatedSchema,
    execute: () => ({}),
  });
  return projectToolSchema(def);
}

type ToolArgsGateModule = {
  coerceToolArgs: (tool: ArgToolLike | undefined, args: unknown) => Record<string, unknown>;
  validateToolArgs: (tool: ArgToolLike | undefined, args: unknown) => Array<{ key: string; message: string }>;
  formatValidationError: (tool: ArgToolLike, issues: Array<{ key: string; message: string }>) => string;
};

async function loadToolArgsGate(): Promise<ToolArgsGateModule> {
  const modPath = '../../scripts/proxy/tool-args-gate.mjs';
  return (await import(/* @vite-ignore */ modPath)) as ToolArgsGateModule;
}

describe('deep recursive coercion (coerceToolArgs)', () => {
  it('unwraps stringified JSON objects and arrays recursively while leaving malformed/raw strings safe', () => {
    const tool: ArgToolLike = {
      name: 't.json_unwrap',
      input_schema: {
        type: 'object',
        properties: {
          config: {
            type: 'object',
            properties: {
              retries: { type: 'integer' },
              flag: { type: 'boolean' },
              opt: { type: 'string' },
            },
          },
          ids: {
            type: 'array',
            items: { type: 'integer' },
          },
          tags: {
            type: 'array',
            items: { type: 'string' },
          },
        },
      },
    };

    const out = coerceToolArgs(tool, {
      config: '{"retries":"3","flag":"true","opt":null}',
      ids: '["1","2"]',
      tags: 'raw',
    });

    expect(out).toEqual({
      config: { retries: 3, flag: true },
      ids: [1, 2],
      tags: ['raw'],
    });
    expect('opt' in (out.config as Record<string, unknown>)).toBe(false);

    const malformed = coerceToolArgs(tool, {
      config: '{bad',
      ids: '[1,2',
    });
    expect(malformed.config).toBe('{bad');
    expect(malformed.ids).toEqual(['[1,2']);
  });

  it('coerces nested objects, arrays of objects (browser_interact_tab.actions), and prefixItems tuples', () => {
    const interactOut = coerceToolArgs(browserInteractTool, {
      tabId: '7',
      actions: [
        {
          action: 'press',
          index: '3',
          timeout: '5000',
          modifiers: 'ctrl',
          value: null,
        },
      ],
    });

    expect(interactOut).toEqual({
      tabId: 7,
      actions: [
        {
          action: 'press',
          index: 3,
          timeout: 5000,
          modifiers: ['ctrl'],
        },
      ],
    });
    const firstStep = (interactOut.actions as Array<Record<string, unknown>>)[0]!;
    expect('value' in firstStep).toBe(false);

    const tupleTool: ArgToolLike = {
      name: 't.tuple',
      input_schema: {
        type: 'object',
        properties: {
          pair: {
            type: 'array',
            prefixItems: [{ type: 'integer' }, { type: 'boolean' }, { type: 'string' }],
            items: false,
          },
        },
      },
    };

    expect(coerceToolArgs(tupleTool, { pair: ['42', 'false', 99] })).toEqual({
      pair: [42, false, '99'],
    });
  });

  it('coerces arguments for pure root-union schemas without top-level properties', () => {
    const unionTool = projectedEditUnionTool();
    const out = coerceToolArgs(unionTool, {
      path: 123,
      mode: 'hashline',
      snapshot: 'A7F29C81D402',
      patch: 'CUT 1.=1',
      content: null,
    });

    expect(out).toEqual({
      path: '123',
      mode: 'hashline',
      snapshot: 'A7F29C81D402',
      patch: 'CUT 1.=1',
    });
    expect('content' in out).toBe(false);
  });

  it('preserves idempotence, input immutability, and nested __proto__ safety', () => {
    const tool: ArgToolLike = {
      name: 't.nested_safe',
      input_schema: {
        type: 'object',
        properties: {
          nested: {
            type: 'object',
            properties: {
              count: { type: 'integer' },
              items: { type: 'array', items: { type: 'boolean' } },
            },
          },
        },
      },
    };

    const raw = JSON.parse('{"nested":{"count":"4","items":"true","__proto__":{"polluted":true}}}');
    const snapshot = JSON.stringify(raw);

    const once = coerceToolArgs(tool, raw);
    const twice = coerceToolArgs(tool, once);

    expect(JSON.stringify(raw)).toBe(snapshot);
    expect(twice).toEqual(once);
    const nested = once.nested as Record<string, unknown>;
    expect(nested.count).toBe(4);
    expect(nested.items).toEqual([true]);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(nested, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(nested, '__proto__')?.value).toEqual({ polluted: true });
  });

  it('leaves ambiguous scalar unions uncoerced', () => {
    const tool: ArgToolLike = {
      name: 't.ambiguous',
      input_schema: {
        type: 'object',
        properties: {
          a: { anyOf: [{ type: 'integer' }, { type: 'string' }] },
          b: { oneOf: [{ type: 'boolean' }, { type: 'string' }] },
          c: { type: ['string', 'number'] },
        },
      },
    };

    expect(coerceToolArgs(tool, { a: '42', b: 'true', c: 123 })).toEqual({
      a: '42',
      b: 'true',
      c: 123,
    });
    expect(coerceToolArgs(tool, { a: '42', b: 'true', c: '456' })).toEqual({
      a: '42',
      b: 'true',
      c: '456',
    });
  });
});

describe('deep recursive validation (validateToolArgs)', () => {
  it('enforces additionalProperties: false with typo hints and no suggestion for unrelated keys', () => {
    const readIssues = validateToolArgs(readTool, { path: 'a.ts', maxBytes: 1024 });
    expect(readIssues.map(i => i.message)).toContain(
      'Remove unexpected parameter "maxBytes" — did you mean "max_bytes"?',
    );

    const searchIssues = validateToolArgs(searchTool, { query: 'foo', caseSensitive: false });
    expect(searchIssues.some(i => i.message.includes('did you mean "case_sensitive"'))).toBe(true);

    const onlySnakeCallIdTool: ArgToolLike = {
      name: 't.call',
      input_schema: {
        type: 'object',
        required: ['call_id'],
        properties: {
          call_id: { type: 'string' },
        },
        additionalProperties: false,
      },
    };
    const callIdIssues = validateToolArgs(onlySnakeCallIdTool, { call_id: 'c1', callId: 'c1' });
    expect(callIdIssues.some(i => i.message.includes('did you mean "call_id"'))).toBe(true);

    const unrelatedIssues = validateToolArgs(readTool, { path: 'a.ts', zzz_bogus: 1 });
    expect(unrelatedIssues.map(i => i.message)).toContain('Remove unexpected parameter "zzz_bogus".');
    expect(unrelatedIssues.some(i => i.message.includes('did you mean'))).toBe(false);
  });

  it('validates schema-valued additionalProperties entries', () => {
    const recordTool: ArgToolLike = {
      name: 't.record',
      input_schema: {
        type: 'object',
        properties: {},
        additionalProperties: { type: 'integer', minimum: 1 },
      },
    };

    expect(validateToolArgs(recordTool, { ok: 3 })).toEqual([]);
    const issues = validateToolArgs(recordTool, { extra: 'bad' });
    expect(issues.length).toBeGreaterThan(0);
    expect(issues[0]!.key).toBe('extra');
    expect(issues[0]!.message).toContain('integer');
  });

  it('validates numeric bounds, string bounds, pattern (skipping invalid upstream regex), array bounds, const (-0 vs 0), and prefixItems + items: false', () => {
    const boundsTool: ArgToolLike = {
      name: 't.bounds',
      input_schema: {
        type: 'object',
        properties: {
          num: { type: 'number', minimum: 1, maximum: 10 },
          exNum: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 5 },
          str: { type: 'string', minLength: 2, maxLength: 5 },
          pat: { type: 'string', pattern: '^[a-z]+$' },
          badUpstreamPat: { type: 'string', pattern: '[' },
          arr: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 2 },
          zeroConst: { type: 'number', const: 0 },
          pair: {
            type: 'array',
            prefixItems: [{ type: 'integer' }, { type: 'string' }],
            items: false,
          },
        },
      },
    };

    expect(
      validateToolArgs(boundsTool, {
        num: 5,
        exNum: 2.5,
        str: 'abc',
        pat: 'abc',
        badUpstreamPat: 'anything',
        arr: ['x'],
        zeroConst: 0,
        pair: [1, 'ok'],
      }),
    ).toEqual([]);

    expect(validateToolArgs(boundsTool, { num: 0 })[0]?.key).toBe('num');
    expect(validateToolArgs(boundsTool, { num: 11 })[0]?.key).toBe('num');
    expect(validateToolArgs(boundsTool, { exNum: 0 })[0]?.key).toBe('exNum');
    expect(validateToolArgs(boundsTool, { exNum: 5 })[0]?.key).toBe('exNum');
    expect(validateToolArgs(boundsTool, { str: 'a' })[0]?.key).toBe('str');
    expect(validateToolArgs(boundsTool, { str: 'abcdef' })[0]?.key).toBe('str');
    expect(validateToolArgs(boundsTool, { pat: '123' })[0]?.key).toBe('pat');
    expect(() => validateToolArgs(boundsTool, { badUpstreamPat: 'abc' })).not.toThrow();
    expect(validateToolArgs(boundsTool, { badUpstreamPat: 'abc' })).toEqual([]);
    expect(validateToolArgs(boundsTool, { arr: [] })[0]?.key).toBe('arr');
    expect(validateToolArgs(boundsTool, { arr: ['a', 'b', 'c'] })[0]?.key).toBe('arr');
    expect(validateToolArgs(boundsTool, { zeroConst: -0 }).length).toBeGreaterThan(0);
    expect(validateToolArgs(boundsTool, { pair: [1, 'ok', 'extra'] }).length).toBeGreaterThan(0);
    expect(validateToolArgs(boundsTool, { pair: ['nope', 'ok'] })[0]?.key).toBe('pair[0]');
  });

  it('reports accurate nested paths for object and array validation errors', () => {
    const configTool: ArgToolLike = {
      name: 't.nested',
      input_schema: {
        type: 'object',
        properties: {
          config: {
            type: 'object',
            properties: {
              retries: { type: 'integer', minimum: 0 },
            },
          },
        },
      },
    };

    const configIssues = validateToolArgs(configTool, { config: { retries: -1 } });
    expect(configIssues.length).toBe(1);
    expect(configIssues[0]!.key).toBe('config.retries');
    expect(configIssues[0]!.message).toContain('config.retries');

    const actionIssues = validateToolArgs(browserInteractTool, {
      tabId: 1,
      actions: [
        { action: 'click', index: 1 },
        { action: 'wait', wait: 'ms', timeout: 25_000 },
      ],
    });
    expect(actionIssues.some(i => i.key === 'actions[1].timeout' && i.message.includes('actions[1].timeout'))).toBe(
      true,
    );
  });

  it('never leaks secret invalid values in ValidationIssue messages or formatValidationError', () => {
    const secretTool: ArgToolLike = {
      name: 't.secrets',
      input_schema: {
        type: 'object',
        properties: {
          pat: { type: 'string', pattern: '^[A-F0-9]{12}$' },
          mode: { type: 'string', enum: ['fast', 'slow'] },
          tag: { type: 'string', const: 'expected' },
          obj: { type: 'string' },
        },
      },
    };

    const issues = validateToolArgs(secretTool, {
      pat: 'SECRET_PATTERN_VAL_999',
      mode: 'SECRET_ENUM_999',
      tag: 'SECRET_CONST_999',
      obj: { nested: 'SECRET_OBJ_999' },
    });
    expect(issues.length).toBe(4);

    const formatted = formatValidationError(secretTool, issues);
    for (const secret of ['SECRET_PATTERN_VAL_999', 'SECRET_ENUM_999', 'SECRET_CONST_999', 'SECRET_OBJ_999']) {
      for (const issue of issues) {
        expect(issue.message).not.toContain(secret);
      }
      expect(formatted).not.toContain(secret);
    }
  });

  it('performs discriminator-aware oneOf/anyOf validation on edit', () => {
    expect(
      validateToolArgs(editTool, {
        path: 'a.ts',
        mode: 'hashline',
        snapshot: 'A7F29C81D402',
        patch: 'CUT 1.=1',
      }),
    ).toEqual([]);
    expect(
      validateToolArgs(editTool, {
        path: 'a.ts',
        snapshot: 'A7F29C81D402',
        patch: 'CUT 1.=1',
      }),
    ).toEqual([]);
    expect(validateToolArgs(editTool, { path: 'a.ts', mode: 'write', content: 'hi' })).toEqual([]);
    expect(validateToolArgs(editTool, { path: 'a.ts', mode: 'append', content: 'hi' })).toEqual([]);

    const hashlineWithContent = validateToolArgs(editTool, {
      path: 'a.ts',
      mode: 'hashline',
      snapshot: 'A7F29C81D402',
      patch: 'CUT 1.=1',
      content: 'oops',
    });
    expect(hashlineWithContent.length).toBeGreaterThan(0);
    expect(hashlineWithContent.some(i => i.key === 'content')).toBe(true);
    expect(hashlineWithContent.length).toBeLessThanOrEqual(2);

    const omittedModeMissing = validateToolArgs(editTool, { path: 'a.ts' });
    expect(omittedModeMissing.some(i => i.key === 'snapshot' || i.message.includes('snapshot'))).toBe(true);
    expect(omittedModeMissing.some(i => i.key === 'patch' || i.message.includes('patch'))).toBe(true);

    const badSnapshot = validateToolArgs(editTool, {
      path: 'a.ts',
      mode: 'hashline',
      snapshot: 'SECRET_BAD_SNAP_999',
      patch: 'CUT 1.=1',
    });
    expect(badSnapshot.some(i => i.key === 'snapshot' && i.message.includes('/^[A-F0-9]{12}$/'))).toBe(true);
    expect(badSnapshot.every(i => !i.message.includes('SECRET_BAD_SNAP_999'))).toBe(true);

    const writeWithSnapshot = validateToolArgs(editTool, {
      path: 'a.ts',
      mode: 'write',
      content: 'hi',
      snapshot: 'A7F29C81D402',
    });
    expect(writeWithSnapshot.some(i => i.key === 'snapshot')).toBe(true);
  });

  it('performs discriminator-aware validation on browser_interact_tab across all 6 step kinds', () => {
    expect(
      validateToolArgs(browserInteractTool, {
        tabId: 1,
        actions: [
          { action: 'click', index: 1 },
          { action: 'fill', selector: '#q', value: 'hello' },
          { action: 'scroll', value: 'bottom' },
          { action: 'press', value: 'Enter', modifiers: ['ctrl'] },
          { action: 'get', index: 2, get: 'attr', attr: 'href' },
          { action: 'wait', wait: 'selector', value: '.done', timeout: 5000 },
        ],
      }),
    ).toEqual([]);

    expect(
      validateToolArgs(browserInteractTool, {
        tabId: 1,
        action: 'click',
        index: 1,
      }),
    ).toEqual([]);

    const wrongAttr = validateToolArgs(browserInteractTool, {
      tabId: 1,
      actions: [
        { action: 'click', index: 0 },
        { action: 'click', index: 1, attr: 'href' },
      ],
    });
    expect(wrongAttr.some(i => i.key === 'actions[1].attr')).toBe(true);

    const missingGet = validateToolArgs(browserInteractTool, {
      tabId: 1,
      actions: [{ action: 'get', index: 0 }],
    });
    expect(missingGet.some(i => i.key === 'actions[0].get')).toBe(true);

    const mixedConflict = validateToolArgs(browserInteractTool, {
      tabId: 1,
      actions: [{ action: 'click', index: 0 }],
      action: 'click',
    });
    expect(mixedConflict.length).toBeGreaterThan(0);

    const emptyActions = validateToolArgs(browserInteractTool, { tabId: 1, actions: [] });
    expect(emptyActions.some(i => i.key === 'actions' && /at least 1|minItems/i.test(i.message))).toBe(true);

    const tooManyActions = validateToolArgs(browserInteractTool, {
      tabId: 1,
      actions: Array.from({ length: 26 }, () => ({ action: 'click', index: 0 })),
    });
    expect(tooManyActions.some(i => i.key === 'actions' && /at most 25|maxItems/i.test(i.message))).toBe(true);
  });

  it('validates browser_navigate, browser_wait, get_tool_schema, get_tool_result_range, batch_call, and property unions', () => {
    const navMissing = validateToolArgs(browserNavigateTool, { tabId: 1 });
    expect(navMissing.length).toBeGreaterThan(0);
    expect(navMissing.some(i => i.message.includes('url') && i.message.includes('action'))).toBe(true);

    const navConflict = validateToolArgs(browserNavigateTool, {
      tabId: 1,
      url: 'https://a.com',
      action: 'reload',
    });
    expect(navConflict.length).toBeGreaterThan(0);

    const waitMissingValue = validateToolArgs(browserWaitTool, { tabId: 1, wait: 'selector' });
    expect(waitMissingValue.some(i => i.key === 'value')).toBe(true);

    const waitLoadValue = validateToolArgs(browserWaitTool, { tabId: 1, wait: 'load', value: 'x' });
    expect(waitLoadValue.some(i => i.key === 'value')).toBe(true);

    expect(validateToolArgs(browserWaitTool, { tabId: 1, wait: 'ms' })).toEqual([]);

    const schemaEmpty = validateToolArgs(getToolSchemaTool, {});
    expect(schemaEmpty.some(i => i.message.includes('names') && i.message.includes('name'))).toBe(true);

    const schemaConflict = validateToolArgs(getToolSchemaTool, { names: ['a'], name: 'a' });
    expect(schemaConflict.length).toBeGreaterThan(0);

    const schemaEmptyArr = validateToolArgs(getToolSchemaTool, { names: [] });
    expect(schemaEmptyArr.some(i => i.key === 'names')).toBe(true);

    const rangeEmpty = validateToolArgs(getToolResultRangeTool, {});
    expect(rangeEmpty.some(i => i.message.includes('call_id') && i.message.includes('callId'))).toBe(true);

    const batchEmpty = validateToolArgs(batchCallTool, { calls: [] });
    expect(batchEmpty.some(i => i.key === 'calls')).toBe(true);

    const batchBadItem = validateToolArgs(batchCallTool, { calls: [{ name: '' }] });
    expect(batchBadItem.some(i => i.key === 'calls[0].name')).toBe(true);

    const batchTooMany = validateToolArgs(batchCallTool, {
      calls: Array.from({ length: 11 }, () => ({ name: 'read' })),
    });
    expect(batchTooMany.some(i => i.key === 'calls')).toBe(true);

    const propUnionTool: ArgToolLike = {
      name: 't.prop_union',
      input_schema: {
        type: 'object',
        properties: {
          flexOne: { oneOf: [{ type: 'boolean' }, { type: 'string' }] },
          flexEnum: { anyOf: [{ type: 'string' }, { type: 'number' }], enum: ['a', 'b'] },
        },
      },
    };
    expect(validateToolArgs(propUnionTool, { flexOne: 123 }).some(i => i.key === 'flexOne')).toBe(true);
    expect(validateToolArgs(propUnionTool, { flexEnum: 99 }).some(i => i.key === 'flexEnum')).toBe(true);
  });

  it('caps recursion depth beyond 20 nested levels without throwing RangeError', () => {
    let schema: Record<string, unknown> = { type: 'string' };
    let input: unknown = 'leaf';
    for (let i = 0; i < 30; i++) {
      schema = { type: 'object', properties: { child: schema } };
      input = { child: input };
    }
    const deepTool: ArgToolLike = { name: 't.deep', input_schema: schema };

    expect(() => coerceToolArgs(deepTool, input as Record<string, unknown>)).not.toThrow();
    expect(() => validateToolArgs(deepTool, input as Record<string, unknown>)).not.toThrow();
  });

  it('deduplicates identical issues and caps excessive lists in formatValidationError', () => {
    const tool: ArgToolLike = {
      name: 't.fmt',
      input_schema: {
        type: 'object',
        properties: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`p${i}`, { type: 'string' }])),
      },
    };

    const issues = [
      { key: 'p0', message: 'Provide required parameter "p0".' },
      { key: 'p0', message: 'Provide required parameter "p0".' },
      ...Array.from({ length: 11 }, (_, i) => ({
        key: `p${i + 1}`,
        message: `Provide required parameter "p${i + 1}".`,
      })),
    ];

    const formatted = formatValidationError(tool, issues);
    expect(formatted.match(/Provide required parameter "p0"\./g)?.length).toBe(1);
    expect(formatted).toMatch(/\+\d+ more/);
  });
});

describe('tool-signature const and root-union formatting', () => {
  it('renders Type.Literal const values as quoted literals', () => {
    const tool: ArgToolLike = {
      name: 't.const',
      input_schema: {
        type: 'object',
        required: ['mode'],
        properties: {
          mode: Type.Literal('hashline'),
        },
      },
    };

    expect(formatToolSignature(tool)).toContain('"hashline"');
  });

  it('renders root oneOf/anyOf union schemas concisely separated by | instead of (no params)', () => {
    const unionTool = projectedEditUnionTool();
    const sig = formatToolSignature(unionTool, { maxChars: 240 });

    expect(sig).not.toContain('(no params)');
    expect(sig).toContain('|');
    expect(sig).toContain('snapshot');
    expect(sig).toContain('content');
    expect(sig.length).toBeLessThanOrEqual(240);
  });
});

describe('property-based differential oracle (fast-check + @cfworker/json-schema 2020-12)', () => {
  const oracleTools: Array<{ tool: ArgToolLike; validArb: fc.Arbitrary<Record<string, unknown>> }> = [
    {
      tool: readTool,
      validArb: fc.record(
        {
          path: fc.string({ minLength: 1, maxLength: 32 }),
          start: fc.integer({ min: 1, max: 500 }),
          end: fc.integer({ min: 1, max: 500 }),
          hashline: fc.boolean(),
          max_bytes: fc.integer({ min: 1, max: 262_144 }),
        },
        { requiredKeys: ['path'] },
      ),
    },
    {
      tool: editTool,
      validArb: fc.oneof(
        fc.record(
          {
            path: fc.string({ minLength: 1, maxLength: 32 }),
            mode: fc.constant('hashline'),
            snapshot: fc.stringMatching(/^[A-F0-9]{12}$/),
            patch: fc.string({ maxLength: 40 }),
          },
          { requiredKeys: ['path', 'snapshot', 'patch'] },
        ),
        fc.record({
          path: fc.string({ minLength: 1, maxLength: 32 }),
          mode: fc.constantFrom('write', 'append'),
          content: fc.string({ maxLength: 40 }),
        }),
      ),
    },
    {
      tool: shTool,
      validArb: fc.record(
        {
          command: fc.string({ minLength: 1, maxLength: 40 }),
          timeout_ms: fc.integer({ min: 100, max: 300_000 }),
          cwd: fc.string({ maxLength: 20 }),
          shell: fc.string({ maxLength: 20 }),
        },
        { requiredKeys: ['command'] },
      ),
    },
    {
      tool: searchTool,
      validArb: fc.record(
        {
          query: fc.string({ minLength: 1, maxLength: 30 }),
          path: fc.string({ maxLength: 20 }),
          glob: fc.string({ maxLength: 20 }),
          case_sensitive: fc.boolean(),
          fixed_strings: fc.boolean(),
          max_results: fc.integer({ min: 1, max: 200 }),
        },
        { requiredKeys: ['query'] },
      ),
    },
    {
      tool: browserNavigateTool,
      validArb: fc.oneof(
        fc.record({ tabId: fc.integer({ min: 0, max: 999 }), url: fc.string({ minLength: 1, maxLength: 40 }) }),
        fc.record({ tabId: fc.integer({ min: 0, max: 999 }), action: fc.constantFrom('back', 'forward', 'reload') }),
      ),
    },
    {
      tool: browserWaitTool,
      validArb: fc.oneof(
        fc.record(
          {
            tabId: fc.integer({ min: 0, max: 999 }),
            wait: fc.constant('load'),
            timeout: fc.integer({ min: 0, max: 20_000 }),
          },
          { requiredKeys: ['tabId'] },
        ),
        fc.record(
          {
            tabId: fc.integer({ min: 0, max: 999 }),
            wait: fc.constantFrom('selector', 'text', 'url_substring'),
            value: fc.string({ minLength: 1, maxLength: 24 }),
            timeout: fc.integer({ min: 0, max: 20_000 }),
          },
          { requiredKeys: ['tabId', 'wait', 'value'] },
        ),
        fc.record(
          {
            tabId: fc.integer({ min: 0, max: 999 }),
            wait: fc.constant('ms'),
            value: fc.string({ minLength: 1, maxLength: 8 }),
            timeout: fc.integer({ min: 0, max: 20_000 }),
          },
          { requiredKeys: ['tabId', 'wait'] },
        ),
      ),
    },
    {
      tool: browserInteractTool,
      validArb: fc.oneof(
        fc.record({
          tabId: fc.integer({ min: 0, max: 999 }),
          actions: fc.array(
            fc.oneof(
              fc.record(
                {
                  action: fc.constantFrom('click', 'hover', 'check', 'uncheck', 'press_enter'),
                  index: fc.integer({ min: 0, max: 50 }),
                  selector: fc.string({ maxLength: 16 }),
                },
                { requiredKeys: ['action'] },
              ),
              fc.record(
                {
                  action: fc.constantFrom('fill', 'select'),
                  value: fc.string({ maxLength: 16 }),
                  index: fc.integer({ min: 0, max: 50 }),
                },
                { requiredKeys: ['action', 'value'] },
              ),
              fc.record(
                {
                  action: fc.constant('scroll'),
                  value: fc.string({ maxLength: 10 }),
                },
                { requiredKeys: ['action'] },
              ),
              fc.record(
                {
                  action: fc.constant('press'),
                  value: fc.string({ maxLength: 10 }),
                  modifiers: fc.array(fc.constantFrom('ctrl', 'shift', 'alt', 'meta'), { maxLength: 3 }),
                },
                { requiredKeys: ['action'] },
              ),
              fc.record(
                {
                  action: fc.constant('get'),
                  get: fc.constantFrom('text', 'value', 'attr', 'exists'),
                  attr: fc.string({ maxLength: 12 }),
                },
                { requiredKeys: ['action', 'get'] },
              ),
              fc.record(
                {
                  action: fc.constant('wait'),
                  wait: fc.constantFrom('selector', 'text', 'url_substring', 'ms', 'load'),
                  value: fc.string({ maxLength: 12 }),
                  timeout: fc.integer({ min: 0, max: 20_000 }),
                },
                { requiredKeys: ['action', 'wait'] },
              ),
            ),
            { minLength: 1, maxLength: 5 },
          ),
        }),
        fc.record(
          {
            tabId: fc.integer({ min: 0, max: 999 }),
            action: fc.constantFrom('click', 'fill', 'scroll', 'wait'),
            index: fc.integer({ min: 0, max: 50 }),
            value: fc.string({ maxLength: 12 }),
          },
          { requiredKeys: ['tabId', 'action'] },
        ),
      ),
    },
    {
      tool: toolLookupTool,
      validArb: fc.record(
        {
          query: fc.string({ minLength: 1, maxLength: 24 }),
          limit: fc.integer({ min: 1, max: 20 }),
        },
        { requiredKeys: ['query'] },
      ),
    },
    {
      tool: getToolSchemaTool,
      validArb: fc.oneof(
        fc.record({ name: fc.string({ minLength: 1, maxLength: 24 }) }),
        fc.record({ names: fc.array(fc.string({ minLength: 1, maxLength: 24 }), { minLength: 1, maxLength: 4 }) }),
      ),
    },
    {
      tool: getToolResultRangeTool,
      validArb: fc.oneof(
        fc.record(
          {
            call_id: fc.string({ minLength: 1, maxLength: 24 }),
            start_line: fc.integer({ min: 1, max: 200 }),
            end_line: fc.integer({ min: 1, max: 200 }),
          },
          { requiredKeys: ['call_id'] },
        ),
        fc.record(
          {
            callId: fc.string({ minLength: 1, maxLength: 24 }),
            start_line: fc.integer({ min: 1, max: 200 }),
            end_line: fc.integer({ min: 1, max: 200 }),
          },
          { requiredKeys: ['callId'] },
        ),
      ),
    },
    {
      tool: batchCallTool,
      validArb: fc.record({
        calls: fc.array(
          fc.record(
            {
              name: fc.string({ minLength: 1, maxLength: 20 }),
              arguments: fc.dictionary(fc.string({ minLength: 1, maxLength: 8 }), fc.oneof(fc.string(), fc.integer())),
            },
            { requiredKeys: ['name'] },
          ),
          { minLength: 1, maxLength: 10 },
        ),
      }),
    },
  ];

  const mutationArb = fc.oneof(
    fc.constant('drop_random_key'),
    fc.constant('add_extra_key'),
    fc.constant('corrupt_random_value'),
    fc.constant('empty_object'),
    fc.constant('keep_valid'),
  );

  function mutatePayload(
    base: Record<string, unknown>,
    mutation: string,
    keyIdx: number,
    badVal: unknown,
  ): Record<string, unknown> {
    if (mutation === 'empty_object') return {};
    const copy: Record<string, unknown> = { ...base };
    const keys = Object.keys(copy);
    if (mutation === 'add_extra_key') {
      copy.unexpected_extra_key = badVal;
      return copy;
    }
    if (mutation === 'drop_random_key' && keys.length > 0) {
      delete copy[keys[keyIdx % keys.length]!];
      return copy;
    }
    if (mutation === 'corrupt_random_value' && keys.length > 0) {
      copy[keys[keyIdx % keys.length]!] = badVal;
      return copy;
    }
    return copy;
  }

  for (const { tool, validArb } of oracleTools) {
    it(`agrees with @cfworker/json-schema (2020-12) and keeps coerceToolArgs idempotent for ${tool.name}`, async () => {
      const schema = (tool.inputSchema ?? tool.input_schema) as ConstructorParameters<typeof Validator>[0];
      const validator = new Validator(schema, '2020-12');
      const badValArb = fc.oneof(
        fc.constant(null),
        fc.constant(''),
        fc.constant(-999_999),
        fc.constant(999_999_999),
        fc.constant(true),
        fc.constant([]),
        fc.constant({ bogus: 1 }),
      );

      await fc.assert(
        fc.property(validArb, mutationArb, fc.nat(), badValArb, (base, mutation, keyIdx, badVal) => {
          const payload = mutatePayload(base, mutation, keyIdx, badVal);
          const coercedOnce = coerceToolArgs(tool, payload);
          const coercedTwice = coerceToolArgs(tool, coercedOnce);
          expect(coercedTwice).toEqual(coercedOnce);

          const expectedValid = validator.validate(payload).valid;
          const actualValid = validateToolArgs(tool, payload).length === 0;
          expect(actualValid).toBe(expectedValid);
        }),
        { numRuns: 40 },
      );
    });
  }
});

describe('Stage D — proxy parity gate (DreamwalkServerManager + tool-args-gate.mjs + sync check)', () => {
  it('runSchemaSyncCheck() includes tool-args-gate.mjs and passes cleanly', () => {
    const res = runSchemaSyncCheck();
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
    expect(res.files.some(f => f.includes('tool-args-gate.mjs'))).toBe(true);
  });

  it('scripts/proxy/tool-args-gate.mjs exists with zero external imports and zero typebox references', () => {
    const gatePath = join(REPO_ROOT, 'scripts/proxy/tool-args-gate.mjs');
    expect(existsSync(gatePath)).toBe(true);
    const src = readFileSync(gatePath, 'utf8');
    expect(src).not.toMatch(/\btypebox\b/i);

    const importMatches = [...src.matchAll(/(?:import|export)\s+[\s\S]*?\sfrom\s+['"]([^'"]+)['"]/g)];
    for (const match of importMatches) {
      const spec = match[1]!;
      expect(spec.startsWith('node:') || spec.startsWith('.')).toBe(true);
    }
  });

  it('DreamwalkServerManager rejects invalid built-in calls with -32602 without executing handler and coerces valid scalars', async () => {
    const manager = new DreamwalkServerManager({ builtinTools: true });
    const entry = manager.servers.get('dreamwalk');
    expect(entry).toBeDefined();
    const handlerSpy = vi.spyOn(entry, 'handler');

    const tmpDir = mkdtempSync(join(tmpdir(), 'dw-proxy-gate-'));
    try {
      const filePath = join(tmpDir, 'sample.txt');
      writeFileSync(filePath, 'line-1\nline-2\nline-3\n', 'utf8');

      const invalidCases = [
        { id: 1, name: 'dreamwalk.read', arguments: {} },
        { id: 2, name: 'dreamwalk.read', arguments: { path: filePath, maxBytes: 100 } },
        {
          id: 3,
          name: 'dreamwalk.edit',
          arguments: { path: filePath, mode: 'hashline', snapshot: 'A7F29C81D402', patch: 'CUT 1.=1', content: 'x' },
        },
        {
          id: 4,
          name: 'dreamwalk.edit',
          arguments: { path: filePath, mode: 'hashline', snapshot: 'BAD_SNAP', patch: 'CUT 1.=1' },
        },
        { id: 5, name: 'dreamwalk.sh', arguments: { command: 'echo hi', timeout_ms: 50 } },
      ];

      for (const tc of invalidCases) {
        const res = await manager.handleRequest({
          jsonrpc: '2.0',
          id: tc.id,
          method: 'tools/call',
          params: { name: tc.name, arguments: tc.arguments },
        });
        expect(res?.error?.code).toBe(-32602);
        expect(res?.error?.message).toContain('Expected signature:');
      }

      const nonObjectRes = await manager.handleRequest({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'dreamwalk.read', arguments: 'oops' },
      });
      expect(nonObjectRes?.error?.code).toBe(-32602);
      expect(nonObjectRes?.error?.message).toMatch(/object/i);

      expect(handlerSpy).not.toHaveBeenCalled();

      const validRes = await manager.handleRequest({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'dreamwalk.read',
          arguments: { path: filePath, start: '1', end: '2', hashline: 'false' },
        },
      });
      expect(validRes?.error).toBeUndefined();
      expect(handlerSpy).toHaveBeenCalledTimes(1);
      const text = (validRes?.result?.content as Array<{ text?: string }> | undefined)?.[0]?.text ?? '';
      expect(text).toContain('line-1');
      expect(text).toContain('line-2');
      expect(text).not.toContain('line-3');
    } finally {
      handlerSpy.mockRestore();
      await manager.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('tool-args-gate.mjs dynamically imports and matches deep coercion/validation semantics', async () => {
    const gate = await loadToolArgsGate();
    const coerced = gate.coerceToolArgs(readTool, { path: 'a.ts', start: '2', hashline: 'true' });
    expect(coerced).toEqual({ path: 'a.ts', start: 2, hashline: true });
    expect(gate.validateToolArgs(readTool, { path: 'a.ts', maxBytes: 10 }).length).toBeGreaterThan(0);
    expect(
      gate.formatValidationError(readTool, [{ key: 'path', message: 'Provide required parameter "path".' }]),
    ).toContain('Expected signature:');
  });
});

describe('CSP --disallow-code-generation-from-strings subprocess verification', () => {
  it('runs bundled tool-args.ts and proxy tool-args-gate.mjs without eval/new Function', () => {
    const result = esbuild.buildSync({
      entryPoints: [join(REPO_ROOT, 'packages/core-protocol/src/tool-args.ts')],
      bundle: true,
      format: 'esm',
      platform: 'node',
      write: false,
    });
    const code = result.outputFiles[0]?.text;
    expect(typeof code).toBe('string');

    const tmpDir = mkdtempSync(join(tmpdir(), 'dw-tool-args-csp-'));
    try {
      const bundlePath = join(tmpDir, 'tool-args.mjs');
      writeFileSync(bundlePath, code!, 'utf8');
      const bundleUrl = pathToFileURL(bundlePath).href;
      const gateUrl = pathToFileURL(join(REPO_ROOT, 'scripts/proxy/tool-args-gate.mjs')).href;
      const editSchemaJson = JSON.stringify(editTool);
      const interactSchemaJson = JSON.stringify(browserInteractTool);

      const script = `
        import assert from 'node:assert/strict';
        import { coerceToolArgs, validateToolArgs, formatValidationError } from ${JSON.stringify(bundleUrl)};
        import * as gate from ${JSON.stringify(gateUrl)};

        assert.throws(() => Function('return 1'), EvalError);

        const editTool = ${editSchemaJson};
        const interactTool = ${interactSchemaJson};

        for (const mod of [{ coerceToolArgs, validateToolArgs, formatValidationError }, gate]) {
          const coerced = mod.coerceToolArgs(interactTool, {
            tabId: '5',
            actions: '[{"action":"press","index":"2","modifiers":"ctrl","value":null},{"action":"wait","wait":"ms","timeout":"4000"}]',
          });
          assert.deepEqual(coerced, {
            tabId: 5,
            actions: [
              { action: 'press', index: 2, modifiers: ['ctrl'] },
              { action: 'wait', wait: 'ms', timeout: 4000 },
            ],
          });
          assert.equal(mod.validateToolArgs(interactTool, coerced).length, 0);

          const editIssues = mod.validateToolArgs(editTool, {
            path: 'a.ts',
            mode: 'hashline',
            snapshot: 'BAD_SNAP',
            patch: 'CUT 1.=1',
          });
          assert.ok(editIssues.length > 0);
          const msg = mod.formatValidationError(editTool, editIssues);
          assert.ok(msg.includes('Expected signature:'));
          assert.ok(!msg.includes('BAD_SNAP'));
        }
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
});
