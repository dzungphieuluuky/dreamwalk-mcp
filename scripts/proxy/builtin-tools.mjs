import { isUtf8 } from 'node:buffer';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants, readFileSync } from 'node:fs';
import { chmod, lstat, mkdir, open, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { canonicalJson } from './canonical-json.mjs';
import { buildSandboxSpawn } from './daemon/sandbox.mjs';
import {
  applyHashline,
  buildContextDiff,
  buildStaleSnapshotPreview,
  computeChainedIntervals,
  HashlineError,
  opsToDiffHunks,
  snapshotDigest,
  snapshots,
  splitLinesPreserveCount,
} from './hashline.mjs';
import { formatJobOutput, formatJobStart } from './job-registry.mjs';
import { createBoundedCollector, DEFAULT_SEARCH_MAX_RESULTS, MAX_SEARCH_RESULTS, runSearch } from './search.mjs';
import {
  errMsg,
  isPositiveInt,
  runChildWithTimeout,
  safeTerminate,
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

/** @type {Array<{ name: string; description: string; inputSchema: { type: 'object'; properties: Record<string, any>; required: string[]; additionalProperties?: boolean; oneOf?: any[] }; outputSchema?: Record<string, unknown>; annotations: { readOnlyHint: boolean; destructiveHint: boolean } }>} */
export const BUILTIN_TOOLS = JSON.parse(
  readFileSync(
    import.meta.dirname
      ? resolve(import.meta.dirname, 'builtin-schemas.json')
      : new URL('./builtin-schemas.json', import.meta.url),
    'utf8',
  ),
);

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

function checkRootAllowed(rawPath, options, allowMissingLeaf = false) {
  if (typeof options?.assertPathAllowed !== 'function') return null;
  try {
    options.assertPathAllowed(rawPath, { allowMissingLeaf });
    return null;
  } catch (err) {
    return textResult(errMsg(err), true, {
      errorClass: 'root_denied',
      path: err?.targetPath ?? rawPath,
    });
  }
}

async function runRead(args = {}, options = {}) {
  const { error, resolved } = validatePathArg(args.path);
  if (error) return textResult(error, true);
  const rootErr = checkRootAllowed(resolved, options, false);
  if (rootErr) return rootErr;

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

  const lastTarget = end ?? start + DEFAULT_READ_MAX_LINES - 1;
  const outLines = [];
  let totalLines = 0;
  let [bytesUsed, lastEmitted, truncated] = [0, start - 1, false];
  for (let offset = 0; offset < raw.length;) {
    const from = offset;
    const nl = raw.charCodeAt(from) === 10 ? from : raw.indexOf('\n', from);
    offset = nl < 0 ? raw.length : nl + 1;
    const ln = ++totalLines;
    if (ln < start || ln > lastTarget || truncated) continue;

    const to = nl < 0 ? raw.length : raw.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
    // A UTF-8 byte count cannot be smaller than the number of UTF-16 code units.
    if (to - from <= maxBytes - bytesUsed) {
      const formatted = `${ln}: ${raw.slice(from, to)}`;
      const lineBytes = Buffer.byteLength(formatted, 'utf8') + (outLines.length ? 1 : 0);
      if (bytesUsed + lineBytes <= maxBytes) {
        outLines.push(formatted);
        bytesUsed += lineBytes;
        lastEmitted = ln;
        continue;
      }
    }
    if (!outLines.length)
      return textResult(`Line ${ln} exceeds max_bytes (${maxBytes}). Raise max_bytes to read this line.`, true);
    truncated = true;
  }
  const lineCapped = end === undefined && totalLines > lastTarget;
  let label = resolved;
  let snapshot;
  if (hashline) {
    try {
      snapshot = snapshots.issue(source, snapshotDigest(source, raw), start, lastEmitted);
      label += '#' + snapshot;
    } catch (err) {
      return textResult(err.message, true);
    }
  }
  const snapField = snapshot ? { snapshot } : {};
  if (!totalLines) {
    return textResult(`[${label} · lines 0-0 of 0]\n`, false, {
      path: resolved,
      ...snapField,
      start: 0,
      end: 0,
      totalLines: 0,
      lines: [],
      truncated: false,
    });
  }
  if (start > totalLines) {
    return textResult(`[${label} · lines ${start}-${start} of ${totalLines}]\n(start exceeds file length)`, false, {
      path: resolved,
      ...snapField,
      start,
      end: start,
      totalLines,
      lines: [],
      truncated: false,
      exceedsLength: true,
    });
  }
  const suffix = truncated
    ? `\n[truncated at ${maxBytes} bytes — continue with start: ${lastEmitted + 1}]`
    : lineCapped
      ? `\n[truncated at ${DEFAULT_READ_MAX_LINES} lines — continue with start: ${lastEmitted + 1}]`
      : '';
  return textResult(
    `[${label} · lines ${start}-${lastEmitted} of ${totalLines}]\n${outLines.join('\n')}${suffix}`,
    false,
    {
      path: resolved,
      ...snapField,
      start,
      end: lastEmitted,
      totalLines,
      lines: outLines,
      truncated: truncated || lineCapped,
      ...(truncated ? { truncationReason: 'bytes', maxBytes } : lineCapped ? { truncationReason: 'lines' } : {}),
    },
  );
}

const pendingEdits = new Map();
const UNDO_TTL_MS = 10_000;
const MAX_UNDO_SLOTS = 32;
/** @type {Map<string, { target: string, resolved: string, original: string, originalDigest: string, newDigest: string, expiresAt: number, timer: ReturnType<typeof setTimeout> }>} */
const editUndoSlots = new Map();

function clearUndoFor(target) {
  const existing = editUndoSlots.get(target);
  if (!existing) return;
  clearTimeout(existing.timer);
  editUndoSlots.delete(target);
}

function setUndoFor(entry) {
  clearUndoFor(entry.target);
  while (editUndoSlots.size >= MAX_UNDO_SLOTS) {
    const oldestKey = editUndoSlots.keys().next().value;
    if (oldestKey === undefined) break;
    clearUndoFor(oldestKey);
  }
  const timer = setTimeout(() => clearUndoFor(entry.target), UNDO_TTL_MS);
  timer.unref?.();
  editUndoSlots.set(entry.target, { ...entry, timer });
}

async function runEdit(args = {}, options = {}) {
  const { error, resolved } = validatePathArg(args.path);
  if (error) return textResult(error, true);
  const allowMissingLeaf = args.mode === 'write' || args.mode === 'append';
  const rootErr = checkRootAllowed(resolved, options, allowMissingLeaf);
  if (rootErr) return rootErr;
  const target = await realpath(resolved).catch(() => null);
  if (!target && args.mode === 'hashline') return editFailure(fileChanged('The file is no longer available.'));
  const key = target ?? resolved;
  const task = (pendingEdits.get(key) ?? Promise.resolve())
    .catch(() => {})
    .then(() => editFile(resolved, target, args));
  pendingEdits.set(key, task);
  try {
    return await task;
  } finally {
    if (pendingEdits.get(key) === task) pendingEdits.delete(key);
  }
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
    setUndoFor({
      target,
      resolved,
      original,
      originalDigest: digest,
      newDigest,
      expiresAt: Date.now() + UNDO_TTL_MS,
    });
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
      false,
      {
        mode: 'hashline',
        path: resolved,
        snapshot: tag,
        hunks: ops.length,
        added,
        removed,
        totalLines,
        chainNote,
        diff,
      },
    );
  } catch (err) {
    return editFailure(
      err instanceof HashlineError ? err : new HashlineError('EDIT_WRITE_FAILED', `Atomic edit failed. ${err.message}`),
    );
  }
}

