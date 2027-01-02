import { McpCallError, type CallErrorCode } from '../../../packages/core-protocol/src/call-error';
import { ProtocolError } from '../../../packages/core-protocol/src/client';
import { canonicalJson } from '../../../packages/core-protocol/src/schema-sanitizer';
import {
  isConcreteConversation as isConcreteConversationScope,
  isEphemeralConversation as isEphemeralScope,
  normalizeConversationKey as normalizeExecutionScope,
} from '../../../packages/core-automation/src/conversation-scope';
import { evaluateCallGate } from './callGate';
import { callEffect, type ToolHints } from './processCommand';

export { canonicalJson, normalizeExecutionScope, isEphemeralScope, isConcreteConversationScope };

export type UnknownReason = 'daemon_restarted' | 'worker_restarted' | 'timeout' | 'transport_lost' | 'other';
export type ExecutionMode = 'automatic' | 'manual' | 'rerun';
export type GatedDenyReason =
  'duplicateCompleted' | 'duplicateUnknown' | 'duplicateRepeat' | 'approval' | 'disabled' | 'denied';

export interface ExecutionStatusEntry {
  callId: string;
  status: 'none' | 'dispatched' | 'succeeded' | 'tool_error' | 'unknown';
  unknownReason?: UnknownReason;
  mutatingRepeat: boolean;
  mutatingUnknown: boolean;
}

const HEX_TABLE: readonly string[] = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
const UTF8_ENCODER = new TextEncoder();
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

let cachedJobNonce: Promise<string> | undefined;

export async function sha256Hex(input: string): Promise<string> {
  const bytes = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', UTF8_ENCODER.encode(input)));
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += HEX_TABLE[bytes[i]!]!;
  return out;
}

export async function getJobOwner(scope: string): Promise<string> {
  if (!cachedJobNonce) {
    const pending = (async () => {
      const fallback = globalThis.crypto.randomUUID();
      const session = globalThis.chrome?.storage?.session;
      if (!session) return { nonce: fallback, persisted: false };
      try {
        const { ledgerSession } = await session.get('ledgerSession');
        if (typeof ledgerSession === 'string' && UUID_RE.test(ledgerSession)) {
          return { nonce: ledgerSession, persisted: true };
        }
        await session.set({ ledgerSession: fallback });
        return { nonce: fallback, persisted: true };
      } catch {
        return { nonce: fallback, persisted: false };
      }
    })();
    const noncePromise = pending.then(res => {
      if (!res.persisted && cachedJobNonce === noncePromise) {
        cachedJobNonce = undefined;
      }
      return res.nonce;
    });
    cachedJobNonce = noncePromise;
  }
  const nonce = await cachedJobNonce;
  return sha256Hex(`${nonce}\0job:${scope}`);
}

export function resolveScopedEnablement(storage: Record<string, unknown>, scopeKey: string): unknown {
  const byScope = storage.mcp_tool_preferences_by_scope;
  const scoped =
    byScope && typeof byScope === 'object' && !Array.isArray(byScope)
      ? (byScope as Record<string, { enabled?: unknown }>)[scopeKey]
      : undefined;
  return scoped && Array.isArray(scoped.enabled) ? scoped.enabled : storage.mcp_tool_enablement;
}

export function classifyUnknownReason(error: unknown): UnknownReason {
  const msg = error instanceof Error ? error.message : '';
  if (/timed? ?out/i.test(msg)) return 'timeout';
  return /connect|closed|network|fetch failed|failed to fetch|econnreset|socket|terminated|transport|unavailable|lost/i.test(
    msg,
  )
    ? 'transport_lost'
    : 'other';
}

const DAEMON_DUP_CODE_MAP: Record<number, { code: CallErrorCode; deny: GatedDenyReason }> = {
  [-32010]: { code: 'duplicate_completed', deny: 'duplicateCompleted' },
  [-32011]: { code: 'duplicate_unknown', deny: 'duplicateUnknown' },
  [-32012]: { code: 'duplicate_repeat', deny: 'duplicateRepeat' },
};

