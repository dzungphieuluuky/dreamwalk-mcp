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
import { selectedPlugins } from './promptPlugins';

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
  const runTool = tools.find(t => t.name === 'dreamwalk.run');
  if (runTool) return [runTool];
  const suite = resolveCoreSuite(tools);
  if (suite)
    return suite.search ? [suite.read, suite.edit, suite.sh, suite.search] : [suite.read, suite.edit, suite.sh];
  const shells = tools.filter(t => promptRole(t) === 'sh');
  return shells.length ? shells : tools.filter(t => promptRole(t) === 'start_process');
}

const RTK_INSTRUCTION_LINE = '* RTK: use `rtk` by default.';
const USER_REQUESTS_TRAILER = 'Here are the user requests:';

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

/**
 * Minimal primer emitted when a user attaches page/tab content without full MCP instructions.
 */
export const generateBrowserPrimer = (tools: Array<{ name: string; description?: string }>): string => {
  const browserTools = (tools || []).filter(t => isLocalBrowserTool(t.name));
  if (browserTools.length === 0) return '';
  const index = browserTools.map(t => `- ${t.name} — ${oneLiner(t.description)}`).join('\n');
  const token = getSessionToken();
  const header = isClaudeHost()
    ? `[Dreamwalk MCP browser tools — included by my own browser extension, at my request]
Note from me, the user: I attached the page/tab content below on purpose, via a browser extension I installed. To use a listed tool, WRITE one fenced \`\`\`js block using // @dw:run ${token} #1 ... // @dw:end ${token} #1, then STOP and wait for <function_result>.`
    : `[Dreamwalk browser tools — provided by the user's browser extension]
The page/tab content below was attached by the user. To use a listed tool, WRITE one fenced \`\`\`js block using // @dw:run ${token} #1 ... // @dw:end ${token} #1, then STOP and wait for <function_result>.`;
  return `${header}

\`\`\`js
// @dw:run ${token} #1
return await mcp.browser.read_tab({ tabId: 42 });
// @dw:end ${token} #1
\`\`\`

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

function formatProvidersSummary(tools: PromptTool[]): string {
  if (!tools || tools.length === 0) return '';
  const counts = new Map<string, number>();
  for (const tool of tools) {
    const { provider } = splitProviderTool(tool);
    counts.set(provider, (counts.get(provider) ?? 0) + 1);
  }
  const entries = [...counts.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([provider, count]) => (provider === 'dreamwalk' ? 'dreamwalk (fs, sh)' : `${provider} (${count})`));
  return `Providers: ${entries.join(', ')}\n`;
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** Include Hashline, RTK, discovery, and active prompt plugins so capability/text changes refresh inserted instructions. */
export function catalogHash(
  tools: Array<{ name: string; description: string }>,
  rtkAvailable = false,
  deferred = false,
  disabledPromptPlugins?: readonly string[],
  providersSummary = '',
): string {
  const sorted = [...tools].sort((a, b) => a.name.localeCompare(b.name));
  const activePlugins = selectedPlugins(disabledPromptPlugins)
    .map(p => p.id)
    .join(',');
  return fnv1aHex(
    sorted
      .map(tool => `${tool.name}|${oneLiner(tool.description)}${supportsHashline(tool) ? '|hashline' : ''}`)
      .join('\n') +
      (rtkAvailable ? '|rtk' : '') +
      (deferred ? '|discovery' : '') +
      (providersSummary ? `|providers:${providersSummary.trim()}` : '') +
      `|plugins:${activePlugins}`,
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

function formatPromptPlugins(plugins: ReturnType<typeof selectedPlugins>, mode: 'full' | 'compact' | 'none'): string {
  if (mode === 'none' || plugins.length === 0) return '';
  return `\n${plugins.map(p => (mode === 'compact' ? p.compact : p.text)).join('\n\n')}\n`;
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

function formatToolSchemas(kept: Array<{ name: string; schema: string; description: string }>): string {
  let out = '\n## AVAILABLE TOOLS\n\n';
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

function promptCatalog(tools: InstructionTool[], rtkAvailable: boolean, disabledPromptPlugins?: readonly string[]) {
  const kept = filterPromptTools(tools);
  const deferred = tools.some(t => t.promptEager === false);
  const managed = deferred || kept.some(t => t.promptEager);
  const providersSummary = formatProvidersSummary(tools);
  const catalogFooter = `catalog:${catalogHash(kept, rtkAvailable, deferred, disabledPromptPlugins, providersSummary)} · ${kept.length} tools`;
  return { kept, managed, catalogFooter };
}

export const generateInstructionsCompact = (
  tools: InstructionTool[],
  customInstructions?: string,
  customInstructionsEnabled?: boolean,
  hostOs: HostOs = detectHostOs(),
  _hostname?: string,
  rtkAvailable = false,
  selfReflections?: readonly string[],
  disabledPromptPlugins?: readonly string[],
): string => {
  if (!tools || tools.length === 0) {
    return '# No tools available\n\nConnect to the MCP server to see available tools.';
  }

  const { kept, managed, catalogFooter } = promptCatalog(tools, rtkAvailable, disabledPromptPlugins);
  if (!managed && !kept.length) return `# No compatible shell tool enabled\n\n${catalogFooter}`;

  const token = getSessionToken();
  const shellLabel = hostOs === 'windows' ? 'PowerShell' : 'Bash';
  const rtkLine = rtkAvailable ? `\n${RTK_INSTRUCTION_LINE}` : '';
  const providersLine = formatProvidersSummary(tools);
  const custom = formatCustomInstructions(customInstructions, customInstructionsEnabled);
  const reflections = selfReflections && selfReflections.length > 0 ? selfReflections : [];
  const activePlugins = selectedPlugins(disabledPromptPlugins);
  const footer = `${catalogFooter}\n${USER_REQUESTS_TRAILER}\n`;

  const mechanics = `# How to call the tools

- No native tools/python/canvas. Emit one fenced \`\`\`js block, stop, wait for \`<function_result>\`. Never invent results.
- \`mcp.find(query)\` / \`mcp.schema(names)\` / \`mcp.artifact(id, start?, end?)\`
- \`mcp.fs.read({path, start, end, hashline})\` / \`mcp.fs.edit({path, mode, snapshot, patch|content})\` / \`mcp.fs.search({query, path, glob})\` / \`mcp.sh({command, cwd, timeout_ms})\` (${shellLabel})${rtkLine}
- \`mcp.browser.<tool>(args)\` / \`mcp.<provider>.<tool>(args)\` — chain/filter/aggregate locally and \`return\` the summary.

\`\`\`js
// @dw:run ${token} #1
const hits = await mcp.fs.search({ query: "foo", path: "src" });
return hits;
// @dw:end ${token} #1
\`\`\``;

  const assemble = (activeReflections: readonly string[], pluginMode: 'full' | 'compact' | 'none') =>
    `[Dreamwalk MCP Instructions]\n\n${mechanics}\n${providersLine}${formatPromptPlugins(activePlugins, pluginMode)}${formatSelfReflections(activeReflections)}${custom}\n${footer}`;

  const full = assemble(reflections, 'full');
  if (estimatePromptTokens(full) <= HARD_PROMPT_TOKEN_BUDGET) return full;
  const compact = assemble(reflections, 'compact');
  if (estimatePromptTokens(compact) <= HARD_PROMPT_TOKEN_BUDGET) return compact;
  for (let drop = 1; drop <= reflections.length; drop++) {
    const candidate = assemble(reflections.slice(drop), 'compact');
    if (estimatePromptTokens(candidate) <= HARD_PROMPT_TOKEN_BUDGET) return candidate;
  }
  return assemble([], 'none');
};

