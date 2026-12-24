// @vitest-environment jsdom
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

function collectSourceFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      results.push(...collectSourceFiles(fullPath));
    } else if (/\.(ts|tsx)$/.test(entry)) {
      results.push(fullPath);
    }
  }
  return results;
}

describe('Phase D: canonical resolveToolInputSchema', () => {
  it('normalizes inputSchema, input_schema, or JSON-string schema into one canonical record', async () => {
    const mod = (await import('../../packages/core-protocol/src/schema-sanitizer')) as {
      resolveToolInputSchema?: (raw: unknown) => Record<string, unknown> | undefined;
    };
    expect(typeof mod.resolveToolInputSchema).toBe('function');
    const resolveToolInputSchema = mod.resolveToolInputSchema!;

    const camel = { type: 'object', properties: { a: { type: 'string' } } };
    const snake = { type: 'object', properties: { b: { type: 'number' } } };
    const jsonSchema = { type: 'object', properties: { c: { type: 'boolean' } } };

    expect(resolveToolInputSchema({ inputSchema: camel })).toEqual(camel);
    expect(resolveToolInputSchema({ input_schema: snake })).toEqual(snake);
    expect(resolveToolInputSchema({ schema: JSON.stringify(jsonSchema) })).toEqual(jsonSchema);
  });

  it('enforces priority order: inputSchema > input_schema > parsed schema', async () => {
    const mod = (await import('../../packages/core-protocol/src/schema-sanitizer')) as {
      resolveToolInputSchema?: (raw: unknown) => Record<string, unknown> | undefined;
    };
    expect(typeof mod.resolveToolInputSchema).toBe('function');
    const resolveToolInputSchema = mod.resolveToolInputSchema!;

    const camel = { type: 'object', title: 'camel' };
    const snake = { type: 'object', title: 'snake' };
    const parsed = { type: 'object', title: 'string' };

    expect(
      resolveToolInputSchema({
        inputSchema: camel,
        input_schema: snake,
        schema: JSON.stringify(parsed),
      }),
    ).toEqual(camel);

    expect(
      resolveToolInputSchema({
        input_schema: snake,
        schema: JSON.stringify(parsed),
      }),
    ).toEqual(snake);

    expect(
      resolveToolInputSchema({
        inputSchema: 'invalid',
        input_schema: null,
        schema: JSON.stringify(parsed),
      }),
    ).toEqual(parsed);
  });

  it('returns undefined without throwing for invalid JSON string, array, null, or primitive inputs', async () => {
    const mod = (await import('../../packages/core-protocol/src/schema-sanitizer')) as {
      resolveToolInputSchema?: (raw: unknown) => Record<string, unknown> | undefined;
    };
    expect(typeof mod.resolveToolInputSchema).toBe('function');
    const resolveToolInputSchema = mod.resolveToolInputSchema!;

    expect(resolveToolInputSchema(null)).toBeUndefined();
    expect(resolveToolInputSchema(undefined)).toBeUndefined();
    expect(resolveToolInputSchema('raw')).toBeUndefined();
    expect(resolveToolInputSchema(42)).toBeUndefined();
    expect(resolveToolInputSchema(true)).toBeUndefined();
    expect(resolveToolInputSchema([])).toBeUndefined();
    expect(resolveToolInputSchema({ schema: '{not valid json' })).toBeUndefined();
    expect(resolveToolInputSchema({ schema: JSON.stringify([1, 2, 3]) })).toBeUndefined();
    expect(resolveToolInputSchema({ schema: JSON.stringify(null) })).toBeUndefined();
    expect(resolveToolInputSchema({ schema: JSON.stringify('string') })).toBeUndefined();
    expect(resolveToolInputSchema({ inputSchema: [1, 2] })).toBeUndefined();
    expect(resolveToolInputSchema({ input_schema: 123 })).toBeUndefined();
    expect(resolveToolInputSchema({})).toBeUndefined();
  });
});

describe('Phase D: canonical conversationKey naming', () => {
  const TARGET_FILES = [
    'pages/content/src/services/automation.service.ts',
    'pages/content/src/services/input-chips.ts',
  ];

  it.each(TARGET_FILES)('%s removes resultScope remnants and uses conversationKey', relPath => {
    const source = readFileSync(resolve(process.cwd(), relPath), 'utf8');
    expect(source).not.toMatch(/\bresultScope\b/);
    expect(source).toContain('conversationKey');
  });
});

describe('Phase D: canonical <function_result> singular tag in Instructions', () => {
  it('contains no stray plural <function_results> in any .ts/.tsx file under Instructions/', () => {
    const dir = resolve(process.cwd(), 'pages/content/src/components/sidebar/Instructions');
    const files = collectSourceFiles(dir);
    expect(files.length).toBeGreaterThan(0);

    const offenders: string[] = [];
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      if (content.includes('<function_results>')) {
        offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('Phase D: canonical resetSessionTokenForTests & resolveToolInputSchema wiring', () => {
  it('exports resetSessionTokenForTests alongside resetSessionDelimiterForTests and resets the cached token', async () => {
    const mod =
      (await import('../../pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact')) as {
        getSessionToken: () => string;
        resetSessionDelimiterForTests: () => void;
        resetSessionTokenForTests?: () => void;
      };

    expect(typeof mod.resetSessionDelimiterForTests).toBe('function');
    expect(typeof mod.resetSessionTokenForTests).toBe('function');

    const firstToken = mod.getSessionToken();
    expect(mod.getSessionToken()).toBe(firstToken);

    let changed = false;
    for (let i = 0; i < 5; i++) {
      mod.resetSessionTokenForTests!();
      if (mod.getSessionToken() !== firstToken) {
        changed = true;
        break;
      }
    }
    expect(changed).toBe(true);
  });

  it('imports and uses resolveToolInputSchema in instructionGeneratorCompact.ts', () => {
    const source = readFileSync(
      resolve(process.cwd(), 'pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact.ts'),
      'utf8',
    );
    expect(source).toMatch(/\bresolveToolInputSchema\b/);
  });
});
