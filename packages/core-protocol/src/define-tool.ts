import { Type, type Static, type TSchema, type TUnsafe } from 'typebox';
import { isRecord, stripInvisibleUnicode } from './schema-sanitizer';

export interface StringEnumOptions<T extends string = string> {
  readonly description?: string;
  readonly default?: T;
  readonly title?: string;
}

export type TStringEnum<T extends readonly string[]> = TUnsafe<T[number]> & {
  readonly type: 'string';
  readonly enum: readonly T[number][];
  readonly description?: string;
  readonly default?: T[number];
  readonly title?: string;
};

export function StringEnum<const T extends readonly [string, ...string[]]>(
  values: T,
  options?: StringEnumOptions<T[number]>,
): TStringEnum<T> {
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error('StringEnum requires a non-empty array of strings');
  }

  const seen = new Set<string>();
  const cloned: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string') {
      throw new Error('StringEnum values must all be strings');
    }
    if (seen.has(value)) {
      throw new Error(`StringEnum contains duplicate value "${value}"`);
    }
    seen.add(value);
    cloned.push(value);
  }

  const schema: Record<string, unknown> = {
    type: 'string',
    enum: cloned,
  };

  if (options !== undefined) {
    if (!isRecord(options)) {
      throw new Error('StringEnum options must be an object');
    }
    if (options.default !== undefined) {
      if (typeof options.default !== 'string' || !seen.has(options.default)) {
        throw new Error(`StringEnum default "${String(options.default)}" is not in enum values`);
      }
      schema.default = options.default;
    }
    if (options.description !== undefined) {
      schema.description = options.description;
    }
    if (options.title !== undefined) {
      schema.title = options.title;
    }
  }

  return Type.Unsafe<T[number]>(schema as TSchema) as TStringEnum<T>;
}

export interface ToolTextContent {
  readonly type: 'text';
  readonly text: string;
}

export interface ToolAnnotations {
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
  readonly title?: string;
}

export interface ToolOutputContract<TParams extends TSchema, TOut extends TSchema> {
  readonly schema: TOut;
  readonly render: (args: Static<TParams>, value: Static<TOut>) => ToolTextContent[];
}

export interface DefinedToolConfig<TParams extends TSchema, TOut extends TSchema = TSchema, TContext = unknown> {
  readonly name: string;
  readonly description: string;
  readonly providerId?: string;
  readonly parameters: TParams;
  readonly output?: ToolOutputContract<TParams, TOut>;
  readonly annotations?: ToolAnnotations;
  readonly timeoutMs?: number;
  readonly isConcurrencySafe?: boolean;
  readonly execute: (args: Static<TParams>, context: TContext) => Static<TOut> | Promise<Static<TOut>>;
}

export type DefinedTool<TParams extends TSchema, TOut extends TSchema = TSchema, TContext = unknown> = Readonly<
  DefinedToolConfig<TParams, TOut, TContext>
>;

export interface ProjectedToolSchema {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: ToolAnnotations;
  providerId?: string;
}

export interface ExecutedToolResult<TOut = unknown> {
  content: ToolTextContent[];
  structuredContent: TOut;
}

const ANNOTATION_BOOLEAN_KEYS = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const;

function sanitizeSchemaValue(value: unknown, field: string, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string') return stripInvisibleUnicode(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`${field} contains a non-finite number`);
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      throw new Error(`${field} contains a circular reference`);
    }
    seen.add(value);
    const out = value.map(item =>
      item === undefined || typeof item === 'function' || typeof item === 'symbol'
        ? null
        : sanitizeSchemaValue(item, field, seen),
    );
    seen.delete(value);
    return out;
  }
  if (isRecord(value)) {
    if (seen.has(value)) {
      throw new Error(`${field} contains a circular reference`);
    }
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      const entry = value[key];
      if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') {
        continue;
      }
      const cleanKey = stripInvisibleUnicode(key);
      if (Object.prototype.hasOwnProperty.call(out, cleanKey)) {
        throw new Error(`Colliding schema key after Unicode sanitization: "${cleanKey}"`);
      }
      Object.defineProperty(out, cleanKey, {
        value: sanitizeSchemaValue(entry, field, seen),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    seen.delete(value);
    return out;
  }
  throw new Error(`${field} contains a non-JSON value of type ${typeof value}`);
}

