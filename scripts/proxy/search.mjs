import { isUtf8 } from 'node:buffer';
import { open, readdir, stat } from 'node:fs/promises';
import { basename, dirname, relative, resolve } from 'node:path';
import { splitLinesPreserveCount } from './hashline.mjs';
import {
  errMsg,
  isPositiveInt,
  runChildWithTimeout,
  safeTerminate,
  spawnManaged,
  textResult,
  validatePathArg,
} from './tool-utils.mjs';

export const DEFAULT_SEARCH_MAX_RESULTS = 50;
export const MAX_SEARCH_RESULTS = 200;
const MAX_SEARCH_LINE_CHARS = 240;
const MAX_SEARCH_OUTPUT_BYTES = 65_536;
const SEARCH_TIMEOUT_MS = 15_000;
const SEARCH_OVERFLOW_COUNT_CAP = 500;
const MAX_FALLBACK_FILE_BYTES = 2 * 1024 * 1024;
const MAX_FALLBACK_FILES = 20_000;
const MAX_GLOB_BRACES = 64;
const MAX_GLOB_DEPTH = 4;
const MAX_SEARCH_REGEX_LENGTH = 2048;
const FALLBACK_IGNORED_DIRS = new Set(
  '.git node_modules dist build target .next .turbo __pycache__ .venv venv'.split(' '),
);
const DEFAULT_RG_IGNORE_GLOB = `!{${[...FALLBACK_IGNORED_DIRS].join(',')}}/**`;

export function createBoundedCollector(capBytes) {
  const chunks = [];
  let bytes = 0;
  let truncated = false;
  return {
    push(chunk) {
      if (!chunk?.length) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const take = Math.max(0, Math.min(buf.length, capBytes - bytes));
      if (take) chunks.push(take === buf.length ? buf : buf.subarray(0, take));
      bytes += take;
      if (take < buf.length) truncated = true;
    },
    text() {
      const base = Buffer.concat(chunks).toString('utf8');
      return truncated ? `${base}\n[output truncated at ${capBytes} bytes]` : base;
    },
  };
}

const truncateSearchLine = line => {
  const clean = line.replace(/\r?\n$/, '');
  return clean.length > MAX_SEARCH_LINE_CHARS ? `${clean.slice(0, MAX_SEARCH_LINE_CHARS)}…` : clean;
};

const toDisplayPath = (rawPath, resolved, isFile) =>
  isFile ? basename(resolved) : relative(resolved, resolve(rawPath)).replace(/\\/g, '/') || basename(rawPath);

function hasIgnoredNestedSegment(displayPath) {
  const parts = displayPath.split('/');
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (!seg) continue;
    if (seg.startsWith('.') || (i < parts.length - 1 && FALLBACK_IGNORED_DIRS.has(seg))) return true;
  }
  return false;
}

function createMatchRecorder(maxResults) {
  const hits = [];
  const filesSet = new Set();
  let totalMatches = 0;
  let overflowCapped = false;
  return {
    record(displayPath, lineNum, lineText) {
      if (totalMatches >= SEARCH_OVERFLOW_COUNT_CAP) {
        totalMatches = SEARCH_OVERFLOW_COUNT_CAP;
        overflowCapped = true;
        return false;
      }
      totalMatches += 1;
      filesSet.add(displayPath);
      if (hits.length < maxResults) hits.push({ displayPath, lineNum, snippet: truncateSearchLine(lineText) });
      return true;
    },
    result(meta, timedOut) {
      return formatSearchResult({ ...meta, hits, totalMatches, filesCount: filesSet.size, overflowCapped, timedOut });
    },
    get overflowed() {
      return overflowCapped;
    },
  };
}

function expandGlobBraces(pattern) {
  const tooComplex = () =>
    new Error(`Glob pattern is too complex (max ${MAX_GLOB_BRACES} brace expansions, depth ${MAX_GLOB_DEPTH}).`);
  let depth = 0;
  for (const ch of pattern) {
    if (ch === '{') {
      if (++depth > MAX_GLOB_DEPTH) throw tooComplex();
    } else if (ch === '}') depth = Math.max(0, depth - 1);
  }
  let current = [pattern];
  while (true) {
    const next = [];
    let changed = false;
    for (const item of current) {
      const match = /\{([^{}]*)\}/.exec(item);
      if (!match) {
        if (next.length >= MAX_GLOB_BRACES) throw tooComplex();
        next.push(item);
        continue;
      }
      changed = true;
      const prefix = item.slice(0, match.index);
      const suffix = item.slice(match.index + match[0].length);
      const parts = match[1].split(',');
      if (next.length + parts.length > MAX_GLOB_BRACES) throw tooComplex();
      for (const part of parts) next.push(`${prefix}${part}${suffix}`);
    }
    if (!changed) return next;
    current = next;
  }
}

