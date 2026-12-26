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
        throw new HashlineError('EDIT_INVALID_RANGE', 'Use original line numbers within the file.');
      }
      if (!intervals.some(([a, b]) => a <= first && b >= last)) {
        throw new HashlineError('EDIT_UNSEEN_RANGE', 'Read the entire affected range with hashline first.');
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
      throw new HashlineError('EDIT_OVERLAP', 'Combine conflicting ranges or insertions.');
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
