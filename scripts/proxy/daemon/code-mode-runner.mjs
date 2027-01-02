import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { errMsg, safeTerminate, unwrapMcpResultValue } from '../tool-utils.mjs';
import { createCheckpointRecorder } from './checkpoints.mjs';
import { createCodeModeIpc } from './code-mode-ipc.mjs';
import { buildSandboxSpawn } from './sandbox.mjs';

const DEFAULT_TIMEOUT_MS = 60_000;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 300_000;
const DEFAULT_MAX_OUTPUT_BYTES = 16_384;
const MAX_DIAG_JSON_BYTES = 2 * 1024 * 1024;
const MAX_DIAG_FILES = 20;
const SANDBOX_RANK = { unsandboxed: 0, strict: 1, readonly: 2 };

async function runPostEditDiagnostics(editedFiles, conversationId, store) {
  const results = [];
  for (const rawPath of editedFiles) {
    if (results.length >= MAX_DIAG_FILES) break;
    const ext = extname(rawPath).toLowerCase();
    if (ext !== '.json' && ext !== '.js' && ext !== '.mjs') continue;
    let safePath;
    try {
      safePath = store.assertPathInMountedRoots(conversationId, rawPath);
    } catch {
      continue;
    }
    if (ext === '.json') {
      try {
        const raw = readFileSync(safePath, 'utf8');
        if (Buffer.byteLength(raw, 'utf8') > MAX_DIAG_JSON_BYTES) continue;
        JSON.parse(raw);
        results.push({ path: safePath, ok: true });
      } catch (err) {
        results.push({ path: safePath, ok: false, error: errMsg(err) });
      }
      continue;
    }
    const check = await new Promise(resolveDiag => {
      execFile(process.execPath, ['--check', safePath], { timeout: 3000 }, (err, _stdout, stderr) => {
        if (!err) resolveDiag({ path: safePath, ok: true });
        else resolveDiag({ path: safePath, ok: false, error: String(stderr || errMsg(err)).trim() });
      });
    });
    results.push(check);
  }
  return results;
}

function resolveGuestScriptPath() {
  if (import.meta.dirname) return resolve(import.meta.dirname, 'code-mode-guest.mjs');
  return fileURLToPath(new URL('./code-mode-guest.mjs', import.meta.url));
}

function clampTimeout(raw) {
  if (!Number.isFinite(Number(raw))) return DEFAULT_TIMEOUT_MS;
  return Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.round(Number(raw))));
}

function truncateBytes(str, maxBytes) {
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= maxBytes) return { text: str, truncated: false };
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true };
}

/**
 * Execute JavaScript code inside an OS-sandboxed Node ESM guest connected to the
 * daemon via an authenticated ephemeral IPC channel.
 *
 * @param {{
 *   conversationId: string;
 *   code: string;
 *   store: any;
 *   eventHub: any;
 *   tools?: Array<{ name: string; description?: string; inputSchema?: any; annotations?: any }>;
 *   executeTool: (tool: string, args: Record<string, unknown>, ctx: { conversationId: string; runId: string; assertPathAllowed: (p: string, opts?: any) => string; sandbox?: { mode: string; mountedRoots: string[]; binary?: string } }) => Promise<any>;
 *   sandboxMode?: 'strict' | 'readonly' | 'unsandboxed';
 *   defaultSandboxMode?: 'strict' | 'readonly' | 'unsandboxed';
 *   sandboxBinary?: string;
 *   timeoutMs?: number;
 *   maxOutputBytes?: number;
 *   maxSubcalls?: number;
 *   requireApprovalForMutations?: boolean;
 *   cwd?: string;
 * }} options
 */
