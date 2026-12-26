import * as restricted from './restricted';

const utf8Encoder = new TextEncoder();

export function isWasmLoaded(): boolean {
  return false;
}

export function jsonObjects(text: string, partial = false): string[] {
  return restricted.jsonObjects(text, partial);
}

export interface CallGroup {
  start: number;
  end: number;
  complete: boolean;
  hasMalformed?: boolean;
  hasDuplicateParam?: boolean;
}

export function callGroups(
  rows: { parsed: { type: string; call_id?: number | string; key?: string } | null; valid?: boolean }[],
): CallGroup[] {
  const input = new Uint16Array(rows.length);

  // Enforce call_id pairing: a function_call_end only closes the open group if its call_id
  // matches the open function_call_start's call_id (or if either omits call_id).
  let openCallId: string | null = null;
  let hasOpen = false;
  for (let i = 0; i < rows.length; i++) {
    const p = rows[i]!.parsed;
    const kind = p?.type;
    if (kind === 'function_call_start') {
      hasOpen = true;
      openCallId = p?.call_id !== undefined ? String(p.call_id) : null;
      input[i] = 1;
    } else if (kind === 'function_call_end') {
      const endId = p?.call_id !== undefined ? String(p.call_id) : null;
      if (hasOpen && ((openCallId === null && endId === null) || (openCallId !== null && endId === openCallId))) {
        input[i] = 2;
        hasOpen = false;
        openCallId = null;
      } else {
        input[i] = 0;
      }
    } else {
      input[i] = 0;
    }
  }

  const spans = restricted.groups(input);
  const groups: CallGroup[] = [];
  for (let i = 0; i < spans.length; i += 3) {
    const gStart = spans[i]!;
    const gEnd = spans[i + 1]!;
    let hasMalformed = false;
    let hasDuplicateParam = false;
    const seenKeys = new Set<string>();
    for (let j = gStart; j < gEnd; j++) {
      const row = rows[j];
      if (!row || row.valid === false) hasMalformed = true;
      if (row?.parsed?.type === 'parameter' && typeof row.parsed.key === 'string') {
        if (seenKeys.has(row.parsed.key)) hasDuplicateParam = true;
        seenKeys.add(row.parsed.key);
      }
    }
    groups.push({ start: gStart, end: gEnd, complete: spans[i + 2] === 1, hasMalformed, hasDuplicateParam });
  }
  return groups;
}

export interface ParsedCall {
  id: string;
  tool: string;
  status: 'streaming' | 'complete' | 'malformed';
  args?: Record<string, unknown>;
}

function isSpace(c: number): boolean {
  return (
    (c >= 9 && c <= 13) ||
    c === 32 ||
    c === 160 ||
    c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 ||
    c === 0x2029 ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000 ||
    c === 0xfeff
  );
}

function skipSpace(s: string, i: number): number {
  while (i < s.length && isSpace(s.charCodeAt(i))) i++;
  return i;
}

function isAttrNameChar(c: number): boolean {
  return c === 45 || (c >= 48 && c <= 58) || (c >= 65 && c <= 90) || c === 95 || (c >= 97 && c <= 122);
}

function parseAttributes(s: string, i: number, end: number): [string, string] | null {
  let id = '';
  let tool = '';
  const seen = new Set<string>();
  while (i < end) {
    const start = skipSpace(s, i);
    if (start >= end) break;
    if (start === i) return null;
    i = start;
    while (i < end && isAttrNameChar(s.charCodeAt(i))) i++;
    const name = s.slice(start, i);
    if (!name || seen.has(name)) return null;
    seen.add(name);
    i = skipSpace(s, i);
    if (i >= end || s.charCodeAt(i) !== 61) return null;
    i = skipSpace(s, i + 1);
    if (i >= end) return null;
    const quote = s.charCodeAt(i);
    if (quote !== 34 && quote !== 39) return null;
    i++;
    const valueStart = i;
    while (i < end && s.charCodeAt(i) !== quote) i++;
    if (i >= end) return null;
    const value = s.slice(valueStart, i);
    if (name === 'id') id = value;
    else if (name === 'tool') tool = value;
    i++;
  }
  return [id, tool];
}