export const generateInstructionsJson = (
  tools: InstructionTool[],
  customInstructions?: string,
  customInstructionsEnabled?: boolean,
  hostOs: HostOs = detectHostOs(),
  hostname?: string,
  rtkAvailable = false,
  selfReflections?: readonly string[],
  disabledPromptPlugins?: readonly string[],
): string => {
  if (!tools || tools.length === 0) {
    return '# No tools available\n\nConnect to the MCP server to see available tools.';
  }

  const { kept, managed, catalogFooter } = promptCatalog(tools, rtkAvailable, disabledPromptPlugins);
  if (!managed && !kept.length) return `# No compatible shell tool enabled\n\n${catalogFooter}`;

  const footer = `${catalogFooter}\n${USER_REQUESTS_TRAILER}\n`;
  const base = generateInstructionsCompact(
    tools,
    customInstructions,
    customInstructionsEnabled,
    hostOs,
    hostname,
    rtkAvailable,
    selfReflections,
    disabledPromptPlugins,
  )
    .replace(/^\[Dreamwalk MCP Instructions\]/, '[Dreamwalk Operational Instructions]')
    .replace(`\n${footer}`, '');
  const schemas = kept.length ? formatToolSchemas(kept) : '';
  return `${base}${schemas}\n${footer}`;
};