function tokenizeGlobBranch(branch) {
  const tokens = [];
  const push = token => {
    const prev = tokens[tokens.length - 1];
    if (
      prev &&
      ((token.kind === 'anydir' && (prev.kind === 'anydir' || prev.kind === 'any')) ||
        (token.kind === prev.kind && (token.kind === 'any' || token.kind === 'star')))
    )
      return;
    if (prev?.kind === 'anydir' && token.kind === 'any') tokens[tokens.length - 1] = token;
    else tokens.push(token);
  };
  for (let i = 0; i < branch.length; i++) {
    const ch = branch[i];
    if (ch === '*' && branch[i + 1] === '*') {
      const isDir = branch[i + 2] === '/';
      push({ kind: isDir ? 'anydir' : 'any' });
      i += isDir ? 2 : 1;
    } else push(ch === '*' ? { kind: 'star' } : ch === '?' ? { kind: 'qmark' } : { kind: 'lit', ch });
  }
  return tokens;
}

function matchGlobTokens(tokens, target) {
  const len = target.length;
  let prev = new Uint8Array(len + 1);
  let curr = new Uint8Array(len + 1);
  prev[0] = 1;
  for (const tok of tokens) {
    curr.fill(0);
    if (tok.kind === 'lit') {
      for (let j = 1; j <= len; j++) if (prev[j - 1] && target[j - 1] === tok.ch) curr[j] = 1;
    } else if (tok.kind === 'qmark') {
      for (let j = 1; j <= len; j++) if (prev[j - 1] && target[j - 1] !== '/') curr[j] = 1;
    } else if (tok.kind === 'star') {
      curr[0] = prev[0];
      for (let j = 1; j <= len; j++) if (prev[j] || (curr[j - 1] && target[j - 1] !== '/')) curr[j] = 1;
    } else if (tok.kind === 'any') {
      curr[0] = prev[0];
      for (let j = 1; j <= len; j++) if (prev[j] || curr[j - 1]) curr[j] = 1;
    } else {
      let seen = prev[0];
      curr[0] = seen;
      for (let j = 1; j <= len; j++) {
        if (prev[j] || (seen && target[j - 1] === '/')) curr[j] = 1;
        if (prev[j]) seen = 1;
      }
    }
    [prev, curr] = [curr, prev];
  }
  return prev[len] === 1;
}

function compileGlobMatcher(rawGlob) {
  if (!rawGlob) return () => true;
  const negated = rawGlob.startsWith('!');
  const pattern = negated ? rawGlob.slice(1) : rawGlob;
  const hasSlash = pattern.includes('/');
  const branches = expandGlobBraces(pattern).map(tokenizeGlobBranch);
  return relPosix => {
    const target = hasSlash ? relPosix : basename(relPosix);
    const matched = branches.some(tokens => matchGlobTokens(tokens, target));
    return negated ? !matched : matched;
  };
}

function parseQuantifier(pattern, pos) {
  const ch = pattern[pos];
  const lazyMod = p => (pattern[p] === '?' || pattern[p] === '+' ? 1 : 0);
  if (ch === '*' || ch === '+' || ch === '?') return { isRepeat: ch !== '?', end: pos + 1 + lazyMod(pos + 1) };
  if (ch === '{') {
    const m = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(pos));
    if (m) {
      const hasComma = m[0].includes(',');
      const isUnbounded = hasComma && m[2] === '';
      const max = hasComma ? (isUnbounded ? Infinity : Number(m[2])) : Number(m[1]);
      const baseEnd = pos + m[0].length;
      return { isRepeat: isUnbounded || max > Number(m[1]), end: baseEnd + lazyMod(baseEnd) };
    }
  }
  return null;
}