function isObjectBranch(branch: unknown): branch is Record<string, unknown> {
  return isRecord(branch) && branch.type === 'object';
}

function assertObjectUnionBranches(branches: unknown, field: string, keyword: 'anyOf' | 'oneOf'): void {
  if (!Array.isArray(branches) || branches.length === 0 || !branches.every(isObjectBranch)) {
    throw new Error(`${field}.${keyword} must be a non-empty array of object schemas`);
  }
}

function validateAndProjectObjectSchema(schema: unknown, field: string): Record<string, unknown> {
  if (!isRecord(schema)) {
    throw new Error(`${field} must be a schema object`);
  }

  const sanitized = sanitizeSchemaValue(schema, field) as Record<string, unknown>;
  const hasAnyOf = sanitized.anyOf !== undefined;
  const hasOneOf = sanitized.oneOf !== undefined;

  if (sanitized.type === 'object') {
    if (sanitized.properties !== undefined && !isRecord(sanitized.properties)) {
      throw new Error(`Invalid ${field}.properties`);
    }
    if (
      sanitized.required !== undefined &&
      (!Array.isArray(sanitized.required) || sanitized.required.some(key => typeof key !== 'string'))
    ) {
      throw new Error(`Invalid ${field}.required`);
    }
    if (hasAnyOf) assertObjectUnionBranches(sanitized.anyOf, field, 'anyOf');
    if (hasOneOf) assertObjectUnionBranches(sanitized.oneOf, field, 'oneOf');
    return sanitized;
  }

  if (sanitized.type === undefined && (hasAnyOf || hasOneOf)) {
    if (hasAnyOf) assertObjectUnionBranches(sanitized.anyOf, field, 'anyOf');
    if (hasOneOf) assertObjectUnionBranches(sanitized.oneOf, field, 'oneOf');
    return { ...sanitized, type: 'object' };
  }

  throw new Error(`${field} must be an object schema or a non-empty union of object schemas`);
}

function validateAndCopyAnnotations(annotations: unknown): ToolAnnotations {
  if (!isRecord(annotations)) {
    throw new Error('annotations must be an object');
  }
  const copy: Record<string, boolean | string> = {};
  for (const key of ANNOTATION_BOOLEAN_KEYS) {
    const val = annotations[key];
    if (val !== undefined) {
      if (typeof val !== 'boolean') {
        throw new Error(`annotations.${key} must be a boolean`);
      }
      copy[key] = val;
    }
  }
  if (annotations.title !== undefined) {
    if (typeof annotations.title !== 'string') {
      throw new Error('annotations.title must be a string');
    }
    copy.title = stripInvisibleUnicode(annotations.title);
  }
  return copy as ToolAnnotations;
}

function validateName(name: unknown): string {
  if (typeof name !== 'string' || name.length === 0) {
    throw new Error('Tool name must be a non-empty string');
  }
  if (name.trim() !== name) {
    throw new Error(`Tool name "${name}" must not have leading or trailing whitespace`);
  }
  if (stripInvisibleUnicode(name) !== name) {
    throw new Error(`Tool name "${name}" must not contain invisible Unicode characters`);
  }
  return name;
}

function validateDescription(description: unknown): string {
  if (typeof description !== 'string' || description.trim().length === 0) {
    throw new Error('Tool description must be a non-empty string');
  }
  if (stripInvisibleUnicode(description) !== description) {
    throw new Error('Tool description must not contain invisible Unicode characters');
  }
  return description;
}

function validateProviderId(providerId: unknown, name: string): string {
  if (typeof providerId !== 'string' || providerId.length === 0) {
    throw new Error('providerId must be a non-empty string');
  }
  if (!name.startsWith(`${providerId}.`) || name.length <= providerId.length + 1) {
    throw new Error(`Tool name "${name}" must start with "${providerId}." followed by a non-empty local name`);
  }
  return providerId;
}

