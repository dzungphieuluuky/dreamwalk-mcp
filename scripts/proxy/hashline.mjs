import { createHash } from 'node:crypto';

export function snapshotDigest(path, text) {
  // Strict UTF-8 validation makes re-encoding lossless, including BOM and line endings.
  return createHash('sha256').update(path).update('\0').update(text).digest('hex').toUpperCase();
}

const MAX_INTERVALS = 128;
const MAX_DIFF_LINES = 80;
const MAX_STALE_PREVIEW_LINES = 15;

export function splitLinesPreserveCount(text) {
  if (text.length === 0) return [];
  const lines = text.includes('\r') ? text.split(/\r?\n/) : text.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

export function opsToDiffHunks(ops) {
  let delta = 0;
  return ops.map(op => {
    const [oldStartLine, oldCount, newStartLine, newCount] = [
      op.start + 1,
      op.end - op.start,
      op.start + 1 + delta,
      op.payload.length,
    ];
    delta += newCount - oldCount;
    return { oldStartLine, oldCount, newStartLine, newCount };
  });
}

export function buildContextDiff(original, nextContent, hunks, contextRadius = 5) {
  const beforeLines = splitLinesPreserveCount(original);
  const afterLines = splitLinesPreserveCount(nextContent);
  const added = hunks.reduce((n, h) => n + h.newCount, 0);
  const removed = hunks.reduce((n, h) => n + h.oldCount, 0);
  if (!afterLines.length) {
    const out = [
      `@@ deleted all ${beforeLines.length} lines @@`,
      ...beforeLines.slice(0, MAX_DIFF_LINES - 1).map(l => ` |-${l}`),
    ];
    return {
      diff: (beforeLines.length >= MAX_DIFF_LINES ? [...out, '... (diff truncated)'] : out).join('\n'),
      added,
      removed,
      totalLines: 0,
      shownIntervals: [],
    };
  }
  const windows = [];
  for (const h of hunks) {
    const winStart = Math.max(1, h.newStartLine - contextRadius);
    const winEnd = Math.min(
      afterLines.length,
      Math.max(winStart, h.newStartLine + Math.max(0, h.newCount - 1) + contextRadius),
    );
    const prev = windows[windows.length - 1];
    if (prev && winStart <= prev.winEnd + 1)
      [prev.winEnd, prev.hunks] = [Math.max(prev.winEnd, winEnd), [...prev.hunks, h]];
    else windows.push({ winStart, winEnd, hunks: [h] });
  }
  const out = [];
  const shownIntervals = [];
  let truncated = false;
  for (const win of windows) {
    const lines = [`@@ lines ${win.winStart}-${win.winEnd} @@`];
    let cursor = win.winStart;
    for (const h of win.hunks) {
      for (let ln = cursor; ln < h.newStartLine; ln++) lines.push(`${ln}| ${afterLines[ln - 1]}`);
      for (let k = 0; k < h.oldCount; k++) lines.push(` |-${beforeLines[h.oldStartLine - 1 + k]}`);
      for (let k = 0; k < h.newCount; k++) lines.push(`${h.newStartLine + k}|+${afterLines[h.newStartLine + k - 1]}`);
      cursor = h.newStartLine + h.newCount;
    }
    for (let ln = cursor; ln <= win.winEnd; ln++) lines.push(`${ln}| ${afterLines[ln - 1]}`);
    if (out.length + lines.length <= MAX_DIFF_LINES) {
      out.push(...lines);
      shownIntervals.push([win.winStart, win.winEnd]);
    } else {
      out.push(...lines.slice(0, Math.max(0, MAX_DIFF_LINES - out.length)));
      truncated = true;
      break;
    }
  }
  if (truncated) out.push('... (diff truncated)');
  return { diff: out.join('\n'), added, removed, totalLines: afterLines.length, shownIntervals };
}

export function buildStaleSnapshotPreview(original, patch) {
  const header = 'Current lines around target (preview only; reread with hashline: true for an active snapshot):';
  const lines = splitLinesPreserveCount(original);
  if (!lines.length) return `${header}\n(file is empty)`;

  const ranges = [];
  for (const row of typeof patch === 'string' ? patch.split(/\r?\n/) : []) {
    const m = /^(?:PUT|CUT) (\d+)\.=(\d+):?$|^PUT [<>](\d+|\$):$/.exec(row);
    if (!m) continue;
    const anchor = m[3] === '$' ? lines.length : Number(m[3]);
    const [from, to] = m[1] ? [Number(m[1]), Number(m[2])] : [anchor, anchor];
    const [a, b] = [Math.max(1, from - 3), Math.min(lines.length, to + 3)];
    if (a <= lines.length && b >= 1) ranges.push([a, b]);
  }
  if (!ranges.length) ranges.push([1, Math.min(lines.length, 10)]);
  ranges.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const merged = ranges.reduce(
    (acc, r) =>
      acc.length && r[0] <= acc.at(-1)[1] + 1 ? ((acc.at(-1)[1] = Math.max(acc.at(-1)[1], r[1])), acc) : [...acc, r],
    [],
  );
  const preview = merged.flatMap(([a, b]) =>
    Array.from({ length: b - a + 1 }, (_, i) => `${a + i}: ${lines[a + i - 1]}`),
  );
  if (preview.length > MAX_STALE_PREVIEW_LINES)
    preview.splice(MAX_STALE_PREVIEW_LINES, Infinity, '... (preview truncated)');
  return `${header}\n${preview.join('\n')}`;
}

export class SnapshotStore {
  #entries = new Map();

  constructor(limit = 128) {
    this.limit = limit;
  }

  get(tag) {
    return this.#entries.get(tag);
  }

  issue(path, digest, start, end) {
    const tag = digest.slice(0, 12);
    const entry = this.get(tag) ?? { path, digest, intervals: [] };
    if (entry.path !== path || entry.digest !== digest) {
      throw new Error('Ambiguous Hashline snapshot tag. Read without hashline.');
    }

    if (start <= end) {
      const { intervals } = entry;
      let i = 0;
      while (i < intervals.length && intervals[i][1] < start - 1) i++;
      let j = i;
      while (j < intervals.length && intervals[j][0] <= end + 1) {
        start = Math.min(start, intervals[j][0]);
        end = Math.max(end, intervals[j][1]);
        j++;
      }
      intervals.splice(i, j - i, [start, end]);
      // Expire a distant interval without granting access to unread gaps.
      if (intervals.length > MAX_INTERVALS) intervals.splice(i === 0 ? -1 : 0, 1);
    }

    this.#entries.delete(tag);
    this.#entries.set(tag, entry);
    if (this.#entries.size > this.limit) this.#entries.delete(this.#entries.keys().next().value);
    return tag;
  }
}

export const snapshots = new SnapshotStore();

export class HashlineError extends Error {
  constructor(code, message, details = {}) {
    super(`${code}: ${message} No changes were written.`);
    this.structuredContent = { code, ...details };
  }
}

export function formatIntervals(intervals) {
  if (!intervals?.length) return 'none';
  return intervals.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(', ');
}

function mergeIntervals(intervals, maxLine) {
  if (maxLine < 1 || !intervals?.length) return [];
  const valid = [];
  for (const [rawA, rawB] of intervals) {
    const a = Math.max(1, rawA);
    const b = Math.min(maxLine, rawB);
    if (a <= b) valid.push([a, b]);
  }
  if (!valid.length) return [];
  valid.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const merged = [valid[0]];
  for (let i = 1; i < valid.length; i++) {
    const prev = merged[merged.length - 1];
    const cur = valid[i];
    if (cur[0] <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], cur[1]);
    } else {
      merged.push([cur[0], cur[1]]);
    }
  }
  return merged;
}

