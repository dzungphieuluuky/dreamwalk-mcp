/**
 * Result artifact store — full (uncapped) post-processed tool-result texts,
 * keyed by call_id, fetched in line ranges via the get_tool_result_range
 * meta-tool. Caps elide the delivered copy; the stored copy stays complete.
 * In-memory per page session (same lifetime as the duplicate-stub registry).
 */

const MAX_ARTIFACTS = 32;
const MAX_RANGE_LINES = 200;

export interface ResultRange {
  callId: string;
  fileName: string;
  totalLines: number;
  startLine: number;
  endLine: number;
  text: string;
  hasMoreAfter: boolean;
}

export interface LineIndexEntry {
  heading: string;
  startLine: number;
  endLine: number;
}

/** `## Heading` section spans (1-based, inclusive) over the full text. */
export function lineIndex(text: string): LineIndexEntry[] {
  const lines = text.split('\n');
  const entries: LineIndexEntry[] = [];
  lines.forEach((line, i) => {
    const heading = /^## (.+)$/.exec(line);
    if (heading) {
      const prev = entries[entries.length - 1];
      if (prev) prev.endLine = i; // previous section ends on the line before (1-based i)
      entries.push({ heading: heading[1], startLine: i + 1, endLine: lines.length });
    }
  });
  return entries;
}

/** Footer appended to a truncated delivered copy telling the model how to fetch the rest. */
export function fetchHintMarkdown(callId: string, fileName: string, fullText: string, truncated = true): string {
  const totalLines = fullText.split('\n').length;
  const sections = lineIndex(fullText)
    .slice(0, 8)
    .map((e) => `${e.heading} (lines ${e.startLine}-${e.endLine})`)
    .join('; ');
  const sectionPart = sections ? ` Sections: ${sections}.` : '';
  const lead = truncated ? 'Truncated copy — full text stored' : 'Complete text stored';
  return (
    `\n---\n\n_${lead} (${totalLines} lines, ${fullText.length} chars).${sectionPart} ` +
    `Fetch more with \`get_tool_result_range(call_id="${callId}", start_line=N, end_line=M)\` (max ${MAX_RANGE_LINES} lines per call). ` +
    `File: ${fileName}._\n`
  );
}

interface Artifact {
  fileName: string;
  lines: string[];
}

function normalizeCallId(key: string): string {
  return key.replace(/^mcp-/, '').replace(/\.md$/, '');
}

export class ResultArtifactStore {
  private artifacts = new Map<string, Artifact>();

  register(callId: string, fileName: string, text: string): void {
    const key = normalizeCallId(String(callId));
    this.artifacts.delete(key); // refresh eviction order on re-register
    this.artifacts.set(key, { fileName, lines: text.split('\n') });
    while (this.artifacts.size > MAX_ARTIFACTS) {
      const oldest = this.artifacts.keys().next().value;
      if (oldest === undefined) break;
      this.artifacts.delete(oldest);
    }
  }

  getRange(callId: string, startLine?: number, endLine?: number): ResultRange | null {
    const key = normalizeCallId(String(callId));
    const artifact = this.artifacts.get(key);
    if (!artifact) return null;
    const totalLines = artifact.lines.length;
    const start = Math.max(1, Math.min(Math.floor(startLine ?? 1) || 1, totalLines));
    const requestedEnd = Math.floor(endLine ?? start + MAX_RANGE_LINES - 1) || start + MAX_RANGE_LINES - 1;
    const end = Math.max(start, Math.min(requestedEnd, start + MAX_RANGE_LINES - 1, totalLines));
    return {
      callId: key,
      fileName: artifact.fileName,
      totalLines,
      startLine: start,
      endLine: end,
      text: artifact.lines.slice(start - 1, end).join('\n'),
      hasMoreAfter: end < totalLines,
    };
  }

  has(callId: string): boolean {
    return this.artifacts.has(normalizeCallId(String(callId)));
  }

  get size(): number {
    return this.artifacts.size;
  }

  clear(): void {
    this.artifacts.clear();
  }
}

export const resultArtifacts = new ResultArtifactStore();
