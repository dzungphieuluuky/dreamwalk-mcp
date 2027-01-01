import { isRecord, resolveToolInputSchema } from './schema-sanitizer';
import { formatToolSignature } from './tool-signature';

export { isLocalBrowserTool } from './tool-identity';

export type ArgToolLike = {
  name: string;
  input_schema?: unknown;
  inputSchema?: unknown;
  schema?: unknown;
};

export type OutputToolLike = {
  name: string;
  outputSchema?: unknown;
  output_schema?: unknown;
};

export interface ValidationIssue {
  key: string;
  message: string;
}

const INT_RE = /^[+-]?\d+(?:\.0+)?$/;
const NUM_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const MAX_SCHEMA_DEPTH = 16;
const MAX_PATTERN_CACHE = 128;
const MAX_FORMAT_ISSUES = 8;

const patternCache = new Map<string, RegExp | null>();

function isOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function getCompiledPattern(pattern: string): RegExp | null {
  const cached = patternCache.get(pattern);
  if (cached !== undefined) return cached;
  let re: RegExp | null = null;
  try {
    re = new RegExp(pattern);
  } catch {
    re = null;
  }
  if (patternCache.size >= MAX_PATTERN_CACHE) {
    const oldest = patternCache.keys().next().value;
    if (oldest !== undefined) patternCache.delete(oldest);
  }
  patternCache.set(pattern, re);
  return re;
}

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

function getUnionVariants(schema: Record<string, unknown>): Record<string, unknown>[] | undefined {
  const raw = Array.isArray(schema.oneOf) ? schema.oneOf : Array.isArray(schema.anyOf) ? schema.anyOf : undefined;
  if (!raw || raw.length === 0) return undefined;
  const variants = raw.filter(isRecord);
  return variants.length === raw.length ? variants : undefined;
}

function isObjectUnion(variants: Record<string, unknown>[]): boolean {
  return variants.every(v => v.type === 'object' || isRecord(v.properties));
}

function stringList(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter((k): k is string => typeof k === 'string') : [];
}

function isScalarTarget(target: string | undefined): target is 'integer' | 'number' | 'boolean' | 'string' {
  return target === 'integer' || target === 'number' || target === 'boolean' || target === 'string';
}

function defineSafe(out: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
}

function copySafe(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, rawVal] of Object.entries(args)) {
    if (rawVal === undefined) continue;
    defineSafe(out, key, rawVal);
  }
  return out;
}

