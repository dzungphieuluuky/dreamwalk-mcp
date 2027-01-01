import { isLocalBrowserTool, toolCapability, type ToolIdentity } from './tool-identity';

function toolHash(text: string): string {
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < text.length; i++) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(text.charCodeAt(i))) * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, '0');
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const RESERVED_EXACT = new Set([
  // Local discovery / orchestration meta-tools
  'get_tool_schema',
  'tool_lookup',
  'get_tool_result_range',
  'batch_call',
  'describe_tool',
]);

// Strip Unicode Cf format controls, bidi overrides/isolates, zero-width chars, and Tag block (U+E0000..U+E007F).
const INVISIBLE_UNICODE_RE = /[\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u{E0000}-\u{E007F}]/gu;

export function stripInvisibleUnicode(value: string): string {
  return value.replace(INVISIBLE_UNICODE_RE, '');
}

export function isReservedToolName(name: string): boolean {
  return RESERVED_EXACT.has(name) || isLocalBrowserTool(name);
}

function sanitizeJsonStrings(value: unknown): unknown {
  if (typeof value === 'string') return stripInvisibleUnicode(value);
  if (Array.isArray(value)) return value.map(sanitizeJsonStrings);
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const cleanKey = stripInvisibleUnicode(k);
      if (Object.prototype.hasOwnProperty.call(out, cleanKey)) {
        throw new Error(`Colliding schema key after Unicode sanitization: "${cleanKey}"`);
      }
      out[cleanKey] = sanitizeJsonStrings(v);
    }
    return out;
  }
  return value;
}

export interface ToolDefinition extends ToolIdentity {
  promptEager?: boolean;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export function canonicalJson(value: unknown): string {
  const seen = new Set<object>();
  const serialize = (val: unknown, inArray: boolean): string | undefined => {
    if (val !== null && typeof val === 'object' && typeof (val as { toJSON?: unknown }).toJSON === 'function') {
      val = (val as { toJSON: () => unknown }).toJSON();
    }
    if (val === null) return 'null';
    const type = typeof val;
    if (type === 'undefined' || type === 'function' || type === 'symbol') return inArray ? 'null' : undefined;
    if (type !== 'object') return JSON.stringify(val);
    const obj = val as object;
    if (seen.has(obj)) throw new TypeError('Converting circular structure to canonical JSON');
    seen.add(obj);
    try {
      if (Array.isArray(obj)) return `[${obj.map(item => serialize(item, true)).join(',')}]`;
      const rec = obj as Record<string, unknown>;
      const parts: string[] = [];
      for (const key of Object.keys(rec).sort()) {
        const encoded = serialize(rec[key], false);
        if (encoded !== undefined) parts.push(`${JSON.stringify(key)}:${encoded}`);
      }
      return `{${parts.join(',')}}`;
    } finally {
      seen.delete(obj);
    }
  };
  return serialize(value, false) ?? 'null';
}

export interface CanonicalTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  schema: string;
  providerId?: string;
  promptEager?: boolean;
  annotations?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  uri?: string;
  arguments?: unknown[];
}

/** Resolve a tool's input schema record with priority: `inputSchema` > `input_schema` > parsed `schema`. */
export function resolveToolInputSchema(tool: unknown): Record<string, unknown> | undefined {
  if (!isRecord(tool)) return undefined;
  for (const candidate of [tool.inputSchema, tool.input_schema, tool.schema]) {
    if (isRecord(candidate)) return candidate;
    if (typeof candidate === 'string') {
      try {
        const parsed: unknown = JSON.parse(candidate);
        if (isRecord(parsed)) return parsed;
      } catch {
        // Ignore invalid JSON and fall through to lower-priority candidate.
      }
    }
  }
  return undefined;
}

export function supportsHashline(tool: ToolIdentity): boolean {
  const role = toolCapability(tool.name, tool.providerId);
  if (role !== 'read' && role !== 'edit') return false;
  const schema = resolveToolInputSchema(tool);
  const props = schema?.properties;
  if (schema?.type !== 'object' || !isRecord(props) || !isRecord(props.path) || props.path.type !== 'string')
    return false;
  if (role === 'read') return isRecord(props.hashline) && props.hashline.type === 'boolean';
  return (
    isRecord(props.mode) &&
    (props.mode.type === undefined || props.mode.type === 'string') &&
    Array.isArray(props.mode.enum) &&
    props.mode.enum.includes('hashline') &&
    isRecord(props.snapshot) &&
    props.snapshot.type === 'string' &&
    isRecord(props.patch) &&
    props.patch.type === 'string'
  );
}

