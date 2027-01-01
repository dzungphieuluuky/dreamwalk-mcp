import {
  canPromoteConversation,
  normalizeConversationKey,
} from '../../../../packages/core-automation/src/conversation-scope';
import {
  isHashlineReadContent,
  stripHashlineSnapshot,
  unwrapResultEnvelope,
  type HashlineEditSummaryBoundary,
} from './result-markdown';

/**
 * Result artifact store — full (uncapped) post-processed tool-result texts,
 * keyed by call_id, fetched in line ranges via the get_tool_result_range
 * meta-tool. Caps elide the delivered copy; the stored copy stays complete.
 * In-memory per conversation (same lifetime as the duplicate-stub registry).
 */

export const MAX_ARTIFACTS = 10;
export const MAX_RANGE_LINES = 200;

export interface ResultRange {
  callId: string;
  fileName: string;
  totalLines: number;
  startLine: number;
  endLine: number;
  text: string;
  hasMoreAfter: boolean;
  truncatedAtStoreCap?: boolean;
  sourceChars?: number;
}

export interface LineIndexEntry {
  heading: string;
  startLine: number;
  endLine: number;
}

function indexLines(text: string, headerEnd?: number) {
  const entries: LineIndexEntry[] = [];
  let totalLines = 1;
  let headerLines = 0;
  for (let start = 0; ;) {
    const end = text.indexOf('\n', start);
    if (text.startsWith('## ', start)) {
      const heading = /^## (.+)$/.exec(text.slice(start, end < 0 ? undefined : end));
      if (heading) {
        const prev = entries.at(-1);
        if (prev) prev.endLine = totalLines - 1;
        entries.push({ heading: heading[1], startLine: totalLines, endLine: totalLines });
      }
    }
    if (end < 0) break;
    if (end === headerEnd) headerLines = totalLines;
    totalLines++;
    start = end + 1;
  }
  const last = entries.at(-1);
  if (last) last.endLine = totalLines;
  return { entries, totalLines, headerLines };
}

/** `## Heading` section spans (1-based, inclusive) over the full text. */
export function lineIndex(text: string): LineIndexEntry[] {
  return indexLines(text).entries;
}

/** Footer appended to a truncated delivered copy telling the model how to fetch the rest. */
export function fetchHintMarkdown(
  callId: string,
  fileName: string,
  storedText: string,
  truncated = true,
  sourceChars?: number,
  continuation?: { startLine: number; endLine: number },
  sessionToken?: string,
  { totalLines, entries } = indexLines(storedText),
): string {
  const start = Math.max(1, Math.min(Math.floor(continuation?.startLine ?? 1) || 1, totalLines));
  const rawEnd = Math.floor(continuation?.endLine ?? start + MAX_RANGE_LINES - 1) || start + MAX_RANGE_LINES - 1;
  const end = Math.max(start, Math.min(rawEnd, start + MAX_RANGE_LINES - 1, totalLines));
  const tok = sessionToken || '<token>';
  const sections = entries
    .slice(0, 8)
    .map(e => `${e.heading} (lines ${e.startLine}-${e.endLine})`)
    .join('; ');
  const sectionPart = sections ? ` Sections: ${sections}.` : '';
  const storeCapped = sourceChars !== undefined && sourceChars > storedText.length;
  const capNote = storeCapped ? ` (store capped at ${storedText.length} of ${sourceChars} source chars)` : '';
  const lead = storeCapped
    ? 'Truncated copy — partial text stored'
    : truncated
      ? 'Truncated copy — full text stored'
      : 'Complete text stored';
  return (
    `\n---\n\n_${lead} (${totalLines} lines, ${storedText.length} chars${capNote}).${sectionPart} ` +
    `Fetch more with \`get_tool_result_range(call_id="${callId}", start_line=${start}, end_line=${end})\` ` +
    `(call via \`@@DW_CALL ${tok} {"id":1,"tool":"get_tool_result_range","call_id":"${callId}","start_line":${start},"end_line":${end}}\`; max ${MAX_RANGE_LINES} lines per call). ` +
    `File: ${fileName}._\n`
  );
}

