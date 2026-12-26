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

function unwrapResultEnvelope(raw: string): { callId?: string; body: string; wrapped: boolean } {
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
    return { callId: callIdMatch?.[1], body, wrapped: true };
  }
  return { body: text, wrapped: false };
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

function testSummary(main: string): string | null {
  const result = /^test result:\s*(.+)$/m.exec(main)?.[1]?.trim();
  if (!result) {
    const pytestMatch = PYTEST_SUMMARY.exec(main)?.[0];
    if (pytestMatch) {
      const pytest = pytestMatch
        .replace(/^=+\s*/, '')
        .replace(/\s*=+\s*$/, '')
        .trim();
      if (pytest) return `Tests: ${pytest}`;
    }
    const jest = /^Tests:\s*(.+)$/m.exec(main)?.[1]?.trim();
    return jest ? `Tests: ${jest}` : null;
  }
  const count = (label: string) => {
    const nums = result.split(label)[0]?.match(/\d+/g);
    return nums?.[nums.length - 1];
  };
  const passed = count('passed');
  const failed = count('failed');
  const ignored = count('ignored');
  const duration = /\((?:finished in\s*)?([\d.]+s)\)|finished in\s*([\d.]+s)/.exec(result);
  const parts = [
    passed ? `${passed} passed` : null,
    failed ? `${failed} failed` : null,
    ignored ? `${ignored} ignored` : null,
  ].filter(Boolean);
  const summary = parts.length >= 2 ? parts.join(', ') : result;
  const took = duration?.[1] ?? duration?.[2];
  return `Tests: ${summary}${took ? ` (finished in ${took})` : ''}`;
}

// Tiered per-result caps (harness consensus: Codex 10k tok middle-elide,
// Claude Code 25k tok / 50k chars persist, errors head+tail excerpt).
// Success bodies middle-elide at a 49k-char budget (50k doc cap minus
// wrapper allowance); error bodies keep 5k head + 5k tail. The elision
// marker counts inside the budget.
const SUCCESS_BODY_BUDGET = 49_000;
const ERROR_HEAD_CHARS = 5_000;
const ERROR_TAIL_CHARS = 5_000;

function elideMiddle(body: string, budget: number): string {
  budget = Math.max(budget, 64);
  if (body.length <= budget) return body;
  const markerFor = (removed: number) => `\n… ${removed} chars truncated …\n`;
  const headLen = Math.ceil(budget / 2);
  let tailLen = budget - headLen - markerFor(body.length).length;
  let removed = body.length - headLen - tailLen;
  tailLen = budget - headLen - markerFor(removed).length;
  removed = body.length - headLen - tailLen;
  return body.slice(0, headLen) + markerFor(removed) + body.slice(body.length - tailLen);
}

function capSectionBody(body: string, errorTier: boolean, scale: number): string {
  if (!errorTier) return elideMiddle(body, Math.round(SUCCESS_BODY_BUDGET * scale));
  const headChars = Math.max(1000, Math.round(ERROR_HEAD_CHARS * scale));
  const tailChars = Math.max(1000, Math.round(ERROR_TAIL_CHARS * scale));
  const kept = headChars + tailChars;
  if (body.length <= kept + 64) return body;
  const removed = body.length - kept;
  return `${body.slice(0, headChars)}\n… ${removed} chars removed …\n${body.slice(body.length - tailChars)}`;
}

export function toResultMarkdown(
  raw: string,
  options?: {
    applyCaps?: boolean;
    capScale?: number;
    isError?: boolean;
    structured?: boolean;
    maxHashlineChars?: number;
  },
): string {
  const applyCaps = options?.applyCaps !== false;
  const structured = options?.structured !== false;
  const capScale = Math.min(1, Math.max(0.05, options?.capScale ?? 1));
  const isErrorDoc = options?.isError === true;

  if (!isErrorDoc) {
    const rawEnv = unwrapResultEnvelope(raw);
    if (HASHLINE_READ_HEADER_RE.test(rawEnv.body)) {
      const blocks: string[] = ['# Tool result'];
      if (rawEnv.callId) {
        blocks.push(['| Field | Value |', '| --- | --- |', `| Call ID | ${rawEnv.callId} |`].join('\n'));
      }
      const hashlineBudget = options?.maxHashlineChars ?? HASHLINE_BODY_BUDGET;
      const capped =
        applyCaps && rawEnv.body.length > hashlineBudget
          ? stripHashlineSnapshot(elideMiddle(rawEnv.body, hashlineBudget))
          : rawEnv.body;
      const fence = fenceFor(capped);
      blocks.push(`${fence}text\n${capped}\n${fence}`);
      return `${blocks.join('\n\n')}\n`;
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

  const meta: Array<[string, string]> = [];
  if (callId) meta.push(['Call ID', callId]);

  if (!structured) {
    const blocks: string[] = ['# Tool result'];
    if (meta.length) {
      blocks.push(['| Field | Value |', '| --- | --- |', ...meta.map(([k, v]) => `| ${k} | ${v} |`)].join('\n'));
    }
    if (text) {
      const capped = applyCaps ? capSectionBody(text, isErrorDoc, capScale) : text;
      const fence = fenceFor(capped);
      blocks.push(`${fence}text\n${capped}\n${fence}`);
    }
    return `${blocks.join('\n\n')}\n`;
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

  const blocks: string[] = ['# Tool result'];
  if (meta.length) {
    blocks.push(['| Field | Value |', '| --- | --- |', ...meta.map(([k, v]) => `| ${k} | ${v} |`)].join('\n'));
  }
  for (const section of sections) section.body = compactTests(floodGate(section.body));
  const summary = testSummary(sections[0].body);
  if (summary) blocks.push(`## Summary\n\n- ${summary}`);
  sections.forEach((section, index) => {
    if (!section.body) return;
    const capped = applyCaps ? capSectionBody(section.body, isErrorDoc && index === 0, capScale) : section.body;
    const fence = fenceFor(capped);
    const heading = section.title ?? (sections.length > 1 ? 'Output' : null);
    blocks.push(`${heading ? `## ${heading}\n\n` : ''}${fence}text\n${capped}\n${fence}`);
  });
  return `${blocks.join('\n\n')}\n`;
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