function branchesCanOverlap(branches) {
  if (branches.length < 2) return false;
  const norm = branches.map(b => b.trim());
  for (let i = 0; i < norm.length; i++) {
    const a = norm[i];
    if (!a) return true;
    const aWild = /[.\\[\]()*+?{^$]/.test(a);
    for (let j = i + 1; j < norm.length; j++) {
      const b = norm[j];
      if (!b || a === b || a.startsWith(b) || b.startsWith(a) || aWild || /[.\\[\]()*+?{^$]/.test(b)) return true;
    }
  }
  return false;
}

function hasCatastrophicBacktracking(pattern) {
  const stack = [{ hasRepeat: false, branches: [''] }];
  let inCharClass = false;
  const append = (frame, text) => {
    frame.branches[frame.branches.length - 1] += text;
  };
  const consumeQuantifier = (frame, pos) => {
    const q = parseQuantifier(pattern, pos);
    if (!q) return pos - 1;
    if (q.isRepeat) frame.hasRepeat = true;
    append(frame, pattern.slice(pos, q.end));
    return q.end - 1;
  };

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    const frame = stack[stack.length - 1];
    if (ch === '\\') {
      append(frame, pattern.slice(i, i + 2));
      i = inCharClass ? i + 1 : consumeQuantifier(frame, i + 2);
      continue;
    }
    if (inCharClass) {
      append(frame, ch);
      if (ch === ']') [inCharClass, i] = [false, consumeQuantifier(frame, i + 1)];
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      append(frame, ch);
      continue;
    }
    if (ch === '(') {
      let next = i + 1;
      if (pattern[next] === '?') {
        const c1 = pattern[next + 1];
        if (c1 === ':' || c1 === '=' || c1 === '!') next += 2;
        else if (c1 === '<')
          next =
            pattern[next + 2] === '=' || pattern[next + 2] === '!'
              ? next + 3
              : pattern.indexOf('>', next + 2) + 1 || next;
      }
      stack.push({ hasRepeat: false, branches: [''] });
      i = next - 1;
      continue;
    }
    if (ch === '|') {
      frame.branches.push('');
      continue;
    }
    if (ch === ')') {
      if (stack.length === 1) continue;
      const closed = stack.pop();
      const parent = stack[stack.length - 1];
      const q = parseQuantifier(pattern, i + 1);
      if (q?.isRepeat) {
        if (closed.hasRepeat || branchesCanOverlap(closed.branches)) return true;
        parent.hasRepeat = true;
      } else if (closed.hasRepeat) parent.hasRepeat = true;
      if (q) i = q.end - 1;
      continue;
    }
    append(frame, ch);
    i = consumeQuantifier(frame, i + 1);
  }
  return false;
}

function formatSearchResult({ query, resolved, glob, hits, totalMatches, filesCount, overflowCapped, timedOut }) {
  const scope = glob ? ` (${glob})` : '';
  if (totalMatches === 0) {
    return textResult(
      `[search ${JSON.stringify(query)} in ${resolved}${scope} · 0 matches]\nNo matches found.`,
      false,
      {
        query,
        path: resolved,
        ...(glob !== undefined ? { glob } : {}),
        matches: [],
        totalMatches: 0,
        filesCount: 0,
        overflowCapped: false,
        byteCapped: false,
        timedOut: Boolean(timedOut),
        ...(timedOut ? { timeoutMs: SEARCH_TIMEOUT_MS } : {}),
      },
    );
  }
  const totalLabel = overflowCapped ? `${totalMatches}+` : String(totalMatches);
  const filesLabel = `${filesCount}${overflowCapped ? '+' : ''}`;
  const timeoutNote = timedOut ? ` (search timed out after ${SEARCH_TIMEOUT_MS}ms; partial results shown)` : '';
  const buildHeader = n =>
    `[search ${JSON.stringify(query)} in ${resolved}${scope} · ${n} of ${totalLabel} ${totalMatches === 1 ? 'match' : 'matches'} across ${filesLabel} ${filesCount === 1 ? 'file' : 'files'}]`;
  const buildFooter = (n, byteCapped) =>
    byteCapped
      ? `\n[truncated at ${MAX_SEARCH_OUTPUT_BYTES} bytes (${n} matches shown) — narrow query, path, or glob]${timeoutNote}`
      : totalMatches > n
        ? `\n[truncated at ${n} of ${totalLabel} matches — narrow query, path, or glob, or raise max_results (max ${MAX_SEARCH_RESULTS})]${timeoutNote}`
        : timeoutNote
          ? `\n[${timeoutNote.trim().slice(1, -1)}]`
          : '';

  // Reserve header + worst-case footer so total output stays <= MAX_SEARCH_OUTPUT_BYTES.
  const reserveBytes =
    Buffer.byteLength(buildHeader(hits.length), 'utf8') + Buffer.byteLength(buildFooter(hits.length, true), 'utf8');
  const emitted = [];
  const emittedMatches = [];
  let bodyBytes = 0;
  let byteCapped = false;
  for (const hit of hits) {
    let snippet = hit.snippet;
    let line = `${hit.displayPath}:${hit.lineNum}: ${snippet}`;
    let lineBytes = Buffer.byteLength(line, 'utf8') + (emitted.length > 0 ? 1 : 0);
    if (!emitted.length) {
      const available = Math.max(0, MAX_SEARCH_OUTPUT_BYTES - reserveBytes);
      if (lineBytes > available) {
        const prefix = `${hit.displayPath}:${hit.lineNum}: `;
        const budget = Math.max(0, available - Buffer.byteLength(prefix, 'utf8') - 3);
        let s = hit.snippet;
        while (s && Buffer.byteLength(s, 'utf8') > budget) s = s.slice(0, -1);
        snippet = `${s}…`;
        line = `${prefix}${snippet}`;
        lineBytes = Buffer.byteLength(line, 'utf8');
      }
      emitted.push(line);
      emittedMatches.push({ path: hit.displayPath, line: hit.lineNum, snippet });
      bodyBytes += lineBytes;
      continue;
    }
    if (bodyBytes + lineBytes + reserveBytes > MAX_SEARCH_OUTPUT_BYTES) {
      byteCapped = true;
      break;
    }
    emitted.push(line);
    emittedMatches.push({ path: hit.displayPath, line: hit.lineNum, snippet });
    bodyBytes += lineBytes;
  }
  return textResult(
    `${buildHeader(emitted.length)}\n${emitted.join('\n')}${buildFooter(emitted.length, byteCapped)}`,
    false,
    {
      query,
      path: resolved,
      ...(glob !== undefined ? { glob } : {}),
      matches: emittedMatches,
      totalMatches,
      filesCount,
      overflowCapped: Boolean(overflowCapped),
      byteCapped,
      ...(byteCapped ? { maxBytes: MAX_SEARCH_OUTPUT_BYTES } : {}),
      timedOut: Boolean(timedOut),
      ...(timedOut ? { timeoutMs: SEARCH_TIMEOUT_MS } : {}),
    },
  );
}

const RG_BASE_ARGS =
  '--json --line-number --no-messages --crlf --max-filesize 2M --max-columns 500 --max-columns-preview --sort path'.split(
    ' ',
  );

async function runRipgrepSearch(opts) {
  const { query, resolved, isFile, glob, caseSensitive, fixedStrings, maxResults, sanitizeEnv } = opts;
  const rgCwd = isFile ? dirname(resolved) : resolved;
  const rgArgs = [
    ...RG_BASE_ARGS,
    ...(caseSensitive ? [] : ['--ignore-case']),
    ...(fixedStrings ? ['--fixed-strings'] : []),
    ...(glob ? [`--glob=${glob}`] : []),
    ...(!isFile ? ['--glob', DEFAULT_RG_IGNORE_GLOB] : []),
    '--',
    query,
    isFile ? basename(resolved) : '.',
  ];
  const env = typeof sanitizeEnv === 'function' ? sanitizeEnv(process.env) : process.env;
  const meta = { query, resolved, glob };
  const recorder = createMatchRecorder(maxResults);
  let child;
  try {
    child = spawnManaged('rg', rgArgs, {
      env,
      cwd: rgCwd,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).spawn();
  } catch (err) {
    return { fallback: true, error: err };
  }

  let stoppedEarly = false;
  let timedOut = false;
  const fragments = [];
  const stderrCap = createBoundedCollector(4096);
  const stopChild = () => {
    if (!stoppedEarly) [stoppedEarly] = [true, safeTerminate(child, { force: true })];
  };
  const processLine = rawLine => {
    if (!rawLine || recorder.overflowed) return;
    let msg;
    try {
      msg = JSON.parse(rawLine);
    } catch {
      return;
    }
    const { path, lines, line_number: lineNum } = msg?.type === 'match' ? (msg.data ?? {}) : {};
    if (typeof path?.text !== 'string' || typeof lines?.text !== 'string' || !Number.isSafeInteger(lineNum)) return;
    const displayPath = toDisplayPath(resolve(rgCwd, path.text), resolved, isFile);
    if ((isFile || !hasIgnoredNestedSegment(displayPath)) && !recorder.record(displayPath, lineNum, lines.text))
      stopChild();
  };
  child.stdout?.setEncoding('utf8');
  return runChildWithTimeout(child, SEARCH_TIMEOUT_MS, {
    onStdout: chunk => {
      if (recorder.overflowed || timedOut) return;
      let start = 0;
      for (let nl = chunk.indexOf('\n'); nl !== -1; nl = chunk.indexOf('\n', start)) {
        const line = chunk.slice(start, nl);
        if (fragments.length) {
          fragments.push(line);
          processLine(fragments.join(''));
          fragments.length = 0;
        } else processLine(line);
        if (recorder.overflowed || timedOut) return;
        start = nl + 1;
      }
      if (start < chunk.length) fragments.push(chunk.slice(start));
    },
    onStderr: chunk => stderrCap.push(chunk),
    onTimeout: () => ((timedOut = true), (stoppedEarly = true), recorder.result(meta, true)),
    onError: err =>
      err?.code === 'ENOENT' ? { fallback: true, error: err } : textResult(`Search failed: ${errMsg(err)}`, true),
    onClose: (code, signal) => {
      if (!recorder.overflowed && fragments.length) processLine(fragments.join(''));
      if (stoppedEarly || code === 0 || code === 1) return recorder.result(meta, false);
      return textResult(
        `Search failed: ${stderrCap.text().trim() || `ripgrep exited with ${code !== null ? code : signal || 'error'}`}`,
        true,
      );
    },
  });
}

async function readUtf8SearchFile(filePath, size, probeBuf = Buffer.allocUnsafe(8192)) {
  let handle;
  try {
    handle = await open(filePath, 'r');
    const { bytesRead: probeRead } = await handle.read(probeBuf, 0, Math.min(probeBuf.length, size), 0);
    let data = probeBuf.subarray(0, probeRead);
    if (data.includes(0)) return null;
    if (!(size <= probeBuf.length && probeRead === size)) {
      const buf = Buffer.alloc(size);
      data.copy(buf, 0);
      let len = probeRead;
      while (len < buf.length) {
        const { bytesRead } = await handle.read(buf, len, buf.length - len, len);
        if (!bytesRead) break;
        len += bytesRead;
      }
      data = buf.subarray(0, len);
      if (data.includes(0)) return null;
    }
    return isUtf8(data) ? data.toString('utf8') : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function runNodeSearch({ query, resolved, isFile, glob, caseSensitive, fixedStrings, maxResults }) {
  if (!fixedStrings) {
    if (query.length > MAX_SEARCH_REGEX_LENGTH) {
      return textResult(`Search regex is too long (max ${MAX_SEARCH_REGEX_LENGTH} characters).`, true);
    }
    if (hasCatastrophicBacktracking(query)) {
      return textResult('Unsupported complex regex pattern (potential catastrophic backtracking).', true);
    }
  }
  const source = fixedStrings ? query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : query;
  const flags = caseSensitive ? '' : 'i';
  let regex;
  let multilineRegex;
  try {
    regex = new RegExp(source, flags);
    multilineRegex = new RegExp(source, flags + 'm');
  } catch (err) {
    return textResult(`Invalid search regex: ${errMsg(err)}`, true);
  }
  const hasDollarAnchor = !fixedStrings && source.includes('$');
  let matchesGlob;
  try {
    matchesGlob = compileGlobMatcher(glob);
  } catch (err) {
    return textResult(errMsg(err), true);
  }

  const deadline = Date.now() + SEARCH_TIMEOUT_MS;
  const recorder = createMatchRecorder(maxResults);
  const probeBuf = Buffer.allocUnsafe(8192);
  let timedOut = false;
  let filesScanned = 0;
  const stopped = () => recorder.overflowed || timedOut || filesScanned >= MAX_FALLBACK_FILES;
  const checkDeadline = () => {
    if (Date.now() < deadline) return false;
    timedOut = true;
    return true;
  };

  async function scanFile(filePath, displayPath) {
    if (stopped() || checkDeadline() || !matchesGlob(displayPath)) return;
    let info;
    try {
      info = await stat(filePath);
    } catch {
      return;
    }
    if (!info.isFile() || info.size > MAX_FALLBACK_FILE_BYTES) return;
    filesScanned += 1;
    const text = await readUtf8SearchFile(filePath, info.size, probeBuf);
    if (text === null || (!multilineRegex.test(text) && !(hasDollarAnchor && text.includes('\r')))) return;
    const lines = splitLinesPreserveCount(text);
    for (let i = 0; i < lines.length; i++) {
      if ((i & 255) === 0 && checkDeadline()) return;
      if (regex.test(lines[i]) && !recorder.record(displayPath, i + 1, lines[i])) return;
    }
  }

  async function walkDir(dirPath) {
    if (stopped() || checkDeadline()) return;
    let entries;
    try {
      entries = await readdir(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (stopped()) return;
      if (entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
      const fullPath = resolve(dirPath, entry.name);
      if (entry.isDirectory()) {
        if (!FALLBACK_IGNORED_DIRS.has(entry.name)) await walkDir(fullPath);
      } else if (entry.isFile()) {
        await scanFile(fullPath, toDisplayPath(fullPath, resolved, false));
      }
    }
  }

  if (isFile) await scanFile(resolved, basename(resolved));
  else await walkDir(resolved);
  return recorder.result({ query, resolved, glob }, timedOut);
}

export async function runSearch(args = {}, options = {}) {
  const { query } = args;
  if (typeof query !== 'string' || !query || query.includes('\0')) {
    return textResult('query must be a non-empty string without NUL bytes.', true);
  }
  const { error, resolved } = validatePathArg(args.path === undefined ? process.cwd() : args.path);
  if (error) return textResult(error, true);
  if (typeof options?.assertPathAllowed === 'function') {
    try {
      options.assertPathAllowed(resolved, { allowMissingLeaf: false });
    } catch (err) {
      return textResult(errMsg(err), true, {
        errorClass: 'root_denied',
        path: err?.targetPath ?? resolved,
      });
    }
  }

  let targetStat;
  try {
    targetStat = await stat(resolved);
  } catch (err) {
    return textResult(`Cannot search ${resolved}: ${errMsg(err)}`, true);
  }
  if (!targetStat.isFile() && !targetStat.isDirectory()) {
    return textResult(`Cannot search non-regular path: ${resolved}`, true);
  }

  const { glob, case_sensitive: caseSensitive = true, fixed_strings: fixedStrings = false } = args;
  if (glob !== undefined) {
    if (typeof glob !== 'string' || !glob.trim() || glob.includes('\0') || /[\r\n]/.test(glob)) {
      return textResult('glob must be a non-empty string without NUL bytes or newlines.', true);
    }
    try {
      expandGlobBraces(glob.startsWith('!') ? glob.slice(1) : glob);
    } catch (err) {
      return textResult(errMsg(err), true);
    }
  }
  if (typeof caseSensitive !== 'boolean') return textResult('case_sensitive must be a boolean.', true);
  if (typeof fixedStrings !== 'boolean') return textResult('fixed_strings must be a boolean.', true);
  let maxResults = args.max_results === undefined ? DEFAULT_SEARCH_MAX_RESULTS : args.max_results;
  if (!isPositiveInt(maxResults)) return textResult('max_results must be a positive integer.', true);
  if (maxResults > MAX_SEARCH_RESULTS) maxResults = MAX_SEARCH_RESULTS;

  const backend = options.searchBackend ?? 'auto';
  const params = {
    query,
    resolved,
    isFile: targetStat.isFile(),
    glob,
    caseSensitive,
    fixedStrings,
    maxResults,
    sanitizeEnv: options.sanitizeEnv,
  };
  if (backend === 'node') return runNodeSearch(params);
  const rgResult = await runRipgrepSearch(params);
  if (rgResult?.fallback) {
    return backend === 'rg'
      ? textResult(`Search failed: ripgrep unavailable (${rgResult.error?.message ?? 'ENOENT'})`, true)
      : runNodeSearch(params);
  }
  return rgResult;
}