export function computeChainedIntervals(prevIntervals, ops, afterLineCount, shownIntervals = []) {
  if (afterLineCount <= 0) return [];
  const sorted = [...ops].sort((a, b) => a.start - b.start || a.end - b.end);
  const firstShiftOp = sorted.find(op => op.payload.length !== op.end - op.start);
  if (!firstShiftOp) {
    return mergeIntervals([...(prevIntervals ?? []), ...(shownIntervals ?? [])], afterLineCount);
  }
  const unshiftedLimit = firstShiftOp.start;
  const kept = [];
  for (const [a, b] of prevIntervals ?? []) {
    if (a <= unshiftedLimit) {
      const clippedEnd = Math.min(b, unshiftedLimit);
      if (clippedEnd >= a) kept.push([a, clippedEnd]);
    }
  }
  return mergeIntervals([...kept, ...(shownIntervals ?? [])], afterLineCount);
}

const PUT_RANGE_RE = /^PUT (\d+)\.=(\d+):$/;
const CUT_RANGE_RE = /^CUT (\d+)\.=(\d+)$/;
const INSERT_RE = /^PUT ([<>])(\d+|\$):$/;

function parsePatchSyntax(patch) {
  const invalid = () => new HashlineError('EDIT_INVALID_PATCH', 'Use PUT with + lines or CUT N.=M.');
  if (typeof patch !== 'string' || !patch.isWellFormed() || /\0|\r(?!\n)/.test(patch)) throw invalid();
  const rows = patch.includes('\r') ? patch.split(/\r?\n/) : patch.split('\n');
  if (rows.at(-1) === '') rows.pop();
  if (!rows.length) throw invalid();

  const rawOps = [];
  for (let i = 0; i < rows.length;) {
    const header = rows[i++];
    const put = header.startsWith('PUT ');
    const range = (put ? PUT_RANGE_RE : CUT_RANGE_RE).exec(header);
    const insert = range ? null : INSERT_RE.exec(header);
    let isInsert = false;
    let isEndAnchor = false;
    let insertBefore = false;
    let first = 0;
    let last = 0;
    if (range) {
      first = Number(range[1]);
      last = Number(range[2]);
    } else if (insert && header !== 'PUT <$:') {
      isInsert = true;
      insertBefore = insert[1] === '<';
      if (insert[2] === '$') isEndAnchor = true;
      else first = last = Number(insert[2]);
    } else {
      throw invalid();
    }
    const payload = [];
    if (put) {
      while (rows[i]?.startsWith('+')) payload.push(rows[i++].slice(1));
      if (!payload.length) throw invalid();
    }
    rawOps.push({ header, isInsert, isEndAnchor, insertBefore, first, last, payload });
  }
  return rawOps;
}

