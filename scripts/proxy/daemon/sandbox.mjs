import { accessSync, constants as fsConstants, realpathSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve, sep } from 'node:path';

export const VALID_SANDBOX_MODES = new Set(['strict', 'readonly', 'unsandboxed']);
const SYSTEM_RO_PREFIXES = ['/usr/', '/lib/', '/lib64/', '/bin/', '/sbin/'];

export class SandboxUnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SandboxUnavailableError';
    this.code = 'sandbox_unavailable';
  }
}

function isExecutable(filePath) {
  try {
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findBinary(nameOrPath) {
  if (!nameOrPath || typeof nameOrPath !== 'string') return null;
  if (isAbsolute(nameOrPath) || nameOrPath.includes(sep)) {
    return isExecutable(nameOrPath) ? nameOrPath : null;
  }
  const pathDirs = (process.env.PATH || '/usr/local/bin:/usr/bin:/bin').split(delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = join(dir, nameOrPath);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

export function probeSandbox({ platform = process.platform, binary = undefined } = {}) {
  if (platform === 'linux') {
    const target = binary ?? 'bwrap';
    const found = findBinary(target);
    return found
      ? { available: true, kind: 'bwrap', binary: found }
      : {
          available: false,
          kind: 'bwrap',
          binary: null,
          reason: `Linux sandbox binary "${target}" is not installed or not executable.`,
        };
  }
  if (platform === 'darwin') {
    const target = binary ?? 'sandbox-exec';
    const found = findBinary(target);
    return found
      ? { available: true, kind: 'sandbox-exec', binary: found }
      : {
          available: false,
          kind: 'sandbox-exec',
          binary: null,
          reason: `macOS sandbox binary "${target}" is not installed or not executable.`,
        };
  }
  if (platform === 'win32') {
    return { available: true, kind: 'windows-ipc-jail', binary: null };
  }
  return {
    available: false,
    kind: 'unsupported',
    binary: null,
    reason: `No OS sandbox backend is available for platform "${platform}".`,
  };
}

export function scrubGuestEnv({
  extra = {},
  pathEnv = '/usr/local/bin:/usr/bin:/bin',
  ipcSocketPath = undefined,
  ipcToken = undefined,
} = {}) {
  /** @type {Record<string, string>} */
  const env = {
    PATH: pathEnv,
    HOME: '/tmp',
    TMPDIR: '/tmp',
    NODE_NO_WARNINGS: '1',
  };
  if (typeof ipcSocketPath === 'string' && ipcSocketPath) env.DW_IPC_SOCKET = ipcSocketPath;
  if (typeof ipcToken === 'string' && ipcToken) env.DW_IPC_TOKEN = ipcToken;
  for (const [k, v] of Object.entries(extra ?? {})) {
    if (typeof v === 'string') env[k] = v;
  }
  return env;
}

function isWithinRoot(candidate, root) {
  if (candidate === root) return true;
  const prefix = root.endsWith(sep) ? root : root + sep;
  return candidate.startsWith(prefix);
}

function safeRealpath(target) {
  try {
    return realpathSync(target);
  } catch {
    return resolve(target);
  }
}

function seatbeltEscape(str) {
  return String(str).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export function buildSeatbeltProfile({
  mountedRoots = [],
  ipcSocketPath = undefined,
  runnerScriptPath = undefined,
  nodeExecPath = undefined,
  sandboxMode = 'strict',
} = {}) {
  const lines = [
    '(version 1)',
    '(deny default)',
    '(allow process*)',
    '(allow sysctl-read)',
    '(allow mach-lookup)',
    '(allow file-read* (subpath "/usr") (subpath "/System") (subpath "/Library") (subpath "/private/var/db") (subpath "/dev"))',
    '(allow file-write* (literal "/dev/null") (literal "/dev/zero"))',
    '(allow file-read* file-write* (subpath "/tmp") (subpath "/private/tmp"))',
  ];
  for (const extraRo of [nodeExecPath, runnerScriptPath]) {
    if (extraRo) {
      const real = safeRealpath(extraRo);
      lines.push(`(allow file-read* (literal "${seatbeltEscape(real)}"))`);
      if (real !== extraRo) lines.push(`(allow file-read* (literal "${seatbeltEscape(extraRo)}"))`);
    }
  }
  for (const root of mountedRoots) {
    const real = safeRealpath(root);
    const ops = sandboxMode === 'readonly' ? 'file-read*' : 'file-read* file-write*';
    lines.push(`(allow ${ops} (subpath "${seatbeltEscape(real)}"))`);
  }
  if (ipcSocketPath) {
    const realSock = safeRealpath(ipcSocketPath);
    lines.push(`(allow network-outbound (remote unix-socket (path-literal "${seatbeltEscape(realSock)}")))`);
  }
  return lines.join('\n');
}

function pushUniqueRoBind(args, seen, filePath) {
  if (!filePath || !isAbsolute(filePath)) return;
  if (SYSTEM_RO_PREFIXES.some(prefix => filePath.startsWith(prefix))) return;
  const real = safeRealpath(filePath);
  if (!seen.has(real) && !SYSTEM_RO_PREFIXES.some(prefix => real.startsWith(prefix))) {
    seen.add(real);
    args.push('--ro-bind', real, real);
  }
  if (real !== filePath && !seen.has(filePath)) {
    seen.add(filePath);
    args.push('--ro-bind', filePath, filePath);
  }
}

/**
 * Build a sandboxed spawn specification for executing untrusted/guest code.
 * Fails closed with SandboxUnavailableError when sandboxMode is strict/readonly
 * and the platform sandbox binary is unavailable.
 *
 * @param {{
 *   command: string;
 *   args?: string[];
 *   mountedRoots?: string[];
 *   ipcSocketPath?: string;
 *   ipcToken?: string;
 *   runnerScriptPath?: string;
 *   cwd?: string;
 *   env?: Record<string, string>;
 *   sandboxMode?: 'strict' | 'readonly' | 'unsandboxed';
 *   platform?: string;
 *   binary?: string;
 * }} options
 * @returns {{ command: string; args: string[]; cwd: string; env: Record<string, string>; sandbox: { mode: string; kind: string; binary: string | null } }}
 */
export function buildSandboxSpawn({
  command,
  args = [],
  mountedRoots = [],
  ipcSocketPath = undefined,
  ipcToken = undefined,
  runnerScriptPath = undefined,
  cwd = undefined,
  env = {},
  sandboxMode = 'strict',
  platform = process.platform,
  binary = undefined,
}) {
  if (!VALID_SANDBOX_MODES.has(sandboxMode)) {
    throw new Error(`Invalid sandboxMode "${String(sandboxMode)}". Expected strict, readonly, or unsandboxed.`);
  }
  const canonicalRoots = [...new Set(mountedRoots.map(r => safeRealpath(r)))];
  const resolvedCwd = cwd ? safeRealpath(cwd) : undefined;
  const safeCwd =
    sandboxMode === 'unsandboxed'
      ? (resolvedCwd ?? canonicalRoots[0] ?? process.cwd())
      : resolvedCwd && canonicalRoots.some(r => isWithinRoot(resolvedCwd, r))
        ? resolvedCwd
        : (canonicalRoots[0] ?? (platform === 'win32' ? process.cwd() : '/tmp'));

  const guestEnv = scrubGuestEnv({
    extra: env,
    ipcSocketPath,
    ipcToken,
  });

  if (sandboxMode === 'unsandboxed') {
    return {
      command,
      args,
      cwd: safeCwd,
      env: guestEnv,
      sandbox: { mode: 'unsandboxed', kind: 'none', binary: null },
    };
  }

  const probe = probeSandbox({ platform, binary });
  if (!probe.available) {
    throw new SandboxUnavailableError(probe.reason ?? `OS sandbox unavailable on ${platform}`);
  }

  if (probe.kind === 'bwrap') {
    const bwrapArgs = [
      '--unshare-net',
      '--unshare-pid',
      '--die-with-parent',
      '--new-session',
      '--tmpfs',
      '/tmp',
      '--proc',
      '/proc',
      '--dev',
      '/dev',
      '--ro-bind',
      '/usr',
      '/usr',
      '--ro-bind-try',
      '/lib',
      '/lib',
      '--ro-bind-try',
      '/lib64',
      '/lib64',
      '--ro-bind-try',
      '/bin',
      '/bin',
      '--ro-bind-try',
      '/sbin',
      '/sbin',
      '--ro-bind-try',
      '/etc/alternatives',
      '/etc/alternatives',
      '--ro-bind-try',
      '/etc/ld.so.cache',
      '/etc/ld.so.cache',
      '--ro-bind-try',
      '/etc/ld.so.conf',
      '/etc/ld.so.conf',
      '--ro-bind-try',
      '/etc/ld.so.conf.d',
      '/etc/ld.so.conf.d',
    ];

    const seenRo = new Set();
    let guestCommand = command;
    if (isAbsolute(command) && !SYSTEM_RO_PREFIXES.some(prefix => command.startsWith(prefix))) {
      const realCmd = safeRealpath(command);
      if (!SYSTEM_RO_PREFIXES.some(prefix => realCmd.startsWith(prefix))) {
        guestCommand = '/opt/dw-runtime/node';
        bwrapArgs.push('--ro-bind', realCmd, guestCommand);
        seenRo.add(realCmd);
      }
    }
    const guestArgs = [...args];
    if (runnerScriptPath) {
      const realRunner = safeRealpath(runnerScriptPath);
      const guestRunnerPath = '/opt/dw-runtime/guest.mjs';
      bwrapArgs.push('--ro-bind', realRunner, guestRunnerPath);
      seenRo.add(realRunner);
      for (let i = 0; i < guestArgs.length; i++) {
        if (guestArgs[i] === runnerScriptPath || guestArgs[i] === realRunner) {
          guestArgs[i] = guestRunnerPath;
        }
      }
    }

    const bindFlag = sandboxMode === 'readonly' ? '--ro-bind' : '--bind';
    for (const root of canonicalRoots) {
      bwrapArgs.push(bindFlag, root, root);
    }

    if (ipcSocketPath) {
      const realSock = safeRealpath(ipcSocketPath);
      bwrapArgs.push('--bind', realSock, realSock);
      guestEnv.DW_IPC_SOCKET = realSock;
    }

    bwrapArgs.push('--chdir', safeCwd, '--', guestCommand, ...guestArgs);

    return {
      command: probe.binary,
      args: bwrapArgs,
      cwd: '/',
      env: guestEnv,
      sandbox: { mode: sandboxMode, kind: 'bwrap', binary: probe.binary },
    };
  }

  if (probe.kind === 'sandbox-exec') {
    const profile = buildSeatbeltProfile({
      mountedRoots: canonicalRoots,
      ipcSocketPath,
      runnerScriptPath,
      nodeExecPath: command,
      sandboxMode,
    });
    return {
      command: probe.binary,
      args: ['-p', profile, command, ...args],
      cwd: safeCwd,
      env: guestEnv,
      sandbox: { mode: sandboxMode, kind: 'sandbox-exec', binary: probe.binary },
    };
  }

  // Windows: direct spawn with scrubbed env and daemon IPC path jail.
  return {
    command,
    args,
    cwd: safeCwd,
    env: guestEnv,
    sandbox: { mode: sandboxMode, kind: 'windows-ipc-jail', binary: null },
  };
}