async function editFile(resolved, target, args) {
  const mode = args.mode ?? 'hashline';
  if (mode === 'hashline') return editHashline(resolved, target, args);
  if (args.patch !== undefined || args.snapshot !== undefined)
    return editFailure(new HashlineError('EDIT_INVALID_PATCH', 'snapshot and patch require hashline mode.'));
  if (mode !== 'write' && mode !== 'append') {
    return textResult(`Invalid edit mode: ${String(mode)}. Expected hashline, write, or append.`, true);
  }

  if (typeof args.content !== 'string') return textResult(`content must be a string in ${mode} mode.`, true);
  const [byteLen, lines] = [Buffer.byteLength(args.content, 'utf8'), splitLinesPreserveCount(args.content).length];
  if (byteLen > MAX_READ_FILE_BYTES) return textResult(FILE_LIMIT_ERR, true);
  if (mode === 'write') {
    try {
      await mkdir(dirname(resolved), { recursive: true });
      await atomicWriteFile(resolved, args.content);
      return textResult(`Wrote ${resolved} (${byteLen} bytes, ${lines} lines).`, false, {
        mode: 'write',
        path: resolved,
        bytes: byteLen,
        lines,
      });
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
    return textResult(`Appended ${byteLen} bytes (${lines} lines) to ${resolved}.`, false, {
      mode: 'append',
      path: resolved,
      bytes: byteLen,
      lines,
    });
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

export const NONINTERACTIVE_SHELL_ENV = Object.freeze({
  CI: 'true',
  PAGER: 'cat',
  GIT_PAGER: 'cat',
  GIT_EDITOR: 'true',
  GIT_TERMINAL_PROMPT: '0',
  DEBIAN_FRONTEND: 'noninteractive',
  NO_COLOR: '1',
});

const DIAGNOSTIC_EXIT1_RE =
  /^(?:(?:env[ \t]+)?(?:\/(?:usr\/)?bin\/)?(?:grep|rg|egrep|fgrep|diff|test|\[)|git[ \t]+(?:grep|diff))(?:[ \t]|$)/;

export function classifyShellExit(command, exitCode, signal = null, timedOut = false) {
  if (timedOut) return { isError: true, errorClass: 'timeout' };
  if (signal !== null && signal !== undefined) return { isError: true, errorClass: 'signal' };
  if (exitCode === 0) return { isError: false, errorClass: 'ok' };
  if (exitCode === 127) return { isError: true, errorClass: 'not_found' };
  if (exitCode === 126) return { isError: true, errorClass: 'permission_denied' };
  if (exitCode === 1 && typeof command === 'string') {
    if (!/[;&|<>\r\n`$()]/.test(command) && DIAGNOSTIC_EXIT1_RE.test(command.trim())) {
      return { isError: false, errorClass: 'diagnostic_exit' };
    }
  }
  return { isError: true, errorClass: 'nonzero_exit' };
}

export function sanitizeShellEnv(baseEnv = process.env) {
  const pass = new Set(
    (typeof baseEnv?.DREAMWALK_SH_PASSTHROUGH_ENV === 'string' ? baseEnv.DREAMWALK_SH_PASSTHROUGH_ENV : '')
      .split(',')
      .map(n => n.trim())
      .filter(Boolean),
  );
  const filtered = Object.fromEntries(
    Object.entries(baseEnv ?? {}).filter(
      ([k, v]) =>
        v !== undefined &&
        k !== 'DREAMWALK_SH_PASSTHROUGH_ENV' &&
        (pass.has(k) || (!SENSITIVE_ENV_KEY_RE.test(k) && !(typeof v === 'string' && SENSITIVE_ENV_VALUE_RE.test(v)))),
    ),
  );
  const passedOverrides = Object.fromEntries(Object.entries(filtered).filter(([k]) => pass.has(k)));
  return { ...filtered, ...NONINTERACTIVE_SHELL_ENV, ...passedOverrides };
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
  const { stall_timeout_ms: stallTimeoutMs = 30_000 } = args;
  if (!Number.isSafeInteger(stallTimeoutMs) || stallTimeoutMs < 0) {
    return textResult('stall_timeout_ms must be a non-negative integer.', true);
  }
  const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd : undefined;
  const sbx = options?.sandbox;
  const defaultCwd =
    Array.isArray(sbx?.mountedRoots) && sbx.mountedRoots.length > 0 ? sbx.mountedRoots[0] : process.cwd();
  const rootErr = checkRootAllowed(cwd ?? defaultCwd, options, false);
  if (rootErr) return rootErr;
  const [shellCmd, shellArgs] = chooseShell(args.command, args.shell);
  const useSandbox = Boolean(sbx && (sbx.mode === 'strict' || sbx.mode === 'readonly'));
  if (useSandbox && args.background === true) {
    return textResult('Background shell jobs are not supported inside a sandboxed Code Mode run.', true, {
      errorClass: 'sandbox_background_denied',
    });
  }
  const env = sanitizeShellEnv(process.env);
  let launcher;
  if (useSandbox) {
    let spec;
    try {
      spec = buildSandboxSpawn({
        command: shellCmd,
        args: shellArgs,
        mountedRoots: Array.isArray(sbx.mountedRoots) ? sbx.mountedRoots : [],
        cwd,
        env: NONINTERACTIVE_SHELL_ENV,
        sandboxMode: sbx.mode,
        binary: sbx.binary,
      });
    } catch (err) {
      return textResult(`Failed to prepare sandboxed shell command: ${errMsg(err)}`, true, {
        errorClass: err?.code ?? 'sandbox_unavailable',
      });
    }
    launcher = {
      spawn: () =>
        spawn(spec.command, spec.args, {
          env: spec.env,
          cwd: spec.cwd,
          detached: process.platform !== 'win32',
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        }),
    };
  } else {
    try {
      launcher = spawnManaged(shellCmd, shellArgs, {
        env,
        cwd: cwd ?? defaultCwd,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      return textResult(`Failed to prepare shell command: ${errMsg(err)}`, true);
    }
  }
  if (args.background === true) {
    if (!options.jobRegistry) {
      return textResult('Background jobs are unavailable in this execution context.', true, {
        errorClass: 'job_scope_required',
      });
    }
    const startedAt = Date.now();
    try {
      const argsHash = createHash('sha256')
        .update(
          canonicalJson({
            command: args.command,
            cwd: cwd ?? null,
            shell: args.shell ?? null,
            timeoutMs,
            stallTimeoutMs,
          }),
        )
        .digest('hex');
      const started = await options.jobRegistry.start({
        scope: options.jobScope,
        executionKey: options.executionKey,
        argsHash,
        timeoutMs,
        stallTimeoutMs,
        spawn: () => launcher.spawn(),
        terminate: safeTerminate,
        classifyExit: (code, signal) => {
          const { errorClass } = classifyShellExit(args.command, code, signal, false);
          return errorClass ? { errorClass } : undefined;
        },
      });
      return textResult(formatJobStart(started.job_id, started.state, started.cursor), false, {
        job_id: started.job_id,
        state: started.state,
        cursor: started.cursor,
        exitCode: null,
        signal: null,
        timedOut: false,
        durationMs: Date.now() - startedAt,
        stdout: '',
        stderr: '',
      });
    } catch (err) {
      return textResult(errMsg(err), true, { errorClass: err?.code ?? 'job_error' });
    }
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
    stallTimeoutMs,
    onTimeout: stalled => {
      const durationMs = Math.max(0, Date.now() - startMs);
      const stdout = stdoutCap.text();
      const stderr = stderrCap.text();
      const header = stalled
        ? `[no output for ${stallTimeoutMs}ms · ${durationMs}ms] Increase stall_timeout_ms, set it to 0, or enable verbose output.`
        : `[timed out after ${timeoutMs}ms · ${durationMs}ms]`;
      return textResult(formatShellBody(header, stdoutCap, stderrCap), true, {
        exitCode: null,
        signal: null,
        timedOut: true,
        errorClass: stalled ? 'stall_timeout' : 'timeout',
        ...(stalled && { stallTimeoutMs, command: args.command }),
        timeoutMs,
        durationMs,
        stdout,
        stderr,
      });
    },
    onError: err => {
      const durationMs = Math.max(0, Date.now() - startMs);
      const error = errMsg(err);
      return textResult(`[exit error · ${durationMs}ms]\n${error}`, true, {
        exitCode: null,
        signal: null,
        timedOut: false,
        errorClass: 'spawn_error',
        durationMs,
        stdout: '',
        stderr: '',
        error,
      });
    },
    onClose: (code, signal) => {
      const durationMs = Math.max(0, Date.now() - startMs);
      const stdout = stdoutCap.text();
      const stderr = stderrCap.text();
      const { isError, errorClass } = classifyShellExit(args.command, code, signal, false);
      return textResult(
        formatShellBody(`[exit ${code !== null ? code : signal || 'signal'} · ${durationMs}ms]`, stdoutCap, stderrCap),
        isError,
        {
          exitCode: code,
          signal: signal ?? null,
          timedOut: false,
          errorClass,
          durationMs,
          stdout,
          stderr,
        },
      );
    },
  });
}

const MAX_IDENTICAL_FAILURES = 2;
const failures = new Map();
const FAILURE_WINDOW_MS = 60_000;
const MAX_FAILURE_SCOPES = 128;

async function runJob(args = {}, options = {}) {
  if (!options.jobRegistry) {
    return textResult('Background jobs are unavailable in this execution context.', true, {
      errorClass: 'job_scope_required',
    });
  }
  try {
    const result =
      args.action === 'read'
        ? await options.jobRegistry.read(options.jobScope, args.job_id, args.cursor ?? 0, args.wait_ms ?? 0)
        : await options.jobRegistry.cancel(options.jobScope, args.job_id);
    return textResult(formatJobOutput(result), false, result);
  } catch (err) {
    return textResult(errMsg(err), true, { errorClass: err?.code ?? 'job_error' });
  }
}

export { canonicalJson };

export function resetLoopBreaker() {
  failures.clear();
}

export async function executeBuiltinTool(name, args = {}, options = {}) {
  if (name !== 'read' && name !== 'edit' && name !== 'sh' && name !== 'search' && name !== 'job') {
    return textResult(`Unknown built-in tool: ${name}`, true);
  }
  const scope = options.loopScope;
  const scoped = typeof scope === 'string' && scope.length > 0 && scope.length <= 128;
  const callKey = () =>
    createHash('sha256')
      .update(name + ':' + canonicalJson(args))
      .digest('hex');
  const previous = scoped ? failures.get(scope) : undefined;
  if (
    !options.manual &&
    previous?.count >= MAX_IDENTICAL_FAILURES &&
    previous.expiresAt > Date.now() &&
    previous.key === callKey()
  ) {
    return textResult(
      `Loop broken: ${name} failed ${previous.count} times in a row with identical arguments. Change your approach or inspect the error before retrying.`,
      true,
      { errorClass: 'loop_broken', tool: name, consecutiveFailures: previous.count },
    );
  }
  let result;
  if (name === 'read') result = await runRead(args, options);
  else if (name === 'edit')
    result = await (args.mode === 'undo' ? undoLastEdit(args, { assertPathAllowed: options.assertPathAllowed }) : runEdit(args, options));
  else if (name === 'sh') result = await runSh(args, options);
  else if (name === 'job') result = await runJob(args, options);
  else result = await runSearch(args, { ...options, sanitizeEnv: sanitizeShellEnv });
  if (scoped) {
    const last = failures.get(scope);
    failures.delete(scope);
    if (!options.manual && result?.isError === true) {
      const now = Date.now();
      const key = callKey();
      const count = last?.key === key && last.expiresAt > now ? last.count + 1 : 1;
      if (failures.size >= MAX_FAILURE_SCOPES) failures.delete(failures.keys().next().value);
      failures.set(scope, { key, count, expiresAt: now + FAILURE_WINDOW_MS });
    }
  }
  return result;
}

export async function undoLastEdit(args = {}, { now, assertPathAllowed } = {}) {
  if (Object.keys(args).some(k => !['mode', 'path', 'snapshot'].includes(k))) {
    return editFailure(new HashlineError('EDIT_INVALID_PATCH', 'Undo accepts only path, mode and snapshot.'));
  }
  const { error, resolved } = validatePathArg(args.path);
  if (error) return textResult(error, true);
  const rootErr = checkRootAllowed(resolved, { assertPathAllowed }, false);
  if (rootErr) return rootErr;
  const target = await realpath(resolved).catch(() => null);
  if (!target) return editFailure(fileChanged('The file is no longer available.'));
  const run = async () => {
    const slot = editUndoSlots.get(target);
    if (!slot || slot.target !== target || slot.newDigest.slice(0, 12) !== args.snapshot) {
      return editFailure(new HashlineError('EDIT_UNDO_UNAVAILABLE', 'No matching edit is available to undo.'));
    }
    clearUndoFor(target);
    if ((now ?? Date.now()) >= slot.expiresAt) {
      return editFailure(new HashlineError('EDIT_UNDO_EXPIRED', 'Undo window expired.'));
    }
    const version = await lstat(target, { bigint: true }).catch(() => null);
    if (!version?.isFile()) {
      return editFailure(fileChanged('The target is no longer a regular file.'));
    }
    const current = await loadTextFile(target, 'edit');
    if (typeof current !== 'string') {
      return editFailure(fileChanged(current.content[0].text));
    }
    const currentDigest = snapshotDigest(target, current);
    if (currentDigest !== slot.newDigest) {
      return editFailure(
        new HashlineError(
          'EDIT_STALE_SNAPSHOT',
          `Cannot undo: file changed from ${args.snapshot} to ${currentDigest.slice(0, 12)}.`,
          { expectedSnapshot: args.snapshot, currentSnapshot: currentDigest.slice(0, 12) },
        ),
      );
    }
    await atomicWriteFile(slot.resolved, slot.original, { original: current, target, version });
    const origTag = slot.originalDigest.slice(0, 12);
    const totalLines = splitLinesPreserveCount(slot.original).length;
    // Restoring bytes must not grant edit access to lines the caller never read.
    return textResult(`Undid edit to ${slot.resolved}; restored snapshot #${origTag} (${totalLines} lines).`, false, {
      mode: 'undo',
      path: slot.resolved,
      snapshot: origTag,
      totalLines,
    });
  };
  const task = (pendingEdits.get(target) ?? Promise.resolve()).catch(() => {}).then(run);
  pendingEdits.set(target, task);
  try {
    return await task;
  } finally {
    if (pendingEdits.get(target) === task) pendingEdits.delete(target);
  }
}