function validateOps(rawOps, count, intervals) {
  const ops = [];
  for (let i = 0; i < rawOps.length; i++) {
    const r = rawOps[i];
    const first = r.isEndAnchor ? count : r.first;
    const last = r.isEndAnchor ? count : r.last;
    const start = r.isInsert ? (r.insertBefore ? first - 1 : first) : first - 1;
    const end = r.isInsert ? start : last;
    if (count || r.header !== 'PUT >$:') {
      if (first < 1 || last < first || last > count) {
        const rangeMsg =
          count === 0
            ? `Requested lines ${first}-${last}, but file is empty (0 lines). Use PUT >$: to insert into an empty file.`
            : `Requested lines ${first}-${last}, but file has ${count} lines. Use original line numbers within 1-${count}.`;
        throw new HashlineError('EDIT_INVALID_RANGE', rangeMsg);
      }
      if (!intervals.some(([a, b]) => a <= first && b >= last)) {
        throw new HashlineError(
          'EDIT_UNSEEN_RANGE',
          `Requested lines ${first}-${last}; seen ranges: ${formatIntervals(intervals)} (file has ${count} lines). Read the entire affected range with hashline first (reread lines if an earlier edit shifted line numbers).`,
        );
      }
    }
    ops.push({ start, end, payload: r.payload });
  }

  // Half-open ranges allow adjacent edits, but two inserts at one boundary have no defined order.
  ops.sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < ops.length; i++) {
    const prev = ops[i - 1];
    const next = ops[i];
    if (prev.end > next.start || (prev.start === next.start && next.start === next.end)) {
      throw new HashlineError(
        'EDIT_OVERLAP',
        `Conflicting operations near lines ${prev.start + 1}-${Math.max(prev.start + 1, prev.end)} and ${next.start + 1}-${Math.max(next.start + 1, next.end)}. Combine conflicting ranges or insertions.`,
      );
    }
  }
  return ops;
}

