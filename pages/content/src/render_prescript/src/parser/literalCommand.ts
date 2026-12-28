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

export const INJECTED_UI_SELECTOR =
  'button, [role="button"], [role="toolbar"], sup[data-turn-source-index], [data-citation], .citation, svg';

export function stripInjectedNoise(el: Element): string {
  if (el.matches(INJECTED_UI_SELECTOR)) return '';
  let raw: string;
  if (el.querySelector(INJECTED_UI_SELECTOR)) {
    const clone = el.cloneNode(true) as Element;
    for (const node of clone.querySelectorAll(INJECTED_UI_SELECTOR)) node.remove();
    raw = clone.textContent ?? '';
  } else {
    raw = el.textContent ?? '';
  }
  return raw.replace(/\u200B/g, '');
}

export function isSessionSentinel(delimiter: string): boolean {
  return SESSION_SENTINEL_RE.test(delimiter);
}

export function hasEnvelopeCall(text: string): boolean {
  return ENVELOPE_CALL_LINE_RE.test(text);
}

// Literal bodies must never reach the JSON object scanner, even while streaming.
export function hasLiteralCommand(text: string): boolean {
  if (hasEnvelopeCall(text)) return true;
  if (!text.includes('parameter_start') && !text.includes('delimiter')) return false;
  return (
    /["']?type["']?\s*:\s*["']?parameter_start\b/.test(text) || /"key"\s*:\s*"command"\s*,\s*"delimiter"\s*:/.test(text)
  );
}