export async function runCodeMode({
  conversationId,
  code,
  store,
  eventHub,
  tools = [],
  executeTool,
  sandboxMode = undefined,
  defaultSandboxMode = undefined,
  sandboxBinary = undefined,
  defaultMountedRoots = [],
  extraMountedRoots = [],
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  maxSubcalls = 100,
  requireApprovalForMutations = false,
  cwd = undefined,
}) {
  if (typeof code !== 'string' || !code.trim()) {
    throw new Error('code must be a non-empty string');
  }
  const runId = randomUUID();
  const startMs = Date.now();
  const session = store.getSession(conversationId);
  const policy = store.getPolicy(conversationId) ?? store.getPolicy('global');
  const policySandboxMode = policy?.sandboxMode ?? null;
  const floorSandboxMode = policySandboxMode ?? defaultSandboxMode ?? null;
  if (sandboxMode !== undefined && floorSandboxMode !== null) {
    const reqRank = SANDBOX_RANK[sandboxMode];
    const floorRank = SANDBOX_RANK[floorSandboxMode];
    if (reqRank !== undefined && floorRank !== undefined && reqRank < floorRank) {
      throw Object.assign(
        new Error(
          `Cannot weaken sandboxMode from ${policySandboxMode !== null ? 'policy' : 'default'} "${floorSandboxMode}" to "${sandboxMode}".`,
        ),
        { code: 'policy_denied' },
      );
    }
  }
  const effectiveSandboxMode = sandboxMode ?? floorSandboxMode ?? 'strict';
  const enabledTools = policy?.enabledTools ?? null;
  const sessionRoots = session?.mountedRoots ?? [];
  const extraRoots = Array.isArray(extraMountedRoots) ? extraMountedRoots : [];
  const fallbackRoots = Array.isArray(defaultMountedRoots) ? defaultMountedRoots : [];
  const mountedRoots =
    sessionRoots.length > 0 || extraRoots.length > 0
      ? [...new Set([...sessionRoots, ...extraRoots])]
      : [...new Set(fallbackRoots)];
  const noMountedRoots = effectiveSandboxMode !== 'unsandboxed' && mountedRoots.length === 0;
  const effectiveTimeout = clampTimeout(timeoutMs);
  const abortController = new AbortController();

  // Pausable execution timer + POSIX process-group freeze so awaiting human approval
  // never consumes the script timeout AND guest CPU/IO cannot execute while timer is disarmed.
  let remainingMs = effectiveTimeout;
  let timerStartedAt = 0;
  let timer = null;
  let pauseCount = 0;
  let onTimeoutFired = null;
  let activeChild = null;
  let childStopped = false;
  const signalChildGroup = sig => {
    if (process.platform === 'win32' || !activeChild?.pid || activeChild.exitCode !== null || activeChild.killed) {
      return false;
    }
    try {
      process.kill(-activeChild.pid, sig);
      return true;
    } catch {
      try {
        process.kill(activeChild.pid, sig);
        return true;
      } catch {
        return false;
      }
    }
  };
  const armTimer = () => {
    if (pauseCount > 0 || !onTimeoutFired || timer) return;
    timerStartedAt = Date.now();
    timer = setTimeout(() => {
      timer = null;
      remainingMs = 0;
      onTimeoutFired?.();
    }, Math.max(0, remainingMs));
    timer.unref?.();
  };
  const pauseTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
      remainingMs = Math.max(0, remainingMs - (Date.now() - timerStartedAt));
    }
  };
  const handleApprovalPause = paused => {
    if (paused) {
      pauseCount += 1;
      pauseTimer();
      if (pauseCount === 1 && !childStopped) {
        childStopped = signalChildGroup('SIGSTOP');
      }
    } else {
      pauseCount = Math.max(0, pauseCount - 1);
      if (pauseCount === 0) {
        if (childStopped) {
          signalChildGroup('SIGCONT');
          childStopped = false;
        }
        armTimer();
      }
    }
  };

  eventHub.emit('run_start', { runId, sandboxMode: effectiveSandboxMode }, conversationId);

  const checkpointRecorder = createCheckpointRecorder({ conversationId, store });
  const ipc = await createCodeModeIpc({
    runId,
    conversationId,
    store,
    eventHub,
    tools,
    executeTool,
    sandboxMode: effectiveSandboxMode,
    mountedRoots,
    sandboxBinary,
    enabledTools,
    requireApprovalForMutations,
    maxSubcalls,
    onApprovalPause: handleApprovalPause,
    checkpointRecorder,
    signal: abortController.signal,
  });

  let sandboxInfo = { mode: effectiveSandboxMode, kind: 'unknown' };
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  let exitCode = null;
  let spawnErr = null;

  try {
    const guestScriptPath = resolveGuestScriptPath();
    const spec = buildSandboxSpawn({
      command: process.execPath,
      args: [guestScriptPath],
      mountedRoots,
      ipcSocketPath: ipc.ipcSocketPath ?? undefined,
      ipcToken: ipc.ipcToken,
      runnerScriptPath: guestScriptPath,
      cwd,
      env: { DW_IPC_SOCKET: ipc.ipcSocketAddress },
      sandboxMode: effectiveSandboxMode,
      readonlyRoots: true,
      binary: sandboxBinary,
    });
    sandboxInfo = spec.sandbox;

    await new Promise(resolve => {
      let settled = false;
      const stdoutDecoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');
      let stdoutBytes = 0;
      let stderrBytes = 0;
      const finish = () => {
        if (settled) return;
        settled = true;
        stdout += stdoutDecoder.end();
        stderr += stderrDecoder.end();
        onTimeoutFired = null;
        activeChild = null;
        childStopped = false;
        pauseTimer();
        resolve();
      };
      const child = spawn(spec.command, spec.args, {
        cwd: spec.cwd,
        env: spec.env,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      activeChild = child;
      onTimeoutFired = () => {
        timedOut = true;
        abortController.abort();
        if (childStopped) {
          signalChildGroup('SIGCONT');
          childStopped = false;
        }
        safeTerminate(child, { force: true });
      };
      armTimer();

      const maxCapture = Math.max(maxOutputBytes * 32, 2 * 1024 * 1024);
      child.stdout.on('data', chunk => {
        if (stdoutBytes < maxCapture) {
          stdoutBytes += chunk.length;
          stdout += stdoutDecoder.write(chunk);
        }
      });
      child.stderr.on('data', chunk => {
        if (stderrBytes < maxCapture) {
          stderrBytes += chunk.length;
          stderr += stderrDecoder.write(chunk);
        }
      });
      child.stdin.on('error', () => {});
      child.stdin.end(code, 'utf8');
      child.once('error', err => {
        spawnErr = err;
        finish();
      });
      child.once('close', codeVal => {
        exitCode = codeVal;
        finish();
      });
    });
  } finally {
    abortController.abort();
    await ipc.close();
  }

  const durationMs = Math.max(0, Date.now() - startMs);
  const guest = ipc.getResult();
  const value = guest?.ok ? guest.value : undefined;
  const unwrappedValue = unwrapMcpResultValue(value);
  const serializedValue =
    value === undefined
      ? ''
      : unwrappedValue.isMcpResult
        ? unwrappedValue.text
        : JSON.stringify(value, null, 2);
  const combinedRaw = [stdout, stderr ? `[stderr]\n${stderr}` : '', serializedValue ? `[value]\n${serializedValue}` : '']
    .filter(Boolean)
    .join('\n');

  let truncated = false;
  let artifactId = null;
  let outStdout = stdout;
  let outStderr = stderr;
  let outValue = value;
  let valuePreview = undefined;
  const rawBytes = Buffer.byteLength(combinedRaw, 'utf8');
  if (rawBytes > maxOutputBytes) {
    truncated = true;
    const saved = store.putArtifact({
      conversationId,
      fileName: `code-mode-${runId.slice(0, 8)}.log`,
      body: combinedRaw,
    });
    artifactId = saved.id;
    const half = Math.max(256, Math.floor(maxOutputBytes / 2));
    outStdout = truncateBytes(stdout, half).text;
    outStderr = truncateBytes(stderr, half).text;
    if (serializedValue && Buffer.byteLength(serializedValue, 'utf8') > half) {
      outValue = undefined;
      valuePreview = truncateBytes(serializedValue, half).text;
    }
  }

  let ok = Boolean(guest?.ok) && !unwrappedValue.isError && !timedOut && !spawnErr;
  let error = undefined;
  if (spawnErr) error = errMsg(spawnErr);
  else if (timedOut) error = `Code Mode execution timed out after ${effectiveTimeout}ms.`;
  else if (!guest) error = stderr.trim() || `Code Mode guest exited unexpectedly (code ${exitCode}).`;
  else if (!guest.ok) error = guest.error || 'Code Mode execution failed.';
  else if (unwrappedValue.isError) error = unwrappedValue.text || 'Tool call failed.';

  const savedCheckpoint =
    ipc.editedFiles.size > 0 ? checkpointRecorder.commit(runId, ipc.editedFiles) : null;
  const checkpointId = savedCheckpoint?.id ?? null;

  const diagnostics =
    ok && ipc.editedFiles.size > 0
      ? await runPostEditDiagnostics(ipc.editedFiles, conversationId, store)
      : [];

  const errorCode =
    unwrappedValue.isError && typeof value?.structuredContent?.code === 'string'
      ? value.structuredContent.code
      : undefined;
  const tainted = Boolean(store.getSession(conversationId)?.tainted);
  const summary = {
    ok,
    runId,
    value: outValue,
    ...(valuePreview !== undefined ? { valuePreview } : {}),
    stdout: outStdout,
    stderr: outStderr,
    truncated,
    ...(truncated ? { rawBytes } : {}),
    artifactId,
    checkpointId,
    durationMs,
    calls: ipc.calls,
    sandbox: sandboxInfo,
    noMountedRoots,
    tainted,
    ...(diagnostics.length > 0 ? { diagnostics } : {}),
    ...(error ? { error } : {}),
    ...(errorCode ? { code: errorCode } : {}),
  };
  eventHub.emit('run_end', { runId, ok, durationMs, callCount: ipc.calls.length, truncated, artifactId, tainted }, conversationId);
  return summary;
}
