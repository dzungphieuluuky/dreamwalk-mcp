import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { resolveSpawnSpec, terminateChildProcess } from './spawn-spec.mjs';

export const textResult = (text, isError = false, structuredContent = undefined) => ({
  content: [{ type: 'text', text }],
  ...(isError ? { isError: true } : {}),
  ...(structuredContent !== undefined ? { structuredContent } : {}),
});

export const validatePathArg = rawPath =>
  typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')
    ? { error: 'path must be a non-empty string without NUL bytes.' }
    : { resolved: resolve(rawPath) };

export const isPositiveInt = value => Number.isSafeInteger(value) && value >= 1;

export const isPlainObject = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));

export function unwrapMcpResultValue(val) {
  if (!isPlainObject(val) || !Array.isArray(val.content)) {
    return { isMcpResult: false, isError: false, text: '' };
  }
  const allEntriesValid = val.content.every(item => isPlainObject(item) && typeof item.type === 'string');
  if (!allEntriesValid) {
    return { isMcpResult: false, isError: false, text: '' };
  }
  const text = val.content
    .filter(item => item.type === 'text' && typeof item.text === 'string')
    .map(item => item.text)
    .join('\n');
  return { isMcpResult: true, isError: val.isError === true, text };
}

export const errMsg = err => err?.message ?? String(err);

export const jsonRpcError = (id, code, message, data = undefined) => ({
  jsonrpc: '2.0',
  id,
  error: data !== undefined ? { code, message, data } : { code, message },
});

export function safeTerminate(child, opts) {
  try {
    terminateChildProcess(child, opts);
    return true;
  } catch {
    return false;
  }
}

export function spawnManaged(command, args, { env, cwd, platform, detached, stdio } = {}) {
  const spec = resolveSpawnSpec(command, args, { env, cwd, platform });
  return {
    spawn() {
      return spawn(spec.command, spec.args, {
        env,
        cwd,
        ...(detached !== undefined ? { detached } : {}),
        windowsHide: true,
        ...spec.options,
        stdio,
      });
    },
  };
}

export function runChildWithTimeout(child, timeoutMs, handlers) {
  const { platform, stallTimeoutMs, onTimeout, onError, onClose, onStdout, onStderr } = handlers;
  return new Promise(resolve => {
    let settled = false;
    let stalled = false;
    let idleTimer;
    let killTimer;
    const finish = result => {
      settled = true;
      clearTimeout(timer);
      clearTimeout(idleTimer);
      clearTimeout(killTimer);
      resolve(result);
    };
    const forceStop = () => {
      safeTerminate(child, { platform, force: true });
      finish(onTimeout(stalled));
    };
    const timer = setTimeout(forceStop, timeoutMs);
    timer.unref?.();
    if (stallTimeoutMs > 0 && stallTimeoutMs < timeoutMs) {
      idleTimer = setTimeout(() => {
        stalled = true;
        safeTerminate(child, { platform });
        // The hard deadline remains armed during the SIGTERM grace period.
        killTimer = setTimeout(forceStop, 250);
      }, stallTimeoutMs);
      idleTimer.unref?.();
      const refresh = () => {
        if (!settled && !stalled) idleTimer.refresh();
      };
      child.stdout?.on('data', refresh);
      child.stderr?.on('data', refresh);
    }
    if (onStdout) child.stdout?.on('data', onStdout);
    if (onStderr) child.stderr?.on('data', onStderr);
    child.once('error', err => {
      if (!settled && !stalled) finish(onError(err));
    });
    child.once('close', (code, signal) => {
      if (!settled) finish(stalled ? onTimeout(true) : onClose(code, signal));
    });
  });
}