function metadata(line: string) {
  try {
    const row = JSON.parse(line);
    // Metadata is flat. JSON.parse alone silently accepts repeated fields.
    if (
      !row ||
      typeof row !== 'object' ||
      Array.isArray(row) ||
      Object.keys(row).length !== line.match(/"(?:[^"\\]|\\.)*"\s*:/g)?.length
    )
      return null;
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
  kind: 'read' | 'edit' | 'search' | 'shell';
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
  const clean = raw.replace(/\s+/g, '');
  if (!clean) return { ok: true, text: '' };
  if (clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) {
    return { ok: false, error: 'Invalid base64 payload.' };
  }
  let decoded: string;
  try {
    const binary = atob(clean);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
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
    const allowed = new Set(['id', 'tool', 'path', 'start', 'end', 'max_bytes', 'hashline']);
    const keyErr = checkAllowedKeys(keys, allowed);
    if (keyErr) return keyErr;
    if (typeof header.path !== 'string' || header.path.length === 0) {
      return headerError('"path" must be a non-empty string.');
    }
    if (header.start !== undefined && (!Number.isSafeInteger(header.start) || header.start < 1)) {
      return headerError('"start" must be a positive integer.');
    }
    if (header.end !== undefined && (!Number.isSafeInteger(header.end) || header.end < 1)) {
      return headerError('"end" must be a positive integer.');
    }
    if (header.start !== undefined && header.end !== undefined && header.end < header.start) {
      return headerError('"end" must be >= "start".');
    }
    if (header.max_bytes !== undefined && (!Number.isSafeInteger(header.max_bytes) || header.max_bytes < 1)) {
      return headerError('"max_bytes" must be a positive integer.');
    }
    if (header.hashline !== undefined && typeof header.hashline !== 'boolean') {
      return headerError('"hashline" must be a boolean.');
    }
    const params: Record<string, unknown> = { path: header.path };
    if (header.start !== undefined) params.start = header.start;
    if (header.end !== undefined) params.end = header.end;
    if (header.max_bytes !== undefined) params.max_bytes = header.max_bytes;
    if (header.hashline !== undefined) params.hashline = header.hashline;
    return { ok: true, token: token!, id: header.id, tool, kind: 'read', params };
  }

  if (capability === 'edit') {
    const hashline = header.mode === 'hashline';
    const allowed = new Set(['id', 'tool', 'path', 'mode', hashline ? 'snapshot' : 'replace_all', 'encoding']);
    const keyErr = checkAllowedKeys(keys, allowed);
    if (keyErr) return keyErr;
    if (typeof header.path !== 'string' || header.path.length === 0) {
      return headerError('"path" must be a non-empty string.');
    }
    if (hashline) {
      if (typeof header.snapshot !== 'string' || !/^[A-F0-9]{12}$/.test(header.snapshot)) {
        return headerError('"snapshot" must be a 12-character uppercase hex string.');
      }
    } else if (
      header.mode !== undefined &&
      header.mode !== 'replace' &&
      header.mode !== 'write' &&
      header.mode !== 'append'
    ) {
      return headerError('"mode" must be "replace", "write", "append", or "hashline".');
    }
    if (header.replace_all !== undefined && typeof header.replace_all !== 'boolean') {
      return headerError('"replace_all" must be a boolean.');
    }
    if (header.encoding !== undefined && header.encoding !== 'utf8' && header.encoding !== 'base64') {
      return headerError('"encoding" must be "utf8" or "base64".');
    }
    const params: Record<string, unknown> = { path: header.path };
    if (header.mode !== undefined) params.mode = header.mode;
    if (hashline) params.snapshot = header.snapshot;
    if (header.replace_all !== undefined) params.replace_all = header.replace_all;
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
    const allowed = new Set(['id', 'tool', 'query', 'path', 'glob', 'case_sensitive', 'fixed_strings', 'max_results']);
    const keyErr = checkAllowedKeys(keys, allowed);
    if (keyErr) return keyErr;
    if (typeof header.query !== 'string' || header.query.length === 0 || header.query.includes('\0')) {
      return headerError('"query" must be a non-empty string without NUL characters.');
    }
    if (
      header.path !== undefined &&
      (typeof header.path !== 'string' || header.path.trim().length === 0 || header.path.includes('\0'))
    ) {
      return headerError('"path" must be a non-empty string without NUL characters.');
    }
    if (
      header.glob !== undefined &&
      (typeof header.glob !== 'string' || header.glob.trim().length === 0 || header.glob.includes('\0'))
    ) {
      return headerError('"glob" must be a non-empty string without NUL characters.');
    }
    if (header.case_sensitive !== undefined && typeof header.case_sensitive !== 'boolean') {
      return headerError('"case_sensitive" must be a boolean.');
    }
    if (header.fixed_strings !== undefined && typeof header.fixed_strings !== 'boolean') {
      return headerError('"fixed_strings" must be a boolean.');
    }
    if (header.max_results !== undefined && (!Number.isSafeInteger(header.max_results) || header.max_results < 1)) {
      return headerError('"max_results" must be a positive integer.');
    }
    const params: Record<string, unknown> = { query: header.query };
    if (header.path !== undefined) params.path = header.path;
    if (header.glob !== undefined) params.glob = header.glob;
    if (header.case_sensitive !== undefined) params.case_sensitive = header.case_sensitive;
    if (header.fixed_strings !== undefined) params.fixed_strings = header.fixed_strings;
    if (header.max_results !== undefined) params.max_results = header.max_results;
    return { ok: true, token: token!, id: header.id, tool, kind: 'search', params };
  }

  if (capability !== 'sh' && capability !== 'start_process') {
    return headerError(`unsupported tool "${tool}".`);
  }
  const allowed = new Set(['id', 'tool', 'timeout_ms', 'shell', 'cwd', 'encoding']);
  const keyErr = checkAllowedKeys(keys, allowed);
  if (keyErr) return keyErr;
  if (!Number.isSafeInteger(header.timeout_ms) || header.timeout_ms < 1) {
    return headerError('"timeout_ms" must be a positive integer.');
  }
  if (header.shell !== undefined && (typeof header.shell !== 'string' || header.shell.trim().length === 0)) {
    return headerError('"shell" must be a non-empty string.');
  }
  if (header.cwd !== undefined && (typeof header.cwd !== 'string' || header.cwd.trim().length === 0)) {
    return headerError('"cwd" must be a non-empty string.');
  }
  if (header.encoding !== undefined && header.encoding !== 'utf8' && header.encoding !== 'base64') {
    return headerError('"encoding" must be "utf8" or "base64".');
  }
  const params: Record<string, unknown> = { timeout_ms: header.timeout_ms };
  if (header.shell !== undefined) params.shell = header.shell;
  if (header.cwd !== undefined) params.cwd = header.cwd;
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

  const lines = content.trim().split(/\r?\n/);
  const fence = OPENING_FENCE_RE.exec(lines[0] ?? '');
  const closing = lines.length > (fence ? 1 : 0) ? CLOSING_FENCE_RE.exec(lines.at(-1) ?? '') : null;
  if (fence) lines.shift();
  if (closing && (!fence || (closing[1]![0] === fence[1]![0] && closing[1]!.length >= fence[1]!.length))) lines.pop();
  while (lines.length > 0 && !lines[0]!.trim()) lines.shift();
  while (lines.length > 0 && !lines.at(-1)!.trim()) lines.pop();

  const header = parseEnvelopeHeader(lines[0] ?? '');
  if (!header.ok) {
    const isStreamingPartial = header.error === 'Invalid @@DW_CALL header JSON.' && lines.length === 1;
    return reject(header.error, isStreamingPartial ? false : header.finalError);
  }

  tool = header.tool;
  id = String(header.id);
  items.push({ type: 'function_call_start', name: header.tool, call_id: header.id });

  let endIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    const match = ENVELOPE_END_RE.exec(lines[i]!);
    if (!match || match[1] !== header.token) continue;
    if (Number(match[2]) !== header.id) {
      return reject(`Mismatched closing id. Expected @@DW_END ${header.token} ${header.id}.`, true);
    }
    endIdx = i;
    break;
  }

  if (endIdx < 0) {
    const expected = `@@DW_END ${header.token} ${header.id}`;
    return {
      ...reject(`Missing closing line ${expected}.`, false),
      missingDelimiter: expected,
    };
  }

  const bodyLines = lines.slice(1, endIdx);
  const rawBody = bodyLines.join('\n');

  const tail = lines.slice(endIdx + 1);
  if (!tail.every(isHarmlessTrailingLine)) {
    const secondIdx = tail.findIndex(line => ENVELOPE_CALL_LINE_RE.test(line));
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

  const pushParam = (key: string, value: unknown) => {
    args[key] = value;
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
    if (bodyLines.some(l => l.trim().length > 0)) {
      return reject(`Unexpected body in ${header.kind} call.`, true);
    }
    for (const [key, value] of Object.entries(header.params)) {
      pushParam(key, value);
    }
    return finish();
  }

  if (header.kind === 'edit') {
    const parts: Array<{ idx: number; name: string }> = [];
    for (let i = 0; i < bodyLines.length; i++) {
      const m = ENVELOPE_PART_RE.exec(bodyLines[i]!);
      if (m && m[1] === header.token) {
        parts.push({ idx: i, name: m[2]! });
      }
    }
    if (parts.length === 0 || bodyLines.slice(0, parts[0]!.idx).some(l => l.trim().length > 0)) {
      return reject('Expected @@DW_PART section in edit call.', true);
    }

    const sections = parts.map((p, i) => {
      const nextIdx = i + 1 < parts.length ? parts[i + 1]!.idx : bodyLines.length;
      return { name: p.name, content: bodyLines.slice(p.idx + 1, nextIdx).join('\n') };
    });

    for (const [key, value] of Object.entries(header.params)) {
      pushParam(key, value);
    }

    const mode = header.params.mode as string | undefined;
    if (mode === 'hashline' || mode === 'write' || mode === 'append') {
      const key = mode === 'hashline' ? 'patch' : 'content';
      const section = sections[0]!;
      if (sections.length !== 1 || section.name !== key) {
        return reject(`Expected a single ${key} section for ${mode} edit call.`, true);
      }
      const decoded = decodeEnvelopeBody(section.content, header.encoding);
      if (!decoded.ok) return reject(decoded.error, true);
      if (key === 'patch' && (!decoded.text.trim() || /^[ \t]*@@DW_(?:PART|CALL|END)\b/m.test(decoded.text))) {
        return reject('Empty patch or mismatched Hashline delimiter.', true);
      }
      pushParam(key, decoded.text);
    } else {
      if (sections.length < 2 || sections.length % 2 !== 0) {
        return reject('Expected paired old/new sections in edit call.', true);
      }
      const pairs: Array<{ old: string; new: string }> = [];
      for (let i = 0; i < sections.length; i += 2) {
        const oldSec = sections[i]!;
        const newSec = sections[i + 1]!;
        if (oldSec.name !== 'old' || newSec.name !== 'new') {
          return reject('Expected alternating old and new sections in edit call.', true);
        }
        const decodedOld = decodeEnvelopeBody(oldSec.content, header.encoding);
        if (!decodedOld.ok) return reject(decodedOld.error, true);
        const decodedNew = decodeEnvelopeBody(newSec.content, header.encoding);
        if (!decodedNew.ok) return reject(decodedNew.error, true);
        if (decodedOld.text.length === 0) {
          return reject('Empty old section in edit call.', true);
        }
        pairs.push({ old: decodedOld.text, new: decodedNew.text });
      }
      if (pairs.length === 1) {
        pushParam('old', pairs[0]!.old);
        pushParam('new', pairs[0]!.new);
      } else {
        pushParam('edits', pairs);
      }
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
  const lines = content.trim().split(/\r?\n/);
  const fence = OPENING_FENCE_RE.exec(lines[0] ?? '');
  const closing = lines.length > (fence ? 1 : 0) ? CLOSING_FENCE_RE.exec(lines.at(-1) ?? '') : null;
  if (fence && (!closing || closing[1]![0] !== fence[1]![0] || closing[1]!.length < fence[1]!.length)) {
    return reject('Missing closing code fence.');
  }
  if (fence) lines.shift();
  if (closing) lines.pop();
  while (lines.length > 0 && !lines[0]!.trim()) lines.shift();
  while (lines.length > 0 && !lines.at(-1)!.trim()) lines.pop();
  const first = lines[0] ?? '';
  const start = metadata(first);
  if (
    start?.type !== 'function_call_start' ||
    typeof start.name !== 'string' ||
    !start.name.trim() ||
    !Number.isSafeInteger(start.call_id) ||
    start.call_id < 1 ||
    Object.keys(start).length !== 3
  ) {
    return reject('Expected function_call_start with a name and positive integer call_id.');
  }
  tool = start.name;
  id = String(start.call_id);
  items.push({ type: 'function_call_start', name: start.name, call_id: start.call_id });
  const keys = new Set<string>();
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    const row = metadata(line);
    if (!row) return reject(`Invalid JSON metadata on line ${i + 1}.`);
    if (row.type === 'function_call_end') {
      if (!keys.has('command') || !keys.has('timeout_ms')) return reject('Missing command or timeout_ms.', true);
      if (Object.keys(row).length !== 2 || row.call_id !== start.call_id) {
        const expected = JSON.stringify({ type: 'function_call_end', call_id: start.call_id });
        return reject(`Mismatched or invalid closing call_id. Expected ${expected}.`, true);
      }
      const call = { id: String(start.call_id), tool: start.name };
      if (i !== lines.length - 1) {
        const repeated =
          lines.length === 2 * (i + 1) + 1 &&
          /^`{3,}[ \t]+[^{}`]+$/.test(lines[i + 1]!) &&
          lines.slice(0, i + 1).every((line, index) => line === lines[i + 2 + index]);
        return {
          ...reject('Expected only one call in this block.', true),
          trailing: { ...call, repeated },
        };
      }
      items.push({ type: 'function_call_end', call_id: start.call_id });
      return { tool, id, args, complete: true, error: null, finalError: false, call, items };
    }
    if (keys.has(row.key)) return reject('Duplicate parameter.');
    if (Object.keys(row).length !== 3) return reject('Unexpected parameter fields.');
    if (row.type === 'parameter_start' && row.key === 'command') {
      const delimiter = row.delimiter;
      if (typeof delimiter !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(delimiter)) {
        return reject('Expected a delimiter identifier of 1 to 64 characters.');
      }
      const end = isSessionSentinel(delimiter)
        ? lines.findIndex((candidate, idx) => idx > i && candidate.trim() === delimiter)
        : lines.indexOf(delimiter, i + 1);
      if (end < 0) return { ...reject(`Missing exact delimiter line ${delimiter}.`), missingDelimiter: delimiter };
      const value = lines.slice(i + 1, end).join('\n');
      if (!value.trim()) return reject('Empty command.');
      args.command = value;
      items.push({ type: 'parameter', key: 'command', value });
      i = end;
    } else if (
      row.type === 'parameter' &&
      ((row.key === 'timeout_ms' && Number.isSafeInteger(row.value) && row.value > 0) ||
        (row.key === 'shell' && typeof row.value === 'string' && row.value.trim()))
    ) {
      args[row.key] = row.value;
      items.push({ type: 'parameter', key: row.key, value: row.value });
    } else return reject(`Invalid command parameter on line ${i + 1}.`);
    keys.add(row.key);
  }
  return reject('Missing function_call_end.');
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

    if (hasEnvelopeCall(cleanText) || cleanText.includes('function_call_start')) {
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
      continue;
    }
    if (!trimmed.includes('parameter_start')) continue;
    const row = metadata(trimmed);
    if (
      row?.type === 'parameter_start' &&
      row.key === 'command' &&
      typeof row.delimiter === 'string' &&
      /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(row.delimiter)
    ) {
      return row.delimiter;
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
    const inSeparateCall =
      enclosingCode !== null && (enclosingText.includes('function_call_start') || hasEnvelopeCall(enclosingText));

    if (!inSeparateCall) {
      if (delimiter && text.split(/\r?\n/).some(line => line.trim() === delimiter)) {
        return { reason: 'tail-match', delimiter };
      }
      if (
        (text.includes('function_call_end') && !text.includes('function_call_start')) ||
        (text.includes('@@DW_END') && !hasEnvelopeCall(text))
      ) {
        return delimiter ? { reason: 'tail-match', delimiter } : { reason: 'tail-match' };
      }
    }

    if (!hasSiblingContent) {
      const isCodeBlock =
        el.matches('pre, div[data-code-block="true"]') &&
        !text.includes('function_call_start') &&
        !hasEnvelopeCall(text);
      const isProseBlock = el.matches('p, h1, h2, h3, h4, h5, h6, blockquote, ul, ol');
      if (isCodeBlock || isProseBlock) hasSiblingContent = true;
    }
  }

  if (hasSiblingContent) {
    return delimiter ? { reason: 'sibling-content', delimiter } : { reason: 'sibling-content' };
  }
  return null;
}
