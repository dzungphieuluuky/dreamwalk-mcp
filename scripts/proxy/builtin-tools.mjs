import { isUtf8 } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { chmod, lstat, mkdir, open, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import {
  alignHunkToFile,
  buildContextDiff,
  buildLineStartOffsets,
  buildStaleSnapshotPreview,
  formatAmbiguousTarget,
  formatTargetNotFound,
  formatTierNote,
  isDominantCrlf,
  lineIndexAtOffset,
  opsToDiffHunks,
  replaceSpansToDiffHunks,
  splitLinesPreserveCount,
  TIER_RANK,
} from './edit-match.mjs';
import { applyHashline, computeChainedIntervals, HashlineError, snapshotDigest, snapshots } from './hashline.mjs';
import { createBoundedCollector, DEFAULT_SEARCH_MAX_RESULTS, MAX_SEARCH_RESULTS, runSearch } from './search.mjs';
import {
  errMsg,
  isPlainObject,
  isPositiveInt,
  runChildWithTimeout,
  spawnManaged,
  textResult,
  validatePathArg,
} from './tool-utils.mjs';

export { DEFAULT_SEARCH_MAX_RESULTS, MAX_SEARCH_RESULTS };

export const DEFAULT_READ_MAX_LINES = 250;
const [MAX_READ_FILE_BYTES, DEFAULT_READ_MAX_BYTES, MAX_READ_MAX_BYTES] = [10 * 1024 * 1024, 65_536, 262_144];
const [MAX_SH_STREAM_BYTES, DEFAULT_SH_TIMEOUT_MS, MIN_SH_TIMEOUT_MS, MAX_SH_TIMEOUT_MS] = [
  131_072, 30_000, 100, 300_000,
];
const FILE_LIMIT_ERR = 'Result exceeds the 10 MiB file limit.';
const O_NONBLOCK = fsConstants.O_NONBLOCK ?? 0;

const p = (type, description, extra) => ({ type, ...extra, description });
const str = (d, e) => p('string', d, e);
const bool = d => p('boolean', d);
const int = (d, min, max) => p('integer', d, max ? { minimum: min, maximum: max } : { minimum: min });
const defTool = (name, desc, properties, required, ro, des) => ({
  name,
  description: desc,
  inputSchema: { type: 'object', properties, required },
  annotations: { readOnlyHint: ro, destructiveHint: des },
});
const HUNK_ITEM = {
  type: 'object',
  properties: { old: { type: 'string' }, new: { type: 'string' } },
  required: ['old', 'new'],
};
const maxBytesDesc = `Maximum output bytes (default ${DEFAULT_READ_MAX_BYTES}, max ${MAX_READ_MAX_BYTES}).`;
const maxResDesc = `Maximum matching lines returned (default ${DEFAULT_SEARCH_MAX_RESULTS}, max ${MAX_SEARCH_RESULTS}).`;
const shTimeoutDesc = `Timeout in milliseconds (default ${DEFAULT_SH_TIMEOUT_MS}).`;
const endDesc = '1-indexed end line (inclusive; defaults to 250 lines from start when omitted).';
const patchDesc = 'Hashline PUT N.=M:, PUT <N:, PUT >N:, PUT >$: with + lines, or CUT N.=M.';
const searchDesc =
  'Search text files by regex or literal query, returning bounded path:line:snippet hits (default 50, max 200).';

export const BUILTIN_TOOLS = [
  defTool(
    'read',
    'Read a text file with 1-indexed line numbers and optional start/end line range.',
    {
      path: str('Path to the file to read.'),
      start: int('1-indexed start line (inclusive).', 1),
      end: int(endDesc, 1),
      hashline: bool('Include a snapshot tag and track fully returned lines.'),
      max_bytes: int(maxBytesDesc, 1, MAX_READ_MAX_BYTES),
    },
    ['path'],
    true,
    false,
  ),
  defTool(
    'edit',
    'Create, append, or edit a file using exact text or snapshot line ranges.',
    {
      path: str('Path to the file to edit or write.'),
      mode: str('Edit mode (default: replace).', { enum: ['replace', 'write', 'append', 'hashline'] }),
      snapshot: str('Tag from a hashline read.', { pattern: '^[A-F0-9]{12}$' }),
      patch: str(patchDesc),
      old: str('Exact text to replace (single-hunk replace mode).'),
      new: str('Replacement text (empty string deletes old).'),
      edits: p('array', 'Non-overlapping list of { old, new } hunks applied atomically.', { items: HUNK_ITEM }),
      replace_all: bool('Replace all occurrences of old (single-hunk mode).'),
      content: str('File content for write or append mode.'),
    },
    ['path'],
    false,
    false,
  ),
  defTool(
    'sh',
    'Execute a shell command with bounded stdout/stderr and timeout.',
    {
      command: str('Shell command to execute.'),
      timeout_ms: int(shTimeoutDesc, MIN_SH_TIMEOUT_MS, MAX_SH_TIMEOUT_MS),
      cwd: str('Working directory for the command.'),
      shell: str('Optional shell executable override.'),
    },
    ['command'],
    false,
    true,
  ),
  defTool(
    'search',
    searchDesc,
    {
      query: str('Regex pattern (or literal string when fixed_strings is true).'),
      path: str('File or directory to search (default: current working directory).'),
      glob: str('Optional glob filter (supports braces and leading ! negation).'),
      case_sensitive: bool('Case-sensitive matching (default: true).'),
      fixed_strings: bool('Treat query as a literal string (default: false).'),
      max_results: int(maxResDesc, 1, MAX_SEARCH_RESULTS),
    },
    ['query'],
    true,
    false,
  ),
];

const fileChanged = r => new HashlineError('EDIT_FILE_CHANGED', `${r} Read the file again and rebuild the patch.`);

const editFailure = error => ({ ...textResult(error.message, true), structuredContent: error.structuredContent });

async function atomicWriteFile(filePath, content, expected) {
  let targetPath = expected?.target ?? filePath;
  let existingMode;
  if (expected) {
    existingMode = Number(expected.version.mode & 0o7777n);
  } else {
    try {
      targetPath = await realpath(filePath);
      const targetStat = await stat(targetPath);
      if (!targetStat.isFile()) throw new Error(`Cannot write non-regular file: ${targetPath}`);
      existingMode = targetStat.mode & 0o7777;
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
  }
  const tmpPath = resolve(dirname(targetPath), `.dw-tmp-${randomUUID()}`);
  let createdTmp = false;
  try {
    const tmp = await open(tmpPath, 'wx', expected ? 0o600 : 0o666);
    createdTmp = true;
    try {
      await writeFile(tmp, content, 'utf8');
    } finally {
      await tmp.close();
    }
    if (existingMode !== undefined && process.platform !== 'win32') await chmod(tmpPath, existingMode);
    if (expected) {
      const current = await loadTextFile(targetPath, 'edit');
      const resolved = await realpath(filePath).catch(() => null);
      const version = await lstat(targetPath, { bigint: true }).catch(() => null);
      if (
        current !== expected.original ||
        resolved !== targetPath ||
        !version ||
        ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].some(k => version[k] !== expected.version[k])
      )
        throw fileChanged('File changed during editing.');
    }
    await rename(tmpPath, targetPath);
  } catch (err) {
    if (createdTmp) await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

function checkReadableStat(info, resolved, allowDir) {
  if (allowDir && info.isDirectory()) return textResult(`Cannot read directory: ${resolved}`, true);
  if (!info.isFile()) return textResult(`Cannot read non-regular file: ${resolved}`, true);
  if (info.size > MAX_READ_FILE_BYTES) {
    return textResult(`File too large (${info.size} bytes; max ${MAX_READ_FILE_BYTES}): ${resolved}`, true);
  }
  return null;
}

async function loadTextFile(resolved, mode) {
  let handle;
  try {
    const statErr = checkReadableStat(await stat(resolved), resolved, true);
    if (statErr) return statErr;
    handle = await open(resolved, fsConstants.O_RDONLY | O_NONBLOCK);
    const fdStat = await handle.stat();
    const fdErr = checkReadableStat(fdStat, resolved, false);
    if (fdErr) return fdErr;

    // Read size + 1 to detect growth after stat.
    const bytes = Buffer.alloc(fdStat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== fdStat.size) return textResult(`File changed while reading: ${resolved}`, true);
    const data = bytes.subarray(0, length);
    if (data.includes(0)) return textResult(`Cannot read binary file: ${resolved}`, true);
    if (!isUtf8(data)) return textResult(`Cannot ${mode} invalid UTF-8: ${resolved}`, true);
    return data.toString('utf8');
  } catch (err) {
    return textResult(`Cannot read ${resolved}: ${errMsg(err)}`, true);
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function runRead(args = {}) {
  const { error, resolved } = validatePathArg(args.path);
  if (error) return textResult(error, true);

  const { start = 1, end, hashline = false, max_bytes: rawMaxBytes = DEFAULT_READ_MAX_BYTES } = args;
  const argErr = !isPositiveInt(start)
    ? 'start must be a positive integer.'
    : end !== undefined && (!isPositiveInt(end) || end < start)
      ? 'end must be a positive integer >= start.'
      : !isPositiveInt(rawMaxBytes)
        ? 'max_bytes must be a positive integer.'
        : typeof hashline !== 'boolean'
          ? 'hashline must be a boolean.'
          : null;
  if (argErr) return textResult(argErr, true);
  const maxBytes = Math.min(rawMaxBytes, MAX_READ_MAX_BYTES);

  const source = hashline ? await realpath(resolved).catch(err => ({ err })) : resolved;
  if (source?.err) return textResult(`Cannot read ${resolved}: ${source.err.message}`, true);
  const raw = await loadTextFile(source, hashline ? 'snapshot' : 'read');
  if (typeof raw !== 'string') return raw;

  const allLines = splitLinesPreserveCount(raw);
  const [totalLines, lineCapped, lastTarget] = [
    allLines.length,
    end === undefined && allLines.length >= start + DEFAULT_READ_MAX_LINES,
    Math.min(end ?? start + DEFAULT_READ_MAX_LINES - 1, allLines.length),
  ];
  const outLines = [];
  let [bytesUsed, lastEmitted, truncated] = [0, start - 1, false];
  for (let ln = start; ln <= lastTarget; ln++) {
    const formatted = `${ln}: ${allLines[ln - 1]}`;
    const lineBytes = Buffer.byteLength(formatted, 'utf8') + (outLines.length ? 1 : 0);
    if (!outLines.length && lineBytes > maxBytes)
      return textResult(`Line ${ln} exceeds max_bytes (${maxBytes}). Raise max_bytes to read this line.`, true);
    if (outLines.length && bytesUsed + lineBytes > maxBytes) {
      truncated = true;
      break;
    }
    outLines.push(formatted);
    bytesUsed += lineBytes;
    lastEmitted = ln;
  }
  let label = resolved;
  if (hashline) {
    try {
      label += '#' + snapshots.issue(source, snapshotDigest(source, raw), start, lastEmitted);
    } catch (err) {
      return textResult(err.message, true);
    }
  }
  if (!totalLines) return textResult(`[${label} · lines 0-0 of 0]\n`);
  if (start > totalLines)
    return textResult(`[${label} · lines ${start}-${start} of ${totalLines}]\n(start exceeds file length)`);
  const suffix = truncated
    ? `\n[truncated at ${maxBytes} bytes — continue with start: ${lastEmitted + 1}]`
    : lineCapped
      ? `\n[truncated at ${DEFAULT_READ_MAX_LINES} lines — continue with start: ${lastEmitted + 1}]`
      : '';
  return textResult(`[${label} · lines ${start}-${lastEmitted} of ${totalLines}]\n${outLines.join('\n')}${suffix}`);
}

const pendingEdits = new Map();

async function runEdit(args = {}) {
  const { error, resolved } = validatePathArg(args.path);
  if (error) return textResult(error, true);
  const target = await realpath(resolved).catch(() => null);
  if (!target && args.mode === 'hashline') return editFailure(fileChanged('The file is no longer available.'));
  const key = target ?? resolved;
  const task = (pendingEdits.get(key) ?? Promise.resolve()).then(() => editFile(resolved, target, args));
  pendingEdits.set(key, task);
  try {
    return await task;
  } finally {
    if (pendingEdits.get(key) === task) pendingEdits.delete(key);
  }
}

async function applyReplaceSpans(resolved, original, spansAsc, unitLabel, tier, score) {
  let nextContent = original;
  for (let i = spansAsc.length - 1; i >= 0; i--) {
    const h = spansAsc[i];
    nextContent = nextContent.slice(0, h.start) + h.replacement + nextContent.slice(h.end);
  }
  try {
    await atomicWriteFile(resolved, nextContent);
  } catch (err) {
    return textResult(`Failed to write ${resolved}: ${errMsg(err)}`, true);
  }
  const { diff, added, removed, totalLines } = buildContextDiff(
    original,
    nextContent,
    replaceSpansToDiffHunks(original, nextContent, spansAsc),
  );
  return textResult(
    `Edited ${resolved} (${spansAsc.length} ${unitLabel}${spansAsc.length === 1 ? '' : 's'}, +${added}/-${removed}, ${totalLines} lines${formatTierNote(tier, score)}).\n${diff}`,
  );
}

async function editHashline(resolved, target, args) {
  try {
    if (Object.keys(args).some(k => !['mode', 'path', 'snapshot', 'patch'].includes(k))) {
      throw new HashlineError('EDIT_INVALID_PATCH', 'Hashline accepts only path, mode, snapshot and patch.');
    }
    const entry = snapshots.get(args.snapshot);
    if (!entry || entry.path !== target)
      throw new HashlineError('EDIT_UNKNOWN_SNAPSHOT', 'Read this file again with hashline enabled.');
    const version = await lstat(target, { bigint: true }).catch(() => null);
    if (!version?.isFile()) throw fileChanged('The target is no longer a regular file.');
    const original = await loadTextFile(target, 'edit');
    if (typeof original !== 'string') throw fileChanged(original.content[0].text);
    const digest = snapshotDigest(target, original);
    if (digest !== entry.digest) {
      const currentSnapshot = digest.slice(0, 12);
      const err = new HashlineError(
        'EDIT_STALE_SNAPSHOT',
        `File changed from ${args.snapshot} to ${currentSnapshot}. Read the affected lines again and rebuild the patch.`,
        { expectedSnapshot: args.snapshot, currentSnapshot },
      );
      err.message += `\n${buildStaleSnapshotPreview(original, args.patch)}`;
      throw err;
    }
    const { content, ops } = applyHashline(original, args.patch, entry.intervals);
    if (Buffer.byteLength(content) > MAX_READ_FILE_BYTES) {
      throw new HashlineError('EDIT_INVALID_PATCH', FILE_LIMIT_ERR);
    }
    const { diff, added, removed, totalLines, shownIntervals } = buildContextDiff(
      original,
      content,
      opsToDiffHunks(ops),
    );
    const newDigest = snapshotDigest(target, content);
    const tag = newDigest.slice(0, 12);
    await atomicWriteFile(resolved, content, { original, target, version });
    const nextIntervals = computeChainedIntervals(entry.intervals, ops, totalLines, shownIntervals);
    if (nextIntervals.length) for (const [a, b] of nextIntervals) snapshots.issue(target, newDigest, a, b);
    else if (!totalLines || !snapshots.get(tag)) snapshots.issue(target, newDigest, 1, 0);
    const shift = ops.find(op => op.payload.length !== op.end - op.start);
    const delta = ops.reduce((sum, op) => sum + op.payload.length - (op.end - op.start), 0);
    const chainNote = shift
      ? `Snapshot #${tag} active for shown context and unshifted lines above line ${shift.start + 1}; lines below shifted by ${delta >= 0 ? '+' : ''}${delta} — reread before editing unseen lines below.`
      : `Snapshot #${tag} active for follow-up edits.`;
    return textResult(
      `Edited ${resolved}#${tag} (${ops.length} hunk${ops.length === 1 ? '' : 's'}, +${added}/-${removed}, ${totalLines} lines). ${chainNote}\n${diff}`,
    );
  } catch (err) {
    return editFailure(
      err instanceof HashlineError ? err : new HashlineError('EDIT_WRITE_FAILED', `Atomic edit failed. ${err.message}`),
    );
  }
}

async function editFile(resolved, target, args) {
  const mode = args.mode ?? 'replace';
  if (mode === 'hashline') return editHashline(resolved, target, args);
  if (args.patch !== undefined || args.snapshot !== undefined)
    return editFailure(new HashlineError('EDIT_INVALID_PATCH', 'snapshot and patch require hashline mode.'));
  if (mode !== 'replace' && mode !== 'write' && mode !== 'append') {
    return textResult(`Invalid edit mode: ${String(mode)}. Expected replace, write, append, or hashline.`, true);
  }

  if (mode === 'write' || mode === 'append') {
    if (typeof args.content !== 'string') return textResult(`content must be a string in ${mode} mode.`, true);
    const [byteLen, lines] = [Buffer.byteLength(args.content, 'utf8'), splitLinesPreserveCount(args.content).length];
    if (byteLen > MAX_READ_FILE_BYTES) return textResult(FILE_LIMIT_ERR, true);
    if (mode === 'write') {
      try {
        await mkdir(dirname(resolved), { recursive: true });
        await atomicWriteFile(resolved, args.content);
        return textResult(`Wrote ${resolved} (${byteLen} bytes, ${lines} lines).`);
      } catch (err) {
        return textResult(`Failed to write ${resolved}: ${errMsg(err)}`, true);
      }
    }
    const appendErr = info =>
      !info.isFile()
        ? `Cannot append to non-regular file: ${resolved}`
        : info.size + byteLen > MAX_READ_FILE_BYTES
          ? FILE_LIMIT_ERR
          : null;
    let targetPath = resolved;
    let handle;
    try {
      try {
        targetPath = await realpath(resolved);
        const pre = appendErr(await stat(targetPath));
        if (pre) return textResult(pre, true);
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
      await mkdir(dirname(resolved), { recursive: true });
      handle = await open(
        targetPath,
        fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | O_NONBLOCK,
        0o666,
      );
      const post = appendErr(await handle.stat());
      if (post) return textResult(post, true);
      await handle.writeFile(args.content, 'utf8');
      return textResult(`Appended ${byteLen} bytes (${lines} lines) to ${resolved}.`);
    } catch (err) {
      return textResult(
        err?.code === 'ENXIO'
          ? `Cannot append to non-regular file: ${resolved}`
          : `Failed to append to ${resolved}: ${errMsg(err)}`,
        true,
      );
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  const original = await loadTextFile(resolved, 'edit');
  if (typeof original !== 'string') return original;
  const dominantCrlf = isDominantCrlf(original);

  if (Array.isArray(args.edits)) {
    if (!args.edits.length) return textResult('edits must be a non-empty array of { old, new } objects.', true);
    const planned = [];
    let [worstTier, worstScore] = ['exact', 1];
    for (let i = 0; i < args.edits.length; i++) {
      const hunk = args.edits[i];
      if (!isPlainObject(hunk) || typeof hunk.old !== 'string' || !hunk.old || typeof hunk.new !== 'string') {
        return textResult(
          `Invalid edit hunk at index ${i}: old must be non-empty string and new must be string.`,
          true,
        );
      }
      const aligned = alignHunkToFile(original, hunk.old, hunk.new, dominantCrlf, { allowFuzzy: true });
      if (aligned.ambiguousCandidates?.length || aligned.matches.length > 1)
        return formatAmbiguousTarget(original, aligned, i);
      if (!aligned.matches.length) return formatTargetNotFound(original, hunk.old, i);
      const score = aligned.score ?? 1;
      if (TIER_RANK[aligned.tier] > TIER_RANK[worstTier]) [worstTier, worstScore] = [aligned.tier, score];
      else if (aligned.tier === 'fuzzy' && score < worstScore) worstScore = score;
      const { start, end, replacement } = aligned.matches[0];
      planned.push({ index: i, start, end, replacement });
    }
    const sortedAsc = planned.sort((a, b) => a.start - b.start);
    const totalLinesBefore = splitLinesPreserveCount(original).length;
    const beforeOffsets = buildLineStartOffsets(original);
    const lineOf = off => lineIndexAtOffset(beforeOffsets, totalLinesBefore, off) + 1;
    for (let i = 1; i < sortedAsc.length; i++) {
      const [prev, curr] = [sortedAsc[i - 1], sortedAsc[i]];
      if (curr.start < prev.end) {
        const range = h => `${lineOf(h.start)}-${lineOf(Math.max(h.start, h.end - 1))}`;
        return {
          ...textResult(
            `EDIT_OVERLAP: Overlapping edit hunks (${prev.index} at lines ${range(prev)} and ${curr.index} at lines ${range(curr)}). No changes were written.`,
            true,
          ),
          structuredContent: { code: 'EDIT_OVERLAP' },
        };
      }
    }
    return applyReplaceSpans(resolved, original, sortedAsc, 'hunk', worstTier, worstScore);
  }

  if (typeof args.old !== 'string' || !args.old || typeof args.new !== 'string') {
    return textResult('Replace mode requires non-empty string old and string new (or edits array).', true);
  }
  const aligned = alignHunkToFile(original, args.old, args.new, dominantCrlf, { allowFuzzy: !args.replace_all });
  if (aligned.ambiguousCandidates?.length || (aligned.matches.length > 1 && !args.replace_all)) {
    return formatAmbiguousTarget(original, aligned, null);
  }
  if (aligned.matches.length === 0) return formatTargetNotFound(original, args.old, null);
  return applyReplaceSpans(resolved, original, aligned.matches, 'replacement', aligned.tier, aligned.score);
}

function chooseShell(command, customShell) {
  const custom = typeof customShell === 'string' ? customShell.trim() : '';
  const shellCmd = custom || (process.platform === 'win32' ? 'powershell.exe' : '/bin/sh');
  const base = basename(shellCmd).toLowerCase();
  if (base.includes('powershell') || base.includes('pwsh'))
    return [shellCmd, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command]];
  return [shellCmd, base === 'cmd' || base === 'cmd.exe' ? ['/d', '/c', command] : ['-c', command]];
}

const SENSITIVE_ENV_KEY_RE =
  /(?:^|_)(?:SECRET|PASSWORD|PASSWD|PASSPHRASE|TOKEN|AUTHTOKEN|CREDENTIAL|CREDENTIALS|COOKIE|COOKIES|AUTHORIZATION|AUTH_?HEADER|AUTH_?KEY|AUTH_?SECRET|BASIC_AUTH|API_?KEY|ACCESS_KEY|SECRET_KEY|PRIVATE_KEY|SIGNING_KEY|ENCRYPTION_KEY|MASTER_KEY|SERVICE_ROLE_KEY|CLIENT_KEY|APP_KEY|SSH_KEY|PAT)(?:$|_)|(?:^|_)(?:OPENAI|ANTHROPIC|STRIPE|GITHUB|GITLAB|JWT|WEBHOOK|OAUTH)_KEY$|(?:^|_)WEBHOOK_URL$|(?:^|_)DSN$|__AUTH$/i;

const SENSITIVE_ENV_VALUE_RE =
  /(?:^[a-z][a-z0-9+.-]*:\/\/[^/\s@]*:[^/\s@]+@|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|^(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|sk-(?:proj-|ant-|[A-Za-z0-9]{20,})))/i;

export function sanitizeShellEnv(baseEnv = process.env) {
  const pass = new Set(
    (typeof baseEnv?.DREAMWALK_SH_PASSTHROUGH_ENV === 'string' ? baseEnv.DREAMWALK_SH_PASSTHROUGH_ENV : '')
      .split(',')
      .map(n => n.trim())
      .filter(Boolean),
  );
  return Object.fromEntries(
    Object.entries(baseEnv ?? {}).filter(
      ([k, v]) =>
        v !== undefined &&
        k !== 'DREAMWALK_SH_PASSTHROUGH_ENV' &&
        (pass.has(k) || (!SENSITIVE_ENV_KEY_RE.test(k) && !(typeof v === 'string' && SENSITIVE_ENV_VALUE_RE.test(v)))),
    ),
  );
}

const formatShellBody = (header, stdoutCap, stderrCap) => {
  const out = stdoutCap.text();
  const err = stderrCap.text();
  return `${header}${out ? `\n${out}` : ''}${err ? `\n[stderr]\n${err}` : ''}`;
};

async function runSh(args = {}, options = {}) {
  if (typeof args.command !== 'string' || !args.command.trim() || args.command.includes('\0')) {
    return textResult('command must be a non-empty string without NUL bytes.', true);
  }
  let timeoutMs = DEFAULT_SH_TIMEOUT_MS;
  if (args.timeout_ms !== undefined) {
    if (!Number.isFinite(args.timeout_ms)) return textResult('timeout_ms must be a finite number.', true);
    timeoutMs = Math.max(MIN_SH_TIMEOUT_MS, Math.min(MAX_SH_TIMEOUT_MS, Math.round(args.timeout_ms)));
  }
  const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd : undefined;
  const [shellCmd, shellArgs] = chooseShell(args.command, args.shell);
  const env = sanitizeShellEnv(process.env);
  let launcher;
  try {
    launcher = spawnManaged(shellCmd, shellArgs, {
      env,
      cwd,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    return textResult(`Failed to prepare shell command: ${errMsg(err)}`, true);
  }
  const [startMs, stdoutCap, stderrCap] = [
    Date.now(),
    createBoundedCollector(MAX_SH_STREAM_BYTES),
    createBoundedCollector(MAX_SH_STREAM_BYTES),
  ];

  let child;
  try {
    child = launcher.spawn();
  } catch (err) {
    return textResult(`Failed to start shell command: ${errMsg(err)}`, true);
  }
  let firstOutputSeen = false;
  const notifyFirstOutput = () => {
    if (!firstOutputSeen) {
      firstOutputSeen = true;
      options.onFirstOutput?.();
    }
  };
  return runChildWithTimeout(child, timeoutMs, {
    onStdout: chunk => {
      notifyFirstOutput();
      stdoutCap.push(chunk);
    },
    onStderr: chunk => {
      notifyFirstOutput();
      stderrCap.push(chunk);
    },
    onTimeout: () =>
      textResult(
        formatShellBody(`[timed out after ${timeoutMs}ms · ${Date.now() - startMs}ms]`, stdoutCap, stderrCap),
        true,
      ),
    onError: err => textResult(`[exit error · ${Date.now() - startMs}ms]\n${errMsg(err)}`, true),
    onClose: (code, signal) =>
      textResult(
        formatShellBody(
          `[exit ${code !== null ? code : signal || 'signal'} · ${Date.now() - startMs}ms]`,
          stdoutCap,
          stderrCap,
        ),
        code !== 0 || signal !== null,
      ),
  });
}

export async function executeBuiltinTool(name, args = {}, options = {}) {
  if (name === 'read') return runRead(args);
  if (name === 'edit') return runEdit(args);
  if (name === 'sh') return runSh(args, options);
  if (name === 'search') return runSearch(args, { ...options, sanitizeEnv: sanitizeShellEnv });
  return textResult(`Unknown built-in tool: ${name}`, true);
}