function findArgsEnd(s: string, i: number, cdata: boolean): number {
  let quoted = false;
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (cdata && c === 93 && s.startsWith(']]>', i)) return i;
    if (!cdata && quoted && c === 92) i++;
    else if (!cdata && c === 34) quoted = !quoted;
    else if (!cdata && !quoted && c === 60 && s.startsWith('</args>', i)) return i;
    i++;
  }
  return -1;
}

export function parseTurnCalls(text: string, options: { includeFenced?: boolean } = {}): ParsedCall[] {
  if (!text.includes('<mcp_call')) return [];
  const includeFenced = options.includeFenced === true;
  const calls: ParsedCall[] = [];
  let i = 0;
  let fence: { marker: number; len: number } | null = null;
  const len = text.length;

  while (i < len) {
    const ch = text.charCodeAt(i);
    if (
      (i === 0 ||
        text.charCodeAt(i - 1) === 10 ||
        text.charCodeAt(i - 1) === 13 ||
        text.charCodeAt(i - 1) === 0x2028 ||
        text.charCodeAt(i - 1) === 0x2029) &&
      (ch === 32 || ch === 96 || ch === 126)
    ) {
      let p = i;
      while (p < len && p < i + 3 && text.charCodeAt(p) === 32) p++;
      if (p < len && (text.charCodeAt(p) === 96 || text.charCodeAt(p) === 126)) {
        const marker = text.charCodeAt(p);
        let tail = p;
        while (tail < len && text.charCodeAt(tail) === marker) tail++;
        if (tail - p >= 3) {
          i = tail;
          while (i < len && text.charCodeAt(i) !== 10 && text.charCodeAt(i) !== 13) i++;
          if (fence === null) {
            fence = { marker, len: tail - p };
          } else if (fence.marker === marker && tail - p >= fence.len) {
            let allSpace = true;
            for (let k = tail; k < i; k++) {
              if (!isSpace(text.charCodeAt(k))) {
                allSpace = false;
                break;
              }
            }
            if (allSpace) fence = null;
          }
          continue;
        }
      }
    }

    if (ch !== 60 || !text.startsWith('<mcp_call', i)) {
      i++;
      continue;
    }
    const next = i + 9 < len ? text.charCodeAt(i + 9) : -1;
    if (next < 0 || (!isSpace(next) && next !== 62)) {
      i++;
      continue;
    }
    const start = i + 9;
    i = start;
    while (i < len && text.charCodeAt(i) !== 60 && text.charCodeAt(i) !== 62) i++;
    if (i === len || text.charCodeAt(i) !== 62) continue;
    const end = i;
    i++;
    if (fence !== null && !includeFenced) continue;

    const attrs = parseAttributes(text, start, end);
    const id = attrs ? attrs[0] : '';
    const tool = attrs ? attrs[1] : '';
    if (!id || !tool) {
      calls.push({ id, tool, status: 'malformed' });
      continue;
    }

    const opening = skipSpace(text, i);
    if (!text.startsWith('<args>', opening)) {
      let tail = len;
      while (tail > opening && isSpace(text.charCodeAt(tail - 1))) tail--;
      const remLen = tail - opening;
      if (remLen > 6 || !'<args>'.startsWith(text.slice(opening, tail))) {
        calls.push({ id, tool, status: 'malformed' });
      } else {
        calls.push({ id, tool, status: 'streaming' });
      }
      continue;
    }

    let body = skipSpace(text, opening + 6);
    const cdata = text.startsWith('<![CDATA[', body);
    if (cdata) body += 9;
    const argsEnd = findArgsEnd(text, body, cdata);
    if (argsEnd < 0) {
      calls.push({ id, tool, status: 'streaming' });
      break;
    }
    i = argsEnd + (cdata ? 3 : 0);
    const close = skipSpace(text, i);
    if (text.startsWith('</args>', close)) {
      const last = skipSpace(text, close + 7);
      if (text.startsWith('</mcp_call>', last)) {
        i = last + 11;
        // Keep the browser's JSON semantics for numbers, Unicode and object keys.
        try {
          const args = JSON.parse(text.slice(body, argsEnd));
          if (args !== null && typeof args === 'object' && !Array.isArray(args)) {
            calls.push({ id, tool, status: 'complete', args });
            continue;
          }
        } catch {
          /* invalid JSON is never executable */
        }
        calls.push({ id, tool, status: 'malformed' });
        continue;
      }
    }
    if (text.indexOf('</mcp_call>', i) >= 0) {
      calls.push({ id, tool, status: 'malformed' });
    } else {
      calls.push({ id, tool, status: 'streaming' });
    }
  }

  return calls;
}

