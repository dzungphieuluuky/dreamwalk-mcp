import { isUtf8 } from 'node:buffer';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFile, chmod, lstat, mkdir, open, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { applyHashline, HashlineError, snapshotDigest, snapshots } from './hashline.mjs';
import { resolveSpawnSpec, terminateChildProcess } from './spawn-spec.mjs';

const MAX_READ_FILE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_READ_MAX_LINES = 250;
const DEFAULT_READ_MAX_BYTES = 65_536;
const MAX_READ_MAX_BYTES = 262_144;
const MAX_SH_STREAM_BYTES = 128 * 1024;
const DEFAULT_SH_TIMEOUT_MS = 30_000;
const MIN_SH_TIMEOUT_MS = 100;
const MAX_SH_TIMEOUT_MS = 300_000;
const MAX_DIFF_LINES = 80;

export const BUILTIN_TOOLS = [
  {
    name: 'read',
    description: 'Read a text file with 1-indexed line numbers and optional start/end line range.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the file to read.' },
        start: { type: 'integer', minimum: 1, description: '1-indexed start line (inclusive).' },
        end: {
          type: 'integer',
          minimum: 1,
          description: '1-indexed end line (inclusive; defaults to 250 lines from start when omitted).',
        },
        hashline: { type: 'boolean', description: 'Include a snapshot tag and track fully returned lines.' },
        max_bytes: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_READ_MAX_BYTES,
          description: `Maximum output bytes (default ${DEFAULT_READ_MAX_BYTES}, max ${MAX_READ_MAX_BYTES}).`,
        },
      },
      required: ['path'],
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: 'edit',
    description: 'Create, append, or edit a file using exact text or snapshot line ranges.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the file to edit or write.' },
        mode: {
          type: 'string',
          enum: ['replace', 'write', 'append', 'hashline'],
          description: 'Edit mode (default: replace).',
        },
        snapshot: { type: 'string', pattern: '^[A-F0-9]{12}$', description: 'Tag from a hashline read.' },
        patch: {
          type: 'string',
          description: 'Hashline PUT N.=M:, PUT <N:, PUT >N:, PUT >$: with + lines, or CUT N.=M.',
        },
        old: { type: 'string', description: 'Exact text to replace (single-hunk replace mode).' },
        new: { type: 'string', description: 'Replacement text (empty string deletes old).' },
        edits: {
          type: 'array',
          description: 'Non-overlapping list of { old, new } hunks applied atomically.',
          items: {
            type: 'object',
            properties: {
              old: { type: 'string' },
              new: { type: 'string' },
            },
            required: ['old', 'new'],
          },
        },
        replace_all: { type: 'boolean', description: 'Replace all occurrences of old (single-hunk mode).' },
        content: { type: 'string', description: 'File content for write or append mode.' },
      },
      required: ['path'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'sh',
    description: 'Execute a shell command with bounded stdout/stderr and timeout.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to execute.' },
        timeout_ms: {
          type: 'integer',
          minimum: MIN_SH_TIMEOUT_MS,
          maximum: MAX_SH_TIMEOUT_MS,
          description: `Timeout in milliseconds (default ${DEFAULT_SH_TIMEOUT_MS}).`,
        },
        cwd: { type: 'string', description: 'Working directory for the command.' },
        shell: { type: 'string', description: 'Optional shell executable override.' },
      },
      required: ['command'],
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
];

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