function coerceScalar(val: unknown, targetType: string): unknown {
  if (targetType === 'integer') {
    if (typeof val === 'string') {
      const s = val.trim();
      if (INT_RE.test(s)) {
        const n = Number(s);
        return Number.isSafeInteger(n) ? (n === 0 ? 0 : n) : val;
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

function tryParseJson(raw: string, open: string, close: string): unknown {
  const trimmed = raw.trim();
  if (trimmed.length < 2 || trimmed[0] !== open || trimmed[trimmed.length - 1] !== close) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, i) => deepEqual(item, b[i]));
  }
  const recA = a as Record<string, unknown>;
  const recB = b as Record<string, unknown>;
  const keysA = Object.keys(recA);
  if (keysA.length !== Object.keys(recB).length) return false;
  return keysA.every(k => isOwn(recB, k) && deepEqual(recA[k], recB[k]));
}

function matchesDiscriminatorValue(prop: Record<string, unknown>, val: unknown): boolean {
  if ('const' in prop) return deepEqual(val, prop.const);
  if (Array.isArray(prop.enum)) return prop.enum.some(v => deepEqual(v, val));
  return false;
}

function getSharedDiscriminatorKeys(variants: Record<string, unknown>[]): Set<string> {
  const counts = new Map<string, number>();
  for (const branch of variants) {
    if (!isRecord(branch.properties)) continue;
    for (const [k, prop] of Object.entries(branch.properties)) {
      if (isRecord(prop) && ('const' in prop || Array.isArray(prop.enum))) {
        counts.set(k, (counts.get(k) ?? 0) + 1);
      }
    }
  }
  const shared = new Set<string>();
  for (const [k, n] of counts) {
    if (n >= 2) shared.add(k);
  }
  return shared;
}

function scoreBranch(
  branch: Record<string, unknown>,
  val: Record<string, unknown>,
  sharedDiscKeys: Set<string>,
  allVariants: Record<string, unknown>[],
): number {
  let score = 0;
  const props = isRecord(branch.properties) ? branch.properties : {};
  const req = new Set(stringList(branch.required));

  for (const pk of sharedDiscKeys) {
    const prop = isRecord(props[pk]) ? props[pk] : undefined;
    if (!prop) continue;
    const hasVal = isOwn(val, pk) && val[pk] !== undefined;
    if (hasVal) {
      score += matchesDiscriminatorValue(prop, val[pk]) ? 100 : -1000;
    } else if (!req.has(pk) && allVariants.some(other => other !== branch && stringList(other.required).includes(pk))) {
      score += 40;
    }
  }

  for (const [k, v] of Object.entries(val)) {
    if (v === undefined) continue;
    if (isOwn(props, k)) score += 10;
    else if (branch.additionalProperties === false) score -= 15;
  }

  return score;
}

function selectBestBranch(
  variants: Record<string, unknown>[],
  val: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!isObjectUnion(variants)) return undefined;
  const shared = getSharedDiscriminatorKeys(variants);
  let best: Record<string, unknown> | undefined;
  let bestScore = -Infinity;
  for (const branch of variants) {
    const s = scoreBranch(branch, val, shared, variants);
    if (s > bestScore) {
      bestScore = s;
      best = branch;
    }
  }
  return best;
}

function coerceObject(
  obj: Record<string, unknown>,
  schema: Record<string, unknown>,
  depth: number,
): Record<string, unknown> {
  if (depth > MAX_SCHEMA_DEPTH) return copySafe(obj);

  const variants = getUnionVariants(schema);
  const objVariants = variants && isObjectUnion(variants) ? variants : undefined;
  const branch = objVariants ? selectBestBranch(objVariants, obj) : undefined;
  const baseProps = isRecord(schema.properties) ? schema.properties : undefined;
  const branchProps = branch && isRecord(branch.properties) ? branch.properties : undefined;

  const unionProps: Record<string, unknown> = {};
  if (objVariants) {
    for (const v of objVariants) {
      if (!isRecord(v.properties)) continue;
      for (const [k, p] of Object.entries(v.properties)) {
        if (!isOwn(unionProps, k) && isRecord(p)) unionProps[k] = p;
      }
    }
  }

  const required = new Set(stringList(schema.required));
  if (branch) {
    for (const k of stringList(branch.required)) required.add(k);
  }
  const addPropSchema = isRecord(schema.additionalProperties)
    ? schema.additionalProperties
    : branch && isRecord(branch.additionalProperties)
      ? branch.additionalProperties
      : undefined;

  const out: Record<string, unknown> = {};
  for (const [key, rawVal] of Object.entries(obj)) {
    if (rawVal === undefined) continue;
    const directProp =
      baseProps && isOwn(baseProps, key) && isRecord(baseProps[key])
        ? baseProps[key]
        : branchProps && isOwn(branchProps, key) && isRecord(branchProps[key])
          ? branchProps[key]
          : undefined;
    const knownForNull =
      directProp ?? (isOwn(unionProps, key) && isRecord(unionProps[key]) ? unionProps[key] : undefined);

    if (rawVal === null && knownForNull && !required.has(key) && !isExplicitlyNullable(knownForNull)) continue;
    if (rawVal === null) {
      defineSafe(out, key, rawVal);
      continue;
    }

    const prop = directProp ?? addPropSchema;
    defineSafe(out, key, prop ? coerceValue(rawVal, prop, depth + 1) : rawVal);
  }
  return out;
}

