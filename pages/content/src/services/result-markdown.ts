/**
 * Post-process a raw tool result into LLM-friendly markdown for auto-attach.
 *
 * Pure and deterministic: unwraps the `<function_result>` shell envelope,
 * lifts process metadata and test outcomes into a scannable header, splits
 * `=== HEADING ===` sections, and fences raw output so tool syntax (cargo
 * logs, markers, make-style output) is never reinterpreted as markdown.
 */

const ANSI_RE = /\u001b\[[0-9;]*[A-Za-z]/g;

export const HASHLINE_READ_HEADER_RE = /^\[[^\r\n]+#[A-F0-9]{12} · lines \d+-\d+ of \d+\](?:\r?\n|$)/;
export const HASHLINE_BODY_BUDGET = 262_144;

const HASHLINE_SNAPSHOT_OMITTED =
  ' (snapshot omitted: output truncated — reread a smaller start/end range with hashline:true)';
const HASHLINE_HEADER_TAG_RE = /^(\[[^\r\n]+)(#[A-F0-9]{12})( · lines \d+-\d+ of \d+\](?:\r?\n|$))/;
const HASHLINE_MD_HEADER_TAG_RE =
  /^(# Tool result\b[\s\S]*?\n`{3,}text\r?\n\[[^\r\n]+)(#[A-F0-9]{12})( · lines \d+-\d+ of \d+\](?:\r?\n|$))/;

export interface HashlineEditSummaryBoundary {
  /** UTF-16 offset in the unwrapped original body where `\n${diff}` starts. */
  headerEnd: number;
  /** 1-based line number in the unwrapped original body where the omitted diff starts. */
  diffStartLine: number;
  /** Number of lines in the omitted diff. */
  diffLineCount: number;
}

const HASHLINE_SNAPSHOT_RE = /^[A-F0-9]{12}$/;

export function validateShellBoundary(raw: string, metadata: unknown) {
  if (!metadata || typeof metadata !== 'object') return;
  const sc = metadata as Record<string, unknown>;
  if (
    sc.exitCode !== 0 ||
    sc.signal !== null ||
    sc.timedOut !== false ||
    sc.stderr !== '' ||
    sc.error ||
    sc.job_id ||
    !Number.isSafeInteger(sc.durationMs) ||
    typeof sc.stdout !== 'string'
  )
    return;
  const header = `[exit 0 · ${sc.durationMs}ms]`;
  if (raw === `${header}\n${sc.stdout}`) return { headerEnd: header.length, exitCode: 0 as const };
  return undefined;
}

export function validateHashlineEditBoundary(
  rawBody: string,
  structuredContent: unknown,
): HashlineEditSummaryBoundary | undefined {
  if (!rawBody || !structuredContent || typeof structuredContent !== 'object' || Array.isArray(structuredContent)) {
    return undefined;
  }
  const sc = structuredContent as Record<string, unknown>;
  if (sc.mode !== 'hashline') return undefined;
  if (typeof sc.path !== 'string' || !sc.path) return undefined;
  if (typeof sc.snapshot !== 'string' || !HASHLINE_SNAPSHOT_RE.test(sc.snapshot)) return undefined;
  if (typeof sc.hunks !== 'number' || !Number.isSafeInteger(sc.hunks) || sc.hunks < 1) return undefined;
  if (typeof sc.added !== 'number' || !Number.isSafeInteger(sc.added) || sc.added < 0) return undefined;
  if (typeof sc.removed !== 'number' || !Number.isSafeInteger(sc.removed) || sc.removed < 0) return undefined;
  if (typeof sc.totalLines !== 'number' || !Number.isSafeInteger(sc.totalLines) || sc.totalLines < 0) return undefined;
  if (typeof sc.chainNote !== 'string' || !sc.chainNote) return undefined;
  if (typeof sc.diff !== 'string' || !sc.diff) return undefined;

  const expectedHeader = `Edited ${sc.path}#${sc.snapshot} (${sc.hunks} hunk${sc.hunks === 1 ? '' : 's'}, +${sc.added}/-${sc.removed}, ${sc.totalLines} lines). ${sc.chainNote}`;
  if (rawBody !== `${expectedHeader}\n${sc.diff}`) return undefined;

  return {
    headerEnd: expectedHeader.length,
    diffStartLine: expectedHeader.split('\n').length + 1,
    diffLineCount: sc.diff.split('\n').length,
  };
}

export function unwrapResultEnvelope(raw: string): {
  callId?: string;
  body: string;
  wrapped: boolean;
  openTag?: string;
} {
  let text = raw;
  if (/^---\r?\n/.test(text)) text = text.replace(/^---\r?\n[ \t\r\n]*/, '');
  const openMatch = /^<function_result[^>]*>/.exec(text);
  const closeTag = '</function_result>';
  const closeIdx = text.lastIndexOf(closeTag);
  if (openMatch && closeIdx >= openMatch[0].length && !text.slice(closeIdx + closeTag.length).trim()) {
    const callIdMatch = /\bcall_id="([^"]+)"/.exec(openMatch[0]);
    let body = text.slice(openMatch[0].length, closeIdx);
    if (body.startsWith('\r\n')) body = body.slice(2);
    else if (body.startsWith('\n')) body = body.slice(1);
    if (body.endsWith('\r\n')) body = body.slice(0, -2);
    else if (body.endsWith('\n')) body = body.slice(0, -1);
    return { callId: callIdMatch?.[1], body, wrapped: true, openTag: openMatch[0] };
  }
  return { body: text, wrapped: false };
}

export function fitsAdaptiveInlineLimit(raw: string): boolean {
  const { body } = unwrapResultEnvelope(raw);
  const limit = 4096;
  return body.length <= limit && new TextEncoder().encode(body).byteLength <= limit;
}

export function isHashlineReadContent(text: string): boolean {
  if (!text) return false;
  const env = unwrapResultEnvelope(text);
  if (HASHLINE_READ_HEADER_RE.test(env.body)) return true;
  const fence = /^# Tool result\b[\s\S]*?\n`{3,}text\r?\n/.exec(text);
  if (fence) return HASHLINE_READ_HEADER_RE.test(text.slice(fence[0].length));
  return false;
}

export function stripHashlineSnapshot(text: string): string {
  if (HASHLINE_HEADER_TAG_RE.test(text)) {
    return text.replace(HASHLINE_HEADER_TAG_RE, `$1${HASHLINE_SNAPSHOT_OMITTED}$3`);
  }
  return text.replace(HASHLINE_MD_HEADER_TAG_RE, `$1${HASHLINE_SNAPSHOT_OMITTED}$3`);
}

function cleanLines(text: string): string {
  return (
    text
      .replace(/\r\n/g, '\n')
      .replace(ANSI_RE, '')
      .split('\n')
      // Terminal progress rewrites one line via \r — keep only the final frame.
      .map(line => line.slice(line.lastIndexOf('\r') + 1).replace(/[ \t]+$/, ''))
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  );
}

// Flood gate: fold runs of identical consecutive lines to `line ×N`.
function floodGate(body: string): string {
  const out: string[] = [];
  let prev: string | null = null;
  let run = 0;
  const emit = () => {
    if (prev !== null) out.push(run > 1 ? `${prev} ×${run}` : prev);
  };
  for (const line of body.split('\n')) {
    if (line.trim() && line === prev) {
      run++;
    } else {
      emit();
      prev = line;
      run = 1;
    }
  }
  emit();
  return out.join('\n');
}

const CARGO_SUMMARY = /^test result:/m;
const PYTEST_SUMMARY = /^=+ .*?\d+ (?:passed|failed|error).*?=+\s*$/m;
const JEST_SUMMARY = /^(?:Test Suites|Tests):\s/m;
const GO_SUMMARY = /^(?:ok|FAIL)\t/m;

// Failure-only test compaction: collapse passing-test lines to a count,
// keep failures, tracebacks and the summary verbatim. Each runner's rules
// fire only when its authoritative summary marker is present (content-sniffed,
// post-hoc) — unmarked output passes through unchanged.
function compactTests(body: string): string {
  const cargo = CARGO_SUMMARY.test(body);
  const pytest = PYTEST_SUMMARY.test(body);
  const jest = JEST_SUMMARY.test(body);
  const go = GO_SUMMARY.test(body);
  if (!cargo && !pytest && !jest && !go) return body;
  let passed = 0;
  const out: string[] = [];
  for (const line of body.split('\n')) {
    const trimmed = line.trim();
    if (cargo && /^\.+$/.test(trimmed)) {
      passed += trimmed.length;
    } else if (cargo && /^\s*test\s+\S+.*\.\.\.\s+ok\s*$/.test(line)) {
      passed++;
    } else if (pytest && /^\S+::\S+.*\bPASSED\b/.test(line)) {
      passed++;
    } else if (jest && (/^\s*(?:✓|✔|√)\s/.test(line) || /^\s*PASS\s+\S+\.(?:test|spec)\.\w+/.test(line))) {
      passed++;
    } else if (go && /^--- PASS:/.test(line)) {
      passed++;
    } else if (go && /^=== (?:RUN|PAUSE|CONT)\s/.test(line)) {
      // Boilerplate around the kept --- PASS/FAIL lines; drop uncounted.
    } else {
      out.push(line);
    }
  }
  if (passed > 0) {
    const marker = `[${passed} passing tests collapsed]`;
    const idx = out.findIndex(
      line => CARGO_SUMMARY.test(line) || PYTEST_SUMMARY.test(line) || JEST_SUMMARY.test(line) || GO_SUMMARY.test(line),
    );
    if (idx < 0) out.push(marker);
    else out.splice(idx, 0, marker);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n');
}

function fenceFor(body: string): string {
  let longest = 0;
  for (const run of body.matchAll(/`+/g)) longest = Math.max(longest, run[0].length);
  return '`'.repeat(Math.max(3, longest + 1));
}

// Trim blank edges only — preserve first-line indentation of raw output.
function trimBlankLines(text: string): string {
  return text.replace(/^\n+/, '').replace(/\n+$/, '');
}

function titleCaseHeading(raw: string): string {
  const lower = raw.trim().toLowerCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

const VACUOUS_WARNING = ' — WARNING: 0 tests ran';

export function testSummary(main: string): string | null {
  const cargoResults = [...main.matchAll(/^test result:\s*(.+)$/gm)].map(m => m[1].trim());
  if (cargoResults.length > 0) {
    const count = (line: string, label: string) => {
      const nums = line.split(label)[0]?.match(/\d+/g);
      return nums?.[nums.length - 1];
    };
    const first = cargoResults[0];
    const passed = count(first, 'passed');
    const failed = count(first, 'failed');
    const ignored = count(first, 'ignored');
    const duration = /\((?:finished in\s*)?([\d.]+s)\)|finished in\s*([\d.]+s)/.exec(first);
    const parts = [
      passed ? `${passed} passed` : null,
      failed ? `${failed} failed` : null,
      ignored ? `${ignored} ignored` : null,
    ].filter(Boolean);
    const summary = parts.length >= 2 ? parts.join(', ') : first;
    const took = duration?.[1] ?? duration?.[2];
    const allZero = cargoResults.every(r => count(r, 'passed') === '0' && count(r, 'failed') === '0');
    return `Tests: ${summary}${took ? ` (finished in ${took})` : ''}${allZero ? VACUOUS_WARNING : ''}`;
  }

  const pytestMatch = PYTEST_SUMMARY.exec(main)?.[0];
  if (pytestMatch) {
    const pytest = pytestMatch
      .replace(/^=+\s*/, '')
      .replace(/\s*=+\s*$/, '')
      .trim();
    if (pytest) {
      const vacuous = /\b0 passed\b/.test(pytest) && !/\b[1-9]\d* (?:passed|failed|error)/.test(pytest);
      return `Tests: ${pytest}${vacuous ? VACUOUS_WARNING : ''}`;
    }
  }
  const pytestNoTests = /^=+\s*(no tests ran[^=\n]*?)\s*=+\s*$/m.exec(main)?.[1]?.trim();
  if (pytestNoTests) return `Tests: ${pytestNoTests}${VACUOUS_WARNING}`;
  if (/^collected 0 items\b/m.test(main)) return `Tests: collected 0 items${VACUOUS_WARNING}`;

  const jest = /^Tests:\s*(.+)$/m.exec(main)?.[1]?.trim();
  if (jest) {
    const vacuous = /\b0 (?:passed|total)\b/.test(jest) && !/\b[1-9]\d* (?:passed|failed|total)\b/.test(jest);
    return `Tests: ${jest}${vacuous ? VACUOUS_WARNING : ''}`;
  }
  const noTestFiles = /^(No test(?: file)?s found\b[^\n]*)$/m.exec(main)?.[1]?.trim();
  if (noTestFiles) return `Tests: ${noTestFiles}${VACUOUS_WARNING}`;

  const goNoTests = /^(?:ok\t[^\n]*\[no tests to run\]|testing: warning: no tests to run)$/m.test(main)
    ? 'no tests to run'
    : /^\?\t[^\n]*\[no test files\]$/m.test(main)
      ? 'no test files'
      : null;
  if (goNoTests) {
    const goRanTests =
      /^--- (?:PASS|FAIL):/m.test(main) ||
      main.split('\n').some(line => /^(?:ok|FAIL)\t/.test(line) && !/\[no tests to run\]/.test(line));
    if (!goRanTests) return `Tests: ${goNoTests}${VACUOUS_WARNING}`;
  }

  return null;
}

// Tiered per-result caps: success bodies middle-elide at a 24k-char budget
// (~6k tokens); error bodies keep a 1.5k head + 2.5k tail plus error-anchored
// middle clusters when present. The elision marker counts inside the budget.
const SUCCESS_BODY_BUDGET = 24_000;
const ERROR_HEAD_CHARS = 1_500;
const ERROR_TAIL_CHARS = 2_500;
const ERROR_MIDDLE_BUDGET = 6_000;
const MAX_RANGE_LINES = 200;

export interface ResultContinuation {
  startLine: number;
  endLine: number;
  omittedEndLine: number;
}

export interface ResultMarkdownMeta {
  markdown: string;
  continuation?: ResultContinuation;
}

function countNewlines(text: string, endExclusive: number): number {
  let count = 0;
  const limit = Math.min(text.length, Math.max(0, endExclusive));
  for (let i = 0; i < limit; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return count;
}

const INTERNAL_FRAME_RE = /^\s+at\s+.*(?:node_modules\/|node:internal\/|webpack-internal:)/;
const ERROR_SIGNAL_RE =
  /error\b|ERR!|FAIL\b|Exception|Panic|AssertionError|TypeError|SyntaxError|ReferenceError|^\s*[×✗]/i;

// Collapse 3+ consecutive dependency/internal stack frames into one line while
// keeping all user-code frames verbatim.
export function compactStackFrames(body: string): string {
  const lines = body.split('\n');
  const out: string[] = [];
  let run: string[] = [];
  const flush = () => {
    if (run.length >= 3) out.push(`    ... (${run.length} internal frames collapsed)`);
    else out.push(...run);
    run = [];
  };
  for (const line of lines) {
    if (INTERNAL_FRAME_RE.test(line)) {
      run.push(line);
    } else {
      flush();
      out.push(line);
    }
  }
  flush();
  return out.join('\n');
}

function compactJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    if (value.length > 10) {
      const head = value.slice(0, 5).map(compactJsonValue);
      const tail = value.slice(-2).map(compactJsonValue);
      return [...head, `… (+${value.length - 7} more items)`, ...tail];
    }
    return value.map(compactJsonValue);
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === null || v === undefined || v === '') continue;
      if (Array.isArray(v) && v.length === 0) continue;
      out[k] = compactJsonValue(v);
    }
    return out;
  }
  return value;
}

// Compact large JSON payloads (> 2,000 chars) by stripping null/empty fields,
// eliding long arrays (> 10 items), and dropping pretty-print whitespace.
// Hashline file reads are always skipped so code/config snapshots stay exact.
export function compactJsonBody(body: string): string {
  if (body.length <= 2_000 || HASHLINE_READ_HEADER_RE.test(body)) return body;
  const trimmed = body.trim();
  if (!(trimmed.startsWith('{') || trimmed.startsWith('['))) return body;
  try {
    const parsed = JSON.parse(trimmed);
    return JSON.stringify(compactJsonValue(parsed));
  } catch {
    return body;
  }
}

function elideMiddle(
  body: string,
  budget: number,
  ctx?: { callId?: string; bodyStartLine?: number },
): { text: string; continuation?: ResultContinuation } {
  budget = Math.max(budget, 64);
  if (body.length <= budget) return { text: body };
  const computeMarker = (removed: number, headLen: number, tailLen: number) => {
    if (ctx?.callId && ctx.bodyStartLine !== undefined) {
      const startLine = ctx.bodyStartLine + countNewlines(body, headLen);
      const omittedEndLine = Math.max(startLine, ctx.bodyStartLine + countNewlines(body, body.length - tailLen));
      const endLine = Math.min(omittedEndLine, startLine + MAX_RANGE_LINES - 1);
      return {
        marker: `\n… ${removed} chars truncated (lines ${startLine}-${omittedEndLine}; call get_tool_result_range(call_id="${ctx.callId}", start_line=${startLine}, end_line=${endLine})) …\n`,
        continuation: { startLine, endLine, omittedEndLine } satisfies ResultContinuation,
      };
    }
    return { marker: `\n… ${removed} chars truncated …\n`, continuation: undefined };
  };
  let headLen = Math.ceil(budget / 2);
  let tailLen = 0;
  let marker = computeMarker(body.length, headLen, tailLen).marker;
  for (let pass = 0; pass < 2; pass++) {
    const remaining = Math.max(0, budget - marker.length);
    headLen = Math.min(Math.ceil(budget / 2), remaining);
    tailLen = Math.max(0, remaining - headLen);
    const removed = Math.max(0, body.length - headLen - tailLen);
    marker = computeMarker(removed, headLen, tailLen).marker;
  }
  const removed = Math.max(0, body.length - headLen - tailLen);
  const final = computeMarker(removed, headLen, tailLen);
  const tail = tailLen > 0 ? body.slice(body.length - tailLen) : '';
  return {
    text: body.slice(0, headLen) + final.marker + tail,
    ...(final.continuation ? { continuation: final.continuation } : {}),
  };
}

function extractErrorClusters(middle: string, budget: number): string[] {
  if (budget <= 0 || !middle) return [];
  const lines = middle.split('\n');
  const ranges: Array<[number, number]> = [];
  for (let i = 0; i < lines.length; i++) {
    if (!ERROR_SIGNAL_RE.test(lines[i])) continue;
    const start = Math.max(0, i - 3);
    const end = Math.min(lines.length - 1, i + 3);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev[1] + 1) prev[1] = Math.max(prev[1], end);
    else ranges.push([start, end]);
  }
  if (ranges.length === 0) return [];
  const chunks: string[] = [];
  let used = 0;
  for (const [start, end] of ranges) {
    const chunk = lines.slice(start, end + 1).join('\n');
    const nextUsed = used + chunk.length + (chunks.length ? 32 : 0);
    if (nextUsed > budget) {
      const remaining = budget - used;
      if (remaining > 120) chunks.push(chunk.slice(0, remaining));
      break;
    }
    chunks.push(chunk);
    used = nextUsed;
  }
  return chunks;
}

function capSectionBody(
  body: string,
  errorTier: boolean,
  scale: number,
  ctx?: { callId?: string; bodyStartLine?: number },
): { text: string; continuation?: ResultContinuation } {
  if (!errorTier) return elideMiddle(body, Math.round(SUCCESS_BODY_BUDGET * scale), ctx);
  const headChars = Math.max(1000, Math.round(ERROR_HEAD_CHARS * scale));
  const tailChars = Math.max(1000, Math.round(ERROR_TAIL_CHARS * scale));
  const kept = headChars + tailChars;
  if (body.length <= kept + 64) return { text: body };
  const head = body.slice(0, headChars);
  const middle = body.slice(headChars, body.length - tailChars);
  const tail = body.slice(body.length - tailChars);
  let suffix = '';
  let continuation: ResultContinuation | undefined;
  if (ctx?.callId && ctx.bodyStartLine !== undefined) {
    const startLine = ctx.bodyStartLine + countNewlines(body, headChars);
    const omittedEndLine = Math.max(startLine, ctx.bodyStartLine + countNewlines(body, body.length - tailChars));
    const endLine = Math.min(omittedEndLine, startLine + MAX_RANGE_LINES - 1);
    continuation = { startLine, endLine, omittedEndLine };
    suffix = ` (lines ${startLine}-${omittedEndLine}; call get_tool_result_range(call_id="${ctx.callId}", start_line=${startLine}, end_line=${endLine}))`;
  }
  const clusters = extractErrorClusters(middle, Math.round(ERROR_MIDDLE_BUDGET * scale));
  if (clusters.length === 0) {
    return {
      text: `${head}\n… ${middle.length} chars removed${suffix} …\n${tail}`,
      ...(continuation ? { continuation } : {}),
    };
  }
  const clusterChars = clusters.reduce((sum, c) => sum + c.length, 0);
  const removed = Math.max(0, middle.length - clusterChars);
  return {
    text: `${head}\n… ${removed} chars removed${suffix} …\n${clusters.join('\n…\n')}\n…\n${tail}`,
    ...(continuation ? { continuation } : {}),
  };
}

export function toResultMarkdownWithMeta(
  raw: string,
  options?: {
    applyCaps?: boolean;
    capScale?: number;
    isError?: boolean;
    structured?: boolean;
    maxHashlineChars?: number;
    callId?: string;
  },
): ResultMarkdownMeta {
  const applyCaps = options?.applyCaps !== false;
  const structured = options?.structured !== false;
  const capScale = Math.min(1, Math.max(0.05, options?.capScale ?? 1));
  const isErrorDoc = options?.isError === true;

  if (!isErrorDoc) {
    const rawEnv = unwrapResultEnvelope(raw);
    if (HASHLINE_READ_HEADER_RE.test(rawEnv.body)) {
      const blocks: string[] = [];
      let fullLineCount = 0;
      const pushBlock = (block: string) => {
        const start = fullLineCount === 0 ? 1 : fullLineCount + 2;
        blocks.push(block);
        fullLineCount = start + block.split('\n').length - 1;
      };
      pushBlock('# Tool result');
      if (rawEnv.callId) {
        pushBlock(['| Field | Value |', '| --- | --- |', `| Call ID | ${rawEnv.callId} |`].join('\n'));
      }
      const blockStart = fullLineCount === 0 ? 1 : fullLineCount + 2;
      const bodyStartLine = blockStart + 1;
      const hashlineBudget = options?.maxHashlineChars ?? HASHLINE_BODY_BUDGET;
      const effectiveCallId = options?.callId ?? rawEnv.callId;
      const elided =
        applyCaps && rawEnv.body.length > hashlineBudget
          ? elideMiddle(rawEnv.body, hashlineBudget, { callId: effectiveCallId, bodyStartLine })
          : { text: rawEnv.body };
      const capped =
        applyCaps && rawEnv.body.length > hashlineBudget ? stripHashlineSnapshot(elided.text) : elided.text;
      const fence = fenceFor(capped);
      blocks.push(`${fence}text\n${capped}\n${fence}`);
      return {
        markdown: `${blocks.join('\n\n')}\n`,
        ...(elided.continuation ? { continuation: elided.continuation } : {}),
      };
    }
  }

  let text = cleanLines(raw);
  if (text.startsWith('---\n')) text = text.slice(4).trimStart();

  let callId: string | undefined;
  const openMatch = /^<function_result[^>]*\bcall_id="([^"]+)"[^>]*>/.exec(text);
  const closeTag = '</function_result>';
  const closeIdx = text.lastIndexOf(closeTag);
  if (openMatch && closeIdx >= openMatch[0].length && !text.slice(closeIdx + closeTag.length).trim()) {
    callId = openMatch[1];
    text = cleanLines(text.slice(openMatch[0].length, closeIdx));
  }
  const effectiveCallId = options?.callId ?? callId;

  const meta: Array<[string, string]> = [];
  if (callId) meta.push(['Call ID', callId]);

  const blocks: string[] = [];
  let fullLineCount = 0;
  let continuation: ResultContinuation | undefined;
  const pushBlock = (block: string) => {
    const start = fullLineCount === 0 ? 1 : fullLineCount + 2;
    blocks.push(block);
    fullLineCount = start + block.split('\n').length - 1;
  };
  const pushSection = (heading: string | null, rawBody: string, errorTier: boolean) => {
    const blockStart = fullLineCount === 0 ? 1 : fullLineCount + 2;
    const bodyStartLine = blockStart + (heading ? 3 : 1);
    const res = applyCaps
      ? capSectionBody(rawBody, errorTier, capScale, { callId: effectiveCallId, bodyStartLine })
      : { text: rawBody };
    if (!continuation && res.continuation) continuation = res.continuation;
    const fence = fenceFor(res.text);
    blocks.push(`${heading ? `## ${heading}\n\n` : ''}${fence}text\n${res.text}\n${fence}`);
    fullLineCount = bodyStartLine + rawBody.split('\n').length;
  };

  if (!structured) {
    pushBlock('# Tool result');
    if (meta.length) {
      pushBlock(['| Field | Value |', '| --- | --- |', ...meta.map(([k, v]) => `| ${k} | ${v} |`)].join('\n'));
    }
    if (text) pushSection(null, text, isErrorDoc);
    return {
      markdown: `${blocks.join('\n\n')}\n`,
      ...(continuation ? { continuation } : {}),
    };
  }

  const started = /^Process started with PID (\d+) \((.*)\)$/m.exec(text);
  if (started) {
    meta.push(['PID', started[1]], ['Shell', started[2].replace(/^shell:\s*/, '')]);
    text = trimBlankLines(text.replace(started[0], ''));
  }
  if (/has finished execution/.test(text)) {
    meta.push(['Status', 'finished']);
    text = trimBlankLines(
      text
        .split('\n')
        .filter(line => !/has finished execution/.test(line))
        .join('\n'),
    );
  }
  text = trimBlankLines(
    text
      .split('\n')
      .filter(line => line.trim() !== 'Initial output:')
      .join('\n'),
  );

  // Split main output from `=== HEADING ===` sections (shell-tool convention).
  const sections: Array<{ title?: string; body: string }> = [{ body: '' }];
  for (const line of text.split('\n')) {
    const heading = /^=== (.+?) ===$/.exec(line.trim());
    if (heading) sections.push({ title: titleCaseHeading(heading[1]), body: '' });
    else sections[sections.length - 1].body += `${line}\n`;
  }
  for (const section of sections) section.body = section.body.replace(/^\n+/, '').replace(/\n+$/, '');

  pushBlock('# Tool result');
  if (meta.length) {
    pushBlock(['| Field | Value |', '| --- | --- |', ...meta.map(([k, v]) => `| ${k} | ${v} |`)].join('\n'));
  }
  for (const section of sections) {
    section.body = compactJsonBody(compactStackFrames(compactTests(floodGate(section.body))));
  }
  const summary = testSummary(sections[0].body);
  if (summary) pushBlock(`## Summary\n\n- ${summary}`);
  sections.forEach((section, index) => {
    if (!section.body) return;
    const heading = section.title ?? (sections.length > 1 ? 'Output' : null);
    pushSection(heading, section.body, isErrorDoc && index === 0);
  });
  return {
    markdown: `${blocks.join('\n\n')}\n`,
    ...(continuation ? { continuation } : {}),
  };
}

export function toResultMarkdown(
  raw: string,
  options?: {
    applyCaps?: boolean;
    capScale?: number;
    isError?: boolean;
    structured?: boolean;
    maxHashlineChars?: number;
    callId?: string;
  },
): string {
  return toResultMarkdownWithMeta(raw, options).markdown;
}

// Exact-duplicate stub: when the same post-processed result text is delivered
// again in a chat, attach a stub referencing the first delivery instead of the
// full body. Entries store only length + a 128-bit fingerprint (~40 bytes) so
// long chats never retain raw result payloads in memory. Error results are
// exempt — a repeated error is diagnostic signal, not waste.
const MAX_SEEN_RESULTS = 64;

function fingerprintBody(body: string): string {
  // Two independent 64-bit hashes (four 32-bit limbs = 128 bits) + length.
  let h1 = 0x811c9dc5;
  let h2 = 0x84222325;
  let h3 = 0x9e3779b9;
  let h4 = 0x7f4a7c15;
  for (let i = 0; i < body.length; i++) {
    const c = body.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
    h3 = Math.imul(h3 ^ (c ^ (i << 1)), 0xc2b2ae35);
    h4 = Math.imul(h4 ^ ((c << 7) | (c >>> 9)), 0x27d4eb2f);
  }
  const hex = (n: number) => (n >>> 0).toString(16).padStart(8, '0');
  return `${body.length}:${hex(h1)}${hex(h2)}:${hex(h3)}${hex(h4)}`;
}

interface SeenResult {
  callId: string;
  fileName: string;
  fingerprint: string;
}

export class ResultDedup {
  private seen = new Map<string, SeenResult>();

  /** Non-mutating check: returns stub markdown when `body` duplicates an earlier delivery, else null. */
  peekStubFor(_callId: string, fileName: string, body: string, isError = false): string | null {
    if (isError || isHashlineReadContent(body)) return null;
    const fingerprint = fingerprintBody(body);
    const prior = this.seen.get(fingerprint);
    if (prior) {
      if (prior.fileName === fileName) return null;
      return (
        `# Tool result\n\nDuplicate of \`${prior.fileName}\` (call_id ${prior.callId}) — ` +
        `identical content delivered earlier in this chat; refer to that attachment.\n`
      );
    }
    return null;
  }

  /** Explicitly record a delivered result for future duplicate detection. */
  record(callId: string, fileName: string, body: string, isError = false): void {
    if (isError || isHashlineReadContent(body)) return;
    const fingerprint = fingerprintBody(body);
    if (this.seen.has(fingerprint)) return;
    this.seen.set(fingerprint, { callId, fileName, fingerprint });
    while (this.seen.size > MAX_SEEN_RESULTS) {
      const oldest = this.seen.keys().next().value;
      if (oldest === undefined) break;
      this.seen.delete(oldest);
    }
  }

  /** Returns stub markdown when `body` duplicates an earlier delivery, else
   * records it and returns null. */
  stubFor(callId: string, fileName: string, body: string, isError = false): string | null {
    const stub = this.peekStubFor(callId, fileName, body, isError);
    if (stub) return stub;
    this.record(callId, fileName, body, isError);
    return null;
  }

  clear(): void {
    this.seen.clear();
  }
}