const MAX_TOTAL_BYTES = 2 * 1024 * 1024; // 2 MiB total cap across stored artifacts

export function cappedArtifactText(text: string): string {
  return text.slice(0, Math.floor(MAX_TOTAL_BYTES / 2));
}

interface Artifact {
  fileName: string;
  lines: string[];
  bytes: number;
  sourceChars: number;
  sourceTruncated: boolean;
  isHashlineRead: boolean;
}

function normalizeCallId(key: string): string {
  return key.replace(/^mcp-/, '').replace(/\.(?:md|txt)$/, '');
}

export class ResultArtifactStore {
  private artifacts = new Map<string, Artifact>();
  private totalBytes = 0;
  private conversationKey = '';

  // A meta-tool can read before the content script receives the navigation event.
  private checkConversation(): void {
    const key = normalizeConversationKey(globalThis.location?.href ?? '');
    if (this.conversationKey !== key) {
      if (this.conversationKey && canPromoteConversation(this.conversationKey, key)) {
        this.conversationKey = key;
        return;
      }
      this.clear();
      this.conversationKey = key;
    }
  }

  register(callId: string, fileName: string, text: string): string {
    this.checkConversation();
    const key = normalizeCallId(String(callId));
    const existing = this.artifacts.get(key);
    if (existing) {
      this.totalBytes -= existing.bytes;
      this.artifacts.delete(key); // refresh eviction order on re-register
    }
    const isHashlineRead = isHashlineReadContent(text);
    const rawCapped = cappedArtifactText(text);
    const sourceTruncated = rawCapped.length < text.length;
    const capped = sourceTruncated && isHashlineRead ? stripHashlineSnapshot(rawCapped) : rawCapped;
    const bytes = capped.length * 2;
    this.artifacts.set(key, {
      fileName,
      lines: capped.split('\n'),
      bytes,
      sourceChars: text.length,
      sourceTruncated,
      isHashlineRead,
    });
    this.totalBytes += bytes;
    while (this.artifacts.size > MAX_ARTIFACTS || (this.artifacts.size > 1 && this.totalBytes > MAX_TOTAL_BYTES)) {
      const oldestKey = this.artifacts.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.artifacts.get(oldestKey);
      if (oldest) this.totalBytes -= oldest.bytes;
      this.artifacts.delete(oldestKey);
    }
    return capped;
  }

  getRange(callId: string, startLine?: number, endLine?: number): ResultRange | null {
    this.checkConversation();
    let key = normalizeCallId(String(callId));
    if (/\.(?:md|txt)$/.test(callId)) {
      for (const [id, entry] of this.artifacts) {
        if (entry.fileName === callId) {
          key = id;
          break;
        }
      }
    }
    const artifact = this.artifacts.get(key);
    if (!artifact) return null;
    const totalLines = artifact.lines.length;
    const start = Math.max(1, Math.min(Math.floor(startLine ?? 1) || 1, totalLines));
    const requestedEnd = Math.floor(endLine ?? start + MAX_RANGE_LINES - 1) || start + MAX_RANGE_LINES - 1;
    const end = Math.max(start, Math.min(requestedEnd, start + MAX_RANGE_LINES - 1, totalLines));
    const atStoredEnd = end >= totalLines;
    let text = artifact.lines.slice(start - 1, end).join('\n');
    if (artifact.isHashlineRead && (start > 1 || end < totalLines)) {
      text = stripHashlineSnapshot(text);
    }
    if (atStoredEnd && artifact.sourceTruncated) {
      text += `\n[Truncated at store cap: stored ${artifact.bytes / 2} of ${artifact.sourceChars} source chars]`;
    }
    return {
      callId: key,
      fileName: artifact.fileName,
      totalLines,
      startLine: start,
      endLine: end,
      text,
      hasMoreAfter: end < totalLines,
      ...(artifact.sourceTruncated ? { truncatedAtStoreCap: true, sourceChars: artifact.sourceChars } : {}),
    };
  }

  has(callId: string): boolean {
    this.checkConversation();
    return this.artifacts.has(normalizeCallId(String(callId)));
  }

