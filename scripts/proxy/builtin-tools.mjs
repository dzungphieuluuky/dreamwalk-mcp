import { isUtf8 } from 'node:buffer';
import { spawn } from 'node:child_process';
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
import { resolveSpawnSpec, terminateChildProcess } from './spawn-spec.mjs';

export { DEFAULT_SEARCH_MAX_RESULTS, MAX_SEARCH_RESULTS };

const MAX_READ_FILE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_READ_MAX_LINES = 250;
const DEFAULT_READ_MAX_BYTES = 65_536;
const MAX_READ_MAX_BYTES = 262_144;
const MAX_SH_STREAM_BYTES = 128 * 1024;
const DEFAULT_SH_TIMEOUT_MS = 30_000;
const MIN_SH_TIMEOUT_MS = 100;
const MAX_SH_TIMEOUT_MS = 300_000;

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
  {
    name: 'search',
    description: 'Search text files by regex or literal query, returning bounded path:line:snippet hits (default 50, max 200).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Regex pattern (or literal string when fixed_strings is true).' },
        path: { type: 'string', description: 'File or directory to search (default: current working directory).' },
        glob: { type: 'string', description: 'Optional glob filter (supports braces and leading ! negation).' },
        case_sensitive: { type: 'boolean', description: 'Case-sensitive matching (default: true).' },
        fixed_strings: { type: 'boolean', description: 'Treat query as a literal string (default: false).' },
        max_results: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_SEARCH_RESULTS,
          description: `Maximum matching lines returned (default ${DEFAULT_SEARCH_MAX_RESULTS}, max ${MAX_SEARCH_RESULTS}).`,
        },
      },
      required: ['query'],
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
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
      const targetStat = await stat(targetPath);
      if (!targetStat.isFile()) {
        throw new Error(`Cannot write non-regular file: ${targetPath}`);
      }
      existingMode = targetStat.mode & 0o7777;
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
    handle = await open(resolved, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
    const fdStat = await handle.stat();
    if (!fdStat.isFile()) {
      return textResult(`Cannot read non-regular file: ${resolved}`, true);
    }
    if (fdStat.size > MAX_READ_FILE_BYTES) {
      return textResult(`File too large (${fdStat.size} bytes; max ${MAX_READ_FILE_BYTES}): ${resolved}`, true);
    }

    // Bound the read even if the file grows after stat.
    const bytes = Buffer.alloc(fdStat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== fdStat.size) return textResult(`File changed while reading: ${resolved}`, true);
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
        throw new HashlineError('EDIT_INVALID_PATCH', 'Result exceeds the 10 MiB file limit.');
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
      if (nextIntervals.length > 0) {
        for (const [a, b] of nextIntervals) {
          snapshots.issue(target, newDigest, a, b);
        }
      } else if (totalLines === 0 || !snapshots.get(tag)) {
        snapshots.issue(target, newDigest, 1, 0);
      }
      const firstShiftOp = ops.find(op => op.payload.length !== op.end - op.start);
      const totalDelta = ops.reduce((sum, op) => sum + (op.payload.length - (op.end - op.start)), 0);
      const hunkWord = ops.length === 1 ? 'hunk' : 'hunks';
      const chainNote = firstShiftOp
        ? `Snapshot #${tag} active for shown context and unshifted lines above line ${firstShiftOp.start + 1}; lines below shifted by ${totalDelta >= 0 ? '+' : ''}${totalDelta} — reread before editing unseen lines below.`
        : `Snapshot #${tag} active for follow-up edits.`;
      return textResult(
        `Edited ${resolved}#${tag} (${ops.length} ${hunkWord}, +${added}/-${removed}, ${totalLines} lines). ${chainNote}\n${diff}`,
      );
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
    const byteLen = Buffer.byteLength(args.content, 'utf8');
    if (byteLen > MAX_READ_FILE_BYTES) {
      return textResult('Result exceeds the 10 MiB file limit.', true);
    }
    try {
      await mkdir(dirname(resolved), { recursive: true });
      await atomicWriteFile(resolved, args.content);
    } catch (err) {
      return textResult(`Failed to write ${resolved}: ${err?.message ?? String(err)}`, true);
    }
    const lineCount = splitLinesPreserveCount(args.content).length;
    return textResult(`Wrote ${resolved} (${byteLen} bytes, ${lineCount} lines).`);
  }

  if (mode === 'append') {
    if (typeof args.content !== 'string') {
      return textResult('content must be a string in append mode.', true);
    }
    const addBytes = Buffer.byteLength(args.content, 'utf8');
    if (addBytes > MAX_READ_FILE_BYTES) {
      return textResult('Result exceeds the 10 MiB file limit.', true);
    }
    let targetPath = resolved;
    let existingInfo = null;
    try {
      targetPath = await realpath(resolved);
      existingInfo = await stat(targetPath);
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        return textResult(`Failed to append to ${resolved}: ${err?.message ?? String(err)}`, true);
      }
    }
    if (existingInfo) {
      if (!existingInfo.isFile()) {
        return textResult(`Cannot append to non-regular file: ${resolved}`, true);
      }
      if (existingInfo.size + addBytes > MAX_READ_FILE_BYTES) {
        return textResult('Result exceeds the 10 MiB file limit.', true);
      }
    }
    let handle;
    try {
      await mkdir(dirname(resolved), { recursive: true });
      handle = await open(
        targetPath,
        fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | (fsConstants.O_NONBLOCK ?? 0),
        0o666,
      );
      const fdStat = await handle.stat();
      if (!fdStat.isFile()) {
        return textResult(`Cannot append to non-regular file: ${resolved}`, true);
      }
      if (fdStat.size + addBytes > MAX_READ_FILE_BYTES) {
        return textResult('Result exceeds the 10 MiB file limit.', true);
      }
      await handle.writeFile(args.content, 'utf8');
    } catch (err) {
      if (err?.code === 'ENXIO') {
        return textResult(`Cannot append to non-regular file: ${resolved}`, true);
      }
      return textResult(`Failed to append to ${resolved}: ${err?.message ?? String(err)}`, true);
    } finally {
      await handle?.close().catch(() => {});
    }
    const lineCount = splitLinesPreserveCount(args.content).length;
    return textResult(`Appended ${addBytes} bytes (${lineCount} lines) to ${resolved}.`);
  }

  const original = await loadTextFile(resolved, 'edit');
  if (typeof original !== 'string') return original;

  const dominantCrlf = isDominantCrlf(original);

  if (Array.isArray(args.edits)) {
    if (args.edits.length === 0) {
      return textResult('edits must be a non-empty array of { old, new } objects.', true);
    }
    const planned = [];
    let worstTier = 'exact';
    let worstScore = 1;
    for (let i = 0; i < args.edits.length; i++) {
      const hunk = args.edits[i];
      if (!hunk || typeof hunk !== 'object' || typeof hunk.old !== 'string' || hunk.old.length === 0 || typeof hunk.new !== 'string') {
        return textResult(`Invalid edit hunk at index ${i}: old must be non-empty string and new must be string.`, true);
      }
      const aligned = alignHunkToFile(original, hunk.old, hunk.new, dominantCrlf, { allowFuzzy: true });
      if (aligned.ambiguousCandidates?.length || aligned.matches.length > 1) {
        return formatAmbiguousTarget(original, aligned, i);
      }
      if (aligned.matches.length === 0) {
        return formatTargetNotFound(original, hunk.old, i);
      }
      const m = aligned.matches[0];
      if (TIER_RANK[aligned.tier] > TIER_RANK[worstTier]) {
        worstTier = aligned.tier;
        worstScore = aligned.score ?? 1;
      } else if (aligned.tier === 'fuzzy' && (aligned.score ?? 1) < worstScore) {
        worstScore = aligned.score ?? 1;
      }
      planned.push({
        index: i,
        start: m.start,
        end: m.end,
        replacement: m.replacement,
      });
    }

    const sortedAsc = [...planned].sort((a, b) => a.start - b.start);
    const totalLinesBefore = splitLinesPreserveCount(original).length;
    const beforeOffsets = buildLineStartOffsets(original);
    for (let i = 1; i < sortedAsc.length; i++) {
      const prev = sortedAsc[i - 1];
      const curr = sortedAsc[i];
      if (curr.start < prev.end) {
        const pStart = lineIndexAtOffset(beforeOffsets, totalLinesBefore, prev.start) + 1;
        const pEnd = lineIndexAtOffset(beforeOffsets, totalLinesBefore, Math.max(prev.start, prev.end - 1)) + 1;
        const cStart = lineIndexAtOffset(beforeOffsets, totalLinesBefore, curr.start) + 1;
        const cEnd = lineIndexAtOffset(beforeOffsets, totalLinesBefore, Math.max(curr.start, curr.end - 1)) + 1;
        return {
          ...textResult(
            `EDIT_OVERLAP: Overlapping edit hunks (${prev.index} at lines ${pStart}-${pEnd} and ${curr.index} at lines ${cStart}-${cEnd}). No changes were written.`,
            true,
          ),
          structuredContent: { code: 'EDIT_OVERLAP' },
        };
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

    const { diff, added, removed, totalLines } = buildContextDiff(
      original,
      nextContent,
      replaceSpansToDiffHunks(original, nextContent, sortedAsc),
    );
    const hunkWord = sortedAsc.length === 1 ? 'hunk' : 'hunks';
    const tierNote = formatTierNote(worstTier, worstScore);
    return textResult(
      `Edited ${resolved} (${sortedAsc.length} ${hunkWord}, +${added}/-${removed}, ${totalLines} lines${tierNote}).\n${diff}`,
    );
  }

  if (typeof args.old !== 'string' || args.old.length === 0 || typeof args.new !== 'string') {
    return textResult('Replace mode requires non-empty string old and string new (or edits array).', true);
  }

  const aligned = alignHunkToFile(original, args.old, args.new, dominantCrlf, { allowFuzzy: !args.replace_all });
  if (aligned.ambiguousCandidates?.length || (aligned.matches.length > 1 && !args.replace_all)) {
    return formatAmbiguousTarget(original, aligned, null);
  }
  if (aligned.matches.length === 0) {
    return formatTargetNotFound(original, args.old, null);
  }

  let nextContent = original;
  for (let i = aligned.matches.length - 1; i >= 0; i--) {
    const m = aligned.matches[i];
    nextContent = nextContent.slice(0, m.start) + m.replacement + nextContent.slice(m.end);
  }

  try {
    await atomicWriteFile(resolved, nextContent);
  } catch (err) {
    return textResult(`Failed to write ${resolved}: ${err?.message ?? String(err)}`, true);
  }

  const { diff, added, removed, totalLines } = buildContextDiff(
    original,
    nextContent,
    replaceSpansToDiffHunks(original, nextContent, aligned.matches),
  );
  const count = aligned.matches.length;
  const tierNote = formatTierNote(aligned.tier, aligned.score);
  return textResult(
    `Edited ${resolved} (${count} replacement${count === 1 ? '' : 's'}, +${added}/-${removed}, ${totalLines} lines${tierNote}).\n${diff}`,
  );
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

const SENSITIVE_ENV_KEY_RE =
  /(?:^|_)(?:SECRET|PASSWORD|PASSWD|PASSPHRASE|TOKEN|AUTHTOKEN|CREDENTIAL|CREDENTIALS|COOKIE|COOKIES|AUTHORIZATION|AUTH_?HEADER|AUTH_?KEY|AUTH_?SECRET|BASIC_AUTH|API_?KEY|ACCESS_KEY|SECRET_KEY|PRIVATE_KEY|SIGNING_KEY|ENCRYPTION_KEY|MASTER_KEY|SERVICE_ROLE_KEY|CLIENT_KEY|APP_KEY|SSH_KEY|PAT)(?:$|_)|(?:^|_)(?:OPENAI|ANTHROPIC|STRIPE|GITHUB|GITLAB|JWT|WEBHOOK|OAUTH)_KEY$|(?:^|_)WEBHOOK_URL$|(?:^|_)DSN$|__AUTH$/i;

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

export async function executeBuiltinTool(name, args = {}, options = {}) {
  switch (name) {
    case 'read':
      return runRead(args);
    case 'edit':
      return runEdit(args);
    case 'sh':
      return runSh(args);
    case 'search':
      return runSearch(args, { ...options, sanitizeEnv: sanitizeShellEnv });
    default:
      return textResult(`Unknown built-in tool: ${name}`, true);
  }
}