function coerceValue(rawVal: unknown, prop: Record<string, unknown>, depth: number): unknown {
  if (depth > MAX_SCHEMA_DEPTH) return rawVal;
  const variants = getUnionVariants(prop);
  const objUnion = Boolean(variants && isObjectUnion(variants));
  const target = singleConcreteType(prop);

  // Ambiguous scalar/array unions stay uncoerced.
  if (variants && !objUnion) return rawVal;

  if (isScalarTarget(target)) {
    return coerceScalar(rawVal, target);
  }

  if (target === 'array') {
    let list: unknown[];
    if (Array.isArray(rawVal)) {
      list = rawVal;
    } else if (typeof rawVal === 'string') {
      const parsed = tryParseJson(rawVal, '[', ']');
      list = Array.isArray(parsed) ? parsed : [rawVal];
    } else {
      list = [rawVal];
    }

    const prefixItems = Array.isArray(prop.prefixItems) ? prop.prefixItems : undefined;
    const itemSchema = isRecord(prop.items) ? prop.items : undefined;
    return list.map((item, i) => {
      if (prefixItems && i < prefixItems.length && isRecord(prefixItems[i])) {
        return coerceValue(item, prefixItems[i] as Record<string, unknown>, depth + 1);
      }
      if (itemSchema) return coerceValue(item, itemSchema, depth + 1);
      return item;
    });
  }

  if (target === 'object' || objUnion || isRecord(prop.properties) || isRecord(prop.additionalProperties)) {
    if (typeof rawVal === 'string') {
      const parsed = tryParseJson(rawVal, '{', '}');
      if (isRecord(parsed)) return coerceObject(parsed, prop, depth);
      return rawVal;
    }
    if (isRecord(rawVal)) return coerceObject(rawVal, prop, depth);
  }

  return rawVal;
}

export function coerceToolArgs(
  tool: ArgToolLike | undefined,
  args: Record<string, unknown> | undefined | null,
): Record<string, unknown> {
  if (!isRecord(args)) return {};
  const schema = tool ? resolveToolInputSchema(tool) : undefined;
  const variants = schema ? getUnionVariants(schema) : undefined;
  if (
    !schema ||
    (!isRecord(schema.properties) && !isRecord(schema.additionalProperties) && !(variants && isObjectUnion(variants)))
  ) {
    return copySafe(args);
  }
  return coerceObject(args, schema, 0);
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

function codePointLength(str: string): number {
  let len = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
    len++;
  }
  return len;
}

function normalizeIdent(s: string): string {
  return s.toLowerCase().replace(/[_-]/g, '');
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    const curr = [i];
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    prev = curr;
  }
  return prev[n]!;
}

function suggestKey(unknownKey: string, knownKeys: string[]): string | undefined {
  const target = normalizeIdent(unknownKey);
  if (target.length > 0) {
    const exact = knownKeys.find(c => normalizeIdent(c) === target);
    if (exact) return exact;
  }
  let best: string | undefined;
  let bestDist = Infinity;
  for (const cand of knownKeys) {
    const maxDist = Math.min(2, Math.max(1, Math.floor(Math.min(unknownKey.length, cand.length) / 2)));
    if (Math.abs(unknownKey.length - cand.length) > maxDist) continue;
    const d = levenshtein(unknownKey.toLowerCase(), cand.toLowerCase());
    if (d <= maxDist && d < bestDist) {
      bestDist = d;
      best = cand;
    }
  }
  return best;
}

function joinProp(base: string, key: string): string {
  return base ? `${base}.${key}` : key;
}

function joinIndex(base: string, idx: number): string {
  return `${base}[${idx}]`;
}

function actualType(val: unknown): string {
  return val === null ? 'null' : Array.isArray(val) ? 'array' : typeof val;
}

function labelPath(path: string): string {
  return path ? `"${path}"` : 'arguments';
}