  hasExact(callId: string, expectedText: string): boolean {
    this.checkConversation();
    const artifact = this.artifacts.get(normalizeCallId(String(callId)));
    if (!artifact || artifact.sourceTruncated || artifact.isHashlineRead) return false;
    return artifact.lines.join('\n') === expectedText;
  }

  delete(callId: string): void {
    this.checkConversation();
    const key = normalizeCallId(String(callId));
    const existing = this.artifacts.get(key);
    if (!existing) return;
    this.totalBytes = Math.max(0, this.totalBytes - existing.bytes);
    this.artifacts.delete(key);
  }
  get size(): number {
    this.checkConversation();
    return this.artifacts.size;
  }

  clear(): void {
    this.artifacts.clear();
    this.totalBytes = 0;
  }
}

export const resultArtifacts = new ResultArtifactStore();

export function normalizeArtifactCallId(callId: string): string {
  return normalizeCallId(String(callId));
}

export const MAX_ARTIFACT_TOTAL_BYTES = MAX_TOTAL_BYTES;

export interface SemanticEditCompressionOptions {
  callId: string;
  fileName: string;
  boundary: HashlineEditSummaryBoundary;
  sessionToken?: string;
  lookupAvailable?: boolean;
  controlPayload: string;
  maxDeliveredChars?: number;
}

export interface SemanticEditCompressionResult {
  compressed: boolean;
  payload: string;
  originalBody: string;
  originalBytes: number;
  deliveredBytes: number;
}

const UTF8_ENCODER = new TextEncoder();
const utf8ByteLength = (text: string): number => UTF8_ENCODER.encode(text).byteLength;

export function compressHashlineEditInline(
  raw: string,
  options: SemanticEditCompressionOptions,
): SemanticEditCompressionResult {
  const env = unwrapResultEnvelope(raw);
  const originalBody = env.body;
  const controlBytes = utf8ByteLength(options.controlPayload);
  const fallback = (): SemanticEditCompressionResult => ({
    compressed: false,
    payload: options.controlPayload,
    originalBody,
    originalBytes: controlBytes,
    deliveredBytes: controlBytes,
  });

  if (options.lookupAvailable === false) return fallback();
  const callId = options.callId.trim();
  if (!callId) return fallback();
  if (!originalBody || isHashlineReadContent(originalBody)) return fallback();
  if (cappedArtifactText(originalBody) !== originalBody) return fallback();

  const { headerEnd, diffStartLine, diffLineCount } = options.boundary;
  if (
    !Number.isSafeInteger(headerEnd) ||
    headerEnd <= 0 ||
    headerEnd >= originalBody.length - 1 ||
    originalBody.charCodeAt(headerEnd) !== 10
  ) {
    return fallback();
  }

  const index = indexLines(originalBody, headerEnd);
  const { totalLines, headerLines } = index;
  if (headerLines + 1 !== diffStartLine || totalLines - headerLines !== diffLineCount) return fallback();

  const header = originalBody.slice(0, headerEnd);
  const endLine = Math.min(totalLines, diffStartLine + MAX_RANGE_LINES - 1);
  const omissionNotice = `[Diff omitted (${diffLineCount} line${diffLineCount === 1 ? '' : 's'}, lines ${diffStartLine}-${totalLines}); full edit result stored.]`;
  const hint = fetchHintMarkdown(
    callId,
    options.fileName,
    originalBody,
    true,
    originalBody.length,
    { startLine: diffStartLine, endLine },
    options.sessionToken,
    index,
  ).trimEnd();
  const inner = `${header}\n${omissionNotice}${hint}`;
  const candidate = env.wrapped && env.openTag ? `${env.openTag}\n${inner}\n</function_result>` : inner;

  if (options.maxDeliveredChars !== undefined && candidate.length > options.maxDeliveredChars) {
    return fallback();
  }
  const candidateBytes = utf8ByteLength(candidate);
  if (candidateBytes >= controlBytes) return fallback();

  return {
    compressed: true,
    payload: candidate,
    originalBody,
    originalBytes: controlBytes,
    deliveredBytes: candidateBytes,
  };
}

export interface RepeatedShellSummaryBoundary {
  headerEnd: number;
  exitCode: 0;
}