/** Normalize any tool record shape into canonical object `input_schema` + JSON string `schema`. */
export function normalizeToolRecord(raw: unknown): CanonicalTool | null {
  if (!isRecord(raw) || typeof raw.name !== 'string') return null;
  const name = raw.name.trim();
  if (!name) return null;

  const inputSchema = resolveToolInputSchema(raw) ?? {};

  const out: CanonicalTool = {
    name,
    description: typeof raw.description === 'string' ? raw.description : '',
    input_schema: inputSchema,
    schema: JSON.stringify(inputSchema),
  };

  if (typeof raw.providerId === 'string' && raw.providerId.length > 0) {
    out.providerId = raw.providerId;
  }
  if (typeof raw.promptEager === 'boolean') out.promptEager = raw.promptEager;
  if (isRecord(raw.annotations)) {
    out.annotations = raw.annotations;
  }
  const outputSchema = isRecord(raw.outputSchema)
    ? raw.outputSchema
    : isRecord(raw.output_schema)
      ? raw.output_schema
      : undefined;
  if (outputSchema) {
    out.outputSchema = outputSchema;
  }
  if (typeof raw.uri === 'string' && raw.uri.length > 0) {
    out.uri = raw.uri;
  }
  if (Array.isArray(raw.arguments)) {
    out.arguments = raw.arguments;
  }
  return out;
}

/** Deterministic 64-bit FNV-1a hex hash over the full tool definition (name + description + schema + annotations + optional outputSchema). */
export function toolDefinitionHash(tool: {
  name: string;
  description?: string;
  inputSchema?: unknown;
  input_schema?: unknown;
  outputSchema?: unknown;
  output_schema?: unknown;
  annotations?: unknown;
}): string {
  const outputSchema = tool.outputSchema ?? tool.output_schema;
  const payload = canonicalJson({
    name: tool.name,
    description: tool.description ?? '',
    inputSchema: tool.inputSchema ?? tool.input_schema ?? null,
    annotations: tool.annotations ?? null,
    ...(outputSchema !== undefined ? { outputSchema } : {}),
  });
  return toolHash(payload);
}

function objectSchema(value: unknown, field: string) {
  if (!isRecord(value) || value.type !== 'object') throw new Error(`${field} must describe an object`);
  if (value.properties !== undefined && !isRecord(value.properties)) throw new Error(`Invalid ${field}.properties`);
  if (
    value.required !== undefined &&
    (!Array.isArray(value.required) || value.required.some(key => typeof key !== 'string'))
  ) {
    throw new Error(`Invalid ${field}.required`);
  }
  return sanitizeJsonStrings(value) as Record<string, unknown>;
}

export function sanitizeTools(values: unknown[]) {
  const tools: ToolDefinition[] = [];
  const warnings: string[] = [];
  const names = new Set<string>();
  for (const [index, raw] of values.entries()) {
    try {
      if (!isRecord(raw) || typeof raw.name !== 'string') throw new Error('Missing name');
      const cleanName = stripInvisibleUnicode(raw.name).trim();
      if (!cleanName) throw new Error('Missing name');
      if (isReservedToolName(cleanName)) throw new Error(`Reserved tool name "${cleanName}" rejected`);
      if (names.has(cleanName)) throw new Error('Duplicate name');
      const tool: ToolDefinition = {
        name: cleanName,
        description: typeof raw.description === 'string' ? stripInvisibleUnicode(raw.description) : '',
        inputSchema: objectSchema(raw.inputSchema, 'inputSchema'),
      };
      const eager = isRecord(raw._meta) ? raw._meta['dreamwalk/eager'] : raw.promptEager;
      if (typeof eager === 'boolean') tool.promptEager = eager;
      const provider = isRecord(raw._meta) ? raw._meta['dreamwalk/provider'] : raw.providerId;
      if (
        typeof provider === 'string' &&
        provider &&
        cleanName.startsWith(provider + '.') &&
        cleanName.length > provider.length + 1
      ) {
        tool.providerId = provider;
      }
      if (raw.outputSchema !== undefined) tool.outputSchema = objectSchema(raw.outputSchema, 'outputSchema');
      if (isRecord(raw.annotations)) tool.annotations = sanitizeJsonStrings(raw.annotations) as Record<string, unknown>;
      names.add(tool.name);
      tools.push(tool);
    } catch (error) {
      warnings.push(`tools[${index}]: ${error instanceof Error ? error.message : 'Invalid tool'}`);
    }
  }
  return { tools, warnings };
}
