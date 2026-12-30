import { hasCommandInput, isProcessTool, needsCommandGuard } from '../../../packages/core-protocol/src/tool-identity';

// Accept a small static subset of POSIX shell / PowerShell. Unknown syntax or a single unsafe stage
// sends the entire original command to manual review. Never rewrite the command.
const POSIX_SHELL_RE = /^(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh$/;
const POWERSHELL_RE = /^(?:[a-z]:\\windows\\system32\\(?:windowspowershell\\v1\.0\\)?)?(?:powershell|pwsh)(?:\.exe)?$/i;
const CMD_SHELL_RE = /^(?:[a-z]:\\windows\\system32\\)?cmd(?:\.exe)?$/i;
const GIT_SHORT_FLAG_RE = /^-[0-9nspbu]+$/;
const GIT_MAX_COUNT_RE = /^--max-count=\d+$/;
const SED_PRINT_RE = /^\d+(,\d+)?p$/;
const POS_INT_RE = /^[1-9]\d*$/;
const RTK_LEVEL_EQ_RE = /^--level=(none|minimal|aggressive)$/;
const RTK_LINES_EQ_RE = /^--(?:max|head|tail)-lines=[1-9]\d*$/;

const isPosixShell = (shell: string): boolean => POSIX_SHELL_RE.test(shell);
const isPowerShell = (shell: string): boolean => POWERSHELL_RE.test(shell);
const isCmdShell = (shell: string): boolean => CMD_SHELL_RE.test(shell);

const RTK_PASSTHROUGH_COMMANDS = new Set(['git', 'rg', 'grep', 'find', 'ls', 'wc']);
const RTK_LEVELS = new Set(['none', 'minimal', 'aggressive']);
const SAFE_GIT_SUBCOMMANDS = new Set(['status', 'diff', 'log', 'show', 'ls-files', 'rev-parse', 'blame', 'shortlog']);
const SAFE_GIT_FLAGS = new Set([
  '--',
  '--short',
  '--stat',
  '--name-only',
  '--name-status',
  '--oneline',
  '--cached',
  '--staged',
  '--porcelain',
  '--branch',
  '--no-pager',
  '--no-color',
  '--graph',
  '--all',
  '--decorate',
  '--show-toplevel',
]);
const SAFE_FIND_FLAGS = new Set([
  '-name',
  '-iname',
  '-path',
  '-ipath',
  '-type',
  '-size',
  '-mtime',
  '-maxdepth',
  '-mindepth',
  '-print',
  '-print0',
  '-empty',
  '-hidden',
  '-o',
  '-a',
  '-not',
  '-L',
  '-H',
  '-P',
]);
const SAFE_DEFAULT_COMMANDS = new Set([
  'pwd',
  'cd',
  'ls',
  'cat',
  'head',
  'tail',
  'wc',
  'echo',
  'grep',
  'egrep',
  'fgrep',
  'cut',
  'tr',
  'stat',
  'du',
  'df',
  'basename',
  'dirname',
  'realpath',
  'readlink',
  'uname',
  'whoami',
  'exit',
  'true',
  'false',
]);

const stripBinPrefix = (program: string): string => {
  if (program.charCodeAt(0) !== 47) return program;
  if (program.startsWith('/usr/bin/')) return program.slice(9);
  if (program.startsWith('/bin/')) return program.slice(5);
  return program;
};

function allowRtkRead(words: string[], startIdx: number): boolean {
  let hasFile = false;
  for (let i = startIdx; i < words.length; i++) {
    const arg = words[i]!;
    if (arg === '-n' || arg === '--line-numbers') continue;
    if (arg === '-l' || arg === '--level') {
      const val = words[++i];
      if (!val || !RTK_LEVELS.has(val)) return false;
      continue;
    }
    if (RTK_LEVEL_EQ_RE.test(arg)) continue;
    if (arg === '-m' || arg === '--max-lines' || arg === '--head-lines' || arg === '--tail-lines') {
      const val = words[++i];
      if (!val || !POS_INT_RE.test(val)) return false;
      continue;
    }
    if (RTK_LINES_EQ_RE.test(arg)) continue;
    if (arg.charCodeAt(0) === 45) return false;
    hasFile = true;
  }
  return hasFile;
}

function allowRtkStage(words: string[], startIdx: number, changedDir: boolean): boolean {
  if (startIdx >= words.length) return false;
  const sub = words[startIdx]!;
  if (sub.charCodeAt(0) === 45) return false;
  for (let i = startIdx; i < words.length; i++) {
    const arg = words[i]!;
    if (arg === '--skip-env' || arg.startsWith('--skip-env=')) return false;
  }
  const argStart = startIdx + 1;
  if (sub === 'bypass') {
    if (argStart >= words.length || words[argStart]!.charCodeAt(0) === 45) return false;
    if (stripBinPrefix(words[argStart]!) === 'rtk') return false;
    return automaticStage(words, argStart, changedDir);
  }
  if (RTK_PASSTHROUGH_COMMANDS.has(sub)) {
    return automaticStage(words, startIdx, changedDir);
  }
  if (sub === 'diff') {
    if (changedDir || argStart >= words.length) return false;
    for (let i = argStart; i < words.length; i++) {
      const arg = words[i]!;
      if (arg.charCodeAt(0) === 45 && arg !== '-') return false;
    }
    return true;
  }
  if (sub === 'read') {
    return allowRtkRead(words, argStart);
  }
  return false;
}

function automaticStage(words: string[], startIdx: number, changedDir = false): boolean {
  const name = stripBinPrefix(words[startIdx]!);
  const argStart = startIdx + 1;
  switch (name) {
    case 'rtk':
      return allowRtkStage(words, argStart, changedDir);
    case 'git': {
      if (changedDir || argStart >= words.length) return false;
      if (!SAFE_GIT_SUBCOMMANDS.has(words[argStart]!)) return false;
      for (let i = argStart; i < words.length; i++) {
        const arg = words[i]!;
        if (
          arg.charCodeAt(0) === 45 &&
          !SAFE_GIT_FLAGS.has(arg) &&
          !GIT_SHORT_FLAG_RE.test(arg) &&
          !GIT_MAX_COUNT_RE.test(arg)
        ) {
          return false;
        }
      }
      return true;
    }
    case 'rg':
      for (let i = argStart; i < words.length; i++) {
        const arg = words[i]!;
        if (arg.startsWith('--pre') || arg.startsWith('--hostname-bin')) return false;
      }
      return true;
    case 'find':
      for (let i = argStart; i < words.length; i++) {
        const arg = words[i]!;
        if (arg.charCodeAt(0) === 45 && !SAFE_FIND_FLAGS.has(arg)) return false;
      }
      return true;
    case 'sed':
      if (words.length - argStart < 2 || words[argStart] !== '-n' || !SED_PRINT_RE.test(words[argStart + 1]!)) {
        return false;
      }
      for (let i = argStart + 2; i < words.length; i++) {
        if (words[i]!.charCodeAt(0) === 45) return false;
      }
      return true;
    case 'printf':
      for (let i = argStart; i < words.length; i++) {
        const arg = words[i]!;
        if (arg.startsWith('-v') || arg.includes('%n')) return false;
      }
      return true;
    default:
      return SAFE_DEFAULT_COMMANDS.has(name);
  }
}

type ProcessArgs = { command?: unknown; shell?: unknown; cwd?: unknown } | undefined;

const isSepOrWs = (c: number): boolean => c === 32 || c === 9 || c === 59 || c === 124 || c === 38 || c === 10;
const isWordCode = (c: number): boolean =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
const isInvalidUnquotedCode = (c: number): boolean =>
  c <= 32 ||
  c === 59 ||
  c === 38 ||
  c === 124 ||
  c === 60 ||
  c === 62 ||
  c === 40 ||
  c === 41 ||
  c === 123 ||
  c === 125 ||
  c === 39 ||
  c === 34 ||
  c === 92 ||
  c === 36 ||
  c === 96;

function isDirChangeProg(word: string): boolean {
  let slash = -1;
  for (let i = word.length - 1; i >= 0; i--) {
    const c = word.charCodeAt(i);
    if (c === 47 || c === 92) {
      slash = i;
      break;
    }
  }
  const base = (slash >= 0 ? word.slice(slash + 1) : word).toLowerCase();
  return base === 'cd' || base === 'chdir' || base === 'set-location' || base === 'sl';
}

function inspectProcess(args: ProcessArgs, guardrail = true): boolean {
  const command = args?.command;
  if (typeof command !== 'string' || !command.trim() || command.includes('\0')) return false;
  if (args?.cwd !== undefined && (typeof args.cwd !== 'string' || args.cwd.includes('\0'))) return false;
  if (
    args?.shell !== undefined &&
    (typeof args.shell !== 'string' ||
      (!isPosixShell(args.shell) && !isPowerShell(args.shell) && !isCmdShell(args.shell)))
  )
    return false;

  if (!guardrail) return true;
  if (typeof args?.shell === 'string' && isCmdShell(args.shell)) return false;

  // Char-code tokenizer stopping at unsupported syntax (substitution, redirection,
  // unbalanced quotes, etc.) instead of silently skipping it.
  // Reject \", \$, and \` inside double quotes because PowerShell treats \ as literal and ` as escape.
  const len = command.length;
  const words: string[] = [];
  let seen = false;
  let changedDir = typeof args?.cwd === 'string' && args.cwd.trim().length > 0;
  let i = 0;

  while (i < len) {
    const c = command.charCodeAt(i);
    if (c === 32 || c === 9) {
      i++;
      continue;
    }
    if (c === 59 || c === 10) {
      if (words.length > 0) {
        if (!automaticStage(words, 0, changedDir)) return false;
        if (isDirChangeProg(words[0]!)) changedDir = true;
        words.length = 0;
      }
      i++;
      continue;
    }
    if (c === 38) {
      if (i + 1 >= len || command.charCodeAt(i + 1) !== 38) return false;
      if (words.length > 0) {
        if (!automaticStage(words, 0, changedDir)) return false;
        if (isDirChangeProg(words[0]!)) changedDir = true;
        words.length = 0;
      }
      i += 2;
      continue;
    }
    if (c === 124) {
      if (words.length > 0) {
        if (!automaticStage(words, 0, changedDir)) return false;
        if (isDirChangeProg(words[0]!)) changedDir = true;
        words.length = 0;
      }
      i += i + 1 < len && command.charCodeAt(i + 1) === 124 ? 2 : 1;
      continue;
    }
    if (i > 0 && !isSepOrWs(command.charCodeAt(i - 1))) return false;
    if (c === 35) {
      const nl = command.indexOf('\n', i + 1);
      i = nl === -1 ? len : nl;
      continue;
    }
    if (
      c === 50 &&
      i + 3 < len &&
      command.charCodeAt(i + 1) === 62 &&
      command.charCodeAt(i + 2) === 38 &&
      command.charCodeAt(i + 3) === 49 &&
      (i + 4 === len || isSepOrWs(command.charCodeAt(i + 4)))
    ) {
      i += 4;
      continue;
    }
    if (c === 39) {
      const close = command.indexOf("'", i + 1);
      if (close === -1) return false;
      words.push(command.slice(i + 1, close));
      seen = true;
      i = close + 1;
      continue;
    }
    if (c === 34) {
      let j = i + 1;
      let closed = false;
      while (j < len) {
        const dc = command.charCodeAt(j);
        if (dc === 34) {
          words.push(command.slice(i + 1, j));
          seen = true;
          i = j + 1;
          closed = true;
          break;
        }
        if (dc === 92) {
          if (j + 1 >= len) return false;
          const esc = command.charCodeAt(j + 1);
          if (esc === 34 || esc === 36 || esc === 96) return false;
          j += 2;
          continue;
        }
        if (dc === 96) return false;
        if (dc === 36) {
          if (command.startsWith('HOME', j + 1) && (j + 5 >= len || !isWordCode(command.charCodeAt(j + 5)))) {
            j += 5;
            continue;
          }
          if (command.startsWith('PWD', j + 1) && (j + 4 >= len || !isWordCode(command.charCodeAt(j + 4)))) {
            j += 4;
            continue;
          }
          return false;
        }
        j++;
      }
      if (!closed) return false;
      continue;
    }
    let j = i;
    while (j < len) {
      const uc = command.charCodeAt(j);
      if (isInvalidUnquotedCode(uc)) break;
      if (uc === 42 || uc === 63 || uc === 91) return false;
      j++;
    }
    if (j === i) return false;
    words.push(command.slice(i, j));
    seen = true;
    i = j;
  }

  return seen && (words.length === 0 || automaticStage(words, 0, changedDir));
}

export function canAutoRunProcess(args: ProcessArgs, guardrail = true): boolean {
  return Boolean(inspectProcess(args, guardrail));
}

export interface ToolHints {
  providerId?: string;
  commandCompatible?: boolean;
  readOnly?: boolean;
  destructive?: boolean;
}

export function toolHints(tool: {
  providerId?: string;
  annotations?: Record<string, unknown>;
  inputSchema?: unknown;
  input_schema?: unknown;
}): ToolHints {
  return {
    providerId: tool.providerId,
    commandCompatible:
      tool.inputSchema === undefined && tool.input_schema === undefined
        ? undefined
        : hasCommandInput(tool.inputSchema ?? tool.input_schema) === true,
    readOnly: typeof tool.annotations?.readOnlyHint === 'boolean' ? tool.annotations.readOnlyHint : undefined,
    destructive: tool.annotations?.destructiveHint === true,
  };
}

export function callEffect(name: string, args: ProcessArgs, hints: ToolHints = {}) {
  if (hints.commandCompatible !== false && isProcessTool(name, hints.providerId)) {
    // Build and test scripts may change state even when the syntax guard permits them.
    return inspectProcess(args) === true ? 'readonly' : 'shell';
  }
  if (hints.destructive || hints.readOnly === false) return 'mutating';
  return hints.readOnly && !needsCommandGuard(name) ? 'readonly' : 'unknown';
}