export interface RepeatedShellCompressionOptions {
  callId: string;
  fileName: string;
  boundary: RepeatedShellSummaryBoundary;
  sessionToken?: string;
  lookupAvailable?: boolean;
  controlPayload: string;
  maxDeliveredChars?: number;
}

const CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

/**
 * Collapses consecutive identical complete stdout lines in a verified
 * successful built-in dreamwalk.sh inline result while preserving the exit
 * header, one exact copy per run, every distinct line, order, and an exact
 * get_tool_result_range recovery hint.
 */
export function compressRepeatedShellInline(
  raw: string,
  options: RepeatedShellCompressionOptions,
): SemanticEditCompressionResult {
  const env = unwrapResultEnvelope(raw);
  const originalBody = env.body;
  const controlBytes = utf8ByteLength(options.controlPayload);
  const fallback = (): SemanticEditCompressionResult => ({
    compressed: false,
    payload: options.controlPayload,
    originalBody,
    originalBytes: controlBytes,
    deliveredBytes: controlBytes,
  });

  if (options.lookupAvailable === false) return fallback();
  const callId = options.callId.trim();
  if (!callId || !originalBody || isHashlineReadContent(originalBody)) return fallback();
  if (cappedArtifactText(originalBody) !== originalBody) return fallback();
  if (options.boundary.exitCode !== 0) return fallback();

  const { headerEnd } = options.boundary;
  if (
    !Number.isSafeInteger(headerEnd) ||
    headerEnd <= 0 ||
    headerEnd >= originalBody.length - 1 ||
    originalBody.charCodeAt(headerEnd) !== 10
  ) {
    return fallback();
  }

  const header = originalBody.slice(0, headerEnd);
  if (!/^\[exit 0\s+·\s+\d+ms\]$/.test(header)) return fallback();
  const stdoutBody = originalBody.slice(headerEnd + 1);
  if (CONTROL_CHAR_RE.test(stdoutBody)) return fallback();

  // Split preserving exact line terminators (\r\n or \n) so comparisons stay exact.
  const lines: string[] = [];
  for (let start = 0; start < stdoutBody.length;) {
    const nl = stdoutBody.indexOf('\n', start);
    if (nl < 0) {
      lines.push(stdoutBody.slice(start));
      break;
    }
    lines.push(stdoutBody.slice(start, nl + 1));
    start = nl + 1;
  }

  if (lines.length < 4) return fallback();

  const out: string[] = [];
  let totalOmitted = 0;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    let j = i + 1;
    while (j < lines.length && lines[j] === line) j++;
    const runLen = j - i;
    out.push(line);
    if (runLen >= 3) {
      const omitted = runLen - 1;
      const startLine = i + 3; // 1-based line in originalBody (+1 header, +1 kept copy)
      const endLine = j + 1;
      const sep = line.endsWith('\r\n') ? '\r\n' : '\n';
      out.push(
        `[... ${omitted} identical line${omitted === 1 ? '' : 's'} omitted by Dreamwalk (lines ${startLine}-${endLine}); full output stored.]${sep}`,
      );
      totalOmitted += omitted;
    } else if (runLen === 2) {
      out.push(line);
    }
    i = j;
  }

  if (totalOmitted === 0) return fallback();

  const index = indexLines(originalBody, headerEnd);
  const hint = fetchHintMarkdown(
    callId,
    options.fileName,
    originalBody,
    true,
    originalBody.length,
    { startLine: 2, endLine: Math.min(index.totalLines, 1 + MAX_RANGE_LINES) },
    options.sessionToken,
    index,
  ).trimEnd();
  const body = out.join('');
  const inner = `${header}\n${body.endsWith('\n') ? body.slice(0, -1) : body}${hint}`;
  const candidate = env.wrapped && env.openTag ? `${env.openTag}\n${inner}\n</function_result>` : inner;

  if (options.maxDeliveredChars !== undefined && candidate.length > options.maxDeliveredChars) {
    return fallback();
  }
  const candidateBytes = utf8ByteLength(candidate);
  if (candidateBytes >= controlBytes) return fallback();

  return {
    compressed: true,
    payload: candidate,
    originalBody,
    originalBytes: controlBytes,
    deliveredBytes: candidateBytes,
  };
}
