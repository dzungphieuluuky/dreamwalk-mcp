import envelopeKeys from '../../../../../../packages/core-protocol/src/schemas/generated/envelope-keys.json';
import { toolCapability } from '../../../../../../packages/core-protocol/src/tool-identity';

const SESSION_SENTINEL_RE = /^DW_END_[A-Z0-9]{4,16}(?:_[A-Z0-9]{1,8})?$/;
const ENVELOPE_CALL_LINE_RE = /^[ \t]*@@DW_CALL\b/m;
const ENVELOPE_HEADER_RE = /^[ \t]*@@DW_CALL[ \t]+([A-Z0-9]{4,16}(?:_[A-Z0-9]{1,8})?)[ \t]+(\{.*\})[ \t]*$/;
const ENVELOPE_PART_RE = /^[ \t]*@@DW_PART[ \t]+([A-Z0-9]{4,16}(?:_[A-Z0-9]{1,8})?)[ \t]+([a-z][a-z0-9_]{0,31})[ \t]*$/;
const ENVELOPE_END_RE = /^[ \t]*@@DW_END[ \t]+([A-Z0-9]{4,16}(?:_[A-Z0-9]{1,8})?)[ \t]+(\d+)[.,;:`~\s]*$/;

const HARMLESS_FENCE_RE = /^[ \t]*(?:`{3,}|~{3,})(?:[ \t]+\p{L}{1,32})?[.,;:`~\s]*$/u;
const STRAY_TICKS_RE = /^[ \t]*[`~]{1,2}[ \t]*$/;
const STRAY_PUNCT_RE = /^[.,;:!?`~\s]{1,8}$/;
const OPENING_FENCE_RE = /^(`{3,}|~{3,})(?:[ \t]*[A-Za-z0-9_+-]{1,24})?[ \t]*$/;
const CLOSING_FENCE_RE = /^(`{3,}|~{3,})(?:[ \t]+\p{L}{1,32})?[ \t]*$/u;
const SNAPSHOT_RE = /^[A-F0-9]{12}$/;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const WHITESPACE_RE = /\s/;
const ALL_WS_RE = /\s/g;
const CRLF_RE = /\r\n/g;
const RESERVED_PART_RE = /^[ \t]*@@DW_(?:PART|CALL|END)\b/m;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

const READ_ALLOWED_KEYS = new Set(envelopeKeys.read);
const EDIT_HASHLINE_ALLOWED_KEYS = new Set(envelopeKeys.editHashline);
const EDIT_CONTENT_ALLOWED_KEYS = new Set(envelopeKeys.editContent);
const SEARCH_ALLOWED_KEYS = new Set(envelopeKeys.search);
const SHELL_ALLOWED_KEYS = new Set(envelopeKeys.shell);

const isWordCharCode = (code: number) =>
  (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;

const isJsWsCode = (code: number) =>
  code === 32 ||
  code === 9 ||
  code === 10 ||
  code === 13 ||
  code === 11 ||
  code === 12 ||
  code === 160 ||
  code === 65279 ||
  (code >= 8192 && code <= 8202) ||
  code === 8232 ||
  code === 8233 ||
  code === 8239 ||
  code === 8287 ||
  code === 12288;

const isBlankRange = (text: string, from: number, to: number): boolean => {
  for (let i = from; i < to; i++) {
    const c = text.charCodeAt(i);
    if (c > 32 && !isJsWsCode(c)) return false;
  }
  return true;
};

const isHorizontalWs = (text: string, from: number, to: number): boolean => {
  for (let i = from; i < to; i++) {
    const c = text.charCodeAt(i);
    if (c !== 32 && c !== 9) return false;
  }
  return true;
};

const lineStartAt = (text: string, pos: number, minStart: number): number => {
  const nl = pos > minStart ? text.lastIndexOf('\n', pos - 1) : -1;
  return nl < minStart ? minStart : nl + 1;
};

const lineEndNoCr = (text: string, pos: number, maxEnd: number): { nl: number; end: number } => {
  const nl = text.indexOf('\n', pos);
  if (nl === -1 || nl >= maxEnd) {
    const end = maxEnd > pos && text.charCodeAt(maxEnd - 1) === 13 ? maxEnd - 1 : maxEnd;
    return { nl: maxEnd, end };
  }
  const end = nl > pos && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
  return { nl, end };
};

export const INJECTED_UI_SELECTOR =
  'button, [role="button"], [role="toolbar"], sup[data-turn-source-index], [data-citation], .citation, svg';

export function stripInjectedNoise(el: Element): string {
  if (el.matches(INJECTED_UI_SELECTOR)) return '';
  let raw: string;
  if (el.childElementCount > 0 && el.querySelector(INJECTED_UI_SELECTOR)) {
    const clone = el.cloneNode(true) as Element;
    for (const node of clone.querySelectorAll(INJECTED_UI_SELECTOR)) node.remove();
    raw = clone.textContent ?? '';
  } else {
    raw = el.textContent ?? '';
  }
  return raw.includes('\u200B') ? raw.replace(/\u200B/g, '') : raw;
}

export function isSessionSentinel(delimiter: string): boolean {
  return SESSION_SENTINEL_RE.test(delimiter);
}

export function hasSessionEnvelope(text: string, token: string): boolean {
  const lines = text.split(/\r?\n/);
  const header = lines.find(line => ENVELOPE_CALL_LINE_RE.test(line));
  if (!header || ENVELOPE_HEADER_RE.exec(header)?.[1] !== token) return false;
  const end = lines.findLast(line => !isHarmlessTrailingLine(line));
  return !!end && ENVELOPE_END_RE.exec(end)?.[1] === token;
}

export function hasEnvelopeCall(text: string): boolean {
  let pos = 0;
  for (;;) {
    const hit = text.indexOf('@@DW_CALL', pos);
    if (hit === -1) return false;
    const after = hit + 9;
    if (after >= text.length || !isWordCharCode(text.charCodeAt(after))) {
      const ls = lineStartAt(text, hit, 0);
      if (isHorizontalWs(text, ls, hit)) return true;
    }
    pos = hit + 9;
  }
}

export function hasLiteralCommand(text: string): boolean {
  return hasEnvelopeCall(text);
}

function hasDuplicateJsonKeys(text: string): boolean {
  let i = 0;
  const len = text.length;
  const skipWs = () => {
    while (i < len && text.charCodeAt(i) <= 32) i++;
  };
  const readString = (decode: boolean): string => {
    const start = i++;
    let escaped = false;
    while (i < len) {
      const code = text.charCodeAt(i);
      if (code === 92) {
        escaped = true;
        i += 2;
      } else if (code === 34) {
        const end = i++;
        if (!decode) return '';
        return escaped ? (JSON.parse(text.slice(start, i)) as string) : text.slice(start + 1, end);
      } else {
        i++;
      }
    }
    return '';
  };
  const scanValue = (): boolean => {
    skipWs();
    const code = text.charCodeAt(i);
    if (code === 123) {
      i++;
      let smallKeys: string[] | null = null;
      let largeKeys: Set<string> | null = null;
      skipWs();
      if (text.charCodeAt(i) === 125) {
        i++;
        return false;
      }
      while (i < len) {
        skipWs();
        const key = readString(true);
        if (largeKeys !== null) {
          if (largeKeys.has(key)) return true;
          largeKeys.add(key);
        } else {
          if (smallKeys === null) smallKeys = [key];
          else {
            for (let k = 0; k < smallKeys.length; k++) {
              if (smallKeys[k] === key) return true;
            }
            if (smallKeys.length >= 12) {
              largeKeys = new Set(smallKeys);
              largeKeys.add(key);
              smallKeys = null;
            } else {
              smallKeys.push(key);
            }
          }
        }
        skipWs();
        i++; // ':'
        if (scanValue()) return true;
        skipWs();
        if (text.charCodeAt(i) === 44) {
          i++;
          continue;
        }
        i++; // '}'
        return false;
      }
      return false;
    }
    if (code === 91) {
      i++;
      skipWs();
      if (text.charCodeAt(i) === 93) {
        i++;
        return false;
      }
      while (i < len) {
        if (scanValue()) return true;
        skipWs();
        if (text.charCodeAt(i) === 44) {
          i++;
          continue;
        }
        i++; // ']'
        return false;
      }
      return false;
    }
    if (code === 34) {
      readString(false);
      return false;
    }
    while (i < len) {
      const c = text.charCodeAt(i);
      if (c === 44 || c === 125 || c === 93 || c <= 32) break;
      i++;
    }
    return false;
  };
  return scanValue();
}

function metadata(line: string) {
  try {
    const row = JSON.parse(line);
    if (!row || typeof row !== 'object' || Array.isArray(row) || hasDuplicateJsonKeys(line)) return null;
    return row;
  } catch {
    return null;
  }
}

export type ParsedLiteralRecord =
  | { type: 'function_call_start'; name: string; call_id: number }
  | { type: 'parameter'; key: string; value: unknown }
  | { type: 'function_call_end'; call_id: number };

export interface ParsedLiteralResult {
  tool: string | null;
  id: string | null;
  args: Record<string, unknown>;
  complete: boolean;
  error: string | null;
  finalError: boolean;
  missingDelimiter?: string;
  call?: { id: string; tool: string };
  trailing?: { id: string; tool: string; repeated: boolean; kind?: 'duplicate' | 'conflicting' | 'unexpected' };
  items: ParsedLiteralRecord[];
}

type LiteralRowsResult = {
  records: string[];
  error?: string;
  finalError?: boolean;
  missingDelimiter?: string;
  call?: { id: string; tool: string };
  trailing?: { id: string; tool: string; repeated: boolean; kind?: 'duplicate' | 'conflicting' | 'unexpected' };
};

function isHarmlessTrailingLine(line: string): boolean {
  if (!line.trim()) return true;
  return HARMLESS_FENCE_RE.test(line) || STRAY_TICKS_RE.test(line) || STRAY_PUNCT_RE.test(line);
}

type EnvelopeHeader = {
  ok: true;
  token: string;
  id: number;
  tool: string;
  kind: 'read' | 'edit' | 'search' | 'shell' | 'generic';
  encoding?: 'utf8' | 'base64';
  params: Record<string, unknown>;
};

const headerError = (message: string) => ({
  ok: false as const,
  error: `Invalid @@DW_CALL header: ${message}`,
  finalError: true,
});

function checkAllowedKeys(keys: string[], allowed: Set<string>) {
  const unexpected = keys.filter(k => !allowed.has(k));
  if (unexpected.length === 0) return null;
  const list = unexpected.map(k => `"${k}"`).join(', ');
  const allowedList = [...allowed].join(', ');
  return headerError(`unexpected key ${list} (allowed: ${allowedList}).`);
}

function decodeEnvelopeBody(
  raw: string,
  encoding?: 'utf8' | 'base64',
): { ok: true; text: string } | { ok: false; error: string } {
  if (encoding !== 'base64') return { ok: true, text: raw };
  const clean = WHITESPACE_RE.test(raw) ? raw.replace(ALL_WS_RE, '') : raw;
  if (!clean) return { ok: true, text: '' };
  if (clean.length % 4 !== 0 || !BASE64_RE.test(clean)) {
    return { ok: false, error: 'Invalid base64 payload.' };
  }
  let decoded: string;
  try {
    const binary = atob(clean);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    decoded = UTF8_DECODER.decode(bytes);
  } catch {
    return { ok: false, error: 'Invalid base64 payload: malformed base64 or invalid UTF-8.' };
  }
  if (decoded.length > 1_048_576) {
    return { ok: false, error: 'Invalid base64 payload: decoded text exceeds 1 Mi characters.' };
  }
  if (decoded.includes('\0')) {
    return { ok: false, error: 'Invalid base64 payload: decoded text contains a NUL character.' };
  }
  return { ok: true, text: decoded };
}

const COERCE_POS_INT_RE = /^[+]?\d+$/;

function coerceInt(val: unknown, minimum = 1): number | undefined | 'invalid' {
  if (val === undefined || val === null) return undefined;
  if (typeof val === 'number') return Number.isSafeInteger(val) && val >= minimum ? val : 'invalid';
  if (typeof val === 'string') {
    const s = val.trim();
    if (!COERCE_POS_INT_RE.test(s)) return 'invalid';
    const n = Number(s);
    return Number.isSafeInteger(n) && n >= minimum ? n : 'invalid';
  }
  return 'invalid';
}

function coerceOptionalBool(val: unknown): boolean | undefined | 'invalid' {
  if (val === undefined || val === null) return undefined;
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    const low = val.trim().toLowerCase();
    if (low === 'true') return true;
    if (low === 'false') return false;
  }
  return 'invalid';
}

function coerceOptionalNonEmptyStr(val: unknown, forbidNul = false): string | undefined | 'invalid' {
  if (val === undefined || val === null) return undefined;
  if (typeof val === 'string' && val.trim().length > 0 && (!forbidNul || !val.includes('\0'))) return val;
  return 'invalid';
}

function parseEnvelopeHeader(line: string): EnvelopeHeader | { ok: false; error: string; finalError: boolean } {
  const match = ENVELOPE_HEADER_RE.exec(line);
  if (!match) {
    return { ok: false, error: 'Expected @@DW_CALL <token> <json> header.', finalError: false };
  }
  const [, token, jsonStr] = match;
  const header = metadata(jsonStr!);
  if (!header) {
    try {
      JSON.parse(jsonStr!);
      return headerError('duplicate or non-object header fields.');
    } catch {
      return { ok: false, error: 'Invalid @@DW_CALL header JSON.', finalError: true };
    }
  }
  if (!Number.isSafeInteger(header.id) || header.id < 1) {
    return headerError('"id" must be a positive integer.');
  }
  if (typeof header.tool !== 'string' || header.tool.trim().length === 0) {
    return headerError('"tool" must be a non-empty string.');
  }

  const tool: string = header.tool;
  const keys = Object.keys(header);

  const capability = toolCapability(tool);
  if (capability === 'read') {
    const keyErr = checkAllowedKeys(keys, READ_ALLOWED_KEYS);
    if (keyErr) return keyErr;
    if (typeof header.path !== 'string' || header.path.length === 0) {
      return headerError('"path" must be a non-empty string.');
    }
    const start = coerceInt(header.start);
    if (start === 'invalid') {
      return headerError('"start" must be a positive integer.');
    }
    const end = coerceInt(header.end);
    if (end === 'invalid') {
      return headerError('"end" must be a positive integer.');
    }
    if (start !== undefined && end !== undefined && end < start) {
      return headerError('"end" must be >= "start".');
    }
    const maxBytes = coerceInt(header.max_bytes);
    if (maxBytes === 'invalid') {
      return headerError('"max_bytes" must be a positive integer.');
    }
    const hashline = coerceOptionalBool(header.hashline);
    if (hashline === 'invalid') {
      return headerError('"hashline" must be a boolean.');
    }
    const params: Record<string, unknown> = { path: header.path };
    if (start !== undefined) params.start = start;
    if (end !== undefined) params.end = end;
    if (maxBytes !== undefined) params.max_bytes = maxBytes;
    if (hashline !== undefined) params.hashline = hashline;
    return { ok: true, token: token!, id: header.id, tool, kind: 'read', params };
  }

  if (capability === 'edit') {
    const mode = header.mode ?? 'hashline';
    const needsSnapshot = mode === 'hashline' || mode === 'undo';
    const keyErr = checkAllowedKeys(keys, needsSnapshot ? EDIT_HASHLINE_ALLOWED_KEYS : EDIT_CONTENT_ALLOWED_KEYS);
    if (keyErr) return keyErr;
    if (typeof header.path !== 'string' || header.path.length === 0) {
      return headerError('"path" must be a non-empty string.');
    }
    if (needsSnapshot) {
      if (typeof header.snapshot !== 'string' || !SNAPSHOT_RE.test(header.snapshot)) {
        return headerError('"snapshot" must be a 12-character uppercase hex string.');
      }
    } else if (mode !== 'write' && mode !== 'append') {
      return headerError('"mode" must be "hashline", "write", "append", or "undo".');
    }
    if (header.encoding !== undefined && header.encoding !== 'utf8' && header.encoding !== 'base64') {
      return headerError('"encoding" must be "utf8" or "base64".');
    }
    const params: Record<string, unknown> = { path: header.path };
    if (header.mode !== undefined) params.mode = header.mode;
    if (needsSnapshot) params.snapshot = header.snapshot;
    return {
      ok: true,
      token: token!,
      id: header.id,
      tool,
      kind: 'edit',
      encoding: header.encoding,
      params,
    };
  }

  if (capability === 'search') {
    const keyErr = checkAllowedKeys(keys, SEARCH_ALLOWED_KEYS);
    if (keyErr) return keyErr;
    if (typeof header.query !== 'string' || header.query.length === 0 || header.query.includes('\0')) {
      return headerError('"query" must be a non-empty string without NUL characters.');
    }
    const searchPath = coerceOptionalNonEmptyStr(header.path, true);
    if (searchPath === 'invalid') {
      return headerError('"path" must be a non-empty string without NUL characters.');
    }
    const glob = coerceOptionalNonEmptyStr(header.glob, true);
    if (glob === 'invalid') {
      return headerError('"glob" must be a non-empty string without NUL characters.');
    }
    const caseSensitive = coerceOptionalBool(header.case_sensitive);
    if (caseSensitive === 'invalid') {
      return headerError('"case_sensitive" must be a boolean.');
    }
    const fixedStrings = coerceOptionalBool(header.fixed_strings);
    if (fixedStrings === 'invalid') {
      return headerError('"fixed_strings" must be a boolean.');
    }
    const maxResults = coerceInt(header.max_results);
    if (maxResults === 'invalid') {
      return headerError('"max_results" must be a positive integer.');
    }
    const params: Record<string, unknown> = { query: header.query };
    if (searchPath !== undefined) params.path = searchPath;
    if (glob !== undefined) params.glob = glob;
    if (caseSensitive !== undefined) params.case_sensitive = caseSensitive;
    if (fixedStrings !== undefined) params.fixed_strings = fixedStrings;
    if (maxResults !== undefined) params.max_results = maxResults;
    return { ok: true, token: token!, id: header.id, tool, kind: 'search', params };
  }

  if (capability === undefined || capability === 'job') {
    if (header.encoding !== undefined && header.encoding !== 'utf8' && header.encoding !== 'base64') {
      return headerError('"encoding" must be "utf8" or "base64".');
    }
    const params: Record<string, unknown> = {};
    for (const key of keys) {
      if (key === 'id' || key === 'tool' || key === 'encoding') continue;
      Object.defineProperty(params, key, {
        value: header[key],
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return {
      ok: true,
      token: token!,
      id: header.id,
      tool,
      kind: 'generic',
      encoding: header.encoding,
      params,
    };
  }
  const keyErr = checkAllowedKeys(keys, SHELL_ALLOWED_KEYS);
  if (keyErr) return keyErr;
  const timeoutMs = coerceInt(header.timeout_ms);
  if (typeof timeoutMs !== 'number') {
    return headerError('"timeout_ms" must be a positive integer.');
  }
  const shell = coerceOptionalNonEmptyStr(header.shell);
  if (shell === 'invalid') {
    return headerError('"shell" must be a non-empty string.');
  }
  const cwd = coerceOptionalNonEmptyStr(header.cwd);
  if (cwd === 'invalid') {
    return headerError('"cwd" must be a non-empty string.');
  }
  if (header.encoding !== undefined && header.encoding !== 'utf8' && header.encoding !== 'base64') {
    return headerError('"encoding" must be "utf8" or "base64".');
  }
  const params: Record<string, unknown> = { timeout_ms: timeoutMs };
  const stallTimeoutMs = coerceInt(header.stall_timeout_ms, 0);
  if (stallTimeoutMs === 'invalid') return headerError('"stall_timeout_ms" must be a non-negative integer.');
  if (stallTimeoutMs !== undefined) params.stall_timeout_ms = stallTimeoutMs;
  const background = coerceOptionalBool(header.background);
  if (background === 'invalid') return headerError('"background" must be a boolean.');
  if (background !== undefined) params.background = background;
  if (shell !== undefined) params.shell = shell;
  if (cwd !== undefined) params.cwd = cwd;
  return {
    ok: true,
    token: token!,
    id: header.id,
    tool,
    kind: 'shell',
    encoding: header.encoding,
    params,
  };
}

function canonicalHeaderKey(header: EnvelopeHeader): string {
  const sortedParams = Object.keys(header.params)
    .sort()
    .map(k => [k, header.params[k]]);
  return JSON.stringify([header.token, header.id, header.tool, header.encoding ?? 'utf8', sortedParams]);
}

function parseTrailingEnvelope(tailLines: string[]): {
  header: EnvelopeHeader;
  body: string;
  afterEnd: string[];
} | null {
  if (tailLines.length < 2) return null;
  const header = parseEnvelopeHeader(tailLines[0]!);
  if (!header.ok) return null;
  let endIdx = -1;
  for (let i = 1; i < tailLines.length; i++) {
    const m = ENVELOPE_END_RE.exec(tailLines[i]!);
    if (m && m[1] === header.token) {
      if (Number(m[2]) !== header.id) return null;
      endIdx = i;
      break;
    }
  }
  if (endIdx < 0) return null;
  return {
    header,
    body: tailLines.slice(1, endIdx).join('\n'),
    afterEnd: tailLines.slice(endIdx + 1),
  };
}

function parseEnvelopeDirect(content: string): ParsedLiteralResult {
  const items: ParsedLiteralRecord[] = [];
  const args: Record<string, unknown> = {};
  let tool: string | null = null;
  let id: string | null = null;
  const reject = (error: string, finalError = false): ParsedLiteralResult => ({
    tool,
    id,
    args: {},
    complete: false,
    error,
    finalError,
    items: items.slice(0, 1),
  });
  if (content.length > 1_048_576) return reject('Command block exceeds 1 Mi characters.');
  if (content.includes('\0')) return reject('Command contains a NUL character.');

  // Zero-split trimming via offsets.
  let start = 0;
  let end = content.length;
  while (start < end && isJsWsCode(content.charCodeAt(start))) start++;
  while (end > start && isJsWsCode(content.charCodeAt(end - 1))) end--;

  const first = lineEndNoCr(content, start, end);
  const firstLine = content.slice(start, first.end);
  const fence = OPENING_FENCE_RE.exec(firstLine);
  const hasMultipleLines = first.nl < end;
  let nextStart = start;
  let nextEnd = end;
  if (fence) {
    nextStart = hasMultipleLines ? first.nl + 1 : end;
  }

  if (hasMultipleLines || !fence) {
    const lastStart = lineStartAt(content, end, nextStart);
    const lastEnd = end > lastStart && content.charCodeAt(end - 1) === 13 ? end - 1 : end;
    if (lastStart >= nextStart) {
      const closing = CLOSING_FENCE_RE.exec(content.slice(lastStart, lastEnd));
      if (closing && (!fence || (closing[1]![0] === fence[1]![0] && closing[1]!.length >= fence[1]!.length))) {
        nextEnd =
          lastStart > nextStart ? (content.charCodeAt(lastStart - 1) === 10 ? lastStart - 1 : lastStart) : nextStart;
        if (nextEnd > nextStart && content.charCodeAt(nextEnd - 1) === 13) nextEnd--;
      }
    }
  }

  // Advance past leading blank lines and retract past trailing blank lines.
  while (nextStart < nextEnd) {
    const le = lineEndNoCr(content, nextStart, nextEnd);
    if (!isBlankRange(content, nextStart, le.end)) break;
    nextStart = le.nl < nextEnd ? le.nl + 1 : nextEnd;
  }
  while (nextEnd > nextStart) {
    const ls = lineStartAt(content, nextEnd, nextStart);
    const leNoCr = nextEnd > ls && content.charCodeAt(nextEnd - 1) === 13 ? nextEnd - 1 : nextEnd;
    if (!isBlankRange(content, ls, leNoCr)) break;
    nextEnd = ls > nextStart ? ls - 1 : nextStart;
    if (nextEnd > nextStart && content.charCodeAt(nextEnd - 1) === 13) nextEnd--;
  }

  const hdr = lineEndNoCr(content, nextStart, nextEnd);
  const headerLine = content.slice(nextStart, hdr.end);
  const header = parseEnvelopeHeader(headerLine);
  if (!header.ok) {
    const isStreamingPartial =
      (header.error === 'Invalid @@DW_CALL header JSON.' ||
        header.error === 'Expected @@DW_CALL <token> <json> header.') &&
      hdr.nl >= nextEnd;
    const finalError = isStreamingPartial
      ? false
      : header.error === 'Expected @@DW_CALL <token> <json> header.'
        ? true
        : header.finalError;
    return reject(header.error, finalError);
  }

  tool = header.tool;
  id = String(header.id);
  items.push({ type: 'function_call_start', name: header.tool, call_id: header.id });

  const bodyStart = hdr.nl < nextEnd ? hdr.nl + 1 : nextEnd;
  let endLineStart = -1;
  let endLineNl = nextEnd;
  let searchPos = bodyStart;
  while (searchPos < nextEnd) {
    const hit = content.indexOf('@@DW_END', searchPos);
    if (hit === -1 || hit >= nextEnd) break;
    const ls = lineStartAt(content, hit, bodyStart);
    if (isHorizontalWs(content, ls, hit)) {
      const le = lineEndNoCr(content, hit, nextEnd);
      const match = ENVELOPE_END_RE.exec(content.slice(ls, le.end));
      if (match && match[1] === header.token) {
        if (Number(match[2]) !== header.id) {
          return reject(`Mismatched closing id. Expected @@DW_END ${header.token} ${header.id}.`, true);
        }
        endLineStart = ls;
        endLineNl = le.nl;
        break;
      }
      searchPos = le.nl < nextEnd ? le.nl + 1 : nextEnd;
    } else {
      searchPos = hit + 8;
    }
  }

  if (endLineStart < 0) {
    const expected = `@@DW_END ${header.token} ${header.id}`;
    return {
      ...reject(`Missing closing line ${expected}.`, false),
      missingDelimiter: expected,
    };
  }

  // Body slice excludes the single line break immediately before @@DW_END.
  let bodyEnd = endLineStart;
  if (bodyEnd > bodyStart) {
    if (content.charCodeAt(bodyEnd - 1) === 10) bodyEnd--;
    if (bodyEnd > bodyStart && content.charCodeAt(bodyEnd - 1) === 13) bodyEnd--;
  }
  const hasBodySlice = bodyEnd > bodyStart;
  const rawBodyRaw = hasBodySlice ? content.slice(bodyStart, bodyEnd) : '';
  const rawBody = hasBodySlice && rawBodyRaw.includes('\r') ? rawBodyRaw.replace(CRLF_RE, '\n') : rawBodyRaw;

  const tailStart = endLineNl < nextEnd ? endLineNl + 1 : nextEnd;
  if (tailStart < nextEnd && !isBlankRange(content, tailStart, nextEnd)) {
    const tail = content.slice(tailStart, nextEnd).split(/\r?\n/);
    if (!tail.every(isHarmlessTrailingLine)) {
      const secondIdx = tail.findIndex(line => hasEnvelopeCall(line));
      const call = { id, tool };
      if (secondIdx >= 0) {
        const second = parseTrailingEnvelope(tail.slice(secondIdx));
        const isExactDuplicate =
          second !== null &&
          canonicalHeaderKey(second.header) === canonicalHeaderKey(header) &&
          second.body === rawBody &&
          second.afterEnd.every(isHarmlessTrailingLine);
        if (isExactDuplicate) {
          return {
            ...reject('Duplicate call detected in this block.', true),
            trailing: { ...call, repeated: true, kind: 'duplicate' },
          };
        }
        return {
          ...reject('Conflicting calls detected in this block.', true),
          trailing: { ...call, repeated: false, kind: 'conflicting' },
        };
      }
      return {
        ...reject('Unexpected text after @@DW_END.', true),
        trailing: { ...call, repeated: false, kind: 'unexpected' },
      };
    }
  }

  const pushParam = (key: string, value: unknown) => {
    Object.defineProperty(args, key, { value, enumerable: true, writable: true, configurable: true });
    items.push({ type: 'parameter', key, value });
  };
  const finish = (): ParsedLiteralResult => {
    items.push({ type: 'function_call_end', call_id: header.id });
    return {
      tool,
      id,
      args,
      complete: true,
      error: null,
      finalError: false,
      call: { id: id!, tool: tool! },
      items,
    };
  };

  if (header.kind === 'read' || header.kind === 'search') {
    if (hasBodySlice && !isBlankRange(content, bodyStart, bodyEnd)) {
      return reject(`Unexpected body in ${header.kind} call.`, true);
    }
    for (const [key, value] of Object.entries(header.params)) {
      pushParam(key, value);
    }
    return finish();
  }

  if (header.kind === 'edit') {
    if (header.params.mode === 'undo') {
      if (rawBody.trim() || header.encoding) return reject('Undo takes no body or encoding.', true);
      for (const [key, value] of Object.entries(header.params)) pushParam(key, value);
      return finish();
    }
    const parts: Array<{ start: number; contentStart: number; name: string }> = [];
    const bodyLen = rawBody.length;
    let pPos = 0;
    while (pPos < bodyLen) {
      const hit = rawBody.indexOf('@@DW_PART', pPos);
      if (hit === -1) break;
      const ls = lineStartAt(rawBody, hit, 0);
      if (isHorizontalWs(rawBody, ls, hit)) {
        const nl = rawBody.indexOf('\n', hit);
        const le = nl === -1 ? bodyLen : nl;
        const m = ENVELOPE_PART_RE.exec(rawBody.slice(ls, le));
        if (m && m[1] === header.token) {
          parts.push({ start: ls, contentStart: nl === -1 ? bodyLen : nl + 1, name: m[2]! });
        }
        pPos = nl === -1 ? bodyLen : nl + 1;
      } else {
        pPos = hit + 9;
      }
    }
    if (parts.length === 0 || !isBlankRange(rawBody, 0, parts[0]!.start)) {
      return reject('Expected @@DW_PART section in edit call.', true);
    }

    for (const [key, value] of Object.entries(header.params)) {
      pushParam(key, value);
    }

    const mode = header.params.mode as string | undefined;
    if (mode !== 'hashline' && mode !== 'write' && mode !== 'append') {
      return reject('Missing or unsupported edit mode. Use "hashline", "write", "append", or "undo".', true);
    }
    const key = mode === 'hashline' ? 'patch' : 'content';
    const firstPart = parts[0]!;
    if (parts.length !== 1 || firstPart.name !== key) {
      return reject(`Expected a single ${key} section for ${mode} edit call.`, true);
    }
    const secContent = firstPart.contentStart < bodyLen ? rawBody.slice(firstPart.contentStart) : '';
    const decoded = decodeEnvelopeBody(secContent, header.encoding);
    if (!decoded.ok) return reject(decoded.error, true);
    if (key === 'patch' && (!decoded.text.trim() || RESERVED_PART_RE.test(decoded.text))) {
      return reject('Empty patch or mismatched Hashline delimiter.', true);
    }
    pushParam(key, decoded.text);
    return finish();
  }

  if (header.kind === 'generic') {
    const hasHeaderParams = Object.keys(header.params).length > 0;
    const hasBody = hasBodySlice && !isBlankRange(content, bodyStart, bodyEnd);
    if (hasHeaderParams && hasBody) {
      return reject('Cannot specify tool arguments in both @@DW_CALL header and body.', true);
    }
    if (!hasBody) {
      if (header.encoding === 'base64') {
        return reject('Empty base64 payload in tool call.', true);
      }
      for (const [k, v] of Object.entries(header.params)) {
        pushParam(k, v);
      }
      return finish();
    }
    const decoded = decodeEnvelopeBody(rawBody, header.encoding);
    if (!decoded.ok) return reject(decoded.error, true);
    const bodyObj = metadata(decoded.text.trim());
    if (!bodyObj) {
      return reject('Invalid JSON arguments body: expected a JSON object without duplicate keys.', true);
    }
    for (const [k, v] of Object.entries(bodyObj)) {
      pushParam(k, v);
    }
    return finish();
  }

  const decodedCommand = decodeEnvelopeBody(rawBody, header.encoding);
  if (!decodedCommand.ok) return reject(decodedCommand.error, true);
  if (!decodedCommand.text.trim()) return reject('Empty command.', true);
  for (const [key, value] of Object.entries(header.params)) {
    pushParam(key, value);
  }
  pushParam('command', decodedCommand.text);
  return finish();
}

export function parseLiteralDirect(content: string): ParsedLiteralResult {
  if (hasEnvelopeCall(content)) return parseEnvelopeDirect(content);
  return {
    tool: null,
    id: null,
    args: {},
    complete: false,
    error: 'Expected @@DW_CALL <token> <json> header.',
    finalError: true,
    items: [],
  };
}

export function literalRows(content: string): LiteralRowsResult {
  const parsed = parseLiteralDirect(content);
  const result: LiteralRowsResult = {
    records: parsed.items.map(item => JSON.stringify(item)),
  };
  if (parsed.error) {
    result.error = parsed.error;
    result.finalError = parsed.finalError;
  }
  if (parsed.missingDelimiter) result.missingDelimiter = parsed.missingDelimiter;
  if (parsed.call) result.call = parsed.call;
  if (parsed.trailing) result.trailing = parsed.trailing;
  return result;
}

export const ASSISTANT_TURN_SELECTOR = [
  '[data-testid="assistant-message"]',
  '[data-message-author-role="assistant"]',
  '[data-content-search-unit-key$=":assistant"]',
  '[data-turn-role="Model"]',
  'ms-chat-turn',
  'model-response',
  '[data-role="assistant"]',
  '[data-container-id="main-col"]',
  '.assistant-message',
  '.ai-message',
].join(', ');

function textWithoutButtons(el: Element): string {
  return stripInjectedNoise(el);
}

export function reassembleSplitEnvelopeBlock(
  block: HTMLElement,
  rawContent: string,
  includeMergedForBlockId?: string,
): { stitched: string; consumed: HTMLElement[] } | null {
  if (!hasEnvelopeCall(rawContent)) return null;
  const initial = literalRows(rawContent);
  if (!initial.missingDelimiter || initial.finalError) return null;

  const expectedMatch = ENVELOPE_END_RE.exec(initial.missingDelimiter);
  if (!expectedMatch) return null;
  const expectedToken = expectedMatch[1]!;
  const expectedId = expectedMatch[2]!;

  const container = block.closest(ASSISTANT_TURN_SELECTOR) ?? block.parentElement;
  if (!container || container === document.body || container === document.documentElement) return null;

  let anchor: Element | null = block;
  while (anchor && anchor.parentElement !== container) anchor = anchor.parentElement;
  if (!anchor) return null;

  const chunks: string[] = [rawContent];
  const consumed: HTMLElement[] = [];
  let foundTail = false;

  for (let sib = anchor.nextElementSibling; sib; sib = sib.nextElementSibling) {
    if (!(sib instanceof HTMLElement)) continue;
    if (
      sib.matches('.function-block, button, [role="button"], [role="toolbar"], script, style, svg') ||
      (sib.hasAttribute('data-dw-merged-into') &&
        (!includeMergedForBlockId || sib.dataset.dwMergedInto !== includeMergedForBlockId))
    ) {
      continue;
    }
    const isCodeSibling =
      sib.matches('pre, div[data-code-block="true"], .aiModeUiCodeBlock__Container') ||
      Boolean(sib.querySelector('pre'));
    const codePre = isCodeSibling ? (sib.matches('pre') ? sib : sib.querySelector('pre')) : null;
    const codeEl = codePre ? (codePre.querySelector('code') ?? codePre) : sib;
    const cleanText = stripInjectedNoise(isCodeSibling ? codeEl : sib);
    if (!cleanText.trim()) continue;

    if (hasEnvelopeCall(cleanText)) {
      return null;
    }

    const lines = cleanText.split(/\r?\n/);
    const matchIdx = lines.findIndex(line => {
      const m = ENVELOPE_END_RE.exec(line);
      return Boolean(m && m[1] === expectedToken && m[2] === expectedId);
    });

    if (matchIdx >= 0) {
      chunks.push(isCodeSibling ? cleanText : lines.slice(0, matchIdx + 1).join('\n'));
      consumed.push(sib);
      foundTail = true;
      break;
    }

    if (isCodeSibling) {
      const langMatch = /language-([A-Za-z0-9_+-]+)/.exec(codeEl.className ?? '');
      let lang = langMatch?.[1] ?? '';
      if (!lang && sib.matches('.aiModeUiCodeBlock__Container')) {
        const headerLabel = sib.querySelector('.GlO4G, [data-language], .code-block-header')?.textContent?.trim();
        if (headerLabel && /^[A-Za-z0-9_+-]{1,24}$/.test(headerLabel)) lang = headerLabel;
      }
      const prevLines = chunks[chunks.length - 1]?.split(/\r?\n/) ?? [];
      const prevLastLine = (prevLines.at(-1) ?? '').trim();
      const hasOpeningFence = /^`{3,}|^~{3,}/.test(prevLastLine);
      chunks.push(lang && !hasOpeningFence ? `\`\`\`${lang}\n${cleanText}\n\`\`\`` : cleanText);
    } else {
      chunks.push(cleanText);
    }
    consumed.push(sib);
  }

  if (!foundTail || consumed.length === 0) return null;
  const stitched = chunks.join('\n');
  const parsed = literalRows(stitched);
  return !parsed.error && Boolean(parsed.call) ? { stitched, consumed } : null;
}