function splitLinesPreserveCount(text) {
  if (text.length === 0) return [];
  const lines = text.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

function fileChanged(reason) {
  return new HashlineError('EDIT_FILE_CHANGED', `${reason} Read the file again and rebuild the patch.`);
}

async function atomicWriteFile(filePath, content, expected) {
  let targetPath = expected?.target ?? filePath;
  let existingMode;
  if (expected) {
    existingMode = Number(expected.version.mode & 0o7777n);
  } else {
    try {
      targetPath = await realpath(filePath);
      existingMode = (await stat(targetPath)).mode & 0o7777;
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
  }
  const dir = dirname(targetPath);
  const tmpPath = joinTempPath(dir);
  let createdTmp = false;
  try {
    const tmp = await open(tmpPath, 'wx', expected ? 0o600 : 0o666);
    createdTmp = true;
    try {
      await writeFile(tmp, content, 'utf8');
    } finally {
      await tmp.close();
    }
    if (existingMode !== undefined && process.platform !== 'win32') {
      await chmod(tmpPath, existingMode);
    }
    if (expected) {
      const current = await loadTextFile(targetPath, 'edit');
      const resolved = await realpath(filePath).catch(() => null);
      // Also detect same-byte replacements and changes during the final read.
      const version = await lstat(targetPath, { bigint: true }).catch(() => null);
      if (
        current !== expected.original ||
        resolved !== targetPath ||
        !version ||
        ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].some(key => version[key] !== expected.version[key])
      ) {
        throw fileChanged('File changed during editing.');
      }
    }
    await rename(tmpPath, targetPath);
  } catch (err) {
    if (createdTmp) {
      await unlink(tmpPath).catch(() => {});
    }
    throw err;
  }
}

function joinTempPath(dir) {
  return resolve(dir, `.dw-tmp-${randomUUID()}`);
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

function isDominantCrlf(text) {
  const crlfCount = (text.match(/\r\n/g) ?? []).length;
  if (crlfCount === 0) return false;
  const lfOnlyCount = (text.match(/(?<!\r)\n/g) ?? []).length;
  return crlfCount >= lfOnlyCount;
}

function alignHunkToFile(haystack, oldText, newText, dominantCrlf) {
  const exactPositions = findAllOccurrences(haystack, oldText);
  if (exactPositions.length > 0) {
    return { needle: oldText, replacement: newText, positions: exactPositions };
  }
  if (dominantCrlf && oldText.includes('\n') && !oldText.includes('\r\n')) {
    const crlfOld = oldText.replace(/\n/g, '\r\n');
    const crlfPositions = findAllOccurrences(haystack, crlfOld);
    if (crlfPositions.length > 0) {
      const crlfNew = newText.includes('\r\n') ? newText : newText.replace(/\n/g, '\r\n');
      return { needle: crlfOld, replacement: crlfNew, positions: crlfPositions };
    }
  }
  return { needle: oldText, replacement: newText, positions: [] };
}

function buildCompactDiff(appliedHunks) {
  const lines = [];
  let truncated = false;
  for (const hunk of appliedHunks) {
    const oldLines = hunk.oldText || hunk.end > hunk.start ? hunk.oldText.split(/\r?\n/) : [];
    const newLines = hunk.payload ?? (hunk.newText ? hunk.newText.split(/\r?\n/) : []);
    for (const line of oldLines) {
      if (lines.length >= MAX_DIFF_LINES) {
        truncated = true;
        break;
      }
      lines.push(`-${line}`);
    }
    for (const line of newLines) {
      if (lines.length >= MAX_DIFF_LINES) {
        truncated = true;
        break;
      }
      lines.push(`+${line}`);
    }
    if (truncated) break;
  }
  if (truncated) lines.push('... (diff truncated)');
  return lines.join('\n');
}

async function loadTextFile(resolved, mode) {
  let info;
  try {
    info = await stat(resolved);
  } catch (err) {
    return textResult(`Cannot read ${resolved}: ${err?.message ?? String(err)}`, true);
  }
  if (info.isDirectory()) {
    return textResult(`Cannot read directory: ${resolved}`, true);
  }
  if (!info.isFile()) {
    return textResult(`Cannot read non-regular file: ${resolved}`, true);
  }
  if (info.size > MAX_READ_FILE_BYTES) {
    return textResult(`File too large (${info.size} bytes; max ${MAX_READ_FILE_BYTES}): ${resolved}`, true);
  }

  let handle;
  try {
    handle = await open(resolved, 'r');

    // Bound the read even if the file grows after stat.
    const bytes = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== info.size) return textResult(`File changed while reading: ${resolved}`, true);
    const data = bytes.subarray(0, length);
    if (data.includes(0)) {
      return textResult(`Cannot read binary file: ${resolved}`, true);
    }
    if (!isUtf8(data)) return textResult(`Cannot ${mode} invalid UTF-8: ${resolved}`, true);
    return data.toString('utf8');
  } catch (err) {
    return textResult(`Cannot read ${resolved}: ${err?.message ?? String(err)}`, true);
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function runRead(args = {}) {
  const pathCheck = validatePathArg(args.path);
  if (pathCheck.error) return textResult(pathCheck.error, true);
  const { resolved } = pathCheck;

  const start = args.start === undefined ? 1 : args.start;
  if (!isPositiveInt(start)) {
    return textResult('start must be a positive integer.', true);
  }
  const end = args.end;
  if (end !== undefined && (!isPositiveInt(end) || end < start)) {
    return textResult('end must be a positive integer >= start.', true);
  }
  let maxBytes = args.max_bytes === undefined ? DEFAULT_READ_MAX_BYTES : args.max_bytes;
  if (!isPositiveInt(maxBytes)) {
    return textResult('max_bytes must be a positive integer.', true);
  }
  if (maxBytes > MAX_READ_MAX_BYTES) maxBytes = MAX_READ_MAX_BYTES;

  const { hashline = false } = args;
  if (typeof hashline !== 'boolean') return textResult('hashline must be a boolean.', true);
  let source = resolved;
  if (hashline) {
    try {
      source = await realpath(resolved);
    } catch (err) {
      return textResult(`Cannot read ${resolved}: ${err.message}`, true);
    }
  }
  const raw = await loadTextFile(source, hashline ? 'snapshot' : 'read');
  if (typeof raw !== 'string') return raw;

  const allLines = splitLinesPreserveCount(raw);
  const totalLines = allLines.length;

  const lineCapped = end === undefined && totalLines >= start + DEFAULT_READ_MAX_LINES;
  const lastTarget =
    end === undefined
      ? Math.min(start + DEFAULT_READ_MAX_LINES - 1, totalLines)
      : Math.min(end, totalLines);
  const outLines = [];
  let bytesUsed = 0;
  let lastEmitted = start - 1;
  let truncated = false;

  for (let lineNum = start; lineNum <= lastTarget; lineNum++) {
    const formatted = `${lineNum}: ${allLines[lineNum - 1]}`;
    const lineBytes = Buffer.byteLength(formatted, 'utf8') + (outLines.length > 0 ? 1 : 0);
    if (!outLines.length && lineBytes > maxBytes) {
      return textResult(`Line ${lineNum} exceeds max_bytes (${maxBytes}). Raise max_bytes to read this line.`, true);
    }
    if (outLines.length > 0 && bytesUsed + lineBytes > maxBytes) {
      truncated = true;
      break;
    }
    outLines.push(formatted);
    bytesUsed += lineBytes;
    lastEmitted = lineNum;
  }

  let label = resolved;
  if (hashline) {
    try {
      label += '#' + snapshots.issue(source, snapshotDigest(source, raw), start, lastEmitted);
    } catch (err) {
      return textResult(err.message, true);
    }
  }
  if (totalLines === 0) return textResult(`[${label} · lines 0-0 of 0]\n`);
  if (start > totalLines) {
    return textResult(`[${label} · lines ${start}-${start} of ${totalLines}]\n(start exceeds file length)`);
  }
  const header = `[${label} · lines ${start}-${lastEmitted} of ${totalLines}]`;
  const suffix = truncated
    ? `\n[truncated at ${maxBytes} bytes — continue with start: ${lastEmitted + 1}]`
    : lineCapped
      ? `\n[truncated at ${DEFAULT_READ_MAX_LINES} lines — continue with start: ${lastEmitted + 1}]`
      : '';
  return textResult(`${header}\n${outLines.join('\n')}${suffix}`);
}

const pendingEdits = new Map();

async function runEdit(args = {}) {
  const pathCheck = validatePathArg(args.path);
  if (pathCheck.error) return textResult(pathCheck.error, true);
  const { resolved } = pathCheck;
  const target = await realpath(resolved).catch(() => null);
  if (!target && args.mode === 'hashline') {
    return editFailure(fileChanged('The file is no longer available.'));
  }
  const key = target ?? resolved;
  const pending = pendingEdits.get(key);
  const task = (pending ?? Promise.resolve()).then(() => editFile(resolved, target, args));
  pendingEdits.set(key, task);
  try {
    return await task;
  } finally {
    if (pendingEdits.get(key) === task) pendingEdits.delete(key);
  }
}

function editFailure(error) {
  return { ...textResult(error.message, true), structuredContent: error.structuredContent };
}

async function editFile(resolved, target, args) {
  const mode = args.mode ?? 'replace';
  if (mode === 'hashline') {
    try {
      if (Object.keys(args).some(key => !['mode', 'path', 'snapshot', 'patch'].includes(key))) {
        throw new HashlineError('EDIT_INVALID_PATCH', 'Hashline accepts only path, mode, snapshot and patch.');
      }
      const entry = snapshots.get(args.snapshot);
      if (!entry || entry.path !== target) {
        throw new HashlineError('EDIT_UNKNOWN_SNAPSHOT', 'Read this file again with hashline enabled.');
      }
      const version = await lstat(target, { bigint: true }).catch(() => null);
      if (!version?.isFile()) throw fileChanged('The target is no longer a regular file.');
      const original = await loadTextFile(target, 'edit');
      if (typeof original !== 'string') throw fileChanged(original.content[0].text);
      const digest = snapshotDigest(target, original);
      if (digest !== entry.digest) {
        const currentSnapshot = digest.slice(0, 12);
        throw new HashlineError(
          'EDIT_STALE_SNAPSHOT',
          `File changed from ${args.snapshot} to ${currentSnapshot}. Read the affected lines again and rebuild the patch.`,
          { expectedSnapshot: args.snapshot, currentSnapshot },
        );
      }
      const { content, ops } = applyHashline(original, args.patch, entry.intervals);
      if (Buffer.byteLength(content) > MAX_READ_FILE_BYTES) {
        throw new HashlineError('EDIT_INVALID_PATCH', 'Result exceeds the 10 MiB file limit.');
      }
      const diff = buildCompactDiff(ops);
      const tag = snapshotDigest(target, content).slice(0, 12);
      await atomicWriteFile(resolved, content, { original, target, version });
      return textResult(`Edited ${resolved}#${tag}. Read again before editing.\n${diff}`);
    } catch (err) {
      if (err instanceof HashlineError) return editFailure(err);
      return editFailure(new HashlineError('EDIT_WRITE_FAILED', `Atomic edit failed. ${err.message}`));
    }
  }
  if (args.patch !== undefined || args.snapshot !== undefined) {
    return editFailure(new HashlineError('EDIT_INVALID_PATCH', 'snapshot and patch require hashline mode.'));
  }

  if (mode !== 'replace' && mode !== 'write' && mode !== 'append') {
    return textResult(`Invalid edit mode: ${String(mode)}. Expected replace, write, append, or hashline.`, true);
  }

  if (mode === 'write') {
    if (typeof args.content !== 'string') {
      return textResult('content must be a string in write mode.', true);
    }
    try {
      await mkdir(dirname(resolved), { recursive: true });
      await atomicWriteFile(resolved, args.content);
    } catch (err) {
      return textResult(`Failed to write ${resolved}: ${err?.message ?? String(err)}`, true);
    }
    const byteLen = Buffer.byteLength(args.content, 'utf8');
    const lineCount = splitLinesPreserveCount(args.content).length;
    return textResult(`Wrote ${resolved} (${byteLen} bytes, ${lineCount} lines).`);
  }

  if (mode === 'append') {
    if (typeof args.content !== 'string') {
      return textResult('content must be a string in append mode.', true);
    }
    try {
      await mkdir(dirname(resolved), { recursive: true });
      await appendFile(resolved, args.content, 'utf8');
    } catch (err) {
      return textResult(`Failed to append to ${resolved}: ${err?.message ?? String(err)}`, true);
    }
    const byteLen = Buffer.byteLength(args.content, 'utf8');
    const lineCount = splitLinesPreserveCount(args.content).length;
    return textResult(`Appended ${byteLen} bytes (${lineCount} lines) to ${resolved}.`);
  }

  const original = await loadTextFile(resolved, 'edit');
  if (typeof original !== 'string') return original;

  const dominantCrlf = isDominantCrlf(original);

  if (Array.isArray(args.edits)) {
    if (args.edits.length === 0) {
      return textResult('edits must be a non-empty array of { old, new } objects.', true);
    }
    const planned = [];
    for (let i = 0; i < args.edits.length; i++) {
      const hunk = args.edits[i];
      if (!hunk || typeof hunk !== 'object' || typeof hunk.old !== 'string' || hunk.old.length === 0 || typeof hunk.new !== 'string') {
        return textResult(`Invalid edit hunk at index ${i}: old must be non-empty string and new must be string.`, true);
      }
      const aligned = alignHunkToFile(original, hunk.old, hunk.new, dominantCrlf);
      if (aligned.positions.length === 0) {
        return textResult(`Target text (old) not found for hunk ${i}.`, true);
      }
      if (aligned.positions.length > 1) {
        return textResult(
          `Target text (old) for hunk ${i} matched ${aligned.positions.length} times; provide more context.`,
          true,
        );
      }
      const start = aligned.positions[0];
      planned.push({
        index: i,
        start,
        end: start + aligned.needle.length,
        needle: aligned.needle,
        replacement: aligned.replacement,
        oldText: hunk.old,
        newText: hunk.new,
      });
    }

    const sortedAsc = [...planned].sort((a, b) => a.start - b.start);
    for (let i = 1; i < sortedAsc.length; i++) {
      if (sortedAsc[i].start < sortedAsc[i - 1].end) {
        return textResult(
          `Overlapping edit hunks (${sortedAsc[i - 1].index} and ${sortedAsc[i].index}); no changes written.`,
          true,
        );
      }
    }

    let nextContent = original;
    for (let i = sortedAsc.length - 1; i >= 0; i--) {
      const h = sortedAsc[i];
      nextContent = nextContent.slice(0, h.start) + h.replacement + nextContent.slice(h.end);
    }

    try {
      await atomicWriteFile(resolved, nextContent);
    } catch (err) {
      return textResult(`Failed to write ${resolved}: ${err?.message ?? String(err)}`, true);
    }

    const diff = buildCompactDiff(sortedAsc);
    return textResult(`Edited ${resolved} (${sortedAsc.length} hunks applied).\n${diff}`);
  }

  if (typeof args.old !== 'string' || args.old.length === 0 || typeof args.new !== 'string') {
    return textResult('Replace mode requires non-empty string old and string new (or edits array).', true);
  }

  const aligned = alignHunkToFile(original, args.old, args.new, dominantCrlf);
  if (aligned.positions.length === 0) {
    return textResult('Target text (old) not found.', true);
  }
  if (aligned.positions.length > 1 && !args.replace_all) {
    return textResult(
      `Target text (old) matched ${aligned.positions.length} times; provide more context or set replace_all: true.`,
      true,
    );
  }

  let nextContent = original;
  for (let i = aligned.positions.length - 1; i >= 0; i--) {
    const start = aligned.positions[i];
    nextContent = nextContent.slice(0, start) + aligned.replacement + nextContent.slice(start + aligned.needle.length);
  }

  try {
    await atomicWriteFile(resolved, nextContent);
  } catch (err) {
    return textResult(`Failed to write ${resolved}: ${err?.message ?? String(err)}`, true);
  }

  const diff = buildCompactDiff([{ oldText: args.old, newText: args.new }]);
  const count = aligned.positions.length;
  return textResult(`Edited ${resolved} (${count} replacement${count === 1 ? '' : 's'}).\n${diff}`);
}

function chooseShell(command, customShell) {
  if (typeof customShell === 'string' && customShell.trim()) {
    const shellCmd = customShell.trim();
    const base = basename(shellCmd).toLowerCase();
    if (base.includes('powershell') || base.includes('pwsh')) {
      return [shellCmd, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command]];
    }
    if (base === 'cmd' || base === 'cmd.exe') {
      return [shellCmd, ['/d', '/c', command]];
    }
    return [shellCmd, ['-c', command]];
  }
  if (process.platform === 'win32') {
    return ['powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command]];
  }
  return ['/bin/sh', ['-c', command]];
}

function createBoundedCollector(capBytes) {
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

const SENSITIVE_ENV_KEY_RE =
  /(?:^|_)(?:SECRET|PASSWORD|PASSWD|PASSPHRASE|TOKEN|AUTHTOKEN|CREDENTIAL|CREDENTIALS|COOKIE|COOKIES|AUTHORIZATION|AUTH_?HEADER|AUTH_?KEY|AUTH_?SECRET|BASIC_AUTH|API_?KEY|ACCESS_KEY|SECRET_KEY|PRIVATE_KEY|SIGNING_KEY|ENCRYPTION_KEY|MASTER_KEY|SERVICE_ROLE_KEY|CLIENT_KEY|APP_KEY|SSH_KEY|PAT)(?:$|_)|__AUTH$/i;

const SENSITIVE_ENV_VALUE_RE =
  /(?:^[a-z][a-z0-9+.-]*:\/\/[^/\s@]*:[^/\s@]+@|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|^(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|ASIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|sk-(?:proj-|ant-|[A-Za-z0-9]{20,})))/i;

export function sanitizeShellEnv(baseEnv = process.env) {
  const rawPass = typeof baseEnv?.DREAMWALK_SH_PASSTHROUGH_ENV === 'string' ? baseEnv.DREAMWALK_SH_PASSTHROUGH_ENV : '';
  const passthrough = new Set(
    rawPass
      .split(',')
      .map(name => name.trim())
      .filter(Boolean),
  );
  const out = {};
  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    if (value === undefined) continue;
    if (key === 'DREAMWALK_SH_PASSTHROUGH_ENV') continue;
    if (passthrough.has(key)) {
      out[key] = value;
      continue;
    }
    if (SENSITIVE_ENV_KEY_RE.test(key)) continue;
    if (typeof value === 'string' && SENSITIVE_ENV_VALUE_RE.test(value)) continue;
    out[key] = value;
  }
  return out;
}

async function runSh(args = {}) {
  if (typeof args.command !== 'string' || !args.command.trim() || args.command.includes('\0')) {
    return textResult('command must be a non-empty string without NUL bytes.', true);
  }
  let timeoutMs = DEFAULT_SH_TIMEOUT_MS;
  if (args.timeout_ms !== undefined) {
    if (!Number.isFinite(args.timeout_ms)) {
      return textResult('timeout_ms must be a finite number.', true);
    }
    timeoutMs = Math.max(MIN_SH_TIMEOUT_MS, Math.min(MAX_SH_TIMEOUT_MS, Math.round(args.timeout_ms)));
  }
  const cwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd : undefined;
  const [shellCmd, shellArgs] = chooseShell(args.command, args.shell);
  const env = sanitizeShellEnv(process.env);

  let spec;
  try {
    spec = resolveSpawnSpec(shellCmd, shellArgs, { env, cwd });
  } catch (err) {
    return textResult(`Failed to prepare shell command: ${err?.message ?? String(err)}`, true);
  }

  const startMs = Date.now();
  const stdoutCap = createBoundedCollector(MAX_SH_STREAM_BYTES);
  const stderrCap = createBoundedCollector(MAX_SH_STREAM_BYTES);

  return new Promise(resolvePromise => {
    let settled = false;
    let timedOut = false;
    let timer;

    const finish = (text, isError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(textResult(text, isError));
    };

    let child;
    try {
      child = spawn(spec.command, spec.args, {
        env,
        cwd,
        detached: process.platform !== 'win32',
        windowsHide: true,
        ...spec.options,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      finish(`Failed to start shell command: ${err?.message ?? String(err)}`, true);
      return;
    }

    child.stdout?.on('data', chunk => stdoutCap.push(chunk));
    child.stderr?.on('data', chunk => stderrCap.push(chunk));

    timer = setTimeout(() => {
      timedOut = true;
      try {
        terminateChildProcess(child, { force: true });
      } catch {
        // ignore
      }
      const durationMs = Date.now() - startMs;
      const out = stdoutCap.text();
      const err = stderrCap.text();
      let body = `[timed out after ${timeoutMs}ms · ${durationMs}ms]`;
      if (out) body += `\n${out}`;
      if (err) body += `\n[stderr]\n${err}`;
      finish(body, true);
    }, timeoutMs);
    timer.unref?.();

    child.once('error', err => {
      const durationMs = Date.now() - startMs;
      finish(`[exit error · ${durationMs}ms]\n${err?.message ?? String(err)}`, true);
    });

    child.once('close', (code, signal) => {
      if (timedOut) return;
      const durationMs = Date.now() - startMs;
      const exitLabel = code !== null ? code : signal || 'signal';
      const out = stdoutCap.text();
      const err = stderrCap.text();
      let body = `[exit ${exitLabel} · ${durationMs}ms]`;
      if (out) body += `\n${out}`;
      if (err) body += `\n[stderr]\n${err}`;
      finish(body, code !== 0 || signal !== null);
    });
  });
}

export async function executeBuiltinTool(name, args = {}) {
  switch (name) {
    case 'read':
      return runRead(args);
    case 'edit':
      return runEdit(args);
    case 'sh':
      return runSh(args);
    default:
      return textResult(`Unknown built-in tool: ${name}`, true);
  }
}