export function mapDaemonDuplicateError(
  error: unknown,
): { code: CallErrorCode; deny: GatedDenyReason; message: string } | null {
  if (!(error instanceof ProtocolError)) return null;
  const mapped = error.code !== undefined ? DAEMON_DUP_CODE_MAP[error.code] : undefined;
  if (mapped) return { ...mapped, message: error.message };
  const dataCode =
    error.data && typeof error.data === 'object' && 'code' in error.data
      ? (error.data as { code?: unknown }).code
      : undefined;
  if (dataCode === 'duplicate_completed') {
    return { code: 'duplicate_completed', deny: 'duplicateCompleted', message: error.message };
  }
  if (dataCode === 'duplicate_unknown') {
    return { code: 'duplicate_unknown', deny: 'duplicateUnknown', message: error.message };
  }
  if (dataCode === 'duplicate_repeat') {
    return { code: 'duplicate_repeat', deny: 'duplicateRepeat', message: error.message };
  }
  return null;
}

export interface GatedToolCallOptions<T> {
  toolName: string;
  args: Record<string, unknown> | undefined;
  scopeUrl: string;
  providerKey: string;
  idempotencyKey?: string;
  effectiveMode: ExecutionMode;
  derivedAutomated: boolean;
  isOptionsSender: boolean;
  confirmUnknown?: boolean;
  bridgeMode: string;
  tabId?: number;
  resolveHints: () => Promise<{
    hints: ToolHints;
    gateArgs: Record<string, unknown> | undefined;
    availableTools?: string[];
  }>;
  commandGuardrail?: () => Promise<boolean>;
  isStale?: () => boolean;
  staleMessage?: string;
  onDeny?: (reason: GatedDenyReason, subReason?: string) => void;
  onAllowed?: () => void;
  dispatch: (executionMeta: Record<string, unknown>) => Promise<T>;
  isToolError: (result: T) => boolean;
  onSettled?: (result: T, toolOk: boolean) => void;
  onError?: (error: unknown, unknownReason: UnknownReason) => void;
}

export async function executeGatedToolCall<T>(opts: GatedToolCallOptions<T>): Promise<T> {
  const { toolName, args, scopeUrl, providerKey, idempotencyKey, effectiveMode, derivedAutomated } = opts;
  const deny = (reason: GatedDenyReason, code: CallErrorCode, msg: string): never => {
    opts.onDeny?.(reason);
    throw new McpCallError(code, msg);
  };

  const { hints, gateArgs, availableTools } = await opts.resolveHints();
  const mutating = callEffect(toolName, args, hints) !== 'readonly';

  const gateStorage = await chrome.storage.local.get([
    'mcp_tool_enablement',
    'mcp_tool_preferences_by_scope',
    'mcpBridgePolicies',
    'mcpTrustedBridges',
    'mcpAllowedTools',
  ]);
  const decision = evaluateCallGate({
    toolName,
    args: gateArgs,
    automated: derivedAutomated,
    commandGuardrail: opts.commandGuardrail ? await opts.commandGuardrail() : false,
    bridgeMode: opts.bridgeMode,
    ...hints,
    storedEnablement: resolveScopedEnablement(gateStorage, providerKey),
    availableTools,
    bridgePolicies: gateStorage.mcpBridgePolicies,
    trustedBridges: gateStorage.mcpTrustedBridges,
    allowedTools: gateStorage.mcpAllowedTools,
  });
  if (!decision.ok) {
    deny(
      decision.code === 'approval_required' ? 'approval' : decision.code === 'tool_disabled' ? 'disabled' : 'denied',
      decision.code ?? 'policy_denied',
      decision.reason || `Tool "${toolName}" is not permitted`,
    );
  }
  if (opts.isStale?.()) {
    opts.onDeny?.('denied', 'connection_changed');
    throw new Error(opts.staleMessage ?? 'Connection changed. Review the call and click Run again.');
  }

  const executionMeta: Record<string, unknown> = {
    'dreamwalk/scopeUrl': scopeUrl,
    'dreamwalk/executionMode': effectiveMode,
    'dreamwalk/providerKey': providerKey,
    ...(idempotencyKey ? { 'dreamwalk/idempotencyKey': idempotencyKey } : {}),
    ...(opts.confirmUnknown || opts.isOptionsSender ? { 'dreamwalk/confirmUnknown': true } : {}),
    ...(mutating ? { 'dreamwalk/mutating': true } : {}),
  };

  opts.onAllowed?.();
  let callResult: T;
  try {
    callResult = await opts.dispatch(executionMeta);
  } catch (error) {
    const dup = mapDaemonDuplicateError(error);
    if (dup) {
      opts.onDeny?.(dup.deny);
      throw new McpCallError(dup.code, dup.message);
    }
    const unknownReason = classifyUnknownReason(error);
    opts.onError?.(error, unknownReason);
    throw error;
  }
  const toolOk = !opts.isToolError(callResult);
  opts.onSettled?.(callResult, toolOk);
  return callResult;
}
