import { isRecord, resolveToolInputSchema } from './schema-sanitizer';
import { formatToolSignature } from './tool-signature';

export type ArgToolLike = {
  name: string;
  input_schema?: unknown;
  inputSchema?: unknown;
  schema?: unknown;
};

export interface ValidationIssue {
  key: string;
  message: string;
}

const INT_RE = /^[+-]?\d+$/;
const NUM_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

function schemaTypes(prop: Record<string, unknown>): string[] {
  if (typeof prop.type === 'string') return [prop.type];
  if (Array.isArray(prop.type)) return prop.type.filter((t): t is string => typeof t === 'string');
  return [];
}

function isExplicitlyNullable(prop: Record<string, unknown>): boolean {
  if (schemaTypes(prop).includes('null')) return true;
  for (const key of ['anyOf', 'oneOf'] as const) {
    const branches = prop[key];
    if (!Array.isArray(branches)) continue;
    if (branches.some(b => isRecord(b) && (b.type === 'null' || (Array.isArray(b.type) && b.type.includes('null'))))) {
      return true;
    }
  }
  return false;
}

function singleConcreteType(prop: Record<string, unknown>): string | undefined {
  if (Array.isArray(prop.anyOf) || Array.isArray(prop.oneOf)) return undefined;
  const types = schemaTypes(prop);
  return types.length === 1 ? types[0] : undefined;
}

function coerceScalar(val: unknown, targetType: string): unknown {
  if (targetType === 'integer') {
    if (typeof val === 'string') {
      const s = val.trim();
      if (INT_RE.test(s)) {
        const n = Number(s);
        return Number.isSafeInteger(n) ? n : val;
      }
    }
    return val;
  }
  if (targetType === 'number') {
    if (typeof val === 'string') {
      const s = val.trim();
      if (NUM_RE.test(s)) {
        const n = Number(s);
        return Number.isFinite(n) ? n : val;
      }
    }
    return val;
  }
  if (targetType === 'boolean') {
    if (typeof val === 'string') {
      const low = val.trim().toLowerCase();
      if (low === 'true') return true;
      if (low === 'false') return false;
    }
    return val;
  }
  if (targetType === 'string') {
    if ((typeof val === 'number' && Number.isFinite(val)) || typeof val === 'boolean') {
      return String(val);
    }
    return val;
  }
  return val;
}

function defineSafe(out: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
}

function isScalarTarget(target: string | undefined): target is 'integer' | 'number' | 'boolean' | 'string' {
  return target === 'integer' || target === 'number' || target === 'boolean' || target === 'string';
}

export function coerceToolArgs(
  tool: ArgToolLike | undefined,
  args: Record<string, unknown> | undefined | null,
): Record<string, unknown> {
  if (!isRecord(args)) return {};

  const out: Record<string, unknown> = {};
  const schema = tool ? resolveToolInputSchema(tool) : undefined;
  if (!schema || !isRecord(schema.properties)) {
    for (const [key, rawVal] of Object.entries(args)) {
      if (rawVal === undefined) continue;
      defineSafe(out, key, rawVal);
    }
    return out;
  }

  const props = schema.properties;
  const required = new Set(
    Array.isArray(schema.required) ? schema.required.filter((k): k is string => typeof k === 'string') : [],
  );

  for (const [key, rawVal] of Object.entries(args)) {
    if (rawVal === undefined) continue;
    const prop = isRecord(props[key]) ? props[key] : undefined;

    // Pass 1: drop null for optional non-nullable schema properties; preserve null otherwise.
    if (rawVal === null && prop && !required.has(key) && !isExplicitlyNullable(prop)) continue;
    if (rawVal === null || !prop) {
      defineSafe(out, key, rawVal);
      continue;
    }

    let val: unknown = rawVal;
    const target = singleConcreteType(prop);

    // Pass 2: safe scalar coercions.
    if (isScalarTarget(target)) {
      val = coerceScalar(rawVal, target);
    } else if (target === 'array') {
      // Pass 3: wrap non-array values and coerce concrete scalar array items.
      const list = Array.isArray(rawVal) ? rawVal : [rawVal];
      if (isRecord(prop.items)) {
        const itemTarget = singleConcreteType(prop.items);
        val = isScalarTarget(itemTarget) ? list.map(item => coerceScalar(item, itemTarget)) : [...list];
      } else {
        val = [...list];
      }
    }

    defineSafe(out, key, val);
  }

  return out;
}

function matchesType(val: unknown, expected: string): boolean {
  switch (expected) {
    case 'string':
      return typeof val === 'string';
    case 'number':
      return typeof val === 'number' && Number.isFinite(val);
    case 'integer':
      return typeof val === 'number' && Number.isInteger(val);
    case 'boolean':
      return typeof val === 'boolean';
    case 'array':
      return Array.isArray(val);
    case 'object':
      return isRecord(val);
    case 'null':
      return val === null;
    default:
      return true;
  }
}

export function validateToolArgs(
  tool: ArgToolLike | undefined,
  args: Record<string, unknown> | undefined | null,
): ValidationIssue[] {
  if (!tool) return [];
  const schema = resolveToolInputSchema(tool);
  if (!schema || !isRecord(schema)) return [];

  const props = isRecord(schema.properties) ? schema.properties : {};
  const required = Array.isArray(schema.required)
    ? schema.required.filter((k): k is string => typeof k === 'string')
    : [];
  const input = isRecord(args) ? args : {};
  const issues: ValidationIssue[] = [];

  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(input, key) || input[key] === undefined) {
      issues.push({ key, message: `Provide required parameter "${key}".` });
    }
  }

  for (const [key, val] of Object.entries(input)) {
    if (val === undefined) continue;
    const prop = props[key];
    if (!isRecord(prop)) continue;
    if (Array.isArray(prop.anyOf) || Array.isArray(prop.oneOf)) continue;

    const allowed = schemaTypes(prop);
    if (allowed.length > 0 && !allowed.some(t => matchesType(val, t))) {
      const actual = val === null ? 'null' : Array.isArray(val) ? 'array' : typeof val;
      issues.push({ key, message: `Pass "${key}" as ${allowed.join(' or ')} (received ${actual}).` });
      continue;
    }

    if (Array.isArray(prop.enum) && prop.enum.length > 0) {
      if (!prop.enum.some(v => Object.is(v, val))) {
        const choices =
          prop.enum
            .slice(0, 6)
            .map(v => JSON.stringify(v))
            .join(', ') + (prop.enum.length > 6 ? ', …' : '');
        issues.push({ key, message: `Set "${key}" to one of: ${choices}.` });
      }
    }
  }

  return issues;
}

export function formatValidationError(tool: ArgToolLike, issues: ValidationIssue[]): string {
  const instructions = issues.map(i => i.message).join(' ');
  return `Invalid arguments for ${tool.name}: ${instructions}\n\nExpected signature: ${formatToolSignature(tool)}`;
}
