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

export const errMsg = err => err?.message ?? String(err);

export const jsonRpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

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

export function runChildWithTimeout(child, timeoutMs, { platform, onTimeout, onError, onClose, onStdout, onStderr }) {
  return new Promise(resolve => {
    let settled = false;
    let timedOut = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      safeTerminate(child, { platform, force: true });
      finish(onTimeout());
    }, timeoutMs);
    timer.unref?.();
    if (onStdout) child.stdout?.on('data', onStdout);
    if (onStderr) child.stderr?.on('data', onStderr);
    child.once('error', err => finish(onError(err)));
    child.once('close', (code, signal) => {
      if (!timedOut) finish(onClose(code, signal));
    });
  });
}
