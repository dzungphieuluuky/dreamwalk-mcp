const RUN_HEADER_RE =
  /^[ \t]*\/\/[ \t]*@dw:run[ \t]+([A-Z0-9]{4,16}(?:_[A-Z0-9]{1,8})?)[ \t]+#(\d+)(?:[ \t]+(\{.*\}))?[ \t]*$/;
const RUN_END_RE = /^[ \t]*\/\/[ \t]*@dw:end[ \t]+([A-Z0-9]{4,16}(?:_[A-Z0-9]{1,8})?)[ \t]+#(\d+)[.,;:`~\s]*$/;
const RUN_ANY_END_RE = /^[ \t]*\/\/[ \t]*@dw:end\b/;
const FENCE_OPEN_RE = /^[ \t]*(`{3,}|~{3,})[^\n]*$/;
const SESSION_SENTINEL_RE = /^\/\/ @dw:end [A-Z0-9]{4,16}(?:_[A-Z0-9]{1,8})? #\d+$/;
const TRAILING_NOISE_RE = /^[ \t]*(?:`{3,}|~{3,}|[,.;:!?]+)?[ \t]*$/;
const ALLOWED_RUN_OPTIONS = new Set(['timeout_ms', 'cwd']);
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 300_000;

export const INJECTED_UI_SELECTOR =
  'button, [role="button"], [role="toolbar"], sup[data-turn-source-index], [data-citation], .citation, svg';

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

const isHarmlessTrailingLine = (line: string): boolean => TRAILING_NOISE_RE.test(line);

export function hasEnvelopeCall(text: string): boolean {
  if (!text || !text.includes('@dw:run')) return false;
  return /^[ \t]*\/\/[ \t]*@dw:run\b/m.test(text);
}

export function hasLiteralCommand(text: string): boolean {
  return hasEnvelopeCall(text);
}

export function hasSessionEnvelope(text: string, token: string): boolean {
  const lines = text.split(/\r?\n/);
  const header = lines.find(line => /^[ \t]*\/\/[ \t]*@dw:run\b/.test(line));
  if (!header || RUN_HEADER_RE.exec(header)?.[1] !== token) return false;
  const end = lines.findLast(line => !isHarmlessTrailingLine(line));
  return Boolean(end && RUN_END_RE.exec(end)?.[1] === token);
}

function hasDuplicateJsonKeys(text: string): boolean {
  let i = 0;
  const len = text.length;
  const skipWs = () => {
    while (i < len && text.charCodeAt(i) <= 32) i++;
  };
  const readString = (): string | null => {
    if (text[i] !== '"') return null;
    const start = i++;
    while (i < len) {
      const ch = text[i++];
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === '"') {
        try {
          return JSON.parse(text.slice(start, i)) as string;
        } catch {
          return null;
        }
      }
    }
    return null;
  };
  const walk = (): boolean => {
    skipWs();
    if (i >= len) return false;
    const ch = text[i];
    if (ch === '{') {
      i++;
      const keys = new Set<string>();
      skipWs();
      if (text[i] === '}') {
        i++;
        return false;
      }
      while (i < len) {
        skipWs();
        const key = readString();
        if (key === null || keys.has(key)) return key !== null;
        keys.add(key);
        skipWs();
        if (text[i++] !== ':') return false;
        if (walk()) return true;
        skipWs();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === '}') {
          i++;
          return false;
        }
        return false;
      }
      return false;
    }
    if (ch === '[') {
      i++;
      skipWs();
      if (text[i] === ']') {
        i++;
        return false;
      }
      while (i < len) {
        if (walk()) return true;
        skipWs();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === ']') {
          i++;
          return false;
        }
        return false;
      }
      return false;
    }
    if (ch === '"') {
      readString();
      return false;
    }
    while (i < len && !',}] \t\r\n'.includes(text[i]!)) i++;
    return false;
  };
  return walk();
}

function parseRunOptions(rawOpts: string): { ok: true; opts: Record<string, unknown> } | { ok: false; error: string } {
  if (hasDuplicateJsonKeys(rawOpts)) {
    return { ok: false, error: 'Invalid // @dw:run header: duplicate JSON key in options.' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawOpts);
  } catch {
    return { ok: false, error: 'Invalid // @dw:run header: invalid JSON in options.' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'Invalid // @dw:run header: options must be a JSON object.' };
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (!ALLOWED_RUN_OPTIONS.has(k)) {
      return {
        ok: false,
        error: `Invalid // @dw:run header: disallowed option "${k}". Only timeout_ms and cwd are permitted.`,
      };
    }
    if (k === 'timeout_ms') {
      if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < MIN_TIMEOUT_MS || v > MAX_TIMEOUT_MS) {
        return {
          ok: false,
          error: `Invalid // @dw:run header: invalid timeout_ms (expected integer ${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS}).`,
        };
      }
      out.timeout_ms = v;
    } else if (k === 'cwd') {
      if (typeof v !== 'string' || !v.trim() || v.includes('\0')) {
        return {
          ok: false,
          error: 'Invalid // @dw:run header: invalid cwd (expected a non-empty string without NUL bytes).',
        };
      }
      out.cwd = v;
    }
  }
  return { ok: true, opts: out };
}

