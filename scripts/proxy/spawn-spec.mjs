import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';

function getEnv(env, name) {
  if (!env || typeof env !== 'object') return undefined;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === target && typeof value === 'string') {
      return value;
    }
  }
  return undefined;
}

function parsePathExt(env) {
  const raw = getEnv(env, 'PATHEXT') || DEFAULT_PATHEXT;
  return raw
    .split(';')
    .map(ext => ext.trim().toLowerCase())
    .filter(Boolean);
}

function isBatchFile(filePath) {
  const lower = filePath.toLowerCase();
  return lower.endsWith('.cmd') || lower.endsWith('.bat');
}

function isExistingFile(filePath, existsSync, statSync) {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function escapeWinBatchArg(arg) {
  const value = String(arg);
  if (/[\r\n\0]/.test(value)) {
    throw new Error('Windows batch command arguments cannot contain newlines or NUL bytes');
  }
  let escaped = value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1');
  escaped = `"${escaped}"`;
  return escaped.replace(/[()%!^"<>&|]/g, '^$&');
}

function resolveWindowsExecutable(command, { env, cwd, existsSync, statSync }) {
  const pathext = parsePathExt(env);
  const lowerCommand = command.toLowerCase();
  const hasKnownExt = pathext.some(ext => lowerCommand.endsWith(ext));

  const candidatesFor = base =>
    hasKnownExt ? [base, ...pathext.map(ext => base + ext)] : [...pathext.map(ext => base + ext), base];

  if (/[\\/:]/.test(command)) {
    const resolvedBase = path.win32.resolve(cwd, command);
    for (const candidate of candidatesFor(resolvedBase)) {
      if (isExistingFile(candidate, existsSync, statSync)) {
        return candidate;
      }
    }
    return undefined;
  }

  const rawPath = getEnv(env, 'PATH') || '';
  const dirs = rawPath
    .split(';')
    .map(entry => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);

  for (const dir of dirs) {
    const base = path.win32.join(dir, command);
    for (const candidate of candidatesFor(base)) {
      if (isExistingFile(candidate, existsSync, statSync)) {
        return candidate;
      }
    }
  }
  return undefined;
}

export function resolveSpawnSpec(
  command,
  args = [],
  {
    platform = process.platform,
    env = process.env,
    cwd = process.cwd(),
    existsSync = fs.existsSync,
    statSync = fs.statSync,
  } = {},
) {
  const normalizedArgs = Array.isArray(args) ? args.map(String) : [];
  if (platform !== 'win32') {
    return { command, args: normalizedArgs, options: { shell: false } };
  }

  const resolved = resolveWindowsExecutable(command, { env, cwd, existsSync, statSync });
  if (!resolved) {
    return { command, args: normalizedArgs, options: { shell: false } };
  }

  if (isBatchFile(resolved)) {
    if (/[\r\n\0"]/.test(resolved)) {
      throw new Error('Windows batch executable path cannot contain quotes, newlines, or NUL bytes');
    }
    const escapedArgs = normalizedArgs.map(escapeWinBatchArg);
    const cmdLine = `"${resolved}"${escapedArgs.length ? ' ' + escapedArgs.join(' ') : ''}`;
    return {
      command: getEnv(env, 'COMSPEC') || 'cmd.exe',
      args: ['/d', '/s', '/c', `"${cmdLine}"`],
      options: { shell: false, windowsVerbatimArguments: true },
    };
  }

  return { command: resolved, args: normalizedArgs, options: { shell: false } };
}

export function terminateChildProcess(child, { platform = process.platform, force = false } = {}) {
  if (!child) return;
  try {
    child.stdin?.end();
  } catch {
    // ignore
  }
  if (platform === 'win32' && child.pid) {
    try {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', () => {
        try {
          child.kill();
        } catch {
          // ignore
        }
      });
      return;
    } catch {
      try {
        child.kill();
      } catch {
        // ignore
      }
      return;
    }
  }
  if (platform !== 'win32' && child.pid) {
    try {
      process.kill(-child.pid, force ? 'SIGKILL' : 'SIGTERM');
      return;
    } catch {
      // fall through to direct child.kill
    }
  }
  try {
    child.kill(force ? 'SIGKILL' : undefined);
  } catch {
    // ignore
  }
}
