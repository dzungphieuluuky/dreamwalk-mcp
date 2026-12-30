import { isRecord, resolveToolInputSchema } from './schema-sanitizer';

export interface ToolSignatureOptions {
  maxChars?: number;
  maxDepth?: number;
}

export type SignatureToolLike = {
  name: string;
  input_schema?: unknown;
  inputSchema?: unknown;
  schema?: unknown;
};

const DEFAULT_MAX_CHARS = 500;
const DEFAULT_MAX_DEPTH = 2;
const MAX_UNION_BRANCHES = 4;
const MAX_NESTED_KEYS = 6;
const MAX_ENUM_VALUES = 5;
const MAX_DEFAULT_LEN = 24;
const MAX_DESC_LEN = 60;

function formatRange(min: unknown, max: unknown, prefix = ''): string {
  const hasMin = typeof min === 'number' && Number.isFinite(min);
  const hasMax = typeof max === 'number' && Number.isFinite(max);
  if (hasMin && hasMax) return ` [${prefix}${min}..${max}]`;
  if (hasMin) return ` [${prefix}>=${min}]`;
  if (hasMax) return ` [${prefix}<=${max}]`;
  return '';
}

function formatBounds(prop: Record<string, unknown>): string {
  const numeric = formatRange(prop.minimum, prop.maximum);
  if (numeric) return numeric;
  const strLen = formatRange(prop.minLength, prop.maxLength, 'len ');
  if (strLen) return strLen;
  return formatRange(prop.minItems, prop.maxItems, 'items ');
}

function formatType(prop: Record<string, unknown>, depth: number, maxDepth: number): string {
  if ('const' in prop && prop.const !== undefined) {
    return JSON.stringify(prop.const) ?? 'any';
  }

  if (Array.isArray(prop.type)) {
    const types = prop.type.filter((t): t is string => typeof t === 'string');
    if (types.length > 0) return types.join('|');
  }

  if (!prop.type) {
    const variants = Array.isArray(prop.anyOf) ? prop.anyOf : Array.isArray(prop.oneOf) ? prop.oneOf : undefined;
    if (variants && variants.length > 0) {
      const shown = variants
        .slice(0, MAX_UNION_BRANCHES)
        .map(v => (isRecord(v) ? formatType(v, depth, maxDepth) : 'any'));
      return `${shown.join('|')}${variants.length > MAX_UNION_BRANCHES ? '|…' : ''}`;
    }
  }

  if (prop.type === 'array') {
    return isRecord(prop.items) ? `${formatType(prop.items, depth + 1, maxDepth)}[]` : 'any[]';
  }

  if (isRecord(prop.properties)) {
    if (depth >= maxDepth) return 'object';
    const nestedRequired = new Set(
      Array.isArray(prop.required) ? prop.required.filter((r): r is string => typeof r === 'string') : [],
    );
    const entries = Object.entries(prop.properties);
    const shown = entries.slice(0, MAX_NESTED_KEYS).map(([k, v]) => {
      const star = nestedRequired.has(k) ? '*' : '';
      if (isRecord(v)) {
        const hasShape =
          Boolean(v.type) || 'const' in v || isRecord(v.properties) || Array.isArray(v.anyOf) || Array.isArray(v.oneOf);
        if (hasShape) return `${k}${star}: ${formatType(v, depth + 1, maxDepth)}`;
      }
      return `${k}${star}`;
    });
    return `object{${shown.join(', ')}${entries.length > MAX_NESTED_KEYS ? ', …' : ''}}`;
  }

  return typeof prop.type === 'string' ? prop.type : 'any';
}

function formatProperty(
  key: string,
  prop: Record<string, unknown>,
  isRequired: boolean,
  maxDepth: number,
  includeConstraints: boolean,
  includeDesc: boolean,
): string {
  const typeStr = formatType(prop, 1, maxDepth);
  const reqMark = isRequired ? '*' : '?';

  let enumPart = '';
  let boundsPart = '';
  let defaultPart = '';
  if (includeConstraints) {
    if (Array.isArray(prop.enum) && prop.enum.length > 0) {
      const vals = prop.enum.slice(0, MAX_ENUM_VALUES).map(String).join('|');
      enumPart = ` (${vals}${prop.enum.length > MAX_ENUM_VALUES ? '…' : ''})`;
    }
    boundsPart = formatBounds(prop);
    if ('default' in prop && prop.default !== undefined) {
      const serialized = JSON.stringify(prop.default);
      if (serialized !== undefined && serialized.length <= MAX_DEFAULT_LEN) {
        defaultPart = `=${serialized}`;
      }
    }
  }

  let descPart = '';
  if (includeDesc && typeof prop.description === 'string' && prop.description.trim()) {
    descPart = ` — ${prop.description.replace(/\s+/g, ' ').trim().slice(0, MAX_DESC_LEN)}`;
  }

  return `${key}: ${typeStr}${reqMark}${enumPart}${boundsPart}${defaultPart}${descPart}`;
}

