import { isLocalBrowserTool, type ToolIdentity } from './tool-identity';
import { toolHash } from '../../core-rust/src';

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
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(',')}}`;
}

/** Deterministic 64-bit FNV-1a hex hash over the full tool definition (name + description + schema + annotations). */
export function toolDefinitionHash(tool: {
  name: string;
  description?: string;
  inputSchema?: unknown;
  input_schema?: unknown;
  annotations?: unknown;
}): string {
  const payload = canonicalJson({
    name: tool.name,
    description: tool.description ?? '',
    inputSchema: tool.inputSchema ?? tool.input_schema ?? null,
    annotations: tool.annotations ?? null,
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