function extractCommandDelimiter(content: string): string | undefined {
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    const envMatch = ENVELOPE_HEADER_RE.exec(trimmed);
    if (envMatch) {
      const header = metadata(envMatch[2]!);
      if (header && Number.isSafeInteger(header.id) && header.id >= 1) {
        return `@@DW_END ${envMatch[1]} ${header.id}`;
      }
    }
  }
  return undefined;
}

export function detectSplitLiteralBlock(
  block: HTMLElement,
  content: string,
): { reason: 'tail-match' | 'sibling-content'; delimiter?: string } | null {
  if (!hasLiteralCommand(content)) return null;
  const parsed = literalRows(content);
  if (!parsed.error || parsed.finalError) return null;
  if (!parsed.missingDelimiter && parsed.error !== 'Missing closing code fence.') return null;

  const delimiter = parsed.missingDelimiter ?? extractCommandDelimiter(content);
  const container = block.closest(ASSISTANT_TURN_SELECTOR) ?? block.parentElement;
  if (!container || container === document.body || container === document.documentElement) return null;

  let hasSiblingContent = false;
  for (const el of container.querySelectorAll('*')) {
    if (block.contains(el) || el.contains(block)) continue;
    if ((block.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) === 0) continue;
    if (el.closest('.function-block')) continue;
    if (el.shadowRoot !== null) continue;
    if (el.closest('button, [role="button"], [role="toolbar"]')) continue;
    if (el.closest('script, style, svg')) continue;

    const text = textWithoutButtons(el);
    if (!text.trim()) continue;

    const enclosingCode = el.closest('pre, div[data-code-block="true"]');
    const enclosingText = enclosingCode !== null ? textWithoutButtons(enclosingCode) : '';
    const inSeparateCall = enclosingCode !== null && hasEnvelopeCall(enclosingText);

    if (!inSeparateCall) {
      if (delimiter && text.split(/\r?\n/).some(line => line.trim() === delimiter)) {
        return { reason: 'tail-match', delimiter };
      }
      if (text.includes('@@DW_END') && !hasEnvelopeCall(text)) {
        return delimiter ? { reason: 'tail-match', delimiter } : { reason: 'tail-match' };
      }
    }

    if (!hasSiblingContent) {
      const isCodeBlock = el.matches('pre, div[data-code-block="true"]') && !hasEnvelopeCall(text);
      const isProseBlock = el.matches('p, h1, h2, h3, h4, h5, h6, blockquote, ul, ol');
      if (isCodeBlock || isProseBlock) hasSiblingContent = true;
    }
  }

  if (hasSiblingContent) {
    return delimiter ? { reason: 'sibling-content', delimiter } : { reason: 'sibling-content' };
  }
  return null;
}
