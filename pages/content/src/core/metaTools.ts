import { useAppState } from '../stores/appState';
import { resolveToolName } from '../stores/toolEnablement';
import { MAX_ARTIFACTS, MAX_RANGE_LINES, resultArtifacts } from '../services/result-artifacts';
import { tokenLedger } from '../services/token-ledger';
import metaSchemas from '../../../../packages/core-protocol/src/schemas/generated/meta-schemas.json';
import {
  executeCoalescedWaves,
  type CoalesceCallItem,
  type CoalesceToolInfo,
} from '../../../../packages/core-protocol/src/call-coalescer';
import { coerceToolArgs } from '../../../../packages/core-protocol/src/tool-args';
import { formatToolSignature, type ToolSignatureOptions } from '../../../../packages/core-protocol/src/tool-signature';

export { formatToolSignature, type ToolSignatureOptions };

export interface MetaToolSchema {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
    title?: string;
  };
}

export const META_TOOL_SCHEMAS = metaSchemas as MetaToolSchema[];
const META_TOOL_SCHEMA_MAP = new Map<string, MetaToolSchema>(META_TOOL_SCHEMAS.map(schema => [schema.name, schema]));

export function getMetaToolSchema(name: string): MetaToolSchema | undefined {
  return META_TOOL_SCHEMA_MAP.get(name);
}

/**
 * Meta-tools — client-side discovery helpers that never reach the background /
 * MCP proxy. They read the tool list (with schemas) already held in the tool
 * store and return the standard `{ content: [{ type:'text', text }] }` shape so
 * the existing result/auto-insert pipeline is unchanged.
 *
 * The names below are a fixed cross-agent contract: the compact prompt, the
 * functionBlock auto-run bypass, and the mcp-client intercept all reference
 * exactly these strings.
 */
export const GET_TOOL_SCHEMA = 'get_tool_schema';
export const TOOL_LOOKUP = 'tool_lookup';
export const GET_TOOL_RESULT_RANGE = 'get_tool_result_range';
export const BATCH_CALL = 'batch_call';
export const META_TOOLS = new Set<string>([GET_TOOL_SCHEMA, TOOL_LOOKUP, GET_TOOL_RESULT_RANGE, BATCH_CALL]);

type JsonProp = {
  type?: string;
  description?: string;
  enum?: unknown[];
  items?: { type?: string };
  properties?: Record<string, JsonProp>;
};

type ToolLike = {
  name: string;
  description?: string;
  input_schema?: unknown;
  serverName?: string;
  server?: string;
};

const STOPWORDS: Record<string, true> = {
  the: true,
  a: true,
  an: true,
  to: true,
  for: true,
  of: true,
  in: true,
  on: true,
  with: true,
  and: true,
  or: true,
  is: true,
  are: true,
  by: true,
  from: true,
  your: true,
  my: true,
  this: true,
  that: true,
  into: true,
  use: true,
  using: true,
  used: true,
};

function schemaProps(tool: ToolLike): Array<[string, JsonProp]> {
  const schema = tool.input_schema;
  if (typeof schema !== 'object' || schema === null || !('properties' in schema)) return [];
  const props = schema.properties;
  if (typeof props !== 'object' || props === null) return [];
  return Object.entries(props).filter((e): e is [string, JsonProp] => typeof e[1] === 'object' && e[1] !== null);
}

