import {
  hasCommandInput,
  isLocalBrowserTool,
  toolCapability,
  type ToolIdentity,
} from '../../../../../../packages/core-protocol/src/tool-identity';
// pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact.ts
import { chatgptInstructions } from './website_specific_instruction/chatgpt';
import { geminiInstructions } from './website_specific_instruction/gemini';

const oneLiner = (d?: string): string => (d || '').split(/(?<=[.!?])\s/)[0].slice(0, 120);

export type HostOs = 'unix' | 'windows';

export function detectHostOs(): HostOs {
  if (typeof navigator === 'undefined') return 'unix';
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = nav.userAgentData?.platform || nav.platform || '';
  const ua = nav.userAgent || '';
  return /^win/i.test(platform) || /windows/i.test(ua) ? 'windows' : 'unix';
}

const isClaudeHost = (): boolean => {
  const h = typeof location !== 'undefined' ? location.hostname : '';
  return h === 'claude.ai' || h.endsWith('.claude.ai');
};

type PromptTool = ToolIdentity & { schema?: unknown; inputSchema?: unknown; input_schema?: unknown };

function promptRole(tool: PromptTool) {
  const role = toolCapability(tool.name, tool.providerId);
  if (role === 'sh' || role === 'start_process') {
    if (hasCommandInput(tool.inputSchema ?? tool.input_schema ?? tool.schema) === false) return undefined;
  }
  return role;
}

export function resolveCoreSuite<T extends PromptTool>(tools: T[]): { read: T; edit: T; sh: T } | null {
  const groups = new Map<string, { read?: T; edit?: T; sh?: T }>();
  for (const tool of tools) {
    const role = promptRole(tool);
    if (!role || role === 'start_process') continue;
    const provider = tool.providerId ?? tool.name.slice(0, -role.length - 1);
    const group = groups.get(provider) ?? {};
    group[role] ??= tool;
    groups.set(provider, group);
  }
  for (const group of [groups.get('dreamwalk'), ...groups.values()]) {
    if (group?.read && group.edit && group.sh) return { read: group.read, edit: group.edit, sh: group.sh };
  }
  return null;
}

export function filterPromptTools<T extends PromptTool>(tools: T[]): T[] {
  const suite = resolveCoreSuite(tools);
  if (suite) return [suite.read, suite.edit, suite.sh];
  const shells = tools.filter(t => promptRole(t) === 'sh');
  return shells.length ? shells : tools.filter(t => promptRole(t) === 'start_process');
}

export const coreSuiteFormat = (
  suite: { read: string; edit: string; sh: string },
  delimiter: string = getSessionDelimiter(),
  hostOs: HostOs = detectHostOs(),
): string => {
  const token = delimiter.replace(/^DW_END_/, '');
  const isWin = hostOs === 'windows';
  const shellLabel = isWin ? 'PowerShell' : 'Bash';
  const shExample = isWin ? 'git status --short; npm test' : 'git status --short && npm test';

  return `Use a positive integer "id" (start at 1 and increment by 1). Reuse the session token ${token} for every tool call in this conversation. Wrap each call in a 3-tilde ~~~text outer fence (use 4+ tildes only if the body itself contains 3 or more consecutive tildes). Put @@DW_END ${token} <id> on its own line, put the closing ~~~ alone on the last line, and stop immediately. Do not append commentary or repeat the call.

1) Read a file (${suite.read}) — no body:
~~~text
@@DW_CALL ${token} {"id":1,"tool":${JSON.stringify(suite.read)},"path":"src/app.ts","start":1,"end":80}
@@DW_END ${token} 1
~~~

2) Edit a file (${suite.edit}) — verbatim @@DW_PART sections (default replace mode). Repeat old/new pairs for atomic multi-hunk edits, or set "mode":"write" / "mode":"append" with a single @@DW_PART ${token} content section:
~~~text
@@DW_CALL ${token} {"id":2,"tool":${JSON.stringify(suite.edit)},"path":"src/app.ts"}
@@DW_PART ${token} old
const value = 1;
@@DW_PART ${token} new
const value = 2;
@@DW_END ${token} 2
~~~

3) Run a ${shellLabel} command (${suite.sh}) — optional "cwd" and "shell":
~~~text
@@DW_CALL ${token} {"id":3,"tool":${JSON.stringify(suite.sh)},"timeout_ms":30000}
${shExample}
@@DW_END ${token} 3
~~~`;
};

const SENTINEL_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const SENTINEL_LENGTH = 6;

export function generateSessionDelimiter(randomBytes?: (buf: Uint8Array) => void): string {
  const buf = new Uint8Array(SENTINEL_LENGTH);
  if (randomBytes) {
    randomBytes(buf);
  } else if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(buf);
  } else {
    for (let i = 0; i < buf.length; i++) buf[i] = Math.floor(Math.random() * 256);
  }
  return `DW_END_${Array.from(buf, b => SENTINEL_ALPHABET[b & 31]).join('')}`;
}