function validateUnion(
  kind: 'oneOf' | 'anyOf',
  rawVariants: unknown[],
  val: unknown,
  path: string,
  depth: number,
  parentIssues: ValidationIssue[],
): void {
  const variants = rawVariants.filter(isRecord);
  if (variants.length === 0) return;

  const branchResults = variants.map(branch => {
    const bIssues: ValidationIssue[] = [];
    validateNode(val, branch, path, depth + 1, bIssues);
    return { branch, issues: bIssues };
  });

  const validCount = branchResults.filter(r => r.issues.length === 0).length;
  if (kind === 'anyOf' && validCount >= 1) return;
  if (kind === 'oneOf' && validCount === 1) return;
  if (kind === 'oneOf' && validCount > 1) {
    parentIssues.push({
      key: path,
      message: `Provide arguments matching exactly one valid form${path ? ` for "${path}"` : ''}.`,
    });
    return;
  }

  const pushUnique = (list: ValidationIssue[]) => {
    for (const issue of list) {
      if (!parentIssues.some(p => p.key === issue.key && p.message === issue.message)) {
        parentIssues.push(issue);
      }
    }
  };

  if (isObjectUnion(variants) && isRecord(val)) {
    const shared = getSharedDiscriminatorKeys(variants);
    const scored = branchResults.map(r => ({
      ...r,
      score: scoreBranch(r.branch, val, shared, variants),
    }));
    const topScore = Math.max(...scored.map(s => s.score));
    const tied = scored.filter(s => s.score === topScore);

    if (tied.length > 1) {
      const missingPerBranch = tied.map(t => {
        const req = stringList(t.branch.required);
        return req.filter(k => !isOwn(val, k) || val[k] === undefined);
      });
      if (missingPerBranch.every(m => m.length === 1)) {
        const options = [...new Set(missingPerBranch.map(m => m[0]!))];
        if (options.length > 1) {
          parentIssues.push({
            key: path,
            message: `Provide one of: ${options.map(k => `"${k}"`).join(' or ')}.`,
          });
          return;
        }
      }
      if (missingPerBranch.every(m => m.length === 0)) {
        const unexpected = tied.every(t => t.issues.every(i => i.message.startsWith('Remove unexpected parameter')));
        if (unexpected) {
          const reqSets = tied.map(t => stringList(t.branch.required));
          const uniqueKeys = [...new Set(reqSets.flat().filter(k => !reqSets.every(rs => rs.includes(k))))];
          const detail = uniqueKeys.length > 1 ? `: ${uniqueKeys.map(k => `"${k}"`).join(' or ')}` : '';
          parentIssues.push({
            key: path,
            message: `Specify only one mutually exclusive form${path ? ` for "${path}"` : ''}${detail}.`,
          });
          return;
        }
      }
    }

    tied.sort((a, b) => a.issues.length - b.issues.length);
    pushUnique(tied[0]!.issues);
    return;
  }

  const typeMatched = branchResults.find(r => {
    const types = schemaTypes(r.branch);
    return types.length > 0 && types.some(t => matchesType(val, t));
  });
  if (typeMatched && typeMatched.issues.length > 0) {
    pushUnique(typeMatched.issues);
    return;
  }

  const allowedTypes = [...new Set(variants.flatMap(schemaTypes))];
  if (allowedTypes.length > 0) {
    parentIssues.push({
      key: path,
      message: `Pass ${labelPath(path)} as ${allowedTypes.join(' or ')} (received ${actualType(val)}).`,
    });
    return;
  }

  branchResults.sort((a, b) => a.issues.length - b.issues.length);
  pushUnique(branchResults[0]!.issues);
}

