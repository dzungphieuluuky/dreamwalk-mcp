import { createHash } from 'node:crypto';

export function snapshotDigest(path, text) {
  // Strict UTF-8 validation makes re-encoding lossless, including BOM and line endings.
  return createHash('sha256').update(path).update('\0').update(text).digest('hex').toUpperCase();
}

const MAX_INTERVALS = 128;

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

function parsePatch(patch, count, intervals) {
  const invalid = () => new HashlineError('EDIT_INVALID_PATCH', 'Use PUT with + lines or CUT N.=M.');
  if (typeof patch !== 'string' || !patch.isWellFormed() || /\0|\r(?!\n)/.test(patch)) throw invalid();
  const rows = patch.split(/\r?\n/);
  if (rows.at(-1) === '') rows.pop();
  if (!rows.length) throw invalid();

  const ops = [];
  for (let i = 0; i < rows.length;) {
    const header = rows[i++];
    const put = header.startsWith('PUT ');
    const range = (put ? /^PUT (\d+)\.=(\d+):$/ : /^CUT (\d+)\.=(\d+)$/).exec(header);
    const insert = /^PUT ([<>])(\d+|\$):$/.exec(header);
    let first, last, start, end;
    if (range) {
      first = Number(range[1]);
      last = Number(range[2]);
      start = first - 1;
      end = last;
    } else if (insert && header !== 'PUT <$:') {
      first = last = insert[2] === '$' ? count : Number(insert[2]);
      start = end = insert[1] === '<' ? first - 1 : first;
    } else {
      throw invalid();
    }
    if (count || header !== 'PUT >$:') {
      if (first < 1 || last < first || last > count) {
        const rangeMsg = count === 0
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
    const payload = [];
    if (put) {
      while (rows[i]?.startsWith('+')) payload.push(rows[i++].slice(1));
      if (!payload.length) throw invalid();
    }
    ops.push({ start, end, payload });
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
  const eol = original.endsWith('\r') ? '\r\n' : (original.match(/\r?\n/)?.[0] ?? '\n');
  // Give every original line a terminator while assembling the result.
  const source = original && !terminated ? original + eol : original;
  let count = 0;
  for (let i = 0; i < source.length; i++) if (source[i] === '\n') count++;
  const ops = parsePatch(patch, count, intervals);
  const offsets = new Uint32Array(count + 1);
  offsets[0] = bom.length;
  for (let i = 1; i <= count; i++) offsets[i] = source.indexOf('\n', offsets[i - 1]) + 1;
  const chunks = [];
  let cursor = source.length;
  for (let i = ops.length - 1; i >= 0; i--) {
    const op = ops[i];
    const { start, end, payload } = op;
    op.oldText = source.slice(offsets[start], offsets[end]).replace(/\r?\n$/, '');
    chunks.push(source.slice(offsets[end], cursor));
    if (payload.length) {
      const boundary = offsets[Math.min(start + 1, count)];
      const local = source[boundary - 2] === '\r' ? '\r\n' : '\n';
      chunks.push(payload.join(local) + local);
    }
    cursor = offsets[start];
  }
  chunks.push(source.slice(bom.length, cursor));
  let content = chunks.reverse().join('');
  if (!terminated) content = content.replace(/\r?\n$/, '');
  return { content: bom + content, ops };
}
