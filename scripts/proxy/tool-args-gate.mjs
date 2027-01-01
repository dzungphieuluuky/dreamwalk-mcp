// Generated from packages/core-protocol/src/tool-args.ts via pnpm sync:schemas — do not edit directly.


// packages/core-protocol/src/tool-identity.ts
var browserTools = [
  "browser_list_tabs",
  "browser_read_tab",
  "browser_snapshot_tab",
  "browser_get_selection",
  "browser_wait",
  "browser_open_tab",
  "browser_navigate",
  "browser_focus_tab",
  "browser_close_tab",
  "browser_interact_tab"
];
var BROWSER_TOOL_SET = new Set(browserTools);
var isLocalBrowserTool = (name) => BROWSER_TOOL_SET.has(name);

// packages/core-protocol/src/schema-sanitizer.ts
function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function resolveToolInputSchema(tool) {
  if (!isRecord(tool)) return void 0;
  for (const candidate of [tool.inputSchema, tool.input_schema, tool.schema]) {
    if (isRecord(candidate)) return candidate;
    if (typeof candidate === "string") {
      try {
        const parsed = JSON.parse(candidate);
        if (isRecord(parsed)) return parsed;
      } catch {
      }
    }
  }
  return void 0;
}

// packages/core-protocol/src/tool-signature.ts
var DEFAULT_MAX_CHARS = 500;
var DEFAULT_MAX_DEPTH = 2;
var MAX_UNION_BRANCHES = 4;
var MAX_NESTED_KEYS = 6;
var MAX_ENUM_VALUES = 5;
var MAX_DEFAULT_LEN = 24;
var MAX_DESC_LEN = 60;
function formatRange(min, max, prefix = "") {
  const hasMin = typeof min === "number" && Number.isFinite(min);
  const hasMax = typeof max === "number" && Number.isFinite(max);
  if (hasMin && hasMax) return ` [${prefix}${min}..${max}]`;
  if (hasMin) return ` [${prefix}>=${min}]`;
  if (hasMax) return ` [${prefix}<=${max}]`;
  return "";
}
function formatBounds(prop) {
  const numeric = formatRange(prop.minimum, prop.maximum);
  if (numeric) return numeric;
  const strLen = formatRange(prop.minLength, prop.maxLength, "len ");
  if (strLen) return strLen;
  return formatRange(prop.minItems, prop.maxItems, "items ");
}
function formatType(prop, depth, maxDepth) {
  if ("const" in prop && prop.const !== void 0) {
    return JSON.stringify(prop.const) ?? "any";
  }
  if (Array.isArray(prop.type)) {
    const types = prop.type.filter((t) => typeof t === "string");
    if (types.length > 0) return types.join("|");
  }
  if (!prop.type) {
    const variants = Array.isArray(prop.anyOf) ? prop.anyOf : Array.isArray(prop.oneOf) ? prop.oneOf : void 0;
    if (variants && variants.length > 0) {
      const shown = variants.slice(0, MAX_UNION_BRANCHES).map((v) => isRecord(v) ? formatType(v, depth, maxDepth) : "any");
      return `${shown.join("|")}${variants.length > MAX_UNION_BRANCHES ? "|\u2026" : ""}`;
    }
  }
  if (prop.type === "array") {
    return isRecord(prop.items) ? `${formatType(prop.items, depth + 1, maxDepth)}[]` : "any[]";
  }
  if (isRecord(prop.properties)) {
    if (depth >= maxDepth) return "object";
    const nestedRequired = new Set(
      Array.isArray(prop.required) ? prop.required.filter((r) => typeof r === "string") : []
    );
    const entries = Object.entries(prop.properties);
    const shown = entries.slice(0, MAX_NESTED_KEYS).map(([k, v]) => {
      const star = nestedRequired.has(k) ? "*" : "";
      if (isRecord(v)) {
        const hasShape = Boolean(v.type) || "const" in v || isRecord(v.properties) || Array.isArray(v.anyOf) || Array.isArray(v.oneOf);
        if (hasShape) return `${k}${star}: ${formatType(v, depth + 1, maxDepth)}`;
      }
      return `${k}${star}`;
    });
    return `object{${shown.join(", ")}${entries.length > MAX_NESTED_KEYS ? ", \u2026" : ""}}`;
  }
  return typeof prop.type === "string" ? prop.type : "any";
}
function formatProperty(key, prop, isRequired, maxDepth, includeConstraints, includeDesc) {
  const typeStr = formatType(prop, 1, maxDepth);
  const reqMark = isRequired ? "*" : "?";
  let enumPart = "";
  let boundsPart = "";
  let defaultPart = "";
  if (includeConstraints) {
    if (Array.isArray(prop.enum) && prop.enum.length > 0) {
      const vals = prop.enum.slice(0, MAX_ENUM_VALUES).map(String).join("|");
      enumPart = ` (${vals}${prop.enum.length > MAX_ENUM_VALUES ? "\u2026" : ""})`;
    }
    boundsPart = formatBounds(prop);
    if ("default" in prop && prop.default !== void 0) {
      const serialized = JSON.stringify(prop.default);
      if (serialized !== void 0 && serialized.length <= MAX_DEFAULT_LEN) {
        defaultPart = `=${serialized}`;
      }
    }
  }
  let descPart = "";
  if (includeDesc && typeof prop.description === "string" && prop.description.trim()) {
    descPart = ` \u2014 ${prop.description.replace(/\s+/g, " ").trim().slice(0, MAX_DESC_LEN)}`;
  }
  return `${key}: ${typeStr}${reqMark}${enumPart}${boundsPart}${defaultPart}${descPart}`;
}
function formatToolSignature(tool, options) {
  const maxChars = options?.maxChars ?? DEFAULT_MAX_CHARS;
  const maxDepth = options?.maxDepth ?? DEFAULT_MAX_DEPTH;
  const schema = resolveToolInputSchema(tool);
  const props = schema && isRecord(schema.properties) ? schema.properties : void 0;
  const entries = props ? Object.entries(props).filter((e) => isRecord(e[1])) : [];
  if (entries.length === 0) {
    const variants = schema && Array.isArray(schema.oneOf) ? schema.oneOf : schema && Array.isArray(schema.anyOf) ? schema.anyOf : void 0;
    if (variants && variants.length > 0 && variants.every((v) => isRecord(v) && isRecord(v.properties))) {
      const shownBranches = variants.slice(0, MAX_UNION_BRANCHES);
      const more = variants.length > MAX_UNION_BRANCHES ? " | \u2026" : "";
      const unionTiers = [
        { depth: maxDepth, constraints: true, desc: true },
        { depth: maxDepth, constraints: true, desc: false },
        { depth: 0, constraints: true, desc: false },
        { depth: 0, constraints: false, desc: false },
        { depth: 0, constraints: false, desc: false, namesOnly: true }
      ];
      let shortest = "";
      for (const tier of unionTiers) {
        const rendered = shownBranches.map((branch) => {
          const bProps = branch.properties;
          const bEntries = Object.entries(bProps).filter((e) => isRecord(e[1]));
          const bReq = new Set(
            Array.isArray(branch.required) ? branch.required.filter((r) => typeof r === "string") : []
          );
          const parts = bEntries.map(
            ([k, v]) => tier.namesOnly ? `${k}${bReq.has(k) ? "*" : "?"}` : formatProperty(k, v, bReq.has(k), tier.depth, tier.constraints, tier.desc)
          );
          return `{${parts.join(", ")}}`;
        });
        const candidate = `${tool.name}(${rendered.join(" | ")}${more})`;
        if (candidate.length <= maxChars) return candidate;
        shortest = candidate;
      }
      if (maxChars <= 0) return "";
      return `${shortest.slice(0, Math.max(0, maxChars - 1))}\u2026`;
    }
    const empty = `${tool.name}(no params)`;
    return empty.length <= maxChars ? empty : empty.slice(0, Math.max(0, maxChars));
  }
  const required = new Set(
    schema && Array.isArray(schema.required) ? schema.required.filter((r) => typeof r === "string") : []
  );
  const tiers = [
    { depth: maxDepth, constraints: true, desc: true },
    { depth: maxDepth, constraints: true, desc: false },
    { depth: 0, constraints: true, desc: false },
    { depth: 0, constraints: false, desc: false }
  ];
  for (const tier of tiers) {
    const parts = entries.map(
      ([k, v]) => formatProperty(k, v, required.has(k), tier.depth, tier.constraints, tier.desc)
    );
    const candidate = `${tool.name}(${parts.join(", ")})`;
    if (candidate.length <= maxChars) return candidate;
  }
  const nameTokens = entries.map(([k]) => `${k}${required.has(k) ? "*" : "?"}`);
  const namesOnly = `${tool.name}(${nameTokens.join(", ")})`;
  if (namesOnly.length <= maxChars) return namesOnly;
  const prefix = `${tool.name}(`;
  const suffixFor = (remaining) => remaining > 0 ? `, \u2026 +${remaining} more)` : ")";
  const chosen = [];
  for (let i = 0; i < nameTokens.length; i++) {
    const next = [...chosen, nameTokens[i]];
    const remaining = nameTokens.length - next.length;
    if (`${prefix}${next.join(", ")}${suffixFor(remaining)}`.length <= maxChars) {
      chosen.push(nameTokens[i]);
    } else {
      break;
    }
  }
  if (chosen.length > 0) {
    const remaining = nameTokens.length - chosen.length;
    return `${prefix}${chosen.join(", ")}${suffixFor(remaining)}`;
  }
  const zeroCandidate = `${prefix}\u2026 +${nameTokens.length} more)`;
  if (zeroCandidate.length <= maxChars) return zeroCandidate;
  if (maxChars <= 0) return "";
  return `${tool.name.slice(0, Math.max(0, maxChars - 1))}\u2026`;
}