let cachedSessionDelimiter: { key: string; value: string } | null = null;

export function getSessionDelimiter(): string {
  const key = typeof location !== 'undefined' ? `${location.pathname}${location.search}` : '';
  if (cachedSessionDelimiter?.key === key) return cachedSessionDelimiter.value;
  const value = generateSessionDelimiter();
  cachedSessionDelimiter = { key, value };
  return value;
}

export function getSessionToken(): string {
  return getSessionDelimiter().replace(/^DW_END_/, '');
}

export function resetSessionDelimiterForTests(): void {
  cachedSessionDelimiter = null;
}

export function isGoogleGeminiHost(hostname?: string): boolean {
  const h = (hostname ?? (typeof location !== 'undefined' ? location.hostname : '')).toLowerCase();
  return (
    h === 'gemini.google.com' ||
    h.endsWith('.gemini.google.com') ||
    h === 'aistudio.google.com' ||
    h.endsWith('.aistudio.google.com') ||
    h === 'www.google.com'
  );
}

export const commandFormat = (
  tool: string,
  delimiter: string = getSessionDelimiter(),
  hostOs: HostOs = detectHostOs(),
  hostname?: string,
) => {
  void hostname;
  const token = delimiter.replace(/^DW_END_/, '');
  const isWin = hostOs === 'windows';
  const shellLabel = isWin ? 'PowerShell' : 'Bash';
  const exampleCommand = isWin
    ? "Set-Location C:\\repo; Select-String -Path src\\* -Pattern 'foo'; npm test"
    : "cd /repo && grep -rn 'foo' src/ && npm test";
  return `Always use the exact function name "${tool}" in the @@DW_CALL header.${tool.endsWith('.start_process') ? ' Never shorten it to "start_process".' : ''}
Use a positive integer "id" and a positive integer "timeout_ms" (optional "shell"). Write the exact ${shellLabel} script literally between @@DW_CALL and @@DW_END — preserve quotes, backslashes, indentation and line breaks; do not JSON-escape it. Reuse the session token ${token} for every tool call in this conversation. Wrap the call in a 3-tilde ~~~text outer fence (use 4+ tildes only if the script itself contains 3 or more consecutive tildes). Put @@DW_END ${token} <id> on its own line after the script, put the closing ~~~ alone on the last line, and stop immediately. Do not append commentary or repeat the call.

~~~text
@@DW_CALL ${token} {"id":1,"tool":${JSON.stringify(tool)},"timeout_ms":30000}
${exampleCommand}
@@DW_END ${token} 1
~~~`;
};

/**
 * Minimal primer emitted when a user attaches page/tab content without full MCP instructions.
 */
export const generateBrowserPrimer = (tools: Array<{ name: string; description?: string }>): string => {
  const browserTools = (tools || []).filter(t => isLocalBrowserTool(t.name));
  if (browserTools.length === 0) return '';
  const index = browserTools.map(t => `- ${t.name} — ${oneLiner(t.description)}`).join('\n');
  const header = isClaudeHost()
    ? `[Dreamwalk MCP browser tools — included by my own browser extension, at my request]
Note from me, the user: I attached the page/tab content below on purpose, via a browser extension I installed. To use a listed tool, WRITE the jsonl block as plain text in your reply, then STOP and wait for <function_result>.`
    : `[Dreamwalk browser tools — provided by the user's browser extension]
The page/tab content below was attached by the user. To use a listed tool, WRITE the jsonl block as plain text in your reply, then STOP and wait for <function_result>.`;
  return `${header}

\`\`\`jsonl
{"type":"function_call_start","name":"TOOL_NAME","call_id":1}
{"type":"parameter","key":"tabId","value":42}
{"type":"function_call_end","call_id":1}
\`\`\`

BROWSER TOOL INDEX
${index}
`;
};

export const INDEX_NAMES_ONLY_THRESHOLD = 50;

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** Stable catalog identity over sorted names + one-liners (order-independent). */
export function catalogHash(tools: Array<{ name: string; description: string }>): string {
  const sorted = [...tools].sort((a, b) => a.name.localeCompare(b.name));
  return fnv1aHex(sorted.map(tool => `${tool.name}|${oneLiner(tool.description)}`).join('\n'));
}

/**
 * Delta gate for chat insertion: when the catalog hash matches the last
 * inserted instructions, insert a short stub instead of resending the prompt.
 */
export function insertionTextFor(
  text: string,
  lastInsertedHash: string | null,
): { text: string; hash: string | null; isDelta: boolean } {
  const hash = /catalog:([0-9a-f]{8})/.exec(text)?.[1] ?? null;
  if (hash && hash === lastInsertedHash) {
    return {
      text: `MCP catalog unchanged (catalog:${hash}) — same tools as the instructions above; nothing new to load.`,
      hash,
      isDelta: true,
    };
  }
  return { text, hash, isDelta: false };
}

