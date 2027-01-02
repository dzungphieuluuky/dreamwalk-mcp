import {
  resolveToolInputSchema,
  supportsHashline,
} from '../../../../../../packages/core-protocol/src/schema-sanitizer';
import {
  hasCommandInput,
  hasQueryInput,
  isLocalBrowserTool,
  toolCapability,
  type ToolIdentity,
} from '../../../../../../packages/core-protocol/src/tool-identity';
import { formatToolSignature } from '../../../../../../packages/core-protocol/src/tool-signature';

const oneLiner = (d?: string): string => (d || '').split(/(?<=[.!?])\s/)[0].slice(0, 120);

export type HostOs = 'unix' | 'windows';

export function detectHostOs(): HostOs {
  if (typeof navigator === 'undefined') return 'unix';
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = nav.userAgentData?.platform || nav.platform || '';
  const ua = nav.userAgent || '';
  return /^win/i.test(platform) || /windows/i.test(ua) ? 'windows' : 'unix';
}

const isClaudeHost = (hostname?: string): boolean => {
  const h = (hostname ?? (typeof location !== 'undefined' ? location.hostname : '')).toLowerCase();
  return h === 'claude.ai' || h.endsWith('.claude.ai');
};

type PromptTool = ToolIdentity & {
  promptEager?: boolean;
  description?: string;
  schema?: unknown;
  inputSchema?: unknown;
  input_schema?: unknown;
};

function promptRole(tool: PromptTool) {
  const role = toolCapability(tool.name, tool.providerId);
  if (role === 'sh' || role === 'start_process') {
    if (hasCommandInput(resolveToolInputSchema(tool)) === false) return undefined;
  }
  if (role === 'search') {
    if (hasQueryInput(resolveToolInputSchema(tool)) === false) return undefined;
  }
  return role;
}

export function resolveCoreSuite<T extends PromptTool>(tools: T[]): { read: T; edit: T; sh: T; search?: T } | null {
  const groups = new Map<string, { read?: T; edit?: T; sh?: T; search?: T }>();
  for (const tool of tools) {
    const role = promptRole(tool);
    if (!role || role === 'start_process' || role === 'job') continue;
    const provider = tool.providerId ?? tool.name.slice(0, -role.length - 1);
    const group = groups.get(provider) ?? {};
    group[role] ??= tool;
    groups.set(provider, group);
  }
  for (const group of [groups.get('dreamwalk'), ...groups.values()]) {
    if (group?.read && group.edit && group.sh) {
      return group.search
        ? { read: group.read, edit: group.edit, sh: group.sh, search: group.search }
        : { read: group.read, edit: group.edit, sh: group.sh };
    }
  }
  return null;
}

export function filterPromptTools<T extends PromptTool>(tools: T[]): T[] {
  if (tools.some(t => t.promptEager !== undefined)) return tools.filter(t => t.promptEager === true);
  return primaryTools(tools);
}

function primaryTools<T extends PromptTool>(tools: T[]): T[] {
  const suite = resolveCoreSuite(tools);
  if (suite)
    return suite.search ? [suite.read, suite.edit, suite.sh, suite.search] : [suite.read, suite.edit, suite.sh];
  const shells = tools.filter(t => promptRole(t) === 'sh');
  return shells.length ? shells : tools.filter(t => promptRole(t) === 'start_process');
}

const RTK_INSTRUCTION_LINE = '* RTK: use `rtk` by default.';
const SESSION_HANDOFF_LINE =
  'When finishing a task, ask if the user wants a session handoff (env specs & current task state).';

// Adapted from the pi coding agent system prompt structure (MIT, Earendil Inc.).
const PI_PREAMBLE_LINE =
  'You are a coding assistant. Help the user inspect files, run commands, and modify code through the Dreamwalk tools below.';
const ALWAYS_PROMPT_RULES = [
  'Be concise in your responses.',
  'Show file paths clearly when working with files.',
] as const;
const PROMPT_RULES_HASH_VERSION = '|pi-rules-v1';

