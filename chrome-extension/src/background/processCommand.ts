// Accept a small static subset of POSIX shell / PowerShell. Unknown syntax or a single unsafe stage
// sends the entire original command to manual review. Never rewrite the command.
const isPosixShell = (shell: string): boolean => /^(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh$/.test(shell);
const isPowerShell = (shell: string): boolean =>
  /^(?:[a-z]:\\windows\\system32\\(?:windowspowershell\\v1\.0\\)?)?(?:powershell|pwsh)(?:\.exe)?$/i.test(shell);
const isCmdShell = (shell: string): boolean => /^(?:[a-z]:\\windows\\system32\\)?cmd(?:\.exe)?$/i.test(shell);

function automaticStage([program, ...args]: string[]): boolean {
  const name = program.replace(/^\/(?:usr\/)?bin\//, '');
  switch (name) {
    case 'git':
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
    case 'npm':
    case 'pnpm':
    case 'yarn':
      if (args[0] === 'run') args.shift();
      return (
        /^(test|build|build:chrome|typecheck|type-check)$/.test(args[0]) &&
        args.slice(1).every(arg => /^(--|--run|--runInBand|--no-cache|--coverage|--silent)$/.test(arg))
      );
    case 'cargo':
    case 'go':
      return (
        /^(build|test|check)$/.test(args[0]) &&
        args.slice(1).every(arg => /^(--workspace|--release|--all|\.\/\.\.\.)$/.test(arg))
      );
    case 'node':
      return args.length === 1 && args[0] === '--test';
    case 'python':
    case 'python3':
      return (
        args[0] === '-m' && /^(pytest|unittest)$/.test(args[1]) && args.slice(2).every(arg => /^(?:-q|-v)$/.test(arg))
      );
    case 'pytest':
    case 'make':
      return args.length === 0 || (args.length === 1 && /^(test|build|-q|-v)$/.test(args[0]));
    case 'printf':
      return !args.some(arg => arg.startsWith('-v') || arg.includes('%n'));
    default:
      return /^(pwd|cd|ls|cat|head|tail|wc|echo|grep|egrep|fgrep|cut|tr|stat|du|df|basename|dirname|realpath|readlink|uname|whoami|exit|true|false)$/.test(
        name,
      );
  }
}

export function canAutoRunProcess(args: { command?: unknown; shell?: unknown } | undefined, guardrail = true): boolean {
  const command = args?.command;
  if (typeof command !== 'string' || !command.trim() || command.includes('\0')) return false;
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
  // Reject \" inside double quotes because PowerShell treats it as closing the quote.
  const token =
    /[ \t]+|#[^\n]*|&&|\|\|?|[;\n]|2>&1(?=[ \t;|&\n]|$)|'[^']*'|"(?:[^"\\$`]|\\[^"]|\$(?:HOME|PWD)\b)*"|[^ \t\n\r;&|<>(){}'"\\$`]+/y;
  let words: string[] = [];
  let seen = false;
  while (token.lastIndex < command.length) {
    const start = token.lastIndex;
    const part = token.exec(command)?.[0];
    if (!part) return false;
    if (/^[ \t]/.test(part)) continue;
    if (/^[;&|\n]/.test(part)) {
      if (words.length && !automaticStage(words)) return false;
      words = [];
      continue;
    }
    if (start && !/[ \t;|&\n]/.test(command[start - 1])) return false;
    if (part.startsWith('#') || part === '2>&1') continue;
    if (!/^['"]/.test(part) && /[*?\[]/.test(part)) return false;
    words.push(/^['"]/.test(part) ? part.slice(1, -1) : part);
    seen = true;
  }
  return seen && (!words.length || automaticStage(words));
}