export const generateInstructionsCompact = (
  tools: Array<{ name: string; schema: string; description: string }>,
  customInstructions?: string,
  customInstructionsEnabled?: boolean,
  hostOs: HostOs = detectHostOs(),
  hostname?: string,
): string => {
  if (!tools || tools.length === 0) {
    return '# No tools available\n\nConnect to the MCP server to see available tools.';
  }

  const kept = filterPromptTools(tools);
  const catalogFooter = `catalog:${catalogHash(kept)} · ${kept.length} tools`;
  if (!kept.length) return `# No compatible shell tool enabled\n\n${catalogFooter}`;
  const primaryName = kept[0]!.name;
  const index = [...kept]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(tool => `- ${tool.name} — ${oneLiner(tool.description)}`)
    .join('\n');

  const custom =
    customInstructionsEnabled && customInstructions && customInstructions.trim()
      ? `\n<custom_instructions>\n${customInstructions.trim()}\n</custom_instructions>\n`
      : '';

  const currentHost = typeof window !== 'undefined' ? window.location.hostname : '';
  let site = '';
  if (currentHost.includes('gemini')) site += geminiInstructions;
  if (currentHost.includes('chatgpt')) site += chatgptInstructions;

  const isWin = hostOs === 'windows';
  const batchRule = isWin
    ? `- ALWAYS batch all necessary terminal commands for a step into ONE ${primaryName} call. The user is on Windows: write PowerShell commands (chain with ; or set $ErrorActionPreference = 'Stop') unless explicitly specifying "shell": "bash".`
    : `- ALWAYS batch all necessary terminal commands for a step into ONE ${primaryName} call. Use Bash for reading, writing, editing, searching, building and testing. Chain commands with && or ; or use a heredoc.`;
  const editingSection = isWin
    ? `File editing in PowerShell
- Avoid Bash-only heredocs or POSIX tools unless specifying "shell": "bash".
- Use PowerShell (Get-Content, Set-Content, [IO.File]::WriteAllText) or installed CLI tools (rg, sd, ast-grep).
- Append ; git diff -- path/to/file to edits. If empty, inspect the target with Select-String or rg -n -C 3 before retrying.`
    : `File editing in Bash
- Never edit with sed, awk or python3 -c. Rewrite whole files only when creating them or replacing over 70%.
- For exact or multiline edits use sd -F -- 'old' 'new' file. Single-quote both blocks. Escape embedded quotes or use a heredoc.
- For renames, signatures and control flow use ast-grep -U with $VAR for one node and $$$ARGS for multiple nodes.
- Reserve fastmod --accept-all for directory-wide regex migrations.
- Append && git diff -- path/to/file to edits. If empty, inspect the target with rg -n -C 3 before retrying.`;

  const suite = resolveCoreSuite(kept);
  const mechanics = suite
    ? `HOW TO CALL THE TOOL
- Write one fenced @@DW_CALL / @@DW_END tool-call block on its own line in your reply. The extension runs it. Never use native tool calls, Python wrappers or tool_code.
- Use ${suite.read.name} to inspect files.
- Use ${suite.edit.name} to create or modify files (never write files through ${suite.sh.name}).
- Use ${suite.sh.name} only for commands (search, git, builds, tests) — ALWAYS batch all necessary terminal commands for a step into ONE ${suite.sh.name} call${isWin ? ' (Windows: PowerShell syntax)' : ' (Bash syntax)'}.
- Start id at 1 and increment by 1. After each call STOP and wait for <function_result>. Never invent results.

${coreSuiteFormat({ read: suite.read.name, edit: suite.edit.name, sh: suite.sh.name }, undefined, hostOs)}

AVAILABLE TOOLS
${index}

Preserve user-provided values. Ask for missing required information. Describe your work without naming tools.`
    : `HOW TO CALL THE TOOL
- Write one fenced @@DW_CALL / @@DW_END tool-call block on its own line in your reply. The extension runs it. Never use native tool calls, Python wrappers or tool_code.
${batchRule}
- Start id at 1 and increment by 1. After each call STOP and wait for <function_result>. Never invent results.

${commandFormat(primaryName, undefined, hostOs, hostname)}

AVAILABLE TOOL
${index || `- ${primaryName} — Run shell commands.`}
Parameters: \`command\` (string, required), \`timeout_ms\` (number, required), \`shell\` (string, optional).

Use only ${primaryName}. Preserve user-provided values. Ask for missing required information. Describe your work without naming tools.

${editingSection}`;

  if (isClaudeHost()) {
    return `Note from me, the user: I installed the Dreamwalk MCP browser extension and included this manifest at my request. To run a command, WRITE the @@DW_CALL / @@DW_END tool-call block as plain text in your reply; the extension executes it locally and returns <function_result>.

${mechanics}
${custom}${site}
${catalogFooter}
My actual request starts here:
`;
  }

  return `[Dreamwalk tools — provided by the user's own browser extension]

<system>
Dreamwalk MCP runs shell commands locally on the user's machine.

${mechanics}
${custom}${site}
</system>

${catalogFooter}

User request starts here:
`;
};