function validateNode(
  val: unknown,
  schema: Record<string, unknown>,
  path: string,
  depth: number,
  issues: ValidationIssue[],
): void {
  if (depth > MAX_SCHEMA_DEPTH) return;

  const allowed = schemaTypes(schema);
  if (allowed.length > 0 && !allowed.some(t => matchesType(val, t))) {
    issues.push({
      key: path,
      message: `Pass ${labelPath(path)} as ${allowed.join(' or ')} (received ${actualType(val)}).`,
    });
    return;
  }

  if ('const' in schema && !deepEqual(val, schema.const)) {
    issues.push({
      key: path,
      message: `Set ${labelPath(path)} to ${JSON.stringify(schema.const)}.`,
    });
    return;
  }

  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    if (!schema.enum.some(v => deepEqual(v, val))) {
      const choices =
        schema.enum
          .slice(0, 6)
          .map(v => JSON.stringify(v))
          .join(', ') + (schema.enum.length > 6 ? ', …' : '');
      issues.push({ key: path, message: `Set ${labelPath(path)} to one of: ${choices}.` });
    }
  }

  if (typeof val === 'number' && Number.isFinite(val)) {
    if (typeof schema.minimum === 'number' && Number.isFinite(schema.minimum) && val < schema.minimum) {
      issues.push({ key: path, message: `Set ${labelPath(path)} to at least ${schema.minimum}.` });
    }
    if (typeof schema.maximum === 'number' && Number.isFinite(schema.maximum) && val > schema.maximum) {
      issues.push({ key: path, message: `Set ${labelPath(path)} to at most ${schema.maximum}.` });
    }
    if (
      typeof schema.exclusiveMinimum === 'number' &&
      Number.isFinite(schema.exclusiveMinimum) &&
      val <= schema.exclusiveMinimum
    ) {
      issues.push({ key: path, message: `Set ${labelPath(path)} to greater than ${schema.exclusiveMinimum}.` });
    }
    if (
      typeof schema.exclusiveMaximum === 'number' &&
      Number.isFinite(schema.exclusiveMaximum) &&
      val >= schema.exclusiveMaximum
    ) {
      issues.push({ key: path, message: `Set ${labelPath(path)} to less than ${schema.exclusiveMaximum}.` });
    }
  }

  if (typeof val === 'string') {
    const len = typeof schema.minLength === 'number' || typeof schema.maxLength === 'number' ? codePointLength(val) : 0;
    if (typeof schema.minLength === 'number' && len < schema.minLength) {
      issues.push({
        key: path,
        message: `Set ${labelPath(path)} to at least ${schema.minLength} character${schema.minLength === 1 ? '' : 's'}.`,
      });
    }
    if (typeof schema.maxLength === 'number' && len > schema.maxLength) {
      issues.push({
        key: path,
        message: `Set ${labelPath(path)} to at most ${schema.maxLength} character${schema.maxLength === 1 ? '' : 's'}.`,
      });
    }
    if (typeof schema.pattern === 'string') {
      const re = getCompiledPattern(schema.pattern);
      if (re && !re.test(val)) {
        issues.push({ key: path, message: `Format ${labelPath(path)} to match /${schema.pattern}/.` });
      }
    }
  }

  if (Array.isArray(val)) {
    if (typeof schema.minItems === 'number' && val.length < schema.minItems) {
      issues.push({
        key: path,
        message: `Provide at least ${schema.minItems} item${schema.minItems === 1 ? '' : 's'} for ${labelPath(path)}.`,
      });
    }
    if (typeof schema.maxItems === 'number' && val.length > schema.maxItems) {
      issues.push({
        key: path,
        message: `Provide at most ${schema.maxItems} item${schema.maxItems === 1 ? '' : 's'} for ${labelPath(path)}.`,
      });
    }
    let itemsStart = 0;
    if (Array.isArray(schema.prefixItems)) {
      const limit = Math.min(val.length, schema.prefixItems.length);
      for (let i = 0; i < limit; i++) {
        if (isRecord(schema.prefixItems[i])) {
          validateNode(val[i], schema.prefixItems[i] as Record<string, unknown>, joinIndex(path, i), depth + 1, issues);
        }
      }
      itemsStart = schema.prefixItems.length;
    }
    if (schema.items === false && val.length > itemsStart) {
      issues.push({
        key: path,
        message:
          itemsStart > 0
            ? `Remove extra items after index ${itemsStart - 1} in ${labelPath(path)}.`
            : `Remove unexpected items in ${labelPath(path)}.`,
      });
    } else if (isRecord(schema.items)) {
      for (let i = itemsStart; i < val.length; i++) {
        validateNode(val[i], schema.items, joinIndex(path, i), depth + 1, issues);
      }
    }
  }

  if (isRecord(val)) {
    const props = isRecord(schema.properties) ? schema.properties : undefined;
    const knownKeys = props ? Object.keys(props) : [];
    const patternProps = isRecord(schema.patternProperties) ? Object.entries(schema.patternProperties) : undefined;

    for (const key of stringList(schema.required)) {
      if (!isOwn(val, key) || val[key] === undefined) {
        const childPath = joinProp(path, key);
        issues.push({ key: childPath, message: `Provide required parameter "${childPath}".` });
      }
    }

    for (const [key, entryVal] of Object.entries(val)) {
      if (entryVal === undefined) continue;
      const childPath = joinProp(path, key);
      if (props && isOwn(props, key) && isRecord(props[key])) {
        validateNode(entryVal, props[key] as Record<string, unknown>, childPath, depth + 1, issues);
        continue;
      }
      let matchedPattern = false;
      if (patternProps) {
        for (const [pat, patSchema] of patternProps) {
          const re = getCompiledPattern(pat);
          if (re && re.test(key)) {
            matchedPattern = true;
            if (isRecord(patSchema)) validateNode(entryVal, patSchema, childPath, depth + 1, issues);
          }
        }
      }
      if (matchedPattern) continue;
      if (schema.additionalProperties === false) {
        const suggestion = suggestKey(key, knownKeys);
        issues.push({
          key: childPath,
          message: suggestion
            ? `Remove unexpected parameter "${childPath}" — did you mean "${suggestion}"?`
            : `Remove unexpected parameter "${childPath}".`,
        });
      } else if (isRecord(schema.additionalProperties)) {
        validateNode(entryVal, schema.additionalProperties, childPath, depth + 1, issues);
      }
    }
  }

  if (Array.isArray(schema.oneOf)) {
    validateUnion('oneOf', schema.oneOf, val, path, depth, issues);
  }
  if (Array.isArray(schema.anyOf)) {
    validateUnion('anyOf', schema.anyOf, val, path, depth, issues);
  }
}