function stem(word: string): string {
  if (word.length <= 3) return word;
  if (word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (/(s|x|z|ch|sh)es$/.test(word)) return word.slice(0, -2);
  if (word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  return word;
}

export function tokenizeSearchText(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(t => t.length > 1 && !(t in STOPWORDS))
    .map(stem);
}

function paramTokens(tool: ToolLike): string[] {
  const out: string[] = [];
  for (const [key, value] of schemaProps(tool)) {
    out.push(...tokenizeSearchText(key));
    if (value.description) out.push(...tokenizeSearchText(value.description));
    if (value.properties) out.push(...Object.keys(value.properties).flatMap(tokenizeSearchText));
  }
  return out;
}

const FIELD_WEIGHTS = { name: 3, desc: 1, params: 0.6, server: 0.6 } as const;
const K1 = 1.2;
const B = 0.75;

/** BM25F-lite: field-weighted BM25 with IDF over the current toolset. */
export function rankTools<T extends ToolLike>(tools: T[], query: string, limit = 8): Array<{ tool: T; score: number }> {
  const terms = [...new Set(tokenizeSearchText(query))];
  if (!terms.length || !tools.length) return [];
  const fields = tools.map(tool => ({
    name: tokenizeSearchText(tool.name),
    desc: tokenizeSearchText(tool.description ?? ''),
    params: paramTokens(tool),
    server: tokenizeSearchText(tool.serverName ?? tool.server ?? ''),
  }));
  const avgLen = (get: (f: (typeof fields)[number]) => string[]) =>
    fields.reduce((sum, f) => sum + get(f).length, 0) / fields.length || 1;
  const avgs = {
    name: avgLen(f => f.name),
    desc: avgLen(f => f.desc),
    params: avgLen(f => f.params),
    server: avgLen(f => f.server),
  };
  const df = new Map<string, number>();
  for (const f of fields) {
    for (const term of new Set([...f.name, ...f.desc, ...f.params, ...f.server])) {
      df.set(term, (df.get(term) ?? 0) + 1);
    }
  }
  const idf = (term: string) => Math.log(1 + (tools.length - (df.get(term) ?? 0) + 0.5) / ((df.get(term) ?? 0) + 0.5));
  const tf = (tokens: string[], term: string, avg: number) => {
    const count = tokens.filter(t => t === term).length;
    return count ? (count * (K1 + 1)) / (count + K1 * (1 - B + (B * tokens.length) / avg)) : 0;
  };
  return tools
    .map((tool, i) => {
      const f = fields[i];
      const score = terms.reduce(
        (sum, term) =>
          sum +
          idf(term) *
            (FIELD_WEIGHTS.name * tf(f.name, term, avgs.name) +
              FIELD_WEIGHTS.desc * tf(f.desc, term, avgs.desc) +
              FIELD_WEIGHTS.params * tf(f.params, term, avgs.params) +
              FIELD_WEIGHTS.server * tf(f.server, term, avgs.server)),
        0,
      );
      return { tool, score };
    })
    .filter(r => r.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

function toLineNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

const MAX_BATCH_CALLS = 10;

export function toolResultText(result: unknown): string {
  if (typeof result === 'string') return result;
  if (result && typeof result === 'object') {
    if ('content' in result && Array.isArray(result.content)) {
      const parts: string[] = [];
      for (const item of result.content) {
        if (!item || typeof item !== 'object') continue;
        const type: unknown = 'type' in item ? item.type : undefined;
        const text: unknown = 'text' in item ? item.text : undefined;
        if (type === 'text' && typeof text === 'string') parts.push(text);
      }
      if (parts.length) return parts.join('\n');
    }
    if ('structuredContent' in result && result.structuredContent !== undefined) {
      return JSON.stringify(result.structuredContent);
    }
  }
  return JSON.stringify(result) ?? String(result);
}

/** Runs independent subcalls with read-wave coalescing, dedup, and RW barriers through the standard callTool path. */
async function executeBatch(
  args: Record<string, unknown>,
  callTool: (name: string, args: Record<string, unknown>, callId?: string) => Promise<any>,
  opts?: { parentCallId?: string; signal?: AbortSignal },
) {
  const calls = Array.isArray(args.calls) ? args.calls : [];
  if (!calls.length || calls.length > MAX_BATCH_CALLS) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: `batch_call requires a "calls" array of 1-${MAX_BATCH_CALLS} {name, arguments} items; got ${calls.length}.`,
        },
      ],
    };
  }
  const state = useAppState.getState();
  const availableTools = (state.availableTools ?? []) as Array<ToolLike & CoalesceToolInfo>;
  const remoteMaxConcurrency = (state.serverConfig?.connectionType as string | undefined) === 'native' ? 1 : 4;

  const items: CoalesceCallItem[] = calls.map((item, index) => {
    const rawName = typeof item?.name === 'string' ? item.name : '';
    if (!rawName) {
      return { index, toolName: '', args: {}, invalidError: 'Missing tool name.' };
    }
    if (rawName === BATCH_CALL) {
      return { index, toolName: rawName, args: {}, invalidError: 'Nested batch_call is not allowed.' };
    }
    let resolvedName = rawName;
    try {
      resolvedName = resolveToolName(rawName, availableTools);
    } catch (error) {
      return {
        index,
        toolName: rawName,
        args: {},
        invalidError: error instanceof Error ? error.message : String(error),
      };
    }
    const toolInfo = availableTools.find(t => t.name === resolvedName);
    const rawArgs =
      item?.arguments && typeof item.arguments === 'object' && !Array.isArray(item.arguments)
        ? (item.arguments as Record<string, unknown>)
        : {};
    const coercedArgs = toolInfo ? coerceToolArgs(toolInfo, rawArgs) : rawArgs;
    return { index, toolName: resolvedName, args: coercedArgs, toolInfo };
  });

  const outcomes = await executeCoalescedWaves(items, {
    maxConcurrency: 4,
    remoteMaxConcurrency,
    parentCallId: opts?.parentCallId,
    signal: opts?.signal,
    executor: (item, subCallId) => callTool(item.toolName, item.args, subCallId),
  });

  const results: Array<{ name: string; isError: boolean; text: string }> = outcomes.map(outcome => {
    if (outcome.error !== undefined && outcome.result === undefined) {
      return {
        name: outcome.toolName,
        isError: true,
        text: outcome.error instanceof Error ? outcome.error.message : String(outcome.error),
      };
    }
    return {
      name: outcome.toolName,
      isError: outcome.isError === true,
      text: toolResultText(outcome.result),
    };
  });

  const failed = results.filter(result => result.isError).length;
  const sections = results.map(
    ({ name, isError, text }, i) => `## ${i + 1}. ${name || '(unnamed)'} — ${isError ? 'ERROR' : 'ok'}\n${text}`,
  );
  const text = `Batch of ${calls.length} calls (${calls.length - failed} ok, ${failed} failed):\n\n${sections.join('\n\n')}`;
  tokenLedger.addChars(text.length);
  return { isError: failed > 0, structuredContent: { results }, content: [{ type: 'text', text }] };
}

