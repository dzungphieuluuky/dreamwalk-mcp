const SESSION_SENTINEL_RE = /^DW_END_[A-Z0-9]{4,16}(?:_[A-Z0-9]{1,8})?$/;
const ENVELOPE_CALL_LINE_RE = /^[ \t]*@@DW_CALL\b/m;
const ENVELOPE_HEADER_RE = /^[ \t]*@@DW_CALL[ \t]+([A-Z0-9]{4,16}(?:_[A-Z0-9]{1,8})?)[ \t]+(\{.*\})[ \t]*$/;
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

function parseEnvelopeHeader(
  line: string,
):
  | { ok: true; token: string; id: number; tool: string; timeout_ms: number; shell?: string }
  | { ok: false; error: string; finalError: boolean } {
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
  const allowedKeys = new Set(['id', 'tool', 'timeout_ms', 'shell']);
  const hasOnlyAllowed = Object.keys(header).every(k => allowedKeys.has(k));
  const validId = Number.isSafeInteger(header.id) && header.id >= 1;
  const validTool = typeof header.tool === 'string' && header.tool.trim().length > 0;
  const validTimeout = Number.isSafeInteger(header.timeout_ms) && header.timeout_ms >= 1;
  const validShell = header.shell === undefined || (typeof header.shell === 'string' && header.shell.trim().length > 0);
  if (!hasOnlyAllowed || !validId || !validTool || !validTimeout || !validShell) {
    return { ok: false, error: 'Invalid @@DW_CALL header fields.', finalError: true };
  }
  return {
    ok: true,
    token: token!,
    id: header.id,
    tool: header.tool,
    timeout_ms: header.timeout_ms,
    ...(header.shell !== undefined ? { shell: header.shell } : {}),
  };
}

function parseTrailingEnvelope(tailLines: string[]): {
  token: string;
  id: number;
  tool: string;
  timeout_ms: number;
  shell?: string;
  body: string;
  afterEnd: string[];
} | null {
  if (tailLines.length < 3) return null;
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
    token: header.token,
    id: header.id,
    tool: header.tool,
    timeout_ms: header.timeout_ms,
    ...(header.shell !== undefined ? { shell: header.shell } : {}),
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

  const value = lines.slice(1, endIdx).join('\n');
  if (!value.trim()) return reject('Empty command.', true);

  const tail = lines.slice(endIdx + 1);
  if (!tail.every(isHarmlessTrailingLine)) {
    const secondIdx = tail.findIndex(line => ENVELOPE_CALL_LINE_RE.test(line));
    const call = { id: String(header.id), tool: header.tool };
    if (secondIdx >= 0) {
      const second = parseTrailingEnvelope(tail.slice(secondIdx));
      const isExactDuplicate =
        second !== null &&
        second.token === header.token &&
        second.id === header.id &&
        second.tool === header.tool &&
        second.timeout_ms === header.timeout_ms &&
        second.shell === header.shell &&
        second.body === value &&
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

  records.push(JSON.stringify({ type: 'parameter', key: 'timeout_ms', value: header.timeout_ms }));
  if (header.shell !== undefined) {
    records.push(JSON.stringify({ type: 'parameter', key: 'shell', value: header.shell }));
  }
  records.push(JSON.stringify({ type: 'parameter', key: 'command', value }));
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

const ASSISTANT_TURN_SELECTOR = [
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
