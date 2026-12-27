import { hasCommandInput, isProcessTool, needsCommandGuard } from '../../../packages/core-protocol/src/tool-identity';

// Accept a small static subset of POSIX shell / PowerShell. Unknown syntax or a single unsafe stage
// sends the entire original command to manual review. Never rewrite the command.
const isPosixShell = (shell: string): boolean => /^(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh$/.test(shell);
const isPowerShell = (shell: string): boolean =>
  /^(?:[a-z]:\\windows\\system32\\(?:windowspowershell\\v1\.0\\)?)?(?:powershell|pwsh)(?:\.exe)?$/i.test(shell);
const isCmdShell = (shell: string): boolean => /^(?:[a-z]:\\windows\\system32\\)?cmd(?:\.exe)?$/i.test(shell);

const RTK_PASSTHROUGH_COMMANDS = new Set(['git', 'rg', 'grep', 'find', 'ls', 'wc']);

function allowRtkRead(args: string[]): boolean {
  let hasFile = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '-n' || arg === '--line-numbers') continue;
    if (arg === '-l' || arg === '--level') {
      const val = args[++i];
      if (!val || !/^(none|minimal|aggressive)$/.test(val)) return false;
      continue;
    }
    if (/^--level=(none|minimal|aggressive)$/.test(arg)) continue;
    if (arg === '-m' || arg === '--max-lines' || arg === '--head-lines' || arg === '--tail-lines') {
      const val = args[++i];
      if (!val || !/^[1-9]\d*$/.test(val)) return false;
      continue;
    }
    if (/^--(?:max|head|tail)-lines=[1-9]\d*$/.test(arg)) continue;
    if (arg.startsWith('-')) return false;
    hasFile = true;
  }
  return hasFile;
}

function allowRtkStage(args: string[], changedDir = false): boolean {
  if (!args.length || args[0].startsWith('-')) return false;
  if (args.some(arg => arg === '--skip-env' || arg.startsWith('--skip-env='))) return false;
  const [sub, ...subArgs] = args;
  if (sub === 'bypass') {
    if (!subArgs.length || subArgs[0].startsWith('-')) return false;
    if (subArgs[0].replace(/^\/(?:usr\/)?bin\//, '') === 'rtk') return false;
    return automaticStage(subArgs, changedDir);
  }
  if (RTK_PASSTHROUGH_COMMANDS.has(sub)) {
    return automaticStage([sub, ...subArgs], changedDir);
  }
  if (sub === 'diff') {
    if (changedDir) return false;
    return subArgs.length >= 1 && subArgs.every(arg => !arg.startsWith('-') || arg === '-');
  }
  if (sub === 'read') {
    return allowRtkRead(subArgs);
  }
  return false;
}

function automaticStage([program, ...args]: string[], changedDir = false): boolean {
  const name = program.replace(/^\/(?:usr\/)?bin\//, '');
  switch (name) {
    case 'rtk':
      return allowRtkStage(args, changedDir);
    case 'git':
      if (changedDir) return false;
      return (
        /^(status|diff|log|show|ls-files|rev-parse|blame|shortlog)$/.test(args[0]) &&
        args.every(
          arg =>
            !arg.startsWith('-') ||
            /^(--|--short|--stat|--name-only|--name-status|--oneline|--cached|--staged|--porcelain|--branch|--no-pager|--no-color|--graph|--all|--decorate|--show-toplevel|--max-count=\d+|-[0-9nspbu]+)$/.test(
              arg,
            ),
        )
      );
    case 'rg':
      return !args.some(arg => arg.startsWith('--pre') || arg.startsWith('--hostname-bin'));
    case 'find':
      return args.every(
        arg =>
          !arg.startsWith('-') ||
          /^-(name|iname|path|ipath|type|size|mtime|maxdepth|mindepth|print0?|empty|hidden|o|a|not|L|H|P)$/.test(arg),
      );
    case 'sed':
      return (
        args.length >= 2 &&
        args[0] === '-n' &&
        /^\d+(,\d+)?p$/.test(args[1]) &&
        args.slice(2).every(arg => !arg.startsWith('-'))
      );
    case 'printf':
      return !args.some(arg => arg.startsWith('-v') || arg.includes('%n'));
    default:
      return /^(pwd|cd|ls|cat|head|tail|wc|echo|grep|egrep|fgrep|cut|tr|stat|du|df|basename|dirname|realpath|readlink|uname|whoami|exit|true|false)$/.test(
        name,
      );
  }
}

type ProcessArgs = { command?: unknown; shell?: unknown; cwd?: unknown } | undefined;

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

  // Sticky matching stops at unsupported syntax (substitution, redirection,
  // unbalanced quotes, etc.) instead of silently skipping it.
  // Reject \", \$, and \` inside double quotes because PowerShell treats \ as literal and ` as escape.
  const token =
    /[ \t]+|#[^\n]*|&&|\|\|?|[;\n]|2>&1(?=[ \t;|&\n]|$)|'[^']*'|"(?:[^"\\$`]|\\[^"$`]|\$(?:HOME|PWD)\b)*"|[^ \t\n\r;&|<>(){}'"\\$`]+/y;
  let words: string[] = [];
  let seen = false;
  let changedDir = typeof args?.cwd === 'string' && args.cwd.trim().length > 0;
  function finishStage() {
    if (!words.length) return true;
    const stage = automaticStage(words, changedDir);
    const prog = words[0].replace(/^.*[/\\]/, '').toLowerCase();
    if (prog === 'cd' || prog === 'chdir' || prog === 'set-location' || prog === 'sl') {
      changedDir = true;
    }
    words = [];
    return stage;
  }
  while (token.lastIndex < command.length) {
    const start = token.lastIndex;
    const part = token.exec(command)?.[0];
    if (!part) return false;
    if (/^[ \t]/.test(part)) continue;
    if (/^[;&|\n]/.test(part)) {
      if (!finishStage()) return false;
      continue;
    }
    if (start && !/[ \t;|&\n]/.test(command[start - 1])) return false;
    if (part.startsWith('#') || part === '2>&1') continue;
    if (!/^['"]/.test(part) && /[*?\[]/.test(part)) return false;
    words.push(/^['"]/.test(part) ? part.slice(1, -1) : part);
    seen = true;
  }
  return seen && finishStage();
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