export function validateToolArgs(
  tool: ArgToolLike | undefined,
  args: Record<string, unknown> | undefined | null,
): ValidationIssue[] {
  if (!tool) return [];
  const schema = resolveToolInputSchema(tool);
  if (!schema || !isRecord(schema)) return [];
  const input = isRecord(args) ? args : {};
  const issues: ValidationIssue[] = [];
  validateNode(input, schema, '', 0, issues);
  return issues;
}

function resolveToolOutputSchema(tool: OutputToolLike): Record<string, unknown> | undefined {
  for (const candidate of [tool.outputSchema, tool.output_schema]) {
    if (isRecord(candidate)) return candidate;
    if (typeof candidate === 'string') {
      try {
        const parsed: unknown = JSON.parse(candidate);
        if (isRecord(parsed)) return parsed;
      } catch {
        // Ignore invalid JSON and fall through.
      }
    }
  }
  return undefined;
}

export function validateToolOutput(tool: OutputToolLike | undefined, output: unknown): ValidationIssue[] {
  if (!tool) return [];
  const schema = resolveToolOutputSchema(tool);
  if (!schema || !isRecord(schema)) return [];
  if (!isRecord(output)) {
    return [{ key: '', message: `Pass output as object (received ${actualType(output)}).` }];
  }
  const issues: ValidationIssue[] = [];
  validateNode(output, schema, '', 0, issues);
  return issues;
}

export function formatValidationError(tool: ArgToolLike, issues: ValidationIssue[]): string {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const issue of issues) {
    if (seen.has(issue.message)) continue;
    seen.add(issue.message);
    unique.push(issue.message);
  }
  const shown = unique.slice(0, MAX_FORMAT_ISSUES);
  const remaining = unique.length - shown.length;
  const instructions = shown.join(' ') + (remaining > 0 ? ` (+${remaining} more)` : '');
  return `Invalid arguments for ${tool.name}: ${instructions}\n\nExpected signature: ${formatToolSignature(tool)}`;
}