export function runMetaTool(
  name: string,
  args: Record<string, unknown>,
  callTool?: (name: string, args: Record<string, unknown>, callId?: string) => Promise<any>,
  opts?: { parentCallId?: string; signal?: AbortSignal },
): any {
  if (name === BATCH_CALL) {
    if (!callTool)
      return { isError: true, content: [{ type: 'text', text: 'batch_call is unavailable in this context.' }] };
    return executeBatch(args, callTool, opts);
  }
  if (name === GET_TOOL_RESULT_RANGE) {
    const callId = typeof args.call_id === 'string' ? args.call_id : typeof args.callId === 'string' ? args.callId : '';
    const range = resultArtifacts.getRange(callId, toLineNumber(args.start_line), toLineNumber(args.end_line));
    if (!range) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `No stored result for call_id "${callId}". Only the last ${MAX_ARTIFACTS} truncated results of this chat are kept.`,
          },
        ],
      };
    }
    tokenLedger.trackConversation(globalThis.location?.href ?? '');
    tokenLedger.addChars(range.text.length);
    const nextStart = range.endLine + 1;
    const nextEnd = Math.min(range.totalLines, nextStart + MAX_RANGE_LINES - 1);
    const more = range.hasMoreAfter
      ? `\n\nMore below: call get_tool_result_range(call_id="${range.callId}", start_line=${nextStart}, end_line=${nextEnd}).`
      : '';
    return {
      content: [
        {
          type: 'text',
          text: `Result ${range.fileName} (call_id ${range.callId}), lines ${range.startLine}-${range.endLine} of ${range.totalLines}:\n\n${range.text}${more}`,
        },
      ],
    };
  }

  const state = useAppState.getState();
  const allTools = state.availableTools as ToolLike[];
  const tools =
    typeof state.isToolEnabled === 'function' && !state.isLoadingEnablement
      ? allTools.filter(t => state.isToolEnabled(t.name))
      : allTools;

  if (name === GET_TOOL_SCHEMA) {
    const names: string[] = Array.isArray(args.names)
      ? args.names.filter((n): n is string => typeof n === 'string')
      : typeof args.name === 'string'
        ? [args.name]
        : [];
    const found = names
      .map(n => {
        const tool = tools.find(t => t.name === n);
        if (tool) return { name: tool.name, description: tool.description, input_schema: tool.input_schema };
        if (META_TOOLS.has(n)) {
          const meta = getMetaToolSchema(n);
          if (meta) return { name: meta.name, description: meta.description, input_schema: meta.inputSchema };
        }
        return undefined;
      })
      .filter((t): t is NonNullable<typeof t> => Boolean(t));
    const foundNames = new Set(found.map(t => t.name));
    const missing = names.filter(n => !foundNames.has(n));
    const text = found.length
      ? JSON.stringify(found) + (missing.length ? `\n\nUnknown tools: ${missing.join(', ')}` : '')
      : `No matching tools. Unknown: ${names.join(', ')}. Use ${TOOL_LOOKUP} to search.`;
    return { isError: !found.length || missing.length > 0, content: [{ type: 'text', text }] };
  }

  // tool_lookup: ranked search; signatures for the top hits collapse the
  // lookup -> get_tool_schema two-turn pattern into one turn.
  const q = typeof args.query === 'string' ? args.query : '';
  const hits = rankTools(tools, q, 8);
  if (!hits.length) return { content: [{ type: 'text', text: `No tools match "${q}".` }] };
  const lines = hits.map(({ tool }) => `- ${tool.name} — ${(tool.description || '').slice(0, 120)}`);
  const signatures = hits.slice(0, 3).map(({ tool }) => `- ${formatToolSignature(tool)}`);
  const text = [
    `Top matches for "${q}" (ranked):`,
    ...lines,
    '',
    'Signatures for the top matches (full schema via get_tool_schema):',
    ...signatures,
  ].join('\n');
  return { content: [{ type: 'text', text }] };
}
