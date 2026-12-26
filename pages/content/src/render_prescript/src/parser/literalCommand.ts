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
  kind: 'read' | 'edit' | 'shell';
  params: Record<string, unknown>;
};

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
      return { ok: false, error: 'Invalid @@DW_CALL header fields.', finalError: true };
    } catch {
      return { ok: false, error: 'Invalid @@DW_CALL header JSON.', finalError: true };
    }
  }
  const validId = Number.isSafeInteger(header.id) && header.id >= 1;
  const validTool = typeof header.tool === 'string' && header.tool.trim().length > 0;
  if (!validId || !validTool) {
    return { ok: false, error: 'Invalid @@DW_CALL header fields.', finalError: true };
  }

  const tool: string = header.tool;
  const keys = Object.keys(header);

  const capability = toolCapability(tool);
  if (capability === 'read') {
    const allowed = new Set(['id', 'tool', 'path', 'start', 'end', 'max_bytes', 'hashline']);
    const hasOnlyAllowed = keys.every(k => allowed.has(k));
    const validPath = typeof header.path === 'string' && header.path.length > 0;
    const validStart = header.start === undefined || (Number.isSafeInteger(header.start) && header.start >= 1);
    const validEnd = header.end === undefined || (Number.isSafeInteger(header.end) && header.end >= 1);
    const validRange = header.start === undefined || header.end === undefined || header.end >= header.start;
    const validMaxBytes =
      header.max_bytes === undefined || (Number.isSafeInteger(header.max_bytes) && header.max_bytes >= 1);
    const validHashline = header.hashline === undefined || typeof header.hashline === 'boolean';
    if (!hasOnlyAllowed || !validPath || !validStart || !validEnd || !validRange || !validMaxBytes || !validHashline) {
      return { ok: false, error: 'Invalid @@DW_CALL header fields.', finalError: true };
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
    const allowed = new Set(['id', 'tool', 'path', 'mode', hashline ? 'snapshot' : 'replace_all']);
    const hasOnlyAllowed = keys.every(k => allowed.has(k));
    const validPath = typeof header.path === 'string' && header.path.length > 0;
    const validMode = hashline
      ? typeof header.snapshot === 'string' && /^[A-F0-9]{12}$/.test(header.snapshot)
      : header.mode === undefined || header.mode === 'replace' || header.mode === 'write' || header.mode === 'append';
    const validReplaceAll = header.replace_all === undefined || typeof header.replace_all === 'boolean';
    if (!hasOnlyAllowed || !validPath || !validMode || !validReplaceAll) {
      return { ok: false, error: 'Invalid @@DW_CALL header fields.', finalError: true };
    }
    const params: Record<string, unknown> = { path: header.path };
    if (header.mode !== undefined) params.mode = header.mode;
    if (hashline) params.snapshot = header.snapshot;
    if (header.replace_all !== undefined) params.replace_all = header.replace_all;
    return { ok: true, token: token!, id: header.id, tool, kind: 'edit', params };
  }

  if (capability !== 'sh' && capability !== 'start_process') {
    return { ok: false, error: 'Invalid @@DW_CALL header fields.', finalError: true };
  }
  const allowed = new Set(['id', 'tool', 'timeout_ms', 'shell', 'cwd']);
  const hasOnlyAllowed = keys.every(k => allowed.has(k));
  const validTimeout = Number.isSafeInteger(header.timeout_ms) && header.timeout_ms >= 1;
  const validShell = header.shell === undefined || (typeof header.shell === 'string' && header.shell.trim().length > 0);
  const validCwd = header.cwd === undefined || (typeof header.cwd === 'string' && header.cwd.trim().length > 0);
  if (!hasOnlyAllowed || !validTimeout || !validShell || !validCwd) {
    return { ok: false, error: 'Invalid @@DW_CALL header fields.', finalError: true };
  }
  const params: Record<string, unknown> = { timeout_ms: header.timeout_ms };
  if (header.shell !== undefined) params.shell = header.shell;
  if (header.cwd !== undefined) params.cwd = header.cwd;
  return { ok: true, token: token!, id: header.id, tool, kind: 'shell', params };
}

