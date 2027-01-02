import { isLocalBrowserTool } from '../../../packages/core-protocol/src/tool-identity';
import { getMcpSession, resolveTransportType, type TransportType } from '../mcpclient/index';
import { getBrowserToolAnnotations } from './browser-tools';
import { canonicalJson } from '../../../packages/core-protocol/src/schema-sanitizer';
import { toolHints, type ToolHints } from './processCommand';

export interface ManualApprovalEntry {
  tabId: number;
  toolName: string;
  args: string;
  mode: 'manual' | 'rerun';
  confirmUnknown: boolean;
  expiresAt: number;
}

export const MANUAL_TOKEN_TTL_MS = 10_000;

export const cachedToolAnnotations = new Map<string, ToolHints>();
export const manualApprovalTokens = new Map<string, ManualApprovalEntry>();

let connectionRevision = 0;

export function getConnectionRevision(): number {
  return connectionRevision;
}

export function recordToolAnnotations(mcpTools: any[]): void {
  cachedToolAnnotations.clear();
  for (const t of mcpTools) {
    if (typeof t?.name === 'string') cachedToolAnnotations.set(t.name, toolHints(t));
  }
}

export function invalidateToolContext(): void {
  connectionRevision++;
  cachedToolAnnotations.clear();
  manualApprovalTokens.clear();
}

export function hintsFor(name: string): ToolHints {
  const hints = isLocalBrowserTool(name) ? getBrowserToolAnnotations(name) : cachedToolAnnotations.get(name);
  return hints ?? { readOnly: false, destructive: true, commandCompatible: false };
}

export async function currentPrimitives(forceRefresh: boolean, serverUrl: string, connectionType: TransportType) {
  const revision = connectionRevision;
  const session = getMcpSession();
  await session.connect({ uri: serverUrl, type: resolveTransportType(serverUrl, connectionType) });
  const response = await session.getPrimitives(forceRefresh);
  if (revision !== connectionRevision) throw new Error('Connection changed during tool discovery');
  return [
    ...response.tools.map(value => ({ type: 'tool', value })),
    ...response.resources.map(value => ({ type: 'resource', value })),
    ...response.prompts.map(value => ({ type: 'prompt', value })),
  ];
}

export function consumeManualApprovalToken(
  token: unknown,
  tabId: number | undefined,
  toolName: string,
  args: unknown,
): { valid: boolean; mode: 'manual' | 'rerun'; confirmUnknown: boolean } {
  const invalid = { valid: false, mode: 'manual' as const, confirmUnknown: false };
  if (typeof token !== 'string' || !token || tabId == null) return invalid;
  const now = Date.now();
  for (const [k, v] of manualApprovalTokens) {
    if (v.expiresAt <= now) manualApprovalTokens.delete(k);
  }
  const entry = manualApprovalTokens.get(token);
  if (!entry) return invalid;
  manualApprovalTokens.delete(token); // Even a rejected attempt consumes the token.
  if (entry.tabId !== tabId || entry.toolName !== toolName || entry.args !== canonicalJson(args ?? {})) return invalid;
  return { valid: true, mode: entry.mode, confirmUnknown: entry.confirmUnknown };
}
