import { isUtf8 } from 'node:buffer';
import { spawn } from 'node:child_process';
import { open, readdir, stat } from 'node:fs/promises';
import { basename, dirname, relative, resolve } from 'node:path';
import { splitLinesPreserveCount } from './edit-match.mjs';
import { resolveSpawnSpec, terminateChildProcess } from './spawn-spec.mjs';

export const DEFAULT_SEARCH_MAX_RESULTS = 50;
export const MAX_SEARCH_RESULTS = 200;
const MAX_SEARCH_LINE_CHARS = 240;
const MAX_SEARCH_OUTPUT_BYTES = 65_536;
const SEARCH_TIMEOUT_MS = 15_000;
const SEARCH_OVERFLOW_COUNT_CAP = 500;
const MAX_FALLBACK_FILE_BYTES = 2 * 1024 * 1024;
const MAX_FALLBACK_FILES = 20_000;
const FALLBACK_IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'target',
  '.next',
  '.turbo',
  '__pycache__',
  '.venv',
  'venv',
]);

function textResult(text, isError = false) {
  return isError ? { content: [{ type: 'text', text }], isError: true } : { content: [{ type: 'text', text }] };
}

function validatePathArg(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
    return { error: 'path must be a non-empty string without NUL bytes.' };
  }
  return { resolved: resolve(rawPath) };
}

function isPositiveInt(value) {
  return Number.isSafeInteger(value) && value >= 1;
}

export function createBoundedCollector(capBytes) {
  const chunks = [];
  let collectedBytes = 0;
  let truncated = false;
  return {
    push(chunk) {
      if (!chunk || chunk.length === 0) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (collectedBytes >= capBytes) {
        truncated = true;
        return;
      }
      const remaining = capBytes - collectedBytes;
      if (buf.length <= remaining) {
        chunks.push(buf);
        collectedBytes += buf.length;
      } else {
        chunks.push(buf.subarray(0, remaining));
        collectedBytes += remaining;
        truncated = true;
      }
    },
    text() {
      const base = Buffer.concat(chunks).toString('utf8');
      return truncated ? `${base}\n[output truncated at ${capBytes} bytes]` : base;
    },
  };
}

function truncateSearchLine(line) {
  const clean = line.replace(/\r?\n$/, '');
  return clean.length > MAX_SEARCH_LINE_CHARS ? `${clean.slice(0, MAX_SEARCH_LINE_CHARS)}…` : clean;
}

function toDisplayPath(rawPath, resolved, isFile) {
  if (isFile) return basename(resolved);
  return relative(resolved, resolve(rawPath)).replace(/\\/g, '/') || basename(rawPath);
}

function hasIgnoredNestedSegment(displayPath) {
  const parts = displayPath.split('/');
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (!seg) continue;
    if (seg.startsWith('.')) return true;
    if (i < parts.length - 1 && FALLBACK_IGNORED_DIRS.has(seg)) return true;
  }
  return false;
}

const MAX_GLOB_BRACES = 64;
const MAX_GLOB_DEPTH = 4;
const MAX_SEARCH_REGEX_LENGTH = 2048;

function expandGlobBraces(pattern) {
  let depth = 0;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '{') {
      depth += 1;
      if (depth > MAX_GLOB_DEPTH) {
        throw new Error(`Glob pattern is too complex (max ${MAX_GLOB_BRACES} brace expansions, depth ${MAX_GLOB_DEPTH}).`);
      }
    } else if (ch === '}') {
      depth = Math.max(0, depth - 1);
    }
  }

  let current = [pattern];
  while (true) {
    const next = [];
    let changed = false;
    for (const item of current) {
      const match = /\{([^{}]*)\}/.exec(item);
      if (!match) {
        if (next.length >= MAX_GLOB_BRACES) {
          throw new Error(`Glob pattern is too complex (max ${MAX_GLOB_BRACES} brace expansions, depth ${MAX_GLOB_DEPTH}).`);
        }
        next.push(item);
        continue;
      }
      changed = true;
      const prefix = item.slice(0, match.index);
      const suffix = item.slice(match.index + match[0].length);
      const parts = match[1].split(',');
      if (next.length + parts.length > MAX_GLOB_BRACES) {
        throw new Error(`Glob pattern is too complex (max ${MAX_GLOB_BRACES} brace expansions, depth ${MAX_GLOB_DEPTH}).`);
      }
      for (const part of parts) {
        next.push(`${prefix}${part}${suffix}`);
      }
    }
    current = next;
    if (!changed) return current;
  }
}

