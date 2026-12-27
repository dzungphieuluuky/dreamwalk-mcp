const MAX_DIFF_LINES = 80;
const MAX_FUZZY_FILE_BYTES = 1_048_576;
const MAX_FUZZY_LINES = 20_000;
const MAX_STALE_PREVIEW_LINES = 15;
const MAX_AMBIGUOUS_LIST = 10;
export const TIER_RANK = {
  exact: 0,
  'line-ending/whitespace': 1,
  'indentation-preserving': 2,
  fuzzy: 3,
};

function textResult(text, isError = false) {
  return isError ? { content: [{ type: 'text', text }], isError: true } : { content: [{ type: 'text', text }] };
}

export function splitLinesPreserveCount(text) {
  if (text.length === 0) return [];
  const lines = text.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

function findAllOccurrences(haystack, needle) {
  const positions = [];
  if (!needle) return positions;
  let idx = haystack.indexOf(needle, 0);
  while (idx !== -1) {
    positions.push(idx);
    idx = haystack.indexOf(needle, idx + needle.length);
  }
  return positions;
}

export function isDominantCrlf(text) {
  const crlfCount = (text.match(/\r\n/g) ?? []).length;
  if (crlfCount === 0) return false;
  const lfOnlyCount = (text.match(/(?<!\r)\n/g) ?? []).length;
  return crlfCount >= lfOnlyCount;
}

export function buildLineStartOffsets(text) {
  const offsets = [0];
  let idx = text.indexOf('\n', 0);
  while (idx !== -1) {
    offsets.push(idx + 1);
    idx = text.indexOf('\n', idx + 1);
  }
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
  let offset = 0;
  let lineNum = 1;
  while (offset < text.length) {
    const nl = text.indexOf('\n', offset);
    if (nl === -1) {
      const content = text.slice(offset);
      lines.push({
        lineNum,
        startOffset: offset,
        contentEndOffset: text.length,
        fullEndOffset: text.length,
        text: content,
        trimmed: content.trim(),
        rtrimmed: content.replace(/[ \t]+$/, ''),
        eol: '',
      });
      break;
    }
    const hasCr = nl > offset && text[nl - 1] === '\r';
    const contentEnd = hasCr ? nl - 1 : nl;
    const content = text.slice(offset, contentEnd);
    lines.push({
      lineNum,
      startOffset: offset,
      contentEndOffset: contentEnd,
      fullEndOffset: nl + 1,
      text: content,
      trimmed: content.trim(),
      rtrimmed: content.replace(/[ \t]+$/, ''),
      eol: hasCr ? '\r\n' : '\n',
    });
    offset = nl + 1;
    lineNum++;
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

function gcd(a, b) {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

function detectFileIndentUnit(matchedLines, allLines) {
  const analyze = sample => {
    let tabCount = 0;
    let spaceCount = 0;
    const widths = new Set();
    for (const line of sample) {
      if (!line.trim()) continue;
      const ws = leadingWhitespace(line);
      if (!ws) continue;
      if (ws.includes('\t')) tabCount++;
      else {
        spaceCount++;
        widths.add(ws.length);
      }
    }
    if (tabCount > spaceCount) return '\t';
    if (widths.size > 0) {
      const sorted = [...widths].sort((a, b) => a - b);
      let step = 0;
      for (let i = 1; i < sorted.length; i++) {
        const diff = sorted[i] - sorted[i - 1];
        if (diff > 0) step = step ? gcd(step, diff) : diff;
      }
      if (!step) {
        const g = sorted.reduce((acc, w) => gcd(acc, w), 0);
        if (g >= 2 && g <= 8) step = g;
      }
      if (step >= 2 && step <= 8) return ' '.repeat(step);
    }
    return null;
  };
  return analyze(matchedLines) ?? analyze(allLines) ?? '    ';
}

function detectOldIndentStep(oldLines, oldBase) {
  let spaceStep = 0;
  let usesTabStep = false;
  const remainders = [];
  for (const line of oldLines) {
    if (!line.trim()) continue;
    const ws = leadingWhitespace(line);
    if (!ws.startsWith(oldBase)) continue;
    const rem = ws.slice(oldBase.length);
    if (!rem) continue;
    if (rem.includes('\t')) usesTabStep = true;
    else {
      remainders.push(rem.length);
      spaceStep = spaceStep ? gcd(spaceStep, rem.length) : rem.length;
    }
  }
  if (!usesTabStep && spaceStep >= 1) return { type: 'space', width: spaceStep };
  if (usesTabStep && !spaceStep) return { type: 'tab', width: 1 };
  if (remainders.length > 0) return { type: 'space', width: Math.min(...remainders) };
  return { type: oldBase.includes('\t') ? 'tab' : 'space', width: oldBase.includes('\t') ? 1 : 2 };
}

function minBaseWhitespace(lines) {
  let base = null;
  for (const line of lines) {
    if (!line.trim()) continue;
    const ws = leadingWhitespace(line);
    if (base === null || ws.length < base.length) base = ws;
  }
  return base ?? '';
}

function reindentLines(newLines, oldLines, matchedLines, allFileTextLines) {
  const actualBase = minBaseWhitespace(matchedLines);
  const oldBase = minBaseWhitespace(oldLines);
  const fileIndentUnit = detectFileIndentUnit(matchedLines, allFileTextLines);
  const oldStep = detectOldIndentStep(oldLines, oldBase);
  const oldBaseVisual = oldBase.replace(/\t/g, '    ').length;
  const unitVisual = fileIndentUnit === '\t' ? 4 : fileIndentUnit.length;

  return newLines.map(line => {
    if (line.trim() === '') return '';
    const ws = leadingWhitespace(line);
    const content = line.slice(ws.length);
    let steps = 0;
    if (ws.startsWith(oldBase)) {
      const rem = ws.slice(oldBase.length);
      if (rem.length > 0) {
        if (oldStep.type === 'tab') {
          steps = Math.round(rem.replace(/ {2,4}/g, '\t').length / oldStep.width);
        } else if (!rem.includes('\t')) {
          steps = Math.round(rem.length / oldStep.width);
        } else {
          steps = Math.round(rem.replace(/\t/g, ' '.repeat(oldStep.width)).length / oldStep.width);
        }
      }
    } else {
      const wsVisual = ws.replace(/\t/g, '    ').length;
      const diff = wsVisual - oldBaseVisual;
      steps = diff > 0 ? Math.max(0, Math.round(diff / Math.max(1, unitVisual))) : 0;
    }
    return actualBase + fileIndentUnit.repeat(steps) + content;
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
    const s = getStr(i);
    const off = i * HIST_BUCKETS;
    for (let p = 0; p < s.length; p++) {
      hist[off + (s.charCodeAt(p) & HIST_MASK)]++;
    }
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
  if (maxDist <= 0) return maxDist + 1;
  const sentinel = maxDist + 1;

  // Strip exact common prefix and suffix without allocating substrings.
  let start = 0;
  let aEnd = a.length;
  let bEnd = b.length;
  while (start < aEnd && start < bEnd && a.charCodeAt(start) === b.charCodeAt(start)) start++;
  while (aEnd > start && bEnd > start && a.charCodeAt(aEnd - 1) === b.charCodeAt(bEnd - 1)) {
    aEnd--;
    bEnd--;
  }

  let s1 = a;
  let s2 = b;
  let m = aEnd - start;
  let n = bEnd - start;
  if (m > n) {
    s1 = b;
    s2 = a;
    const tmpLen = m;
    m = n;
    n = tmpLen;
  }
  if (n - m > maxDist) return sentinel;
  if (m === 0) return n;

  if (m + 1 > levPrev.length) {
    const cap = Math.max(m + 1, levPrev.length * 2);
    levPrev = new Int32Array(cap);
    levCurr = new Int32Array(cap);
  }
  let prev = levPrev;
  let curr = levCurr;

  const initLimit = m < maxDist ? m : maxDist;
  for (let i = 0; i <= initLimit; i++) prev[i] = i;
  if (initLimit < m) prev[initLimit + 1] = sentinel;

  for (let j = 1; j <= n; j++) {
    const iMin = j - maxDist > 1 ? j - maxDist : 1;
    const iMax = j + maxDist < m ? j + maxDist : m;
    curr[iMin - 1] = iMin === 1 ? j : sentinel;
    if (j + maxDist <= m) prev[j + maxDist] = sentinel;

    let rowMin = curr[iMin - 1];
    const ch2 = s2.charCodeAt(start + j - 1);
    for (let i = iMin; i <= iMax; i++) {
      const cost = s1.charCodeAt(start + i - 1) === ch2 ? 0 : 1;
      const del = prev[i] + 1;
      const ins = curr[i - 1] + 1;
      const sub = prev[i - 1] + cost;
      const val = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub);
      curr[i] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return sentinel;
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  const res = prev[m];
  return res > maxDist ? sentinel : res;
}

function windowSimilarity(trimmedOld, lineEntries, startIdx, minThreshold = 0, oldHist = null, lineHist = null) {
  const len = trimmedOld.length;
  let totalWeight = 0;
  let remLenDiff = 0;
  for (let k = 0; k < len; k++) {
    const a = trimmedOld[k];
    const b = lineEntries[startIdx + k].trimmed;
    const al = a.length;
    const bl = b.length;
    totalWeight += (al > bl ? al : bl) || 1;
    remLenDiff += al > bl ? al - bl : bl - al;
  }
  if (totalWeight === 0) return 1;

  const maxTotalDist = Math.floor(totalWeight * (1 - minThreshold) + 1e-9);
  if (remLenDiff > maxTotalDist) return 0;

  let remLb = remLenDiff;
  if (oldHist && lineHist) {
    if (len > lbScratch.length) {
      lbScratch = new Int32Array(Math.max(len, lbScratch.length * 2));
    }
    remLb = 0;
    for (let k = 0; k < len; k++) {
      const lb = histLowerBound(oldHist, k * HIST_BUCKETS, lineHist, (startIdx + k) * HIST_BUCKETS);
      lbScratch[k] = lb;
      remLb += lb;
      if (remLb > maxTotalDist) return 0;
    }
  }

  let usedDist = 0;
  for (let k = 0; k < len; k++) {
    const a = trimmedOld[k];
    const b = lineEntries[startIdx + k].trimmed;
    const lenDiff = a.length > b.length ? a.length - b.length : b.length - a.length;
    remLb -= oldHist && lineHist ? lbScratch[k] : lenDiff;
    if (a === b) continue;
    const lineMaxDist = maxTotalDist - usedDist - remLb;
    const dist = a.length === 0 || b.length === 0 ? lenDiff : levenshteinBounded(a, b, lineMaxDist);
    if (dist > lineMaxDist) return 0;
    usedDist += dist;
  }
  return (totalWeight - usedDist) / totalWeight;
}

function findClosestWindow(haystack, oldText) {
  if (haystack.length > MAX_FUZZY_FILE_BYTES) return null;
  const lineEntries = buildLineIndex(haystack);
  if (!lineEntries.length || lineEntries.length > MAX_FUZZY_LINES) return null;
  const { lines: oldLines } = splitSearchLines(oldText);
  if (!oldLines.length || oldLines.length > lineEntries.length) return null;
  const trimmedOld = oldLines.map(l => l.trim());
  if (trimmedOld.every(l => l === '')) return null;

  let bestScore = 0;
  let bestStart = -1;
  const limit = lineEntries.length - trimmedOld.length;
  const oldHist = buildLineHistograms(k => trimmedOld[k], trimmedOld.length);
  const lineHist = buildLineHistograms(k => lineEntries[k].trimmed, lineEntries.length);
  for (let i = 0; i <= limit; i++) {
    const score = windowSimilarity(trimmedOld, lineEntries, i, Math.max(0.45, bestScore), oldHist, lineHist);
    if (score > bestScore) {
      bestScore = score;
      bestStart = i;
    }
  }
  if (bestStart === -1 || bestScore < 0.45) return null;
  const startLine = bestStart + 1;
  const endLine = bestStart + trimmedOld.length;
  const previewStart = Math.max(1, startLine - 2);
  const previewEnd = Math.min(lineEntries.length, endLine + 2);
  const cappedEnd = Math.min(previewEnd, previewStart + 9);
  const previewLines = [];
  for (let ln = previewStart; ln <= cappedEnd; ln++) {
    previewLines.push(`${ln}: ${lineEntries[ln - 1].text}`);
  }
  return { startLine, endLine, score: bestScore, previewLines };
}

function buildReplacementForWindow(newText, oldLines, oldHadTrailingNewline, lineEntries, startIdx, endIdx, dominantCrlf, doReindent, allTextLines) {
  const localEol = localEolForRange(lineEntries, startIdx, endIdx, dominantCrlf);
  if (newText === '') return '';
  const { lines: rawNewLines, hadTrailingNewline: newHadTrailingNewline } = splitSearchLines(newText);
  const outLines = doReindent
    ? reindentLines(rawNewLines, oldLines, lineEntries.slice(startIdx, endIdx).map(l => l.text), allTextLines)
    : rawNewLines;
  let joined = outLines.join(localEol);
  if (newHadTrailingNewline && (oldHadTrailingNewline || lineEntries[endIdx - 1]?.eol)) {
    joined += localEol;
  }
  return joined;
}

function endsWithTrailingWsBeforeEol(haystack, pos) {
  let i = pos;
  while (i < haystack.length && (haystack[i] === ' ' || haystack[i] === '\t')) i++;
  if (i === pos) return false;
  return i === haystack.length || haystack[i] === '\n' || haystack[i] === '\r';
}

export function alignHunkToFile(haystack, oldText, newText, dominantCrlf, { allowFuzzy = true } = {}) {
  // Tier 1: exact match fast path (handles 10 MiB files cleanly).
  const exactPositions = findAllOccurrences(haystack, oldText);
  if (exactPositions.length > 0) {
    return {
      matches: exactPositions.map(start => ({ start, end: start + oldText.length, replacement: newText })),
      tier: 'exact',
    };
  }

  // Tier 2a: bidirectional EOL normalization fast path (LF<->CRLF).
  // Skip if a match leaves trailing spaces/tabs before EOL so Tier 2b consumes the full line.
  if (dominantCrlf && oldText.includes('\n') && !oldText.includes('\r\n')) {
    const crlfOld = oldText.replace(/\n/g, '\r\n');
    const crlfPositions = findAllOccurrences(haystack, crlfOld);
    if (
      crlfPositions.length > 0 &&
      (crlfOld.endsWith('\n') || crlfPositions.every(pos => !endsWithTrailingWsBeforeEol(haystack, pos + crlfOld.length)))
    ) {
      const crlfNew = newText.includes('\r\n') ? newText : newText.replace(/\n/g, '\r\n');
      return {
        matches: crlfPositions.map(start => ({ start, end: start + crlfOld.length, replacement: crlfNew })),
        tier: 'line-ending/whitespace',
      };
    }
  }
  if (!dominantCrlf && oldText.includes('\r\n')) {
    const lfOld = oldText.replace(/\r\n/g, '\n');
    const lfPositions = findAllOccurrences(haystack, lfOld);
    if (
      lfPositions.length > 0 &&
      (lfOld.endsWith('\n') || lfPositions.every(pos => !endsWithTrailingWsBeforeEol(haystack, pos + lfOld.length)))
    ) {
      const lfNew = newText.replace(/\r\n/g, '\n');
      return {
        matches: lfPositions.map(start => ({ start, end: start + lfOld.length, replacement: lfNew })),
        tier: 'line-ending/whitespace',
      };
    }
  }

  // Guard line-index scans on huge files only if needed; Tier 2b/3 scan linearly on <= 10 MiB.
  const lineEntries = buildLineIndex(haystack);
  const { lines: oldLines, hadTrailingNewline: oldHadTrailingNewline } = splitSearchLines(oldText);
  if (!oldLines.length || oldLines.length > lineEntries.length) {
    return { matches: [], tier: 'exact' };
  }

  // Tier 2b: trailing-whitespace + EOL insensitive window match.
  const oldRtrimmed = oldLines.map(l => l.replace(/[ \t]+$/, ''));
  const wsMatches = [];
  const winLimit = lineEntries.length - oldLines.length;
  for (let i = 0; i <= winLimit; i++) {
    let ok = true;
    for (let k = 0; k < oldRtrimmed.length; k++) {
      if (lineEntries[i + k].rtrimmed !== oldRtrimmed[k]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      const endIdx = i + oldLines.length;
      const start = lineEntries[i].startOffset;
      const end = oldHadTrailingNewline ? lineEntries[endIdx - 1].fullEndOffset : lineEntries[endIdx - 1].contentEndOffset;
      const replacement = buildReplacementForWindow(
        newText,
        oldLines,
        oldHadTrailingNewline,
        lineEntries,
        i,
        endIdx,
        dominantCrlf,
        false,
        null,
      );
      wsMatches.push({ start, end, replacement, startLine: lineEntries[i].lineNum, endLine: lineEntries[endIdx - 1].lineNum });
      i += oldLines.length - 1;
    }
  }
  if (wsMatches.length > 0) {
    return { matches: wsMatches, tier: 'line-ending/whitespace' };
  }

  if (!allowFuzzy) {
    return { matches: [], tier: 'exact' };
  }

  // Tier 3: indentation-preserving / relative-reindent match.
  const oldTrimmed = oldLines.map(l => l.trim());
  const hasNonBlank = oldTrimmed.some(l => l !== '');
  if (hasNonBlank) {
    const indentHits = [];
    for (let i = 0; i <= winLimit; i++) {
      let ok = true;
      for (let k = 0; k < oldTrimmed.length; k++) {
        if (lineEntries[i + k].trimmed !== oldTrimmed[k]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        indentHits.push(i);
        i += oldLines.length - 1;
      }
    }
    if (indentHits.length > 0) {
      const allTextLines = indentHits.length === 1 ? lineEntries.map(l => l.text) : null;
      const matches = indentHits.map(startIdx => {
        const endIdx = startIdx + oldLines.length;
        const start = lineEntries[startIdx].startOffset;
        const end = oldHadTrailingNewline
          ? lineEntries[endIdx - 1].fullEndOffset
          : lineEntries[endIdx - 1].contentEndOffset;
        const replacement = buildReplacementForWindow(
          newText,
          oldLines,
          oldHadTrailingNewline,
          lineEntries,
          startIdx,
          endIdx,
          dominantCrlf,
          indentHits.length === 1,
          allTextLines,
        );
        return {
          start,
          end,
          replacement,
          startLine: lineEntries[startIdx].lineNum,
          endLine: lineEntries[endIdx - 1].lineNum,
        };
      });
      return { matches, tier: 'indentation-preserving' };
    }
  }

  // Tier 4: bounded fuzzy match.
  if (
    haystack.length <= MAX_FUZZY_FILE_BYTES &&
    lineEntries.length <= MAX_FUZZY_LINES &&
    oldLines.length >= 3 &&
    oldText.trim().length >= 30
  ) {
    const candidates = [];
    const oldHist = buildLineHistograms(k => oldTrimmed[k], oldTrimmed.length);
    const lineHist = buildLineHistograms(k => lineEntries[k].trimmed, lineEntries.length);
    for (let i = 0; i <= winLimit; i++) {
      const score = windowSimilarity(oldTrimmed, lineEntries, i, 0.80, oldHist, lineHist);
      if (score >= 0.80) {
        candidates.push({ startIdx: i, score });
      }
    }
    if (candidates.length > 0) {
      candidates.sort((a, b) => b.score - a.score || a.startIdx - b.startIdx);
      const best = candidates[0];
      if (best.score >= 0.85) {
        const nonOverlapping = [best];
        for (let c = 1; c < candidates.length; c++) {
          const cand = candidates[c];
          if (nonOverlapping.every(n => cand.startIdx + oldLines.length <= n.startIdx || cand.startIdx >= n.startIdx + oldLines.length)) {
            nonOverlapping.push(cand);
          }
        }
        const secondBest = nonOverlapping[1];
        if (secondBest && (secondBest.score >= 0.80 || best.score - secondBest.score < 0.08)) {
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
        const endIdx = best.startIdx + oldLines.length;
        const start = lineEntries[best.startIdx].startOffset;
        const end = oldHadTrailingNewline
          ? lineEntries[endIdx - 1].fullEndOffset
          : lineEntries[endIdx - 1].contentEndOffset;
        const replacement = buildReplacementForWindow(
          newText,
          oldLines,
          oldHadTrailingNewline,
          lineEntries,
          best.startIdx,
          endIdx,
          dominantCrlf,
          true,
          lineEntries.map(l => l.text),
        );
        return {
          matches: [
            {
              start,
              end,
              replacement,
              startLine: lineEntries[best.startIdx].lineNum,
              endLine: lineEntries[endIdx - 1].lineNum,
            },
          ],
          tier: 'fuzzy',
          score: best.score,
        };
      }
    }
  }

  return { matches: [], tier: 'exact' };
}

export function opsToDiffHunks(ops) {
  let delta = 0;
  return ops.map(op => {
    const oldStartLine = op.start + 1;
    const oldCount = op.end - op.start;
    const newStartLine = op.start + 1 + delta;
    const newCount = op.payload.length;
    delta += newCount - oldCount;
    return { oldStartLine, oldCount, newStartLine, newCount };
  });
}

export function replaceSpansToDiffHunks(original, nextContent, sortedAsc) {
  const beforeLines = splitLinesPreserveCount(original);
  const afterLines = splitLinesPreserveCount(nextContent);
  const beforeOffsets = buildLineStartOffsets(original);
  const afterOffsets = buildLineStartOffsets(nextContent);
  let charDelta = 0;
  let lineDelta = 0;
  return sortedAsc.map(h => {
    const spanStart = h.start + charDelta;
    const spanEnd = spanStart + h.replacement.length;
    const oldFirstIdx = lineIndexAtOffset(beforeOffsets, beforeLines.length, h.start);
    let oldLastIdx = h.end > h.start ? lineIndexAtOffset(beforeOffsets, beforeLines.length, h.end - 1) : oldFirstIdx;
    const oldLineStartChar = beforeOffsets[oldFirstIdx] ?? 0;
    const oldLineFullEndChar = h.end > h.start ? (beforeOffsets[oldLastIdx + 1] ?? original.length) : oldLineStartChar;
    const startsAtLineStart = h.start === oldLineStartChar;
    const endsAtFullLineEnd = h.end === oldLineFullEndChar;
    // If a trailing newline was deleted and the replacement fused the following line, include it in the old span.
    if (
      endsAtFullLineEnd &&
      h.end < original.length &&
      h.replacement.length > 0 &&
      !h.replacement.endsWith('\n') &&
      oldLastIdx + 1 < beforeLines.length
    ) {
      oldLastIdx += 1;
    }
    const oldStartLine = oldFirstIdx + 1;
    const oldCount = h.end > h.start ? oldLastIdx - oldFirstIdx + 1 : 0;

    let newStartLine = oldStartLine + lineDelta;
    let newCount;
    if (afterLines.length === 0) {
      newCount = 0;
    } else if (h.replacement === '' && startsAtLineStart && endsAtFullLineEnd) {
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
  let added = 0;
  let removed = 0;
  for (const h of hunks) {
    added += h.newCount;
    removed += h.oldCount;
  }

  if (afterLines.length === 0) {
    const out = [`@@ deleted all ${beforeLines.length} lines @@`];
    let truncated = false;
    for (const line of beforeLines) {
      if (out.length >= MAX_DIFF_LINES) {
        truncated = true;
        break;
      }
      out.push(` |-${line}`);
    }
    if (truncated) out.push('... (diff truncated)');
    return { diff: out.join('\n'), added, removed, totalLines: 0, shownIntervals: [] };
  }

  const windows = [];
  for (const h of hunks) {
    const winStart = Math.max(1, h.newStartLine - contextRadius);
    const winEndRaw =
      h.newCount > 0 ? h.newStartLine + h.newCount - 1 + contextRadius : h.newStartLine + contextRadius - 1;
    const winEnd = Math.min(afterLines.length, Math.max(winStart, winEndRaw));
    const prev = windows[windows.length - 1];
    if (prev && winStart <= prev.winEnd + 1) {
      prev.winEnd = Math.max(prev.winEnd, winEnd);
      prev.hunks.push(h);
    } else {
      windows.push({ winStart, winEnd, hunks: [h] });
    }
  }

  const out = [];
  const shownIntervals = [];
  let truncated = false;
  for (const win of windows) {
    const windowLines = [`@@ lines ${win.winStart}-${win.winEnd} @@`];
    let cursorNew = win.winStart;
    for (const h of win.hunks) {
      for (let ln = cursorNew; ln < h.newStartLine; ln++) {
        windowLines.push(`${ln}| ${afterLines[ln - 1]}`);
      }
      for (let k = 0; k < h.oldCount; k++) {
        windowLines.push(` |-${beforeLines[h.oldStartLine - 1 + k]}`);
      }
      for (let k = 0; k < h.newCount; k++) {
        const ln = h.newStartLine + k;
        windowLines.push(`${ln}|+${afterLines[ln - 1]}`);
      }
      cursorNew = h.newStartLine + h.newCount;
    }
    for (let ln = cursorNew; ln <= win.winEnd; ln++) {
      windowLines.push(`${ln}| ${afterLines[ln - 1]}`);
    }

    if (out.length + windowLines.length <= MAX_DIFF_LINES) {
      out.push(...windowLines);
      shownIntervals.push([win.winStart, win.winEnd]);
    } else {
      const remaining = MAX_DIFF_LINES - out.length;
      if (remaining > 0) out.push(...windowLines.slice(0, remaining));
      truncated = true;
      break;
    }
  }

  if (truncated) out.push('... (diff truncated)');
  return { diff: out.join('\n'), added, removed, totalLines: afterLines.length, shownIntervals };
}

export function buildStaleSnapshotPreview(original, patch) {
  const lines = splitLinesPreserveCount(original);
  if (lines.length === 0) {
    return 'Current lines around target (preview only; reread with hashline: true for an active snapshot):\n(file is empty)';
  }
  const ranges = [];
  if (typeof patch === 'string') {
    for (const row of patch.split(/\r?\n/)) {
      const rangeMatch = /^(?:PUT|CUT) (\d+)\.=(\d+):?$/.exec(row);
      const insertMatch = /^PUT ([<>])(\d+|\$):$/.exec(row);
      if (rangeMatch) {
        const a = Math.max(1, Number(rangeMatch[1]) - 3);
        const b = Math.min(lines.length, Number(rangeMatch[2]) + 3);
        if (a <= lines.length && b >= 1) ranges.push([a, b]);
      } else if (insertMatch) {
        const anchor = insertMatch[2] === '$' ? lines.length : Number(insertMatch[2]);
        const a = Math.max(1, anchor - 3);
        const b = Math.min(lines.length, anchor + 3);
        if (a <= lines.length && b >= 1) ranges.push([a, b]);
      }
    }
  }
  if (!ranges.length) {
    ranges.push([1, Math.min(lines.length, 10)]);
  }
  ranges.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const merged = [ranges[0]];
  for (let i = 1; i < ranges.length; i++) {
    const prev = merged[merged.length - 1];
    const cur = ranges[i];
    if (cur[0] <= prev[1] + 1) prev[1] = Math.max(prev[1], cur[1]);
    else merged.push(cur);
  }
  const preview = [];
  let truncated = false;
  for (const [a, b] of merged) {
    for (let ln = a; ln <= b; ln++) {
      if (preview.length >= MAX_STALE_PREVIEW_LINES) {
        truncated = true;
        break;
      }
      preview.push(`${ln}: ${lines[ln - 1]}`);
    }
    if (truncated) break;
  }
  if (truncated) preview.push('... (preview truncated)');
  return `Current lines around target (preview only; reread with hashline: true for an active snapshot):\n${preview.join('\n')}`;
}

export function formatTierNote(tier, score) {
  if (!tier || tier === 'exact') return '';
  if (tier === 'fuzzy') return `, matched via fuzzy ${Math.round((score ?? 0) * 100)}%`;
  return `, matched via ${tier}`;
}

function truncatePreview(text, maxLen = 80) {
  const oneLine = text.replace(/\r?\n.*$/s, '');
  return oneLine.length > maxLen ? `${oneLine.slice(0, maxLen)}...` : oneLine;
}

export function formatTargetNotFound(original, oldText, hunkIndex = null) {
  const prefix =
    hunkIndex === null
      ? 'EDIT_TARGET_NOT_FOUND: Target text (old) not found.'
      : `EDIT_TARGET_NOT_FOUND: Target text (old) not found for hunk ${hunkIndex}.`;
  const closest = findClosestWindow(original, oldText);
  const body = closest
    ? `Closest match around lines ${closest.startLine}-${closest.endLine} (${Math.round(closest.score * 100)}% similar):\n${closest.previewLines.join('\n')}`
    : `File has ${splitLinesPreserveCount(original).length} lines.`;
  return {
    ...textResult(`${prefix}\n${body}\nHint: Read the target lines or use mode "hashline" to edit by line range.`, true),
    structuredContent: { code: 'EDIT_TARGET_NOT_FOUND' },
  };
}

export function formatAmbiguousTarget(original, aligned, hunkIndex = null) {
  const totalLines = splitLinesPreserveCount(original).length;
  const lineOffsets = buildLineStartOffsets(original);
  const isFuzzyAmb = Boolean(aligned.ambiguousCandidates?.length);
  const entries = isFuzzyAmb
    ? aligned.ambiguousCandidates.map(
        c => `  ${c.startLine}-${c.endLine} (${Math.round(c.score * 100)}% similar): ${truncatePreview(c.preview)}`,
      )
    : aligned.matches.map(m => {
        const lineNum = m.startLine ?? lineIndexAtOffset(lineOffsets, totalLines, m.start) + 1;
        const preview = truncatePreview(original.slice(m.start, m.end));
        return `  ${lineNum}: ${preview}`;
      });
  const count = entries.length;
  const shown = entries.slice(0, MAX_AMBIGUOUS_LIST);
  if (count > MAX_AMBIGUOUS_LIST) shown.push(`  ... and ${count - MAX_AMBIGUOUS_LIST} more`);
  const header =
    hunkIndex === null
      ? `EDIT_AMBIGUOUS_TARGET: Target text (old) matched ${count} times:`
      : `EDIT_AMBIGUOUS_TARGET: Target text (old) for hunk ${hunkIndex} matched ${count} times:`;
  const hint =
    hunkIndex === null
      ? 'Hint: Provide more surrounding context, set replace_all: true, or use mode "hashline".'
      : 'Hint: Provide more surrounding context or use mode "hashline".';
  return {
    ...textResult(`${header}\n${shown.join('\n')}\n${hint}`, true),
    structuredContent: { code: 'EDIT_AMBIGUOUS_TARGET' },
  };
}
