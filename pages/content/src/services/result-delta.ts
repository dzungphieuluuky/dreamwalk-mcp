import { isHashlineReadContent } from './result-markdown';

/**
 * Near-duplicate (delta) re-delivery: when a new result is ≥80% line-identical
 * to a recent delivery, attach a diff against that delivery instead of the
 * full body. The complete current text is registered in the artifact store,
 * so get_tool_result_range can recover it. Errors exempt, same as dedup.
 */

const SIMILARITY_GATE = 0.8;
const MAX_DIFF_RATIO = 0.5;
const MAX_RECENT = 16;
const MAX_TOTAL_CHARS = 1024 * 1024;
const MIN_BODY_CHARS = 1000;
const LCS_CELL_LIMIT = 250_000;

export interface DeltaDelivery {
  priorCallId: string;
  priorFileName: string;
  similarity: number;
  markdown: string;
}

interface RecentBody {
  callId: string;
  fileName: string;
  lines: string[];
  counts: Map<string, number>;
  chars: number;
}

function lineCounts(lines: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const line of lines) {
    if (line.trim() === '') continue;
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return counts;
}

/** Multiset Jaccard over non-blank lines: shared / combined. */
export function countsSimilarity(a: Map<string, number>, b: Map<string, number>): number {
  let intersection = 0;
  let union = 0;
  for (const [line, countA] of a) {
    const countB = b.get(line) ?? 0;
    intersection += Math.min(countA, countB);
    union += Math.max(countA, countB);
  }
  for (const [line, countB] of b) {
    if (!a.has(line)) union += countB;
  }
  return union === 0 ? 1 : intersection / union;
}

type DiffOp = { kind: '-' | '+' | ' '; line: string };

function diffMiddle(oldLines: string[], newLines: string[]): DiffOp[] {
  const cells = (oldLines.length + 1) * (newLines.length + 1);
  if (cells > LCS_CELL_LIMIT) {
    return [
      ...oldLines.map((line): DiffOp => ({ kind: '-', line })),
      ...newLines.map((line): DiffOp => ({ kind: '+', line })),
    ];
  }
  const width = newLines.length + 1;
  const dp = new Uint32Array(cells);
  for (let i = oldLines.length - 1; i >= 0; i--) {
    for (let j = newLines.length - 1; j >= 0; j--) {
      dp[i * width + j] =
        oldLines[i] === newLines[j]
          ? dp[(i + 1) * width + j + 1] + 1
          : Math.max(dp[(i + 1) * width + j], dp[i * width + j + 1]);
    }
  }
  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < oldLines.length && j < newLines.length) {
    if (oldLines[i] === newLines[j]) {
      ops.push({ kind: ' ', line: oldLines[i] });
      i++;
      j++;
    } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
      ops.push({ kind: '-', line: oldLines[i] });
      i++;
    } else {
      ops.push({ kind: '+', line: newLines[j] });
      j++;
    }
  }
  while (i < oldLines.length) ops.push({ kind: '-', line: oldLines[i++] });
  while (j < newLines.length) ops.push({ kind: '+', line: newLines[j++] });
  return ops;
}

function fenceFor(text: string): string {
  let maxRun = 0;
  for (const match of text.matchAll(/`+/g)) maxRun = Math.max(maxRun, match[0].length);
  return '`'.repeat(Math.max(3, maxRun + 1));
}

/** Diff markdown: common prefix/suffix ranges noted, changed middle shown. */
export function renderDeltaMarkdown(
  priorFileName: string,
  priorCallId: string,
  similarity: number,
  oldLines: string[],
  newLines: string[],
): string {
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }
  const oldMid = oldLines.slice(prefix, oldLines.length - suffix);
  const newMid = newLines.slice(prefix, newLines.length - suffix);
  const ops = diffMiddle(oldMid, newMid);
  const rendered: string[] = [];
  for (let i = 0; i < ops.length;) {
    if (ops[i].kind !== ' ') {
      rendered.push(`${ops[i].kind} ${ops[i].line}`);
      i++;
      continue;
    }
    let j = i;
    while (j < ops.length && ops[j].kind === ' ') j++;
    const run = ops.slice(i, j);
    if (run.length > 4) {
      rendered.push(...run.slice(0, 2).map(op => `  ${op.line}`));
      rendered.push(`… ${run.length - 4} unchanged lines …`);
      rendered.push(...run.slice(-2).map(op => `  ${op.line}`));
    } else {
      rendered.push(...run.map(op => `  ${op.line}`));
    }
    i = j;
  }
  const diffText = rendered.join('\n');
  const fence = fenceFor(diffText);
  const pct = Math.round(similarity * 100);
  const headNote = prefix > 0 ? ` Lines 1-${prefix} unchanged.` : '';
  const tailNote = suffix > 0 ? ` Lines ${newLines.length - suffix + 1}-${newLines.length} unchanged.` : '';
  return (
    `# Tool result\n\nNear-duplicate of \`${priorFileName}\` (call_id ${priorCallId}) — ${pct}% of lines ` +
    `identical to that delivery.${headNote}${tailNote} Changes:\n\n` +
    `${fence}diff\n${diffText}\n${fence}\n`
  );
}

export class ResultDeltaTracker {
  private recent: RecentBody[] = [];
  private totalChars = 0;

  record(callId: string, fileName: string, body: string, isError = false): void {
    if (isError || body.length > MAX_TOTAL_CHARS || isHashlineReadContent(body)) return;
    const prevIdx = this.recent.findIndex(entry => entry.fileName === fileName);
    if (prevIdx !== -1) this.totalChars -= this.recent.splice(prevIdx, 1)[0].chars;
    const lines = body.split('\n');
    this.recent.push({ callId, fileName, lines, counts: lineCounts(lines), chars: body.length });
    this.totalChars += body.length;
    while (this.recent.length > MAX_RECENT || this.totalChars > MAX_TOTAL_CHARS) {
      this.totalChars -= this.recent.shift()!.chars;
    }
  }

  deltaFor(callId: string, fileName: string, body: string, isError = false): DeltaDelivery | null {
    if (isError || body.length < MIN_BODY_CHARS || isHashlineReadContent(body)) return null;
    const lines = body.split('\n');
    const counts = lineCounts(lines);
    for (let i = this.recent.length - 1; i >= 0; i--) {
      const prior = this.recent[i];
      if (prior.fileName === fileName) continue;
      const similarity = countsSimilarity(prior.counts, counts);
      if (similarity < SIMILARITY_GATE) continue;
      const markdown = renderDeltaMarkdown(prior.fileName, prior.callId, similarity, prior.lines, lines);
      if (markdown.length >= body.length * MAX_DIFF_RATIO) continue;
      return { priorCallId: prior.callId, priorFileName: prior.fileName, similarity, markdown };
    }
    return null;
  }
}
