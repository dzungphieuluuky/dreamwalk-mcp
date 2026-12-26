import { isLocalBrowserTool, isProcessTool } from '../../../../packages/core-protocol/src/tool-identity';
const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

export function sourceName(path: unknown): string {
  if (typeof path !== 'string') return '';
  const name = path.split(/[\\/]/).pop() ?? '';
  return /^[\w.-]+\.(?:[cm]?[jt]sx?|py|rs|go|java|cpp|h|md|json|toml|yaml|yml|css|html|sh)$/i.test(name) ? name : '';
}

// Only use recognized command words. Never copy arbitrary shell arguments into filenames.
export function shellSubject(command: string): string {
  const cmd = command.trim().replace(/^cd\s+\S+\s*&&\s*/, '');
  if (/[;&\n]/.test(cmd.replace(/\d*>&\d/g, ''))) return 'batch';
  const operation =
    /^(?:(?:pnpm|npm|yarn)(?: run)? (?:build|test|lint|typecheck|install|dev)|git (?:diff(?: --stat)?|status|log|show)|cargo (?:test(?: --workspace)?|build|check|clippy)|vitest|pytest)(?=\s|$)/.exec(
      cmd,
    );
  if (operation) return operation[0].replace(' run ', ' ');
  const [program, path] = cmd.split(/\s+/);
  if (program === 'cat' && sourceName(path)) return 'read-' + sourceName(path);
  if (/^python3?$/.test(program)) return 'python-' + sourceName(path).replace(/\.py$/, '');
  if (/^(rg|grep)$/.test(program)) {
    const term = cmd.match(/^(?:rg|grep)\s+(?:-\w+\s+)*['"]?(todo|fixme|error|warn|debug)['"]?(?:\s|$)/i);
    return term ? 'search-' + term[1] : 'search';
  }
  return '';
}

export function resultFilename(
  tool: string,
  callId: string,
  args: Record<string, unknown> = {},
  failed = false,
): string {
  const shell = isProcessTool(tool) || /(?:^|[._-])(?:bash|execute_command|shell)$/i.test(tool);
  let subject = '';
  if (shell && typeof args.command === 'string') subject = shellSubject(args.command);
  else if (/file$/i.test(tool)) subject = sourceName(args.path ?? args.file_path);
  else if (
    (isLocalBrowserTool(tool) || tool === 'browser_read') &&
    typeof args.url === 'string' &&
    URL.canParse(args.url)
  ) {
    const url = new URL(args.url);
    if (/^https?:$/.test(url.protocol)) subject = url.hostname;
  }
  const id = String(callId).replace(/[^a-zA-Z0-9_-]/g, '_') || 'result';
  const label = /^\d+$/.test(id) ? id.padStart(3, '0') : id;
  const status = failed ? '-FAILED' : '';
  // Reserve one action character within the 60-character stem, even for long IDs.
  const maxIdLength = 48 - status.length;
  const prefix = `dw-result-${label.slice(-maxIdLength)}${status}-`;
  let action = shell ? subject || 'bash' : tool;
  if (!shell && subject) {
    if (tool === 'read_file') action = 'read';
    if (tool === 'browser_read') action = 'browser';
    action += '-' + subject;
  }
  return prefix + (slug(action) || 'mcp').slice(0, 60 - prefix.length).replace(/-$/, '') + '.txt';
}