function tokenizeGlobBranch(branch) {
  const tokens = [];
  const push = token => {
    const prev = tokens[tokens.length - 1];
    if (prev) {
      if (token.kind === 'anydir' && (prev.kind === 'anydir' || prev.kind === 'any')) return;
      if (token.kind === 'any' && prev.kind === 'any') return;
      if (token.kind === 'any' && prev.kind === 'anydir') {
        tokens[tokens.length - 1] = token;
        return;
      }
      if (token.kind === 'star' && prev.kind === 'star') return;
    }
    tokens.push(token);
  };
  for (let i = 0; i < branch.length; i++) {
    const ch = branch[i];
    if (ch === '*') {
      if (branch[i + 1] === '*') {
        if (branch[i + 2] === '/') {
          push({ kind: 'anydir' });
          i += 2;
        } else {
          push({ kind: 'any' });
          i += 1;
        }
      } else {
        push({ kind: 'star' });
      }
    } else if (ch === '?') {
      push({ kind: 'qmark' });
    } else {
      push({ kind: 'lit', ch });
    }
  }
  return tokens;
}

function matchGlobTokens(tokens, target) {
  const len = target.length;
  let prev = new Uint8Array(len + 1);
  let curr = new Uint8Array(len + 1);
  prev[0] = 1;

  for (let t = 0; t < tokens.length; t++) {
    const tok = tokens[t];
    curr.fill(0);
    if (tok.kind === 'lit') {
      const ch = tok.ch;
      for (let j = 1; j <= len; j++) {
        if (prev[j - 1] && target[j - 1] === ch) curr[j] = 1;
      }
    } else if (tok.kind === 'qmark') {
      for (let j = 1; j <= len; j++) {
        if (prev[j - 1] && target[j - 1] !== '/') curr[j] = 1;
      }
    } else if (tok.kind === 'star') {
      curr[0] = prev[0];
      for (let j = 1; j <= len; j++) {
        if (prev[j] || (curr[j - 1] && target[j - 1] !== '/')) curr[j] = 1;
      }
    } else if (tok.kind === 'any') {
      curr[0] = prev[0];
      for (let j = 1; j <= len; j++) {
        if (prev[j] || curr[j - 1]) curr[j] = 1;
      }
    } else if (tok.kind === 'anydir') {
      let seenTrue = prev[0];
      curr[0] = prev[0];
      for (let j = 1; j <= len; j++) {
        if (prev[j] || (seenTrue && target[j - 1] === '/')) curr[j] = 1;
        if (prev[j]) seenTrue = 1;
      }
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[len] === 1;
}

function compileGlobMatcher(rawGlob) {
  if (!rawGlob) return () => true;
  let pattern = rawGlob;
  let negated = false;
  if (pattern.startsWith('!')) {
    negated = true;
    pattern = pattern.slice(1);
  }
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
  if (ch === '*' || ch === '+') {
    const end = pos + 1 + (pattern[pos + 1] === '?' || pattern[pos + 1] === '+' ? 1 : 0);
    return { isRepeat: true, end };
  }
  if (ch === '?') {
    const end = pos + 1 + (pattern[pos + 1] === '?' || pattern[pos + 1] === '+' ? 1 : 0);
    return { isRepeat: false, end };
  }
  if (ch === '{') {
    const m = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(pos));
    if (m) {
      const min = Number(m[1]);
      const hasComma = m[0].includes(',');
      const isUnbounded = hasComma && m[2] === '';
      const max = hasComma ? (isUnbounded ? Infinity : Number(m[2])) : min;
      const baseEnd = pos + m[0].length;
      const end = baseEnd + (pattern[baseEnd] === '?' || pattern[baseEnd] === '+' ? 1 : 0);
      return { isRepeat: isUnbounded || max > min, end };
    }
  }
  return null;
}

function branchesCanOverlap(branches) {
  if (branches.length < 2) return false;
  const normalized = branches.map(b => b.trim());
  for (let i = 0; i < normalized.length; i++) {
    const a = normalized[i];
    if (!a) return true;
    const aWild = /[.\\[\]()*+?{^$]/.test(a);
    for (let j = i + 1; j < normalized.length; j++) {
      const b = normalized[j];
      if (!b) return true;
      const bWild = /[.\\[\]()*+?{^$]/.test(b);
      if (a === b || a.startsWith(b) || b.startsWith(a)) return true;
      if (aWild || bWild) return true;
    }
  }
  return false;
}

function hasCatastrophicBacktracking(pattern) {
  const stack = [{ hasRepeat: false, branches: [''] }];
  let inCharClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    const frame = stack[stack.length - 1];
    if (inCharClass) {
      if (ch === '\\') {
        frame.branches[frame.branches.length - 1] += pattern.slice(i, i + 2);
        i += 1;
        continue;
      }
      frame.branches[frame.branches.length - 1] += ch;
      if (ch === ']') {
        inCharClass = false;
        const q = parseQuantifier(pattern, i + 1);
        if (q) {
          if (q.isRepeat) frame.hasRepeat = true;
          frame.branches[frame.branches.length - 1] += pattern.slice(i + 1, q.end);
          i = q.end - 1;
        }
      }
      continue;
    }
    if (ch === '\\') {
      frame.branches[frame.branches.length - 1] += pattern.slice(i, i + 2);
      i += 1;
      const q = parseQuantifier(pattern, i + 1);
      if (q) {
        if (q.isRepeat) frame.hasRepeat = true;
        frame.branches[frame.branches.length - 1] += pattern.slice(i + 1, q.end);
        i = q.end - 1;
      }
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      frame.branches[frame.branches.length - 1] += ch;
      continue;
    }
    if (ch === '(') {
      let next = i + 1;
      if (pattern[next] === '?') {
        if (pattern[next + 1] === ':' || pattern[next + 1] === '=' || pattern[next + 1] === '!') {
          next += 2;
        } else if (pattern[next + 1] === '<') {
          if (pattern[next + 2] === '=' || pattern[next + 2] === '!') {
            next += 3;
          } else {
            const close = pattern.indexOf('>', next + 2);
            if (close !== -1) next = close + 1;
          }
        }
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
        if (closed.hasRepeat || branchesCanOverlap(closed.branches)) {
          return true;
        }
        parent.hasRepeat = true;
      } else if (closed.hasRepeat) {
        parent.hasRepeat = true;
      }
      if (q) {
        i = q.end - 1;
      }
      continue;
    }
    frame.branches[frame.branches.length - 1] += ch;
    const q = parseQuantifier(pattern, i + 1);
    if (q) {
      if (q.isRepeat) frame.hasRepeat = true;
      frame.branches[frame.branches.length - 1] += pattern.slice(i + 1, q.end);
      i = q.end - 1;
    }
  }
  return false;
}

function formatSearchResult({ query, resolved, glob, hits, totalMatches, filesCount, overflowCapped, timedOut }) {
  const scope = glob ? ` (${glob})` : '';
  if (totalMatches === 0) {
    return textResult(`[search ${JSON.stringify(query)} in ${resolved}${scope} · 0 matches]\nNo matches found.`);
  }

  const totalLabel = overflowCapped ? `${totalMatches}+` : String(totalMatches);
  const filesLabel = `${filesCount}${overflowCapped ? '+' : ''}`;
  const matchWord = totalMatches === 1 ? 'match' : 'matches';
  const fileWord = filesCount === 1 ? 'file' : 'files';
  const timeoutNote = timedOut ? ` (search timed out after ${SEARCH_TIMEOUT_MS}ms; partial results shown)` : '';

  const buildHeader = emittedCount =>
    `[search ${JSON.stringify(query)} in ${resolved}${scope} · ${emittedCount} of ${totalLabel} ${matchWord} across ${filesLabel} ${fileWord}]`;

  const buildFooter = (emittedCount, byteCapped) => {
    if (byteCapped) {
      return `\n[truncated at ${MAX_SEARCH_OUTPUT_BYTES} bytes (${emittedCount} matches shown) — narrow query, path, or glob]${timeoutNote}`;
    }
    if (totalMatches > emittedCount) {
      return `\n[truncated at ${emittedCount} of ${totalLabel} matches — narrow query, path, or glob, or raise max_results (max ${MAX_SEARCH_RESULTS})]${timeoutNote}`;
    }
    return timeoutNote ? `\n[${timeoutNote.trim().slice(1, -1)}]` : '';
  };

  // Reserve budget for header and worst-case footer so the final output stays <= MAX_SEARCH_OUTPUT_BYTES.
  const reserveBytes =
    Buffer.byteLength(buildHeader(hits.length), 'utf8') + Buffer.byteLength(buildFooter(hits.length, true), 'utf8');
  const emitted = [];
  let bodyBytes = 0;
  let byteCapped = false;

  for (const hit of hits) {
    let line = `${hit.displayPath}:${hit.lineNum}: ${hit.snippet}`;
    let lineBytes = Buffer.byteLength(line, 'utf8') + (emitted.length > 0 ? 1 : 0);
    if (emitted.length === 0) {
      const available = Math.max(0, MAX_SEARCH_OUTPUT_BYTES - reserveBytes);
      if (lineBytes > available) {
        const prefix = `${hit.displayPath}:${hit.lineNum}: `;
        const snippetBudget = Math.max(0, available - Buffer.byteLength(prefix, 'utf8') - Buffer.byteLength('…', 'utf8'));
        let snippet = hit.snippet;
        while (snippet.length > 0 && Buffer.byteLength(snippet, 'utf8') > snippetBudget) {
          snippet = snippet.slice(0, -1);
        }
        line = `${prefix}${snippet}…`;
        lineBytes = Buffer.byteLength(line, 'utf8');
      }
      emitted.push(line);
      bodyBytes += lineBytes;
      continue;
    }
    if (bodyBytes + lineBytes + reserveBytes > MAX_SEARCH_OUTPUT_BYTES) {
      byteCapped = true;
      break;
    }
    emitted.push(line);
    bodyBytes += lineBytes;
  }

  const header = buildHeader(emitted.length);
  const footer = buildFooter(emitted.length, byteCapped);
  return textResult(`${header}\n${emitted.join('\n')}${footer}`);
}

const DEFAULT_RG_IGNORE_GLOB = `!{${[...FALLBACK_IGNORED_DIRS].join(',')}}/**`;

async function runRipgrepSearch({ query, resolved, isFile, glob, caseSensitive, fixedStrings, maxResults, sanitizeEnv }) {
  const rgCwd = isFile ? dirname(resolved) : resolved;
  const rgTarget = isFile ? basename(resolved) : '.';
  const rgArgs = [
    '--json',
    '--line-number',
    '--no-messages',
    '--crlf',
    '--max-filesize',
    '2M',
    '--max-columns',
    '500',
    '--max-columns-preview',
    '--sort',
    'path',
    ...(caseSensitive ? [] : ['--ignore-case']),
    ...(fixedStrings ? ['--fixed-strings'] : []),
    ...(glob ? [`--glob=${glob}`] : []),
    ...(!isFile ? ['--glob', DEFAULT_RG_IGNORE_GLOB] : []),
    '--',
    query,
    rgTarget,
  ];

  const env = typeof sanitizeEnv === 'function' ? sanitizeEnv(process.env) : process.env;
  let spec;
  try {
    spec = resolveSpawnSpec('rg', rgArgs, { env, cwd: rgCwd });
  } catch (err) {
    return { fallback: true, error: err };
  }

  return new Promise(resolvePromise => {
    let settled = false;
    let stoppedEarly = false;
    let timedOut = false;
    let stdoutBuf = '';
    const stderrCap = createBoundedCollector(4096);
    const hits = [];
    const filesSet = new Set();
    let totalMatches = 0;
    let overflowCapped = false;
    let timer;

    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(result);
    };

    let child;
    try {
      child = spawn(spec.command, spec.args, {
        env,
        cwd: rgCwd,
        detached: process.platform !== 'win32',
        windowsHide: true,
        ...spec.options,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      finish({ fallback: true, error: err });
      return;
    }

    const stopChild = () => {
      if (stoppedEarly) return;
      stoppedEarly = true;
      try {
        terminateChildProcess(child, { force: true });
      } catch {
        // ignore
      }
    };

    const processLine = rawLine => {
      if (!rawLine || overflowCapped) return;
      let msg;
      try {
        msg = JSON.parse(rawLine);
      } catch {
        return;
      }
      if (msg?.type !== 'match') return;
      const rawPath = msg.data?.path?.text;
      const lineText = msg.data?.lines?.text;
      const lineNum = msg.data?.line_number;
      if (typeof rawPath !== 'string' || typeof lineText !== 'string' || !Number.isSafeInteger(lineNum)) {
        return;
      }
      const displayPath = toDisplayPath(resolve(rgCwd, rawPath), resolved, isFile);
      if (!isFile && hasIgnoredNestedSegment(displayPath)) return;

      totalMatches += 1;
      if (totalMatches > SEARCH_OVERFLOW_COUNT_CAP) {
        totalMatches = SEARCH_OVERFLOW_COUNT_CAP;
        overflowCapped = true;
        stopChild();
        return;
      }
      filesSet.add(displayPath);
      if (hits.length < maxResults) {
        hits.push({ displayPath, lineNum, snippet: truncateSearchLine(lineText) });
      }
    };

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', chunk => {
      if (overflowCapped || timedOut) return;
      stdoutBuf += chunk;
      let start = 0;
      let nl = stdoutBuf.indexOf('\n', start);
      while (nl !== -1) {
        const line = stdoutBuf.slice(start, nl);
        start = nl + 1;
        processLine(line);
        if (overflowCapped || timedOut) {
          stdoutBuf = '';
          return;
        }
        nl = stdoutBuf.indexOf('\n', start);
      }
      if (start > 0) stdoutBuf = stdoutBuf.slice(start);
    });

    child.stderr?.on('data', chunk => stderrCap.push(chunk));

    timer = setTimeout(() => {
      timedOut = true;
      stopChild();
      finish(
        formatSearchResult({
          query,
          resolved,
          glob,
          hits,
          totalMatches,
          filesCount: filesSet.size,
          overflowCapped,
          timedOut: true,
        }),
      );
    }, SEARCH_TIMEOUT_MS);
    timer.unref?.();

    child.once('error', err => {
      if (err?.code === 'ENOENT') {
        finish({ fallback: true, error: err });
        return;
      }
      finish(textResult(`Search failed: ${err?.message ?? String(err)}`, true));
    });

    child.once('close', (code, signal) => {
      if (timedOut) return;
      if (!overflowCapped && stdoutBuf.length > 0) {
        processLine(stdoutBuf);
        stdoutBuf = '';
      }
      if (stoppedEarly || code === 0 || code === 1) {
        finish(
          formatSearchResult({
            query,
            resolved,
            glob,
            hits,
            totalMatches,
            filesCount: filesSet.size,
            overflowCapped,
            timedOut: false,
          }),
        );
        return;
      }
      const errText = stderrCap.text().trim() || `ripgrep exited with ${code !== null ? code : signal || 'error'}`;
      finish(textResult(`Search failed: ${errText}`, true));
    });
  });
}

const SEARCH_PROBE_BUF = Buffer.allocUnsafe(8192);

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
  let regex;
  let multilineRegex;
  try {
    regex = new RegExp(source, caseSensitive ? '' : 'i');
    multilineRegex = new RegExp(source, (caseSensitive ? '' : 'i') + 'm');
  } catch (err) {
    return textResult(`Invalid search regex: ${err?.message ?? String(err)}`, true);
  }
  const hasDollarAnchor = !fixedStrings && source.includes('$');

  let matchesGlob;
  try {
    matchesGlob = compileGlobMatcher(glob);
  } catch (err) {
    return textResult(err?.message ?? String(err), true);
  }
  const deadline = Date.now() + SEARCH_TIMEOUT_MS;
  const hits = [];
  const filesSet = new Set();
  let totalMatches = 0;
  let overflowCapped = false;
  let timedOut = false;
  let filesScanned = 0;

  async function scanFile(filePath, displayPath) {
    if (overflowCapped || timedOut || filesScanned >= MAX_FALLBACK_FILES) return;
    if (Date.now() >= deadline) {
      timedOut = true;
      return;
    }
    if (!matchesGlob(displayPath)) return;

    let info;
    try {
      info = await stat(filePath);
    } catch {
      return;
    }
    if (!info.isFile() || info.size > MAX_FALLBACK_FILE_BYTES) return;
    filesScanned += 1;

    let handle;
    let text;
    try {
      handle = await open(filePath, 'r');
      const probeTarget = Math.min(SEARCH_PROBE_BUF.length, info.size);
      const { bytesRead: probeRead } = await handle.read(SEARCH_PROBE_BUF, 0, probeTarget, 0);
      const probe = SEARCH_PROBE_BUF.subarray(0, probeRead);
      if (probe.includes(0)) return;
      if (info.size <= SEARCH_PROBE_BUF.length && probeRead === info.size) {
        if (!isUtf8(probe)) return;
        text = probe.toString('utf8');
      } else {
        const buf = Buffer.alloc(info.size);
        if (probeRead > 0) probe.copy(buf, 0);
        let length = probeRead;
        while (length < buf.length) {
          const { bytesRead } = await handle.read(buf, length, buf.length - length, length);
          if (!bytesRead) break;
          length += bytesRead;
        }
        const data = buf.subarray(0, length);
        if (data.includes(0) || !isUtf8(data)) return;
        text = data.toString('utf8');
      }
    } catch {
      return;
    } finally {
      await handle?.close().catch(() => {});
    }

    if (!multilineRegex.test(text) && !(hasDollarAnchor && text.includes('\r'))) return;
    const lines = splitLinesPreserveCount(text);
    for (let i = 0; i < lines.length; i++) {
      if ((i & 255) === 0 && Date.now() >= deadline) {
        timedOut = true;
        return;
      }
      const line = lines[i];
      if (!regex.test(line)) continue;
      totalMatches += 1;
      if (totalMatches > SEARCH_OVERFLOW_COUNT_CAP) {
        totalMatches = SEARCH_OVERFLOW_COUNT_CAP;
        overflowCapped = true;
        return;
      }
      filesSet.add(displayPath);
      if (hits.length < maxResults) {
        hits.push({ displayPath, lineNum: i + 1, snippet: truncateSearchLine(line) });
      }
    }
  }

  async function walkDir(dirPath) {
    if (overflowCapped || timedOut || filesScanned >= MAX_FALLBACK_FILES) return;
    if (Date.now() >= deadline) {
      timedOut = true;
      return;
    }
    let entries;
    try {
      entries = await readdir(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      if (overflowCapped || timedOut || filesScanned >= MAX_FALLBACK_FILES) return;
      if (entry.isSymbolicLink() || entry.name.startsWith('.')) continue;
      const fullPath = resolve(dirPath, entry.name);
      if (entry.isDirectory()) {
        if (FALLBACK_IGNORED_DIRS.has(entry.name)) continue;
        await walkDir(fullPath);
      } else if (entry.isFile()) {
        const displayPath = toDisplayPath(fullPath, resolved, false);
        await scanFile(fullPath, displayPath);
      }
    }
  }

  if (isFile) {
    await scanFile(resolved, basename(resolved));
  } else {
    await walkDir(resolved);
  }

  return formatSearchResult({
    query,
    resolved,
    glob,
    hits,
    totalMatches,
    filesCount: filesSet.size,
    overflowCapped,
    timedOut,
  });
}

export async function runSearch(args = {}, options = {}) {
  const { query } = args;
  if (typeof query !== 'string' || query.length === 0 || query.includes('\0')) {
    return textResult('query must be a non-empty string without NUL bytes.', true);
  }
  const pathCheck = validatePathArg(args.path === undefined ? process.cwd() : args.path);
  if (pathCheck.error) return textResult(pathCheck.error, true);
  const { resolved } = pathCheck;

  let targetStat;
  try {
    targetStat = await stat(resolved);
  } catch (err) {
    return textResult(`Cannot search ${resolved}: ${err?.message ?? String(err)}`, true);
  }
  if (!targetStat.isFile() && !targetStat.isDirectory()) {
    return textResult(`Cannot search non-regular path: ${resolved}`, true);
  }

  const glob = args.glob;
  if (glob !== undefined) {
    if (typeof glob !== 'string' || !glob.trim() || glob.includes('\0') || /[\r\n]/.test(glob)) {
      return textResult('glob must be a non-empty string without NUL bytes or newlines.', true);
    }
    try {
      expandGlobBraces(glob.startsWith('!') ? glob.slice(1) : glob);
    } catch (err) {
      return textResult(err?.message ?? String(err), true);
    }
  }

  const caseSensitive = args.case_sensitive === undefined ? true : args.case_sensitive;
  if (typeof caseSensitive !== 'boolean') {
    return textResult('case_sensitive must be a boolean.', true);
  }

  const fixedStrings = args.fixed_strings === undefined ? false : args.fixed_strings;
  if (typeof fixedStrings !== 'boolean') {
    return textResult('fixed_strings must be a boolean.', true);
  }

  let maxResults = args.max_results === undefined ? DEFAULT_SEARCH_MAX_RESULTS : args.max_results;
  if (!isPositiveInt(maxResults)) {
    return textResult('max_results must be a positive integer.', true);
  }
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

  if (backend === 'node') {
    return runNodeSearch(params);
  }

  const rgResult = await runRipgrepSearch(params);
  if (rgResult?.fallback) {
    if (backend === 'rg') {
      return textResult(`Search failed: ripgrep unavailable (${rgResult.error?.message ?? 'ENOENT'})`, true);
    }
    return runNodeSearch(params);
  }
  return rgResult;
}