export function defineTool<TParams extends TSchema, TOut extends TSchema = TSchema, TContext = unknown>(
  config: DefinedToolConfig<TParams, TOut, TContext>,
): DefinedTool<TParams, TOut, TContext> {
  if (!isRecord(config)) {
    throw new Error('Tool config must be an object');
  }

  const name = validateName(config.name);
  const description = validateDescription(config.description);
  const providerId = config.providerId !== undefined ? validateProviderId(config.providerId, name) : undefined;

  validateAndProjectObjectSchema(config.parameters, 'parameters');

  if (config.output !== undefined) {
    if (!isRecord(config.output)) {
      throw new Error('output must be an object');
    }
    if (typeof config.output.render !== 'function') {
      throw new Error('output.render must be a function');
    }
    validateAndProjectObjectSchema(config.output.schema, 'output.schema');
  }

  if (config.timeoutMs !== undefined) {
    if (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs <= 0) {
      throw new Error('timeoutMs must be a positive safe integer');
    }
  }

  const annotations =
    config.annotations !== undefined ? Object.freeze(validateAndCopyAnnotations(config.annotations)) : undefined;

  if (typeof config.execute !== 'function') {
    throw new Error('execute must be a function');
  }

  const tool: Record<string, unknown> = {
    name,
    description,
    parameters: config.parameters,
    execute: config.execute,
  };
  if (providerId !== undefined) tool.providerId = providerId;
  if (config.output !== undefined)
    tool.output = Object.freeze({ schema: config.output.schema, render: config.output.render });
  if (annotations !== undefined) tool.annotations = annotations;
  if (config.timeoutMs !== undefined) tool.timeoutMs = config.timeoutMs;
  if (config.isConcurrencySafe !== undefined) tool.isConcurrencySafe = config.isConcurrencySafe;

  return Object.freeze(tool) as unknown as DefinedTool<TParams, TOut, TContext>;
}

export function projectToolSchema(
  def: DefinedTool<any, any, any>, // eslint-disable-line @typescript-eslint/no-explicit-any
): ProjectedToolSchema {
  if (!isRecord(def)) {
    throw new Error('Tool definition must be an object');
  }

  const name = validateName(def.name);
  const description = validateDescription(def.description);
  const inputSchema = validateAndProjectObjectSchema(def.parameters, 'parameters');

  const projected: ProjectedToolSchema = {
    name,
    description,
    inputSchema,
  };

  if (def.output !== undefined) {
    if (!isRecord(def.output)) {
      throw new Error('output must be an object');
    }
    projected.outputSchema = validateAndProjectObjectSchema(def.output.schema, 'output.schema');
  }

  if (def.annotations !== undefined) {
    projected.annotations = validateAndCopyAnnotations(def.annotations);
  }

  if (def.providerId !== undefined) {
    projected.providerId = validateProviderId(def.providerId, name);
  }

  return projected;
}

export function projectToolSchemas(
  defs: readonly DefinedTool<any, any, any>[], // eslint-disable-line @typescript-eslint/no-explicit-any
): ProjectedToolSchema[] {
  const seen = new Set<string>();
  const projected: ProjectedToolSchema[] = [];

  for (const def of defs) {
    const schema = projectToolSchema(def);
    if (seen.has(schema.name)) {
      throw new Error(`Duplicate tool name "${schema.name}"`);
    }
    seen.add(schema.name);
    projected.push(schema);
  }

  return projected;
}

export async function executeDefinedTool<TParams extends TSchema, TOut extends TSchema, TContext>(
  def: DefinedTool<TParams, TOut, TContext>,
  args: Static<TParams>,
  context: TContext,
): Promise<ExecutedToolResult<Static<TOut>> | Static<TOut>> {
  const value = await def.execute(args, context);

  if (def.output === undefined) {
    return value;
  }

  const rendered: unknown = def.output.render(args, value);
  if (!Array.isArray(rendered)) {
    throw new Error(`Tool "${def.name}" output.render must return an array of text content blocks`);
  }

  const content: ToolTextContent[] = [];
  for (const block of rendered) {
    if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string') {
      throw new Error(
        `Tool "${def.name}" output.render returned invalid content block; expected { type: "text", text: string }`,
      );
    }
    content.push({ type: 'text', text: block.text });
  }

  return {
    content,
    structuredContent: value,
  };
}