export function applyHashline(original, patch, intervals) {
  const bom = original.startsWith('\uFEFF') ? '\uFEFF' : '';
  const terminated = original.endsWith('\n');
  const firstNl = original.indexOf('\n');
  const eol = original.endsWith('\r')
    ? '\r\n'
    : firstNl > 0 && original.charCodeAt(firstNl - 1) === 13
      ? '\r\n'
      : '\n';
  // Give every original line a terminator while assembling the result.
  const source = original && !terminated ? original + eol : original;
  const rawOps = parsePatchSyntax(patch);

  // Collect only the line boundaries referenced by non-$ ops and scan source once with indexOf.
  const needed = [];
  for (let i = 0; i < rawOps.length; i++) {
    const r = rawOps[i];
    if (r.isEndAnchor) continue;
    const s = r.isInsert ? (r.insertBefore ? r.first - 1 : r.first) : r.first - 1;
    const e = r.isInsert ? s : r.last;
    if (s > 0) needed.push(s);
    if (e > 0) needed.push(e);
    if (s + 1 > 0) needed.push(s + 1);
  }
  needed.sort((a, b) => a - b);
  let uniqueLen = 0;
  for (let i = 0; i < needed.length; i++) {
    if (i === 0 || needed[i] !== needed[i - 1]) needed[uniqueLen++] = needed[i];
  }

  const lineOffsets = new Map();
  lineOffsets.set(0, bom.length);
  let count = 0;
  let nIdx = 0;
  let nextNeed = uniqueLen > 0 ? needed[0] : -1;
  let pos = 0;
  let prevLineStart = bom.length;
  let lastLineStart = bom.length;
  const srcLen = source.length;
  while (pos < srcLen) {
    const nl = source.indexOf('\n', pos);
    if (nl === -1) break;
    count++;
    const lineEnd = nl + 1;
    prevLineStart = lastLineStart;
    lastLineStart = lineEnd;
    if (count === nextNeed) {
      lineOffsets.set(count, lineEnd);
      nIdx++;
      nextNeed = nIdx < uniqueLen ? needed[nIdx] : -1;
    }
    pos = lineEnd;
  }
  if (count > 0) {
    lineOffsets.set(count, srcLen);
    lineOffsets.set(count - 1, prevLineStart);
  }

  const ops = validateOps(rawOps, count, intervals);
  const chunks = [];
  let cursor = srcLen;
  for (let i = ops.length - 1; i >= 0; i--) {
    const op = ops[i];
    const { start, end, payload } = op;
    const startOff = start === 0 ? bom.length : lineOffsets.get(start);
    const endOff = end === 0 ? bom.length : lineOffsets.get(end);
    op.oldText = source.slice(startOff, endOff).replace(/\r?\n$/, '');
    chunks.push(source.slice(endOff, cursor));
    if (payload.length) {
      const bLine = start + 1 < count ? start + 1 : count;
      const boundary = bLine === 0 ? bom.length : lineOffsets.get(bLine);
      const local = source[boundary - 2] === '\r' ? '\r\n' : '\n';
      chunks.push(payload.join(local) + local);
    }
    cursor = startOff;
  }
  chunks.push(source.slice(bom.length, cursor));
  let content = chunks.reverse().join('');
  if (!terminated) content = content.replace(/\r?\n$/, '');
  return { content: bom + content, ops };
}