export const coreSuiteFormat = (
  suite: { read: string; edit: string; sh: string; search?: string; hashline?: boolean; rtkAvailable?: boolean },
  delimiter: string = getSessionDelimiter(),
  hostOs: HostOs = detectHostOs(),
): string => {
  const token = delimiter.replace(/^DW_END_/, '');
  const isWin = hostOs === 'windows';
  const shellLabel = isWin ? 'PowerShell' : 'Bash';
  const shExample = suite.rtkAvailable
    ? isWin
      ? 'rtk git status -s; rtk npm test'
      : 'rtk git status -s && rtk npm test'
    : isWin
      ? 'git status -s; npm test'
      : 'git status -s && npm test';

  const path = 'a.ts';
  const read = { id: 1, tool: suite.read, path, start: 1, end: 80, hashline: true };
  const edit = { id: 2, tool: suite.edit, path };
  const example = `${JSON.stringify({ ...edit, mode: 'hashline', snapshot: 'A7F29C81D402' })}
@@DW_PART ${token} patch
PUT 2.=2:
+const value = 2;`;

  return `Token ${token}, int id, ~~~text (4+ if ~~~; "encoding":"base64" for \`/~~~/[N]), @@DW_END ${token} <id> alone. Do not append commentary or repeat the call.

1) Read:
~~~text
@@DW_CALL ${token} ${JSON.stringify(read)}
@@DW_END ${token} 1
~~~
2) Edit (@@DW_PART patch/content for hashline/write/append):
Copy snapshot (never invent): PUT N.=M:, PUT <N:, PUT >N:, PUT >$:, CUT N.=M. Original line numbers; prefix new lines + (indent); reread if stale.
~~~text
@@DW_CALL ${token} ${example}
@@DW_END ${token} 2
~~~
3) ${shellLabel} (cwd,shell):
~~~text
@@DW_CALL ${token} {"id":3,"tool":${JSON.stringify(suite.sh)},"timeout_ms":30000}
${shExample}
@@DW_END ${token} 3
~~~${
    suite.search
      ? `\n4) Search (path,glob,fixed_strings,max_results):\n~~~text\n@@DW_CALL ${token} ${JSON.stringify({ id: 4, tool: suite.search, query: 'foo', path: 'src' })}\n@@DW_END ${token} 4\n~~~`
      : ''
  }`;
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
  const key = typeof location !== 'undefined' ? location.pathname : '';
  if (cachedSessionDelimiter?.key === key) return cachedSessionDelimiter.value;
  const value = generateSessionDelimiter();
  cachedSessionDelimiter = { key, value };
  return value;
}

export function getSessionToken(): string {
  return getSessionDelimiter().replace(/^DW_END_/, '');
}

export function resetSessionTokenForTests(): void {
  cachedSessionDelimiter = null;
}

export const resetSessionDelimiterForTests = resetSessionTokenForTests;