export function parameterScanner(text: string, inInvoke: boolean) {
  return restricted.parameterScanner(text, inInvoke);
}

export function toolHash(text: string) {
  return restricted.toolHash(text);
}

export function lcsTable(oldLines: string[], newLines: string[]) {
  const m = oldLines.length;
  const n = newLines.length;
  const width = n + 1;
  const dp = new Uint32Array((m + 1) * width);
  for (let i = m - 1; i >= 0; i--) {
    const oldLine = oldLines[i];
    for (let j = n - 1; j >= 0; j--) {
      const k = i * width + j;
      if (oldLine === newLines[j]) {
        dp[k] = dp[k + width + 1]! + 1;
      } else {
        const down = dp[k + width]!;
        const right = dp[k + 1]!;
        dp[k] = down >= right ? down : right;
      }
    }
  }
  return dp;
}

export function stableHash(text: string) {
  const bytes = utf8Encoder.encode(text);
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < bytes.length; i++) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(bytes[i]!)) * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, '0');
}

export function autoRun(name: string | null | undefined, execute?: boolean, discovery?: boolean) {
  const meta = name === 'get_tool_schema' || name === 'tool_lookup' || name === 'get_tool_result_range';
  return restricted.autoRun(execute === true, discovery === true, meta);
}

export function approve(trusted: boolean, allowed?: boolean, readOnly?: boolean, destructive?: boolean) {
  return restricted.approve(trusted === true, allowed === true, readOnly === true, destructive === true);
}

export const RESET = -1;
export const EXPIRED = -2;
export const CANCELLED = -3;

export interface SubmissionState {
  readySince?: number;
  waitingSince?: number;
}

function submission(
  enabled: boolean,
  interrupted: boolean,
  busy: boolean,
  complete: boolean,
  ready: boolean,
  quietRemaining: number,
  waitingMs: number,
  readyMs: number,
  delayMs: number,
): number {
  if (!enabled || interrupted) return CANCELLED;
  if (busy || !complete) return RESET;
  if (!ready) return waitingMs >= 60_000 ? EXPIRED : RESET;
  if (quietRemaining > 0) return quietRemaining;
  if (!Number.isFinite(delayMs) || !Number.isFinite(readyMs)) return CANCELLED;
  return Math.max(0, delayMs - readyMs);
}

export function submissionStep(
  state: SubmissionState,
  snapshot: {
    enabled: boolean;
    interrupted: boolean;
    busy: boolean;
    complete: boolean;
    ready: boolean;
    quietRemaining?: number;
    delayMs: number;
  },
  now = performance.now(),
) {
  const { enabled, interrupted, busy, complete, ready, quietRemaining = 0, delayMs } = snapshot;
  const wait = submission(
    enabled,
    interrupted,
    busy,
    complete,
    ready,
    quietRemaining,
    now - (state.waitingSince ?? now),
    now - (state.readySince ?? now),
    delayMs,
  );
  state.waitingSince = wait === RESET && !busy && complete ? (state.waitingSince ?? now) : undefined;
  state.readySince = wait >= 0 && quietRemaining <= 0 ? (state.readySince ?? now) : undefined;
  return wait;
}
