import { textResult } from './tool-utils.mjs';

const [MAX_DIFF_LINES, MAX_FUZZY_FILE_BYTES, MAX_FUZZY_LINES, MAX_STALE_PREVIEW_LINES, MAX_AMBIGUOUS_LIST] = [
  80, 1_048_576, 20_000, 15, 10,
];
export const TIER_RANK = { exact: 0, 'line-ending/whitespace': 1, 'indentation-preserving': 2, fuzzy: 3 };

export function splitLinesPreserveCount(text) {
  if (text.length === 0) return [];
  const lines = text.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function findAllOccurrences(haystack, needle) {
  const pos = [];
  if (needle)
    for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + needle.length)) pos.push(i);
  return pos;
}

export function isDominantCrlf(text) {
  const crlfCount = (text.match(/\r\n/g) ?? []).length;
  return crlfCount > 0 && crlfCount >= (text.match(/(?<!\r)\n/g) ?? []).length;
}

export function buildLineStartOffsets(text) {
  const offsets = [0];
  for (let idx = text.indexOf('\n', 0); idx !== -1; idx = text.indexOf('\n', idx + 1)) offsets.push(idx + 1);
  return offsets;
}

export function lineIndexAtOffset(offsets, lineCount, pos) {
  if (lineCount <= 0) return 0;
  let lo = 0;
  let hi = Math.min(lineCount - 1, offsets.length - 1);
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (offsets[mid] <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function buildLineIndex(text) {
  const lines = [];
  for (let offset = 0, lineNum = 1; offset < text.length; lineNum++) {
    const nl = text.indexOf('\n', offset);
    const hasNl = nl !== -1;
    const hasCr = hasNl && nl > offset && text[nl - 1] === '\r';
    const contentEnd = hasNl ? (hasCr ? nl - 1 : nl) : text.length;
    const content = text.slice(offset, contentEnd);
    lines.push({
      lineNum,
      startOffset: offset,
      contentEndOffset: contentEnd,
      fullEndOffset: hasNl ? nl + 1 : text.length,
      text: content,
      trimmed: content.trim(),
      rtrimmed: content.replace(/[ \t]+$/, ''),
      eol: hasNl ? (hasCr ? '\r\n' : '\n') : '',
    });
    if (!hasNl) break;
    offset = nl + 1;
  }
  return lines;
}

function splitSearchLines(text) {
  const hadTrailingNewline = text.endsWith('\n');
  const lines = text.split(/\r?\n/);
  if (hadTrailingNewline) lines.pop();
  return { lines, hadTrailingNewline };
}

function localEolForRange(lineEntries, startIdx, endIdx, dominantCrlf) {
  for (let i = startIdx; i < endIdx; i++) {
    if (lineEntries[i]?.eol) return lineEntries[i].eol;
  }
  return dominantCrlf ? '\r\n' : '\n';
}

function leadingWhitespace(line) {
  let i = 0;
  while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i++;
  return line.slice(0, i);
}

const gcd = (a, b) => {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) [x, y] = [y, x % y];
  return x;
};

function detectFileIndentUnit(matchedLines, allLines) {
  const analyze = sample => {
    let [tabs, spaces] = [0, 0];
    const widths = new Set();
    for (const line of sample) {
      const ws = line.trim() ? leadingWhitespace(line) : '';
      if (ws) ws.includes('\t') ? tabs++ : (spaces++, widths.add(ws.length));
    }
    if (tabs > spaces) return '\t';
    if (!widths.size) return null;
    const sorted = [...widths].sort((a, b) => a - b);
    const step =
      sorted.slice(1).reduce((s, w, i) => (w > sorted[i] ? (s ? gcd(s, w - sorted[i]) : w - sorted[i]) : s), 0) ||
      sorted.reduce(gcd, 0);
    return step >= 2 && step <= 8 ? ' '.repeat(step) : null;
  };
  return analyze(matchedLines) ?? analyze(allLines) ?? '    ';
}

function detectOldIndentStep(oldLines, oldBase) {
  let spaceStep = 0;
  let usesTab = false;
  let minRem = Infinity;
  for (const line of oldLines) {
    const ws = line.trim() ? leadingWhitespace(line) : '';
    const rem = ws.startsWith(oldBase) ? ws.slice(oldBase.length) : '';
    if (!rem) continue;
    if (rem.includes('\t')) usesTab = true;
    else {
      minRem = Math.min(minRem, rem.length);
      spaceStep = spaceStep ? gcd(spaceStep, rem.length) : rem.length;
    }
  }
  if (!usesTab && spaceStep >= 1) return { type: 'space', width: spaceStep };
  if (usesTab && !spaceStep) return { type: 'tab', width: 1 };
  if (minRem < Infinity) return { type: 'space', width: minRem };
  return { type: oldBase.includes('\t') ? 'tab' : 'space', width: oldBase.includes('\t') ? 1 : 2 };
}

const minBaseWhitespace = lines =>
  lines.reduce((b, l) => {
    if (!l.trim()) return b;
    const ws = leadingWhitespace(l);
    return b === null || ws.length < b.length ? ws : b;
  }, null) ?? '';

function reindentLines(newLines, oldLines, matchedLines, allFileTextLines) {
  const actualBase = minBaseWhitespace(matchedLines);
  const oldBase = minBaseWhitespace(oldLines);
  const fileIndentUnit = detectFileIndentUnit(matchedLines, allFileTextLines);
  const oldStep = detectOldIndentStep(oldLines, oldBase);
  const oldBaseVisual = oldBase.replace(/\t/g, '    ').length;
  const unitVisual = Math.max(1, fileIndentUnit === '\t' ? 4 : fileIndentUnit.length);

  return newLines.map(line => {
    if (!line.trim()) return '';
    const ws = leadingWhitespace(line);
    const rem = ws.startsWith(oldBase) ? ws.slice(oldBase.length) : null;
    const steps =
      rem !== null
        ? rem
          ? Math.round(
              (oldStep.type === 'tab' ? rem.replace(/ {2,4}/g, '\t') : rem.replace(/\t/g, ' '.repeat(oldStep.width)))
                .length / oldStep.width,
            )
          : 0
        : Math.max(0, Math.round((ws.replace(/\t/g, '    ').length - oldBaseVisual) / unitVisual));
    return actualBase + fileIndentUnit.repeat(steps) + line.slice(ws.length);
  });
}

const HIST_BUCKETS = 128;
const HIST_MASK = HIST_BUCKETS - 1;
let levPrev = new Int32Array(256);
let levCurr = new Int32Array(256);
let lbScratch = new Int32Array(64);

function buildLineHistograms(getStr, count) {
  const hist = new Int32Array(count * HIST_BUCKETS);
  for (let i = 0; i < count; i++) {
    for (let s = getStr(i), off = i * HIST_BUCKETS, p = 0; p < s.length; p++)
      hist[off + (s.charCodeAt(p) & HIST_MASK)]++;
  }
  return hist;
}

function histLowerBound(oldHist, oldOff, lineHist, lineOff) {
  let exA = 0;
  let exB = 0;
  for (let c = 0; c < HIST_BUCKETS; c++) {
    const d = oldHist[oldOff + c] - lineHist[lineOff + c];
    if (d > 0) exA += d;
    else if (d < 0) exB -= d;
  }
  return exA > exB ? exA : exB;
}

function levenshteinBounded(a, b, maxDist) {
  if (a === b) return 0;
  const sentinel = maxDist + 1;
  if (maxDist <= 0) return sentinel;

  let [start, aEnd, bEnd] = [0, a.length, b.length];
  while (start < aEnd && start < bEnd && a.charCodeAt(start) === b.charCodeAt(start)) start++;
  while (aEnd > start && bEnd > start && a.charCodeAt(aEnd - 1) === b.charCodeAt(bEnd - 1))
    [aEnd, bEnd] = [aEnd - 1, bEnd - 1];

  let [s1, s2, m, n] = [a, b, aEnd - start, bEnd - start];
  if (m > n) [s1, s2, m, n] = [b, a, n, m];
  if (n - m > maxDist) return sentinel;
  if (m === 0) return n;

  if (m + 1 > levPrev.length)
    [levPrev, levCurr] = [
      new Int32Array(Math.max(m + 1, levPrev.length * 2)),
      new Int32Array(Math.max(m + 1, levPrev.length * 2)),
    ];
  let [prev, curr] = [levPrev, levCurr];
  const initLimit = Math.min(m, maxDist);
  for (let i = 0; i <= initLimit; i++) prev[i] = i;
  if (initLimit < m) prev[initLimit + 1] = sentinel;

  for (let j = 1; j <= n; j++) {
    const [iMin, iMax, ch2] = [Math.max(1, j - maxDist), Math.min(m, j + maxDist), s2.charCodeAt(start + j - 1)];
    curr[iMin - 1] = iMin === 1 ? j : sentinel;
    if (j + maxDist <= m) prev[j + maxDist] = sentinel;
    let rowMin = curr[iMin - 1];
    for (let i = iMin; i <= iMax; i++) {
      const val = Math.min(prev[i] + 1, curr[i - 1] + 1, prev[i - 1] + (s1.charCodeAt(start + i - 1) === ch2 ? 0 : 1));
      if ((curr[i] = val) < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return sentinel;
    [prev, curr] = [curr, prev];
  }
  return prev[m] > maxDist ? sentinel : prev[m];
}

function windowSimilarity(trimmedOld, lineEntries, startIdx, minThreshold = 0, oldHist = null, lineHist = null) {
  const len = trimmedOld.length;
  let [totalWeight, remLenDiff] = [0, 0];
  for (let k = 0; k < len; k++) {
    const al = trimmedOld[k].length;
    const bl = lineEntries[startIdx + k].trimmed.length;
    totalWeight += Math.max(al, bl) || 1;
    remLenDiff += Math.abs(al - bl);
  }
  if (totalWeight === 0) return 1;

  const maxTotalDist = Math.floor(totalWeight * (1 - minThreshold) + 1e-9);
  if (remLenDiff > maxTotalDist) return 0;

  let remLb = remLenDiff;
  if (oldHist && lineHist) {
    if (len > lbScratch.length) lbScratch = new Int32Array(Math.max(len, lbScratch.length * 2));
    remLb = 0;
    for (let k = 0; k < len; k++) {
      const lb = histLowerBound(oldHist, k * HIST_BUCKETS, lineHist, (startIdx + k) * HIST_BUCKETS);
      lbScratch[k] = lb;
      if ((remLb += lb) > maxTotalDist) return 0;
    }
  }

  let usedDist = 0;
  for (let k = 0; k < len; k++) {
    const a = trimmedOld[k];
    const b = lineEntries[startIdx + k].trimmed;
    const lenDiff = Math.abs(a.length - b.length);
    remLb -= oldHist && lineHist ? lbScratch[k] : lenDiff;
    if (a === b) continue;
    const lineMaxDist = maxTotalDist - usedDist - remLb;
    const dist = !a.length || !b.length ? lenDiff : levenshteinBounded(a, b, lineMaxDist);
    if (dist > lineMaxDist) return 0;
    usedDist += dist;
  }
  return (totalWeight - usedDist) / totalWeight;
}

function scanFuzzyWindows(trimmedOld, lineEntries, minThreshold, keepAll) {
  const oldHist = buildLineHistograms(k => trimmedOld[k], trimmedOld.length);
  const lineHist = buildLineHistograms(k => lineEntries[k].trimmed, lineEntries.length);
  const hits = [];
  let best = { startIdx: -1, score: 0 };
  for (let i = 0; i <= lineEntries.length - trimmedOld.length; i++) {
    const score = windowSimilarity(
      trimmedOld,
      lineEntries,
      i,
      keepAll ? minThreshold : Math.max(minThreshold, best.score),
      oldHist,
      lineHist,
    );
    if (keepAll && score >= minThreshold) hits.push({ startIdx: i, score });
    else if (score > best.score) best = { startIdx: i, score };
  }
  return keepAll ? hits : best;
}

function findClosestWindow(haystack, oldText) {
  if (haystack.length > MAX_FUZZY_FILE_BYTES) return null;
  const lineEntries = buildLineIndex(haystack);
  const { lines: oldLines } = splitSearchLines(oldText);
  const trimmedOld = oldLines.map(l => l.trim());
  if (
    !lineEntries.length ||
    lineEntries.length > MAX_FUZZY_LINES ||
    !oldLines.length ||
    oldLines.length > lineEntries.length ||
    trimmedOld.every(l => !l)
  )
    return null;
  const best = scanFuzzyWindows(trimmedOld, lineEntries, 0.45, false);
  if (best.startIdx === -1 || best.score < 0.45) return null;
  const [startLine, endLine] = [best.startIdx + 1, best.startIdx + trimmedOld.length];
  const pStart = Math.max(1, startLine - 2);
  const previewLines = [];
  for (let ln = pStart; ln <= Math.min(lineEntries.length, endLine + 2, pStart + 9); ln++)
    previewLines.push(`${ln}: ${lineEntries[ln - 1].text}`);
  return { startLine, endLine, score: best.score, previewLines };
}

function endsWithTrailingWsBeforeEol(haystack, pos) {
  let i = pos;
  while (i < haystack.length && (haystack[i] === ' ' || haystack[i] === '\t')) i++;
  return i > pos && (i === haystack.length || haystack[i] === '\n' || haystack[i] === '\r');
}

function tryEolMatch(haystack, oldText, newText, toCrlf) {
  if (toCrlf ? !oldText.includes('\n') || oldText.includes('\r\n') : !oldText.includes('\r\n')) return null;
  const altOld = toCrlf ? oldText.replace(/\n/g, '\r\n') : oldText.replace(/\r\n/g, '\n');
  const positions = findAllOccurrences(haystack, altOld);
  if (!positions.length) return null;
  if (!altOld.endsWith('\n') && !positions.every(p => !endsWithTrailingWsBeforeEol(haystack, p + altOld.length))) {
    return null;
  }
  const altNew = toCrlf
    ? newText.includes('\r\n')
      ? newText
      : newText.replace(/\n/g, '\r\n')
    : newText.replace(/\r\n/g, '\n');
  return {
    matches: positions.map(start => ({ start, end: start + altOld.length, replacement: altNew })),
    tier: 'line-ending/whitespace',
  };
}

function findWindowHits(lineEntries, field, targets) {
  const hits = [];
  for (let i = 0; i <= lineEntries.length - targets.length; i++) {
    if (targets.every((t, k) => lineEntries[i + k][field] === t)) {
      hits.push(i);
      i += targets.length - 1;
    }
  }
  return hits;
}

function materializeMatch(ctx, startIdx, doReindent, allTextLines) {
  const { oldLines, oldHadTrailing, lineEntries, newText, dominantCrlf } = ctx;
  const endIdx = startIdx + oldLines.length;
  const [first, last] = [lineEntries[startIdx], lineEntries[endIdx - 1]];
  const localEol = localEolForRange(lineEntries, startIdx, endIdx, dominantCrlf);
  let replacement = '';
  if (newText !== '') {
    const { lines: rawNew, hadTrailingNewline: newHadTrailing } = splitSearchLines(newText);
    const outLines = doReindent
      ? reindentLines(
          rawNew,
          oldLines,
          lineEntries.slice(startIdx, endIdx).map(l => l.text),
          allTextLines,
        )
      : rawNew;
    replacement = outLines.join(localEol) + (newHadTrailing && (oldHadTrailing || last?.eol) ? localEol : '');
  }
  return {
    start: first.startOffset,
    end: oldHadTrailing ? last.fullEndOffset : last.contentEndOffset,
    replacement,
    startLine: first.lineNum,
    endLine: last.lineNum,
  };
}

export function alignHunkToFile(haystack, oldText, newText, dominantCrlf, { allowFuzzy = true } = {}) {
  const exactPositions = findAllOccurrences(haystack, oldText);
  if (exactPositions.length)
    return {
      matches: exactPositions.map(start => ({ start, end: start + oldText.length, replacement: newText })),
      tier: 'exact',
    };
  const eolMatch = tryEolMatch(haystack, oldText, newText, dominantCrlf);
  if (eolMatch) return eolMatch;

  const lineEntries = buildLineIndex(haystack);
  const { lines: oldLines, hadTrailingNewline: oldHadTrailing } = splitSearchLines(oldText);
  if (!oldLines.length || oldLines.length > lineEntries.length) return { matches: [], tier: 'exact' };
  const ctx = { oldLines, oldHadTrailing, lineEntries, newText, dominantCrlf };
  const makeMatch = (idx, doReindent, allTextLines = null) => materializeMatch(ctx, idx, doReindent, allTextLines);

  const wsHits = findWindowHits(
    lineEntries,
    'rtrimmed',
    oldLines.map(l => l.replace(/[ \t]+$/, '')),
  );
  if (wsHits.length) return { matches: wsHits.map(i => makeMatch(i, false)), tier: 'line-ending/whitespace' };
  if (!allowFuzzy) return { matches: [], tier: 'exact' };

  const oldTrimmed = oldLines.map(l => l.trim());
  if (oldTrimmed.some(Boolean)) {
    const indentHits = findWindowHits(lineEntries, 'trimmed', oldTrimmed);
    if (indentHits.length) {
      const reindent = indentHits.length === 1;
      return {
        matches: indentHits.map(i => makeMatch(i, reindent, reindent ? lineEntries.map(l => l.text) : null)),
        tier: 'indentation-preserving',
      };
    }
  }
  if (
    haystack.length > MAX_FUZZY_FILE_BYTES ||
    lineEntries.length > MAX_FUZZY_LINES ||
    oldLines.length < 3 ||
    oldText.trim().length < 30
  )
    return { matches: [], tier: 'exact' };
  const candidates = scanFuzzyWindows(oldTrimmed, lineEntries, 0.8, true);
  candidates.sort((a, b) => b.score - a.score || a.startIdx - b.startIdx);
  const best = candidates[0];
  if (!best || best.score < 0.85) return { matches: [], tier: 'exact' };
  const nonOverlapping = [best];
  for (const cand of candidates.slice(1)) {
    if (
      nonOverlapping.every(
        n => cand.startIdx + oldLines.length <= n.startIdx || cand.startIdx >= n.startIdx + oldLines.length,
      )
    )
      nonOverlapping.push(cand);
  }
  if (nonOverlapping[1] && (nonOverlapping[1].score >= 0.8 || best.score - nonOverlapping[1].score < 0.08)) {
    return {
      matches: [],
      tier: 'fuzzy',
      ambiguousCandidates: nonOverlapping.map(c => ({
        startLine: lineEntries[c.startIdx].lineNum,
        endLine: lineEntries[c.startIdx + oldLines.length - 1].lineNum,
        score: c.score,
        preview: lineEntries[c.startIdx].trimmed,
      })),
    };
  }
  return {
    matches: [
      makeMatch(
        best.startIdx,
        true,
        lineEntries.map(l => l.text),
      ),
    ],
    tier: 'fuzzy',
    score: best.score,
  };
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

export function replaceSpansToDiffHunks(original, nextContent, sortedAsc) {
  const beforeLines = splitLinesPreserveCount(original);
  const afterLines = splitLinesPreserveCount(nextContent);
  const beforeOffsets = buildLineStartOffsets(original);
  const afterOffsets = buildLineStartOffsets(nextContent);
  let [charDelta, lineDelta] = [0, 0];
  return sortedAsc.map(h => {
    const spanStart = h.start + charDelta;
    const spanEnd = spanStart + h.replacement.length;
    const oldFirstIdx = lineIndexAtOffset(beforeOffsets, beforeLines.length, h.start);
    let oldLastIdx = h.end > h.start ? lineIndexAtOffset(beforeOffsets, beforeLines.length, h.end - 1) : oldFirstIdx;
    const startsAtLineStart = h.start === (beforeOffsets[oldFirstIdx] ?? 0);
    const endsAtFullLineEnd =
      h.end ===
      (h.end > h.start ? (beforeOffsets[oldLastIdx + 1] ?? original.length) : (beforeOffsets[oldFirstIdx] ?? 0));
    if (
      endsAtFullLineEnd &&
      h.end < original.length &&
      h.replacement &&
      !h.replacement.endsWith('\n') &&
      oldLastIdx + 1 < beforeLines.length
    )
      oldLastIdx += 1;
    const oldStartLine = oldFirstIdx + 1;
    const oldCount = h.end > h.start ? oldLastIdx - oldFirstIdx + 1 : 0;

    let newStartLine = oldStartLine + lineDelta;
    let newCount;
    if (afterLines.length === 0 || (h.replacement === '' && startsAtLineStart && endsAtFullLineEnd)) {
      newCount = 0;
    } else {
      const nf = lineIndexAtOffset(afterOffsets, afterLines.length, spanStart);
      const nl = spanEnd > spanStart ? lineIndexAtOffset(afterOffsets, afterLines.length, spanEnd - 1) : nf;
      newStartLine = nf + 1;
      newCount = nl - nf + 1;
    }
    charDelta += h.replacement.length - (h.end - h.start);
    lineDelta += newCount - oldCount;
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

export const formatTierNote = (tier, score) =>
  !tier || tier === 'exact'
    ? ''
    : `, matched via ${tier === 'fuzzy' ? `fuzzy ${Math.round((score ?? 0) * 100)}%` : tier}`;

const truncatePreview = (text, maxLen = 80) => {
  const oneLine = text.replace(/\r?\n.*$/s, '');
  return oneLine.length > maxLen ? `${oneLine.slice(0, maxLen)}...` : oneLine;
};

const editErr = (code, msg) => ({ ...textResult(`${code}: ${msg}`, true), structuredContent: { code } });

export function formatTargetNotFound(original, oldText, hunkIndex = null) {
  const closest = findClosestWindow(original, oldText);
  const body = closest
    ? `Closest match around lines ${closest.startLine}-${closest.endLine} (${Math.round(closest.score * 100)}% similar):\n${closest.previewLines.join('\n')}`
    : `File has ${splitLinesPreserveCount(original).length} lines.`;
  return editErr(
    'EDIT_TARGET_NOT_FOUND',
    `Target text (old) not found${hunkIndex === null ? '' : ` for hunk ${hunkIndex}`}.\n${body}\nHint: Read the target lines or use mode "hashline" to edit by line range.`,
  );
}

export function formatAmbiguousTarget(original, aligned, hunkIndex = null) {
  const totalLines = splitLinesPreserveCount(original).length;
  const lineOffsets = buildLineStartOffsets(original);
  const entries = aligned.ambiguousCandidates?.length
    ? aligned.ambiguousCandidates.map(
        c => `  ${c.startLine}-${c.endLine} (${Math.round(c.score * 100)}% similar): ${truncatePreview(c.preview)}`,
      )
    : aligned.matches.map(
        m =>
          `  ${m.startLine ?? lineIndexAtOffset(lineOffsets, totalLines, m.start) + 1}: ${truncatePreview(original.slice(m.start, m.end))}`,
      );
  const shown = entries.slice(0, MAX_AMBIGUOUS_LIST);
  if (entries.length > MAX_AMBIGUOUS_LIST) shown.push(`  ... and ${entries.length - MAX_AMBIGUOUS_LIST} more`);
  const hint = `Hint: Provide more surrounding context${hunkIndex === null ? ', set replace_all: true,' : ''} or use mode "hashline".`;
  return editErr(
    'EDIT_AMBIGUOUS_TARGET',
    `Target text (old)${hunkIndex === null ? '' : ` for hunk ${hunkIndex}`} matched ${entries.length} times:\n${shown.join('\n')}\n${hint}`,
  );
}