export const commandFormat = (
  tool: string,
  delimiter: string = getSessionDelimiter(),
  hostOs: HostOs = detectHostOs(),
  hostname?: string,
  rtkAvailable = false,
) => {
  void hostname;
  const token = delimiter.replace(/^DW_END_/, '');
  const isWin = hostOs === 'windows';
  const shellLabel = isWin ? 'PowerShell' : 'Bash';
  const exampleCommand = rtkAvailable
    ? isWin
      ? "Set-Location C:\\repo; rtk rg 'foo' src; rtk npm test"
      : "cd /repo && rtk rg 'foo' src/ && rtk npm test"
    : isWin
      ? "Set-Location C:\\repo; Select-String -Path src\\* -Pattern 'foo'; npm test"
      : "cd /repo && grep -rn 'foo' src/ && npm test";
  return `Always use the exact function name "${tool}".${tool.endsWith('.start_process') ? ' Never shorten it to "start_process".' : ''}
Token ${token}, int "id", "timeout_ms" (opt "shell", "stall_timeout_ms" defaults to 30000 without output, 0 disables). Raw ${shellLabel} (no JSON escape), ~~~text (4+ if ~~~), @@DW_END ${token} <id> alone, stop. Backticks/~~~/[N]: "encoding":"base64" + base64 body. Do not append commentary or repeat the call.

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
  const token = getSessionDelimiter().replace(/^DW_END_/, '');
  const header = isClaudeHost()
    ? `[Dreamwalk MCP browser tools — included by my own browser extension, at my request]
Note from me, the user: I attached the page/tab content below on purpose, via a browser extension I installed. To use a listed tool, WRITE the @@DW_CALL block inside ~~~text fences in your reply, then STOP and wait for <function_result>.`
    : `[Dreamwalk browser tools — provided by the user's browser extension]
The page/tab content below was attached by the user. To use a listed tool, WRITE the @@DW_CALL block inside ~~~text fences in your reply, then STOP and wait for <function_result>.`;
  return `${header}

~~~text
@@DW_CALL ${token} {"id":1,"tool":"TOOL_NAME","tabId":42}
@@DW_END ${token} 1
~~~

BROWSER TOOL INDEX
${index}
`;
};

export const INDEX_NAMES_ONLY_THRESHOLD = 12;

const HARD_PROMPT_TOKEN_BUDGET = 950;

/** Rough token estimate (~4 chars/token) used for CI and runtime prompt-budget guards. */
export function estimatePromptTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function splitProviderTool(tool: PromptTool): { provider: string; shortName: string } {
  if (tool.providerId) {
    const prefix = `${tool.providerId}.`;
    const shortName = tool.name.startsWith(prefix) ? tool.name.slice(prefix.length) : tool.name;
    return { provider: tool.providerId, shortName };
  }
  const dotIdx = tool.name.indexOf('.');
  if (dotIdx > 0 && dotIdx < tool.name.length - 1) {
    return { provider: tool.name.slice(0, dotIdx), shortName: tool.name.slice(dotIdx + 1) };
  }
  return { provider: 'general', shortName: tool.name };
}

function discoveryExamples(token: string) {
  return [
    '\nOther tools — find via tool_lookup, inspect via get_tool_schema (call any tool with inline keys or JSON body):',
    '~~~text',
    `@@DW_CALL ${token} {"id":5,"tool":"tool_lookup","query":"keyword"}`,
    `@@DW_END ${token} 5`,
    '~~~',
    '~~~text',
    `@@DW_CALL ${token} {"id":6,"tool":"get_tool_schema","names":["provider.tool"]}`,
    `@@DW_END ${token} 6`,
    '~~~',
  ];
}

function formatOtherToolsGrouped(
  tools: PromptTool[],
  token: string,
  options: { includeDescriptions: boolean; maxPerProvider: number | null },
): string {
  const groups = new Map<string, Array<{ shortName: string; description?: string }>>();
  for (const tool of [...tools].sort((a, b) => a.name.localeCompare(b.name))) {
    const { provider, shortName } = splitProviderTool(tool);
    const list = groups.get(provider);
    const entry = { shortName, description: tool.description };
    if (list) list.push(entry);
    else groups.set(provider, [entry]);
  }
  const lines = discoveryExamples(token);
  for (const [provider, items] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (options.includeDescriptions && options.maxPerProvider === null) {
      lines.push(`${provider}:`);
      for (const item of items) {
        const oneLine = oneLiner(item.description);
        lines.push(`- ${item.shortName}${oneLine ? ` — ${oneLine}` : ''}`);
      }
    } else if (options.maxPerProvider === null || items.length <= options.maxPerProvider) {
      lines.push(`${provider}: ${items.map(i => i.shortName).join(', ')}`);
    } else if (options.maxPerProvider <= 0) {
      lines.push(`${provider} (${items.length} tools)`);
    } else {
      const shown = items
        .slice(0, options.maxPerProvider)
        .map(i => i.shortName)
        .join(', ');
      const extra = items.length - options.maxPerProvider;
      lines.push(`${provider} (${items.length} tools): ${shown}, ... +${extra} more`);
    }
  }
  return `${lines.join('\n')}\n`;
}
function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** Include Hashline, RTK, and prompt-rules version so capability/text changes refresh inserted instructions. */
export function catalogHash(
  tools: Array<{ name: string; description: string }>,
  rtkAvailable = false,
  deferred = false,
): string {
  const sorted = [...tools].sort((a, b) => a.name.localeCompare(b.name));
  return fnv1aHex(
    sorted
      .map(tool => `${tool.name}|${oneLiner(tool.description)}${supportsHashline(tool) ? '|hashline' : ''}`)
      .join('\n') +
      (rtkAvailable ? '|rtk' : '') +
      (deferred ? '|discovery' : '') +
      PROMPT_RULES_HASH_VERSION,
  );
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

function formatPromptRules(rules: readonly string[]): string {
  const unique = [...new Set(rules.map(r => r.trim()).filter(Boolean))];
  return unique.length ? `\n# Rules:\n\n${unique.map(r => `- ${r}`).join('\n')}\n\n` : '';
}

function formatCustomInstructions(customInstructions?: string, customInstructionsEnabled?: boolean): string {
  return customInstructionsEnabled && customInstructions && customInstructions.trim()
    ? `\n<custom_instructions>\n${customInstructions.trim()}\n</custom_instructions>\n`
    : '';
}

function formatSelfReflections(selfReflections?: readonly string[]): string {
  if (!selfReflections || selfReflections.length === 0) return '';
  return `LEARNED RULES (SELF-REFLECTION)\n${selfReflections.map(r => `- [SELF-REFLECTION]: ${r}`).join('\n')}\n`;
}

function formatToolSchemas(
  kept: Array<{ name: string; schema: string; description: string }>,
  hasSuite: boolean,
): string {
  let out = hasSuite ? '\n## AVAILABLE TOOLS\n\n' : '\n## AVAILABLE TOOL\n\n';
  for (const tool of [...kept].sort((a, b) => a.name.localeCompare(b.name))) {
    const schema = resolveToolInputSchema(tool);
    if (schema) {
      out += `- \`${formatToolSignature(tool)}\`\n`;
      if (tool.description) out += `  ${tool.description}\n`;
    } else {
      out += `- ${tool.name}\n`;
      if (tool.description) out += `  ${tool.description}\n`;
      out += '  Schema information not available.\n';
    }
  }
  return out;
}

type InstructionTool = PromptTool & { schema: string; description: string };

function promptCatalog(tools: InstructionTool[], rtkAvailable: boolean) {
  const kept = filterPromptTools(tools);
  const deferred = tools.some(t => t.promptEager === false);
  const managed = deferred || kept.some(t => t.promptEager);
  const catalogFooter = `catalog:${catalogHash(kept, rtkAvailable, deferred)} · ${kept.length} tools`;
  return { kept, managed, catalogFooter };
}

export const generateInstructionsCompact = (
  tools: InstructionTool[],
  customInstructions?: string,
  customInstructionsEnabled?: boolean,
  hostOs: HostOs = detectHostOs(),
  hostname?: string,
  rtkAvailable = false,
  selfReflections?: readonly string[],
): string => {
  if (!tools || tools.length === 0) {
    return '# No tools available\n\nConnect to the MCP server to see available tools.';
  }

  const { kept, managed, catalogFooter } = promptCatalog(tools, rtkAvailable);
  if (!managed && !kept.length) return `# No compatible shell tool enabled\n\n${catalogFooter}`;

  const primary = managed ? primaryTools(kept) : kept;
  const primaryName = primary[0]?.name;
  const isWin = hostOs === 'windows';
  const custom = formatCustomInstructions(customInstructions, customInstructionsEnabled);
  const suite = resolveCoreSuite(kept);
  const rtkLine = rtkAvailable ? `\n\n${RTK_INSTRUCTION_LINE}` : '';

  const header = '[Dreamwalk MCP Instructions]';

  const delimiter = getSessionDelimiter();
  const token = delimiter.replace(/^DW_END_/, '');

  const jobs =
    tools.some(t => t.name === 'dreamwalk.job') && kept.some(t => t.name === 'dreamwalk.sh')
      ? '- Long command: set "background":true in dreamwalk.sh. Then call dreamwalk.job with job_id, action "read" (cursor 0, then nextCursor) or "cancel".'
      : '';
  const mechanics = !primaryName
    ? '# How to call the tools'
    : suite
      ? `# How to call the tools

- No native tools/python/canvas. One @@DW_CALL (batch_call: 2-10 independent reads/searches); wait for <function_result>; never invent.
- Edit: ${suite.edit.name} (1 file/call; no sh heredocs)
- Shell: use python3 as codemode to invoke commands. Do not inline complex strings, assign variables before that.${rtkLine}

${coreSuiteFormat(
  {
    read: suite.read.name,
    edit: suite.edit.name,
    sh: suite.sh.name,
    search: suite.search?.name,
    hashline: supportsHashline(suite.read) && supportsHashline(suite.edit),
    rtkAvailable,
  },
  delimiter,
  hostOs,
)}`
      : `# How to call the tools

No native tools/python/canvas. One fenced @@DW_CALL (batch_call for 2-10 independent reads/searches); stop, wait for <function_result>. Never invent results.
- ${primaryName} — ${oneLiner(primary[0]!.description)}
- Always batch all necessary terminal commands for a step into ONE ${primaryName} call (${isWin ? 'Windows PowerShell; chain with ;' : 'Bash; chain with && or ; or heredoc'}). File writes: <=1 file/call (<120 lines), ~~~~text for Markdown/HTML/JS.${rtkLine}

${commandFormat(primaryName, delimiter, hostOs, hostname, rtkAvailable)}

${isWin ? 'Edits: use PowerShell/rg/sd/ast-grep; avoid Bash heredocs unless "shell":"bash"; append ; git diff -- <file>.' : 'Edits: prefer sd -F, ast-grep -U, or heredocs over sed/awk/python3 -c; append && git diff -- <file>.'}`;

  const primaryNames = new Set((!managed || suite ? primary : primary.slice(0, 1)).map(t => t.name));
  const otherTools = tools.filter(t => !primaryNames.has(t.name));
  const showOtherTools = otherTools.length > 0 && (Boolean(suite) || tools.length > INDEX_NAMES_ONLY_THRESHOLD);
  const reflections = selfReflections && selfReflections.length > 0 ? selfReflections : [];
  const conditionalRules: string[] = [];
  if (suite?.search) {
    conditionalRules.push(
      `Use ${suite.read.name} and ${suite.search.name} to examine files instead of cat, sed, or grep via sh.`,
    );
  } else if (
    !suite &&
    primaryName &&
    !kept.some(t => {
      const role = promptRole(t);
      return role === 'read' || role === 'search';
    })
  ) {
    conditionalRules.push(`Use ${primaryName} for file operations like ls, rg, find.`);
  }
  const promptRulesForLevel = (level: 0 | 1 | 2): string =>
    formatPromptRules(
      level === 0 ? [] : level === 1 ? [...ALWAYS_PROMPT_RULES] : [...conditionalRules, ...ALWAYS_PROMPT_RULES],
    );
  const assemble = (
    otherBlock: string,
    activeReflections: readonly string[] = reflections,
    rulesLevel: 0 | 1 | 2 = 2,
  ) =>
    `${header}\n\n${PI_PREAMBLE_LINE}\n\n${mechanics}${jobs ? '\n' + jobs : ''}\n${otherBlock}${promptRulesForLevel(rulesLevel)}# Theory of mind:\n\n- Smallest fix, try to think how to improve with less code rather than more.\n- Think from first principles.\n- ${SESSION_HANDOFF_LINE}\n${formatSelfReflections(activeReflections)}${custom}  ${catalogFooter}\n`;

  const fitWithReflectionTrim = (otherBlock: string): string => {
    const full = assemble(otherBlock, reflections);
    if (estimatePromptTokens(full) <= HARD_PROMPT_TOKEN_BUDGET) return full;
    for (let drop = 1; drop <= reflections.length; drop++) {
      const candidate = assemble(otherBlock, reflections.slice(drop));
      if (estimatePromptTokens(candidate) <= HARD_PROMPT_TOKEN_BUDGET) return candidate;
    }
    const noReflections = assemble(otherBlock, []);
    if (estimatePromptTokens(noReflections) <= HARD_PROMPT_TOKEN_BUDGET) return noReflections;
    const alwaysOnly = assemble(otherBlock, [], 1);
    if (estimatePromptTokens(alwaysOnly) <= HARD_PROMPT_TOKEN_BUDGET) return alwaysOnly;
    return assemble(otherBlock, [], 0);
  };

  if (managed) {
    const pins = otherTools.filter(t => t.promptEager);
    const discovery = otherTools.length ? discoveryExamples(token).join('\n') + '\n' : '';
    const list = pins.map(t => `- ${t.name} — ${oneLiner(t.description)}\n`).join('');
    const candidate = assemble(discovery + list);
    if (estimatePromptTokens(candidate) <= HARD_PROMPT_TOKEN_BUDGET) return candidate;
    return fitWithReflectionTrim(discovery + pins.map(t => t.name).join(', '));
  }
  if (!showOtherTools) return fitWithReflectionTrim('');
  const ladder: Array<{ includeDescriptions: boolean; maxPerProvider: number | null }> = [
    { includeDescriptions: true, maxPerProvider: null },
    { includeDescriptions: false, maxPerProvider: null },
    { includeDescriptions: false, maxPerProvider: 3 },
    { includeDescriptions: false, maxPerProvider: 2 },
    { includeDescriptions: false, maxPerProvider: 1 },
    { includeDescriptions: false, maxPerProvider: 0 },
  ];
  for (const options of ladder) {
    const candidate = assemble(formatOtherToolsGrouped(otherTools, token, options));
    if (estimatePromptTokens(candidate) <= HARD_PROMPT_TOKEN_BUDGET) return candidate;
  }
  return fitWithReflectionTrim(
    formatOtherToolsGrouped(otherTools, token, { includeDescriptions: false, maxPerProvider: 0 }),
  );
};

export const generateInstructionsJson = (
  tools: InstructionTool[],
  customInstructions?: string,
  customInstructionsEnabled?: boolean,
  hostOs: HostOs = detectHostOs(),
  hostname?: string,
  rtkAvailable = false,
  selfReflections?: readonly string[],
): string => {
  if (!tools || tools.length === 0) {
    return '# No tools available\n\nConnect to the MCP server to see available tools.';
  }

  const { kept, managed, catalogFooter } = promptCatalog(tools, rtkAvailable);
  if (!managed && !kept.length) return `# No compatible shell tool enabled\n\n${catalogFooter}`;

  const suite = resolveCoreSuite(kept);
  const base = generateInstructionsCompact(
    tools,
    customInstructions,
    customInstructionsEnabled,
    hostOs,
    hostname,
    rtkAvailable,
    selfReflections,
  )
    .replace(/^\[Dreamwalk MCP Instructions\]/, '[Dreamwalk Operational Instructions]')
    .replace(`\n  ${catalogFooter}\n`, '');
  const schemas = kept.length ? formatToolSchemas(kept, Boolean(suite)) : '';
  return `${base}${schemas}\n${catalogFooter}\n`;
};