function isClosingFenceLine(line: string, fenceChar: string, fenceLen: number): boolean {
  const trimmed = line.trim();
  if (trimmed.length < fenceLen) return false;
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] !== fenceChar) return false;
  }
  return true;
}

const reject = (error: string, finalError: boolean, missingDelimiter?: string): ParsedLiteralResult => ({
  tool: null,
  id: null,
  args: {},
  complete: false,
  error,
  finalError,
  ...(missingDelimiter ? { missingDelimiter } : {}),
  items: [],
});

export function parseLiteralDirect(content: string): ParsedLiteralResult {
  const rawLines = content.split(/\r?\n/);
  let startLine = 0;
  let fenceChar = '';
  let fenceLen = 0;

  while (startLine < rawLines.length && rawLines[startLine]!.trim() === '') startLine++;
  if (startLine < rawLines.length) {
    const fm = FENCE_OPEN_RE.exec(rawLines[startLine]!);
    if (fm) {
      fenceChar = fm[1]![0]!;
      fenceLen = fm[1]!.length;
      startLine++;
    }
  }

  let headerIdx = -1;
  for (let i = startLine; i < rawLines.length; i++) {
    const line = rawLines[i]!;
    if (line.trim() === '') continue;
    if (/^[ \t]*\/\/[ \t]*@dw:run\b/.test(line)) {
      headerIdx = i;
      break;
    }
    break;
  }

  if (headerIdx === -1) {
    return reject('Expected // @dw:run <TOKEN> #<ID> header.', true);
  }

  const headerLine = rawLines[headerIdx]!;
  const hm = RUN_HEADER_RE.exec(headerLine);
  if (!hm) {
    // Allow incomplete header while still streaming when no newline follows it
    const hasMoreLines = headerIdx < rawLines.length - 1;
    return reject('Invalid // @dw:run header. Expected: // @dw:run <TOKEN> #<ID> [json-opts]', hasMoreLines);
  }

  const token = hm[1]!;
  const idNum = Number(hm[2]!);
  if (!Number.isSafeInteger(idNum) || idNum < 1) {
    return reject('Invalid // @dw:run call id (expected positive integer >= 1).', true);
  }
  const idStr = String(idNum);
  const expectedEnd = `// @dw:end ${token} #${idStr}`;

  let opts: Record<string, unknown> = {};
  if (hm[3] !== undefined) {
    const optRes = parseRunOptions(hm[3]);
    if (!optRes.ok) return reject(optRes.error, true);
    opts = optRes.opts;
  }

  // Scan forward for matching // @dw:end <TOKEN> #<ID>
  let endIdx = -1;
  for (let i = headerIdx + 1; i < rawLines.length; i++) {
    const line = rawLines[i]!;
    const em = RUN_END_RE.exec(line);
    if (em) {
      if (em[1] === token && Number(em[2]) === idNum) {
        endIdx = i;
        break;
      }
      return reject(`Mismatched // @dw:end delimiter (expected "${expectedEnd}", found "${line.trim()}").`, true);
    }
    if (RUN_ANY_END_RE.test(line)) {
      return reject(`Invalid // @dw:end delimiter (expected "${expectedEnd}").`, true);
    }
  }

  if (endIdx === -1) {
    return reject(`Waiting for closing "${expectedEnd}".`, false, expectedEnd);
  }

  const code = rawLines.slice(headerIdx + 1, endIdx).join('\n');
  if (!code.trim()) {
    return reject('Empty code block inside // @dw:run.', true);
  }

  // Check for trailing unexpected/duplicate/conflicting // @dw:run blocks after the end delimiter.
  let trailing: ParsedLiteralResult['trailing'];
  let afterIdx = endIdx + 1;
  if (fenceChar) {
    while (afterIdx < rawLines.length && rawLines[afterIdx]!.trim() === '') afterIdx++;
    if (afterIdx < rawLines.length && isClosingFenceLine(rawLines[afterIdx]!, fenceChar, fenceLen)) {
      afterIdx++;
    }
  }
  for (let i = afterIdx; i < rawLines.length; i++) {
    const line = rawLines[i]!;
    if (isHarmlessTrailingLine(line)) continue;
    if (/^[ \t]*\/\/[ \t]*@dw:run\b/.test(line)) {
      const thm = RUN_HEADER_RE.exec(line);
      if (thm) {
        const trailingId = String(Number(thm[2]));
        const sameId = trailingId === idStr && thm[1] === token && (thm[3] ?? '') === (hm[3] ?? '');
        let sameBody = false;
        if (sameId) {
          const teIdx = rawLines.findIndex((l, idx) => {
            if (idx <= i) return false;
            const tem = RUN_END_RE.exec(l);
            return Boolean(tem && tem[1] === thm[1] && Number(tem[2]) === Number(thm[2]));
          });
          if (teIdx > i) {
            const hasExtraAfterEnd = rawLines.slice(teIdx + 1).some(l => !isHarmlessTrailingLine(l));
            sameBody = !hasExtraAfterEnd && rawLines.slice(i + 1, teIdx).join('\n') === code;
          }
        }
        trailing = {
          id: trailingId,
          tool: 'dreamwalk.run',
          repeated: sameId && sameBody,
          kind: sameId ? (sameBody ? 'duplicate' : 'conflicting') : 'unexpected',
        };
      } else {
        trailing = { id: '', tool: 'dreamwalk.run', repeated: false, kind: 'unexpected' };
      }
      break;
    }
  }

  if (trailing?.kind === 'conflicting') {
    return {
      ...reject('Conflicting calls detected in this block.', true),
      trailing,
    };
  }

  const args: Record<string, unknown> = { code, ...opts };
  const items: ParsedLiteralRecord[] = [
    { type: 'function_call_start', name: 'dreamwalk.run', call_id: idNum },
    { type: 'parameter', key: 'code', value: code },
  ];
  for (const k of Object.keys(opts).sort()) {
    items.push({ type: 'parameter', key: k, value: opts[k] });
  }
  items.push({ type: 'function_call_end', call_id: idNum });

  return {
    tool: 'dreamwalk.run',
    id: idStr,
    args,
    complete: true,
    error: null,
    finalError: false,
    call: { id: idStr, tool: 'dreamwalk.run' },
    ...(trailing ? { trailing } : {}),
    items,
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

export function reassembleSplitEnvelopeBlock(
  block: HTMLElement,
  rawContent: string,
  includeMergedForBlockId?: string,
): { stitched: string; consumed: HTMLElement[] } | null {
  if (!hasEnvelopeCall(rawContent)) return null;
  const initial = literalRows(rawContent);
  if (!initial.missingDelimiter || initial.finalError) return null;

  const expectedMatch = RUN_END_RE.exec(initial.missingDelimiter);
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
    if (hasEnvelopeCall(cleanText)) return null;

    const lines = cleanText.split(/\r?\n/);
    const matchIdx = lines.findIndex(line => {
      const m = RUN_END_RE.exec(line);
      return Boolean(m && m[1] === expectedToken && m[2] === expectedId);
    });
    if (matchIdx >= 0) {
      chunks.push(isCodeSibling ? cleanText : lines.slice(0, matchIdx + 1).join('\n'));
      consumed.push(sib);
      foundTail = true;
      break;
    }
    chunks.push(cleanText);
    consumed.push(sib);
  }

  if (!foundTail || consumed.length === 0) return null;
  const stitched = chunks.join('\n');
  const parsed = literalRows(stitched);
  return !parsed.error && Boolean(parsed.call) ? { stitched, consumed } : null;
}

function extractCommandDelimiter(content: string): string | undefined {
  for (const line of content.split(/\r?\n/)) {
    const m = RUN_HEADER_RE.exec(line.trim());
    if (m) {
      const idNum = Number(m[2]);
      if (Number.isSafeInteger(idNum) && idNum >= 1) return `// @dw:end ${m[1]} #${idNum}`;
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
    if (el.closest('.function-block, button, [role="button"], [role="toolbar"], script, style, svg')) continue;
    if (el.shadowRoot !== null) continue;

    const text = stripInjectedNoise(el);
    if (!text.trim()) continue;

    const enclosingCode = el.closest('pre, div[data-code-block="true"]');
    const enclosingText = enclosingCode !== null ? stripInjectedNoise(enclosingCode) : '';
    const inSeparateCall = enclosingCode !== null && hasEnvelopeCall(enclosingText);

    if (!inSeparateCall) {
      if (delimiter && text.split(/\r?\n/).some(line => line.trim() === delimiter)) {
        return { reason: 'tail-match', delimiter };
      }
      if (text.includes('@dw:end') && !hasEnvelopeCall(text)) {
        return delimiter ? { reason: 'tail-match', delimiter } : { reason: 'tail-match' };
      }
    }

    if (!hasSiblingContent) {
      const isCodeBlock = el.matches('pre, div[data-code-block="true"]') && !hasEnvelopeCall(text);
      const isProseBlock = el.matches('p, h1, h2, h3, h4, h5, h6, blockquote, ul, ol');
      if (isCodeBlock || isProseBlock) hasSiblingContent = true;
    }
  }

  return hasSiblingContent
    ? delimiter
      ? { reason: 'sibling-content', delimiter }
      : { reason: 'sibling-content' }
    : null;
}