// packages/core-protocol/src/tool-args.ts
var INT_RE = /^[+-]?\d+(?:\.0+)?$/;
var NUM_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
var MAX_SCHEMA_DEPTH = 16;
var MAX_PATTERN_CACHE = 128;
var MAX_FORMAT_ISSUES = 8;
var patternCache = /* @__PURE__ */ new Map();
function isOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}
function getCompiledPattern(pattern) {
  const cached = patternCache.get(pattern);
  if (cached !== void 0) return cached;
  let re = null;
  try {
    re = new RegExp(pattern);
  } catch {
    re = null;
  }
  if (patternCache.size >= MAX_PATTERN_CACHE) {
    const oldest = patternCache.keys().next().value;
    if (oldest !== void 0) patternCache.delete(oldest);
  }
  patternCache.set(pattern, re);
  return re;
}
function schemaTypes(prop) {
  if (typeof prop.type === "string") return [prop.type];
  if (Array.isArray(prop.type)) return prop.type.filter((t) => typeof t === "string");
  return [];
}
function isExplicitlyNullable(prop) {
  if (schemaTypes(prop).includes("null")) return true;
  for (const key of ["anyOf", "oneOf"]) {
    const branches = prop[key];
    if (!Array.isArray(branches)) continue;
    if (branches.some((b) => isRecord(b) && (b.type === "null" || Array.isArray(b.type) && b.type.includes("null")))) {
      return true;
    }
  }
  return false;
}
function singleConcreteType(prop) {
  if (Array.isArray(prop.anyOf) || Array.isArray(prop.oneOf)) return void 0;
  const types = schemaTypes(prop);
  return types.length === 1 ? types[0] : void 0;
}
function getUnionVariants(schema) {
  const raw = Array.isArray(schema.oneOf) ? schema.oneOf : Array.isArray(schema.anyOf) ? schema.anyOf : void 0;
  if (!raw || raw.length === 0) return void 0;
  const variants = raw.filter(isRecord);
  return variants.length === raw.length ? variants : void 0;
}
function isObjectUnion(variants) {
  return variants.every((v) => v.type === "object" || isRecord(v.properties));
}
function stringList(raw) {
  return Array.isArray(raw) ? raw.filter((k) => typeof k === "string") : [];
}
function isScalarTarget(target) {
  return target === "integer" || target === "number" || target === "boolean" || target === "string";
}
function defineSafe(out, key, value) {
  Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
}
function copySafe(args) {
  const out = {};
  for (const [key, rawVal] of Object.entries(args)) {
    if (rawVal === void 0) continue;
    defineSafe(out, key, rawVal);
  }
  return out;
}
function coerceScalar(val, targetType) {
  if (targetType === "integer") {
    if (typeof val === "string") {
      const s = val.trim();
      if (INT_RE.test(s)) {
        const n = Number(s);
        return Number.isSafeInteger(n) ? n === 0 ? 0 : n : val;
      }
    }
    return val;
  }
  if (targetType === "number") {
    if (typeof val === "string") {
      const s = val.trim();
      if (NUM_RE.test(s)) {
        const n = Number(s);
        return Number.isFinite(n) ? n : val;
      }
    }
    return val;
  }
  if (targetType === "boolean") {
    if (typeof val === "string") {
      const low = val.trim().toLowerCase();
      if (low === "true") return true;
      if (low === "false") return false;
    }
    return val;
  }
  if (targetType === "string") {
    if (typeof val === "number" && Number.isFinite(val) || typeof val === "boolean") {
      return String(val);
    }
    return val;
  }
  return val;
}
function tryParseJson(raw, open, close) {
  const trimmed = raw.trim();
  if (trimmed.length < 2 || trimmed[0] !== open || trimmed[trimmed.length - 1] !== close) return void 0;
  try {
    return JSON.parse(trimmed);
  } catch {
    return void 0;
  }
}
function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, i) => deepEqual(item, b[i]));
  }
  const recA = a;
  const recB = b;
  const keysA = Object.keys(recA);
  if (keysA.length !== Object.keys(recB).length) return false;
  return keysA.every((k) => isOwn(recB, k) && deepEqual(recA[k], recB[k]));
}
function matchesDiscriminatorValue(prop, val) {
  if ("const" in prop) return deepEqual(val, prop.const);
  if (Array.isArray(prop.enum)) return prop.enum.some((v) => deepEqual(v, val));
  return false;
}
function getSharedDiscriminatorKeys(variants) {
  const counts = /* @__PURE__ */ new Map();
  for (const branch of variants) {
    if (!isRecord(branch.properties)) continue;
    for (const [k, prop] of Object.entries(branch.properties)) {
      if (isRecord(prop) && ("const" in prop || Array.isArray(prop.enum))) {
        counts.set(k, (counts.get(k) ?? 0) + 1);
      }
    }
  }
  const shared = /* @__PURE__ */ new Set();
  for (const [k, n] of counts) {
    if (n >= 2) shared.add(k);
  }
  return shared;
}
function scoreBranch(branch, val, sharedDiscKeys, allVariants) {
  let score = 0;
  const props = isRecord(branch.properties) ? branch.properties : {};
  const req = new Set(stringList(branch.required));
  for (const pk of sharedDiscKeys) {
    const prop = isRecord(props[pk]) ? props[pk] : void 0;
    if (!prop) continue;
    const hasVal = isOwn(val, pk) && val[pk] !== void 0;
    if (hasVal) {
      score += matchesDiscriminatorValue(prop, val[pk]) ? 100 : -1e3;
    } else if (!req.has(pk) && allVariants.some((other) => other !== branch && stringList(other.required).includes(pk))) {
      score += 40;
    }
  }
  for (const [k, v] of Object.entries(val)) {
    if (v === void 0) continue;
    if (isOwn(props, k)) score += 10;
    else if (branch.additionalProperties === false) score -= 15;
  }
  return score;
}
function selectBestBranch(variants, val) {
  if (!isObjectUnion(variants)) return void 0;
  const shared = getSharedDiscriminatorKeys(variants);
  let best;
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
function coerceObject(obj, schema, depth) {
  if (depth > MAX_SCHEMA_DEPTH) return copySafe(obj);
  const variants = getUnionVariants(schema);
  const objVariants = variants && isObjectUnion(variants) ? variants : void 0;
  const branch = objVariants ? selectBestBranch(objVariants, obj) : void 0;
  const baseProps = isRecord(schema.properties) ? schema.properties : void 0;
  const branchProps = branch && isRecord(branch.properties) ? branch.properties : void 0;
  const unionProps = {};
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
  const addPropSchema = isRecord(schema.additionalProperties) ? schema.additionalProperties : branch && isRecord(branch.additionalProperties) ? branch.additionalProperties : void 0;
  const out = {};
  for (const [key, rawVal] of Object.entries(obj)) {
    if (rawVal === void 0) continue;
    const directProp = baseProps && isOwn(baseProps, key) && isRecord(baseProps[key]) ? baseProps[key] : branchProps && isOwn(branchProps, key) && isRecord(branchProps[key]) ? branchProps[key] : void 0;
    const knownForNull = directProp ?? (isOwn(unionProps, key) && isRecord(unionProps[key]) ? unionProps[key] : void 0);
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
function coerceValue(rawVal, prop, depth) {
  if (depth > MAX_SCHEMA_DEPTH) return rawVal;
  const variants = getUnionVariants(prop);
  const objUnion = Boolean(variants && isObjectUnion(variants));
  const target = singleConcreteType(prop);
  if (variants && !objUnion) return rawVal;
  if (isScalarTarget(target)) {
    return coerceScalar(rawVal, target);
  }
  if (target === "array") {
    let list;
    if (Array.isArray(rawVal)) {
      list = rawVal;
    } else if (typeof rawVal === "string") {
      const parsed = tryParseJson(rawVal, "[", "]");
      list = Array.isArray(parsed) ? parsed : [rawVal];
    } else {
      list = [rawVal];
    }
    const prefixItems = Array.isArray(prop.prefixItems) ? prop.prefixItems : void 0;
    const itemSchema = isRecord(prop.items) ? prop.items : void 0;
    return list.map((item, i) => {
      if (prefixItems && i < prefixItems.length && isRecord(prefixItems[i])) {
        return coerceValue(item, prefixItems[i], depth + 1);
      }
      if (itemSchema) return coerceValue(item, itemSchema, depth + 1);
      return item;
    });
  }
  if (target === "object" || objUnion || isRecord(prop.properties) || isRecord(prop.additionalProperties)) {
    if (typeof rawVal === "string") {
      const parsed = tryParseJson(rawVal, "{", "}");
      if (isRecord(parsed)) return coerceObject(parsed, prop, depth);
      return rawVal;
    }
    if (isRecord(rawVal)) return coerceObject(rawVal, prop, depth);
  }
  return rawVal;
}
function coerceToolArgs(tool, args) {
  if (!isRecord(args)) return {};
  const schema = tool ? resolveToolInputSchema(tool) : void 0;
  const variants = schema ? getUnionVariants(schema) : void 0;
  if (!schema || !isRecord(schema.properties) && !isRecord(schema.additionalProperties) && !(variants && isObjectUnion(variants))) {
    return copySafe(args);
  }
  return coerceObject(args, schema, 0);
}
function matchesType(val, expected) {
  switch (expected) {
    case "string":
      return typeof val === "string";
    case "number":
      return typeof val === "number" && Number.isFinite(val);
    case "integer":
      return typeof val === "number" && Number.isInteger(val);
    case "boolean":
      return typeof val === "boolean";
    case "array":
      return Array.isArray(val);
    case "object":
      return isRecord(val);
    case "null":
      return val === null;
    default:
      return true;
  }
}
function codePointLength(str) {
  let len = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 55296 && code <= 56319 && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 56320 && next <= 57343) i++;
    }
    len++;
  }
  return len;
}
function normalizeIdent(s) {
  return s.toLowerCase().replace(/[_-]/g, "");
}
function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    const curr = [i];
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = curr;
  }
  return prev[n];
}
function suggestKey(unknownKey, knownKeys) {
  const target = normalizeIdent(unknownKey);
  if (target.length > 0) {
    const exact = knownKeys.find((c) => normalizeIdent(c) === target);
    if (exact) return exact;
  }
  let best;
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
function joinProp(base, key) {
  return base ? `${base}.${key}` : key;
}
function joinIndex(base, idx) {
  return `${base}[${idx}]`;
}
function actualType(val) {
  return val === null ? "null" : Array.isArray(val) ? "array" : typeof val;
}
function labelPath(path) {
  return path ? `"${path}"` : "arguments";
}
function validateUnion(kind, rawVariants, val, path, depth, parentIssues) {
  const variants = rawVariants.filter(isRecord);
  if (variants.length === 0) return;
  const branchResults = variants.map((branch) => {
    const bIssues = [];
    validateNode(val, branch, path, depth + 1, bIssues);
    return { branch, issues: bIssues };
  });
  const validCount = branchResults.filter((r) => r.issues.length === 0).length;
  if (kind === "anyOf" && validCount >= 1) return;
  if (kind === "oneOf" && validCount === 1) return;
  if (kind === "oneOf" && validCount > 1) {
    parentIssues.push({
      key: path,
      message: `Provide arguments matching exactly one valid form${path ? ` for "${path}"` : ""}.`
    });
    return;
  }
  const pushUnique = (list) => {
    for (const issue of list) {
      if (!parentIssues.some((p) => p.key === issue.key && p.message === issue.message)) {
        parentIssues.push(issue);
      }
    }
  };
  if (isObjectUnion(variants) && isRecord(val)) {
    const shared = getSharedDiscriminatorKeys(variants);
    const scored = branchResults.map((r) => ({
      ...r,
      score: scoreBranch(r.branch, val, shared, variants)
    }));
    const topScore = Math.max(...scored.map((s) => s.score));
    const tied = scored.filter((s) => s.score === topScore);
    if (tied.length > 1) {
      const missingPerBranch = tied.map((t) => {
        const req = stringList(t.branch.required);
        return req.filter((k) => !isOwn(val, k) || val[k] === void 0);
      });
      if (missingPerBranch.every((m) => m.length === 1)) {
        const options = [...new Set(missingPerBranch.map((m) => m[0]))];
        if (options.length > 1) {
          parentIssues.push({
            key: path,
            message: `Provide one of: ${options.map((k) => `"${k}"`).join(" or ")}.`
          });
          return;
        }
      }
      if (missingPerBranch.every((m) => m.length === 0)) {
        const unexpected = tied.every((t) => t.issues.every((i) => i.message.startsWith("Remove unexpected parameter")));
        if (unexpected) {
          const reqSets = tied.map((t) => stringList(t.branch.required));
          const uniqueKeys = [...new Set(reqSets.flat().filter((k) => !reqSets.every((rs) => rs.includes(k))))];
          const detail = uniqueKeys.length > 1 ? `: ${uniqueKeys.map((k) => `"${k}"`).join(" or ")}` : "";
          parentIssues.push({
            key: path,
            message: `Specify only one mutually exclusive form${path ? ` for "${path}"` : ""}${detail}.`
          });
          return;
        }
      }
    }
    tied.sort((a, b) => a.issues.length - b.issues.length);
    pushUnique(tied[0].issues);
    return;
  }
  const typeMatched = branchResults.find((r) => {
    const types = schemaTypes(r.branch);
    return types.length > 0 && types.some((t) => matchesType(val, t));
  });
  if (typeMatched && typeMatched.issues.length > 0) {
    pushUnique(typeMatched.issues);
    return;
  }
  const allowedTypes = [...new Set(variants.flatMap(schemaTypes))];
  if (allowedTypes.length > 0) {
    parentIssues.push({
      key: path,
      message: `Pass ${labelPath(path)} as ${allowedTypes.join(" or ")} (received ${actualType(val)}).`
    });
    return;
  }
  branchResults.sort((a, b) => a.issues.length - b.issues.length);
  pushUnique(branchResults[0].issues);
}
function validateNode(val, schema, path, depth, issues) {
  if (depth > MAX_SCHEMA_DEPTH) return;
  const allowed = schemaTypes(schema);
  if (allowed.length > 0 && !allowed.some((t) => matchesType(val, t))) {
    issues.push({
      key: path,
      message: `Pass ${labelPath(path)} as ${allowed.join(" or ")} (received ${actualType(val)}).`
    });
    return;
  }
  if ("const" in schema && !deepEqual(val, schema.const)) {
    issues.push({
      key: path,
      message: `Set ${labelPath(path)} to ${JSON.stringify(schema.const)}.`
    });
    return;
  }
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    if (!schema.enum.some((v) => deepEqual(v, val))) {
      const choices = schema.enum.slice(0, 6).map((v) => JSON.stringify(v)).join(", ") + (schema.enum.length > 6 ? ", \u2026" : "");
      issues.push({ key: path, message: `Set ${labelPath(path)} to one of: ${choices}.` });
    }
  }
  if (typeof val === "number" && Number.isFinite(val)) {
    if (typeof schema.minimum === "number" && Number.isFinite(schema.minimum) && val < schema.minimum) {
      issues.push({ key: path, message: `Set ${labelPath(path)} to at least ${schema.minimum}.` });
    }
    if (typeof schema.maximum === "number" && Number.isFinite(schema.maximum) && val > schema.maximum) {
      issues.push({ key: path, message: `Set ${labelPath(path)} to at most ${schema.maximum}.` });
    }
    if (typeof schema.exclusiveMinimum === "number" && Number.isFinite(schema.exclusiveMinimum) && val <= schema.exclusiveMinimum) {
      issues.push({ key: path, message: `Set ${labelPath(path)} to greater than ${schema.exclusiveMinimum}.` });
    }
    if (typeof schema.exclusiveMaximum === "number" && Number.isFinite(schema.exclusiveMaximum) && val >= schema.exclusiveMaximum) {
      issues.push({ key: path, message: `Set ${labelPath(path)} to less than ${schema.exclusiveMaximum}.` });
    }
  }
  if (typeof val === "string") {
    const len = typeof schema.minLength === "number" || typeof schema.maxLength === "number" ? codePointLength(val) : 0;
    if (typeof schema.minLength === "number" && len < schema.minLength) {
      issues.push({
        key: path,
        message: `Set ${labelPath(path)} to at least ${schema.minLength} character${schema.minLength === 1 ? "" : "s"}.`
      });
    }
    if (typeof schema.maxLength === "number" && len > schema.maxLength) {
      issues.push({
        key: path,
        message: `Set ${labelPath(path)} to at most ${schema.maxLength} character${schema.maxLength === 1 ? "" : "s"}.`
      });
    }
    if (typeof schema.pattern === "string") {
      const re = getCompiledPattern(schema.pattern);
      if (re && !re.test(val)) {
        issues.push({ key: path, message: `Format ${labelPath(path)} to match /${schema.pattern}/.` });
      }
    }
  }
  if (Array.isArray(val)) {
    if (typeof schema.minItems === "number" && val.length < schema.minItems) {
      issues.push({
        key: path,
        message: `Provide at least ${schema.minItems} item${schema.minItems === 1 ? "" : "s"} for ${labelPath(path)}.`
      });
    }
    if (typeof schema.maxItems === "number" && val.length > schema.maxItems) {
      issues.push({
        key: path,
        message: `Provide at most ${schema.maxItems} item${schema.maxItems === 1 ? "" : "s"} for ${labelPath(path)}.`
      });
    }
    let itemsStart = 0;
    if (Array.isArray(schema.prefixItems)) {
      const limit = Math.min(val.length, schema.prefixItems.length);
      for (let i = 0; i < limit; i++) {
        if (isRecord(schema.prefixItems[i])) {
          validateNode(val[i], schema.prefixItems[i], joinIndex(path, i), depth + 1, issues);
        }
      }
      itemsStart = schema.prefixItems.length;
    }
    if (schema.items === false && val.length > itemsStart) {
      issues.push({
        key: path,
        message: itemsStart > 0 ? `Remove extra items after index ${itemsStart - 1} in ${labelPath(path)}.` : `Remove unexpected items in ${labelPath(path)}.`
      });
    } else if (isRecord(schema.items)) {
      for (let i = itemsStart; i < val.length; i++) {
        validateNode(val[i], schema.items, joinIndex(path, i), depth + 1, issues);
      }
    }
  }
  if (isRecord(val)) {
    const props = isRecord(schema.properties) ? schema.properties : void 0;
    const knownKeys = props ? Object.keys(props) : [];
    const patternProps = isRecord(schema.patternProperties) ? Object.entries(schema.patternProperties) : void 0;
    for (const key of stringList(schema.required)) {
      if (!isOwn(val, key) || val[key] === void 0) {
        const childPath = joinProp(path, key);
        issues.push({ key: childPath, message: `Provide required parameter "${childPath}".` });
      }
    }
    for (const [key, entryVal] of Object.entries(val)) {
      if (entryVal === void 0) continue;
      const childPath = joinProp(path, key);
      if (props && isOwn(props, key) && isRecord(props[key])) {
        validateNode(entryVal, props[key], childPath, depth + 1, issues);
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
          message: suggestion ? `Remove unexpected parameter "${childPath}" \u2014 did you mean "${suggestion}"?` : `Remove unexpected parameter "${childPath}".`
        });
      } else if (isRecord(schema.additionalProperties)) {
        validateNode(entryVal, schema.additionalProperties, childPath, depth + 1, issues);
      }
    }
  }
  if (Array.isArray(schema.oneOf)) {
    validateUnion("oneOf", schema.oneOf, val, path, depth, issues);
  }
  if (Array.isArray(schema.anyOf)) {
    validateUnion("anyOf", schema.anyOf, val, path, depth, issues);
  }
}
function validateToolArgs(tool, args) {
  if (!tool) return [];
  const schema = resolveToolInputSchema(tool);
  if (!schema || !isRecord(schema)) return [];
  const input = isRecord(args) ? args : {};
  const issues = [];
  validateNode(input, schema, "", 0, issues);
  return issues;
}
function resolveToolOutputSchema(tool) {
  for (const candidate of [tool.outputSchema, tool.output_schema]) {
    if (isRecord(candidate)) return candidate;
    if (typeof candidate === "string") {
      try {
        const parsed = JSON.parse(candidate);
        if (isRecord(parsed)) return parsed;
      } catch {
      }
    }
  }
  return void 0;
}
function validateToolOutput(tool, output) {
  if (!tool) return [];
  const schema = resolveToolOutputSchema(tool);
  if (!schema || !isRecord(schema)) return [];
  if (!isRecord(output)) {
    return [{ key: "", message: `Pass output as object (received ${actualType(output)}).` }];
  }
  const issues = [];
  validateNode(output, schema, "", 0, issues);
  return issues;
}
function formatValidationError(tool, issues) {
  const unique = [];
  const seen = /* @__PURE__ */ new Set();
  for (const issue of issues) {
    if (seen.has(issue.message)) continue;
    seen.add(issue.message);
    unique.push(issue.message);
  }
  const shown = unique.slice(0, MAX_FORMAT_ISSUES);
  const remaining = unique.length - shown.length;
  const instructions = shown.join(" ") + (remaining > 0 ? ` (+${remaining} more)` : "");
  return `Invalid arguments for ${tool.name}: ${instructions}

Expected signature: ${formatToolSignature(tool)}`;
}
export {
  coerceToolArgs,
  formatValidationError,
  isLocalBrowserTool,
  validateToolArgs,
  validateToolOutput
};