function canonicalHeaderKey(header: EnvelopeHeader): string {
  const sortedParams = Object.keys(header.params)
    .sort()
    .map(k => [k, header.params[k]]);
  return JSON.stringify([header.token, header.id, header.tool, sortedParams]);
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

function parseEnvelopeRows(content: string): LiteralRowsResult {
  const records: string[] = [];
  const reject = (error: string, finalError = false): LiteralRowsResult => ({
    records: records.slice(0, 1),
    error,
    finalError,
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

  records.push(JSON.stringify({ type: 'function_call_start', name: header.tool, call_id: header.id }));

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
    const call = { id: String(header.id), tool: header.tool };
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

  if (header.kind === 'read') {
    if (bodyLines.some(l => l.trim().length > 0)) {
      return reject('Unexpected body in read call.', true);
    }
    for (const [key, value] of Object.entries(header.params)) {
      records.push(JSON.stringify({ type: 'parameter', key, value }));
    }
    records.push(JSON.stringify({ type: 'function_call_end', call_id: header.id }));
    return { records, call: { id: String(header.id), tool: header.tool } };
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
      records.push(JSON.stringify({ type: 'parameter', key, value }));
    }

    const mode = header.params.mode as string | undefined;
    if (mode === 'hashline' || mode === 'write' || mode === 'append') {
      const key = mode === 'hashline' ? 'patch' : 'content';
      const section = sections[0]!;
      if (sections.length !== 1 || section.name !== key) {
        return reject(`Expected a single ${key} section for ${mode} edit call.`, true);
      }
      if (key === 'patch' && (!section.content.trim() || /^[ \t]*@@DW_(?:PART|CALL|END)\b/m.test(section.content))) {
        return reject('Empty patch or mismatched Hashline delimiter.', true);
      }
      records.push(JSON.stringify({ type: 'parameter', key, value: section.content }));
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
        if (oldSec.content.length === 0) {
          return reject('Empty old section in edit call.', true);
        }
        pairs.push({ old: oldSec.content, new: newSec.content });
      }
      if (pairs.length === 1) {
        records.push(JSON.stringify({ type: 'parameter', key: 'old', value: pairs[0]!.old }));
        records.push(JSON.stringify({ type: 'parameter', key: 'new', value: pairs[0]!.new }));
      } else {
        records.push(JSON.stringify({ type: 'parameter', key: 'edits', value: pairs }));
      }
    }

    records.push(JSON.stringify({ type: 'function_call_end', call_id: header.id }));
    return { records, call: { id: String(header.id), tool: header.tool } };
  }

  if (!rawBody.trim()) return reject('Empty command.', true);
  for (const [key, value] of Object.entries(header.params)) {
    records.push(JSON.stringify({ type: 'parameter', key, value }));
  }
  records.push(JSON.stringify({ type: 'parameter', key: 'command', value: rawBody }));
  records.push(JSON.stringify({ type: 'function_call_end', call_id: header.id }));
  return { records, call: { id: String(header.id), tool: header.tool } };
}

export function literalRows(content: string): LiteralRowsResult {
  if (hasEnvelopeCall(content)) return parseEnvelopeRows(content);
  const records: string[] = [];
  const reject = (error: string, finalError = false) => ({ records: records.slice(0, 1), error, finalError });
  if (content.length > 1_048_576) return reject('Command block exceeds 1 Mi characters.');
  if (content.includes('\0')) return reject('Command contains a NUL character.');
  const lines = content.trim().split(/\r?\n/);
  const fence = OPENING_FENCE_RE.exec(lines[0] ?? '');
  // A stray word after the closing fence can leave that line in the rendered code.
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
  records.push(first);
  const keys = new Set<string>();
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    // Ignore blank separators between metadata rows, never inside the literal body.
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
        // Compare entire records and literal lines without parsing the trailing text as a second call.
        const repeated =
          lines.length === 2 * (i + 1) + 1 &&
          /^`{3,}[ \t]+[^{}`]+$/.test(lines[i + 1]!) &&
          lines.slice(0, i + 1).every((line, index) => line === lines[i + 2 + index]);
        return {
          ...reject('Expected only one call in this block.', true),
          trailing: { ...call, repeated },
        };
      }
      records.push(line);
      return { records, call };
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
      records.push(JSON.stringify({ type: 'parameter', key: 'command', value }));
      i = end;
    } else if (
      row.type === 'parameter' &&
      ((row.key === 'timeout_ms' && Number.isSafeInteger(row.value) && row.value > 0) ||
        (row.key === 'shell' && typeof row.value === 'string' && row.value.trim()))
    ) {
      records.push(line);
    } else return reject(`Invalid command parameter on line ${i + 1}.`);
    keys.add(row.key);
  }
  return reject('Missing function_call_end.');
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
  if (!el.querySelector('button, [role="button"]')) return el.textContent ?? '';
  const clone = el.cloneNode(true) as Element;
  for (const btn of clone.querySelectorAll('button, [role="button"]')) btn.remove();
  return clone.textContent ?? '';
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