export function formatToolSignature(tool: SignatureToolLike, options?: ToolSignatureOptions): string {
  const maxChars = options?.maxChars ?? DEFAULT_MAX_CHARS;
  const maxDepth = options?.maxDepth ?? DEFAULT_MAX_DEPTH;
  const schema = resolveToolInputSchema(tool);

  const props = schema && isRecord(schema.properties) ? schema.properties : undefined;
  const entries = props
    ? Object.entries(props).filter((e): e is [string, Record<string, unknown>] => isRecord(e[1]))
    : [];

  if (entries.length === 0) {
    const variants =
      schema && Array.isArray(schema.oneOf)
        ? schema.oneOf
        : schema && Array.isArray(schema.anyOf)
          ? schema.anyOf
          : undefined;
    if (variants && variants.length > 0 && variants.every(v => isRecord(v) && isRecord(v.properties))) {
      const shownBranches = (variants as Record<string, unknown>[]).slice(0, MAX_UNION_BRANCHES);
      const more = variants.length > MAX_UNION_BRANCHES ? ' | …' : '';
      const unionTiers: Array<{ depth: number; constraints: boolean; desc: boolean; namesOnly?: boolean }> = [
        { depth: maxDepth, constraints: true, desc: true },
        { depth: maxDepth, constraints: true, desc: false },
        { depth: 0, constraints: true, desc: false },
        { depth: 0, constraints: false, desc: false },
        { depth: 0, constraints: false, desc: false, namesOnly: true },
      ];
      let shortest = '';
      for (const tier of unionTiers) {
        const rendered = shownBranches.map(branch => {
          const bProps = branch.properties as Record<string, unknown>;
          const bEntries = Object.entries(bProps).filter((e): e is [string, Record<string, unknown>] => isRecord(e[1]));
          const bReq = new Set(
            Array.isArray(branch.required) ? branch.required.filter((r): r is string => typeof r === 'string') : [],
          );
          const parts = bEntries.map(([k, v]) =>
            tier.namesOnly
              ? `${k}${bReq.has(k) ? '*' : '?'}`
              : formatProperty(k, v, bReq.has(k), tier.depth, tier.constraints, tier.desc),
          );
          return `{${parts.join(', ')}}`;
        });
        const candidate = `${tool.name}(${rendered.join(' | ')}${more})`;
        if (candidate.length <= maxChars) return candidate;
        shortest = candidate;
      }
      if (maxChars <= 0) return '';
      return `${shortest.slice(0, Math.max(0, maxChars - 1))}…`;
    }

    const empty = `${tool.name}(no params)`;
    return empty.length <= maxChars ? empty : empty.slice(0, Math.max(0, maxChars));
  }

  const required = new Set(
    schema && Array.isArray(schema.required) ? schema.required.filter((r): r is string => typeof r === 'string') : [],
  );

  const tiers: Array<{ depth: number; constraints: boolean; desc: boolean }> = [
    { depth: maxDepth, constraints: true, desc: true },
    { depth: maxDepth, constraints: true, desc: false },
    { depth: 0, constraints: true, desc: false },
    { depth: 0, constraints: false, desc: false },
  ];

  for (const tier of tiers) {
    const parts = entries.map(([k, v]) =>
      formatProperty(k, v, required.has(k), tier.depth, tier.constraints, tier.desc),
    );
    const candidate = `${tool.name}(${parts.join(', ')})`;
    if (candidate.length <= maxChars) return candidate;
  }

  const nameTokens = entries.map(([k]) => `${k}${required.has(k) ? '*' : '?'}`);
  const namesOnly = `${tool.name}(${nameTokens.join(', ')})`;
  if (namesOnly.length <= maxChars) return namesOnly;

  const prefix = `${tool.name}(`;
  const suffixFor = (remaining: number) => (remaining > 0 ? `, … +${remaining} more)` : ')');
  const chosen: string[] = [];
  for (let i = 0; i < nameTokens.length; i++) {
    const next = [...chosen, nameTokens[i]!];
    const remaining = nameTokens.length - next.length;
    if (`${prefix}${next.join(', ')}${suffixFor(remaining)}`.length <= maxChars) {
      chosen.push(nameTokens[i]!);
    } else {
      break;
    }
  }
  if (chosen.length > 0) {
    const remaining = nameTokens.length - chosen.length;
    return `${prefix}${chosen.join(', ')}${suffixFor(remaining)}`;
  }

  const zeroCandidate = `${prefix}… +${nameTokens.length} more)`;
  if (zeroCandidate.length <= maxChars) return zeroCandidate;
  if (maxChars <= 0) return '';
  return `${tool.name.slice(0, Math.max(0, maxChars - 1))}…`;
}
