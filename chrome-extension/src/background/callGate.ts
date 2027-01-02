import type { CallErrorCode } from '../../../packages/core-protocol/src/call-error';
import { approvalPolicy } from '../../../packages/core-automation/src/approval-policy';
import { isLocalBrowserTool, isProcessTool, toolCapability } from '../../../packages/core-protocol/src/tool-identity';
import { callEffect, type ToolHints } from './processCommand';

export type BridgePolicyState = 'explicit_policy' | 'legacy_policy' | 'local_default_deny' | 'no_policy';

export interface BridgePolicy {
  trusted: boolean;
  allowedTools: string[];
}

export type BridgePolicies = Partial<Record<string, BridgePolicy>>;

export { isProcessTool };

export interface CallGateInput extends ToolHints {
  toolName: string;
  args?: { command?: unknown; shell?: unknown; action?: unknown; job_id?: unknown };
  automated?: boolean;
  commandGuardrail?: boolean;
  /** Transport or bridge mode (e.g. 'loopback', 'native', 'websocket', 'sse', 'streamable-http'). */
  bridgeMode?: string;
  /** Stored `mcp_tool_enablement` list from `chrome.storage.local` (undefined if never initialized). */
  storedEnablement?: unknown;
  /** Tool names currently exposed by the connected MCP server/proxy (omitted when unknown). */
  availableTools?: readonly string[];
  /** Explicit per-bridge policies (`mcpBridgePolicies`) from `chrome.storage.local`. */
  bridgePolicies?: unknown;
  /** Legacy stored `mcpTrustedBridges` list from `chrome.storage.local`. */
  trustedBridges?: unknown;
  /** Legacy stored `mcpAllowedTools` list from `chrome.storage.local` (supports plain `tool` or `${mode}:${tool}`). */
  allowedTools?: unknown;
}

export interface CallGateDecision {
  ok: boolean;
  code?: CallErrorCode;
  reason?: string;
}

const LOCAL_BRIDGE_MODES = new Set(['native', 'loopback']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function normalizeBridgePolicy(raw: unknown, mode?: string): BridgePolicy | undefined {
  if (!isPlainObject(raw)) return undefined;
  const trusted = raw.trusted === true;
  const allowedTools = Array.isArray(raw.allowedTools)
    ? [
        ...new Set(
          raw.allowedTools
            .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
            .filter(entry => {
              if (!mode) return true;
              const colon = entry.indexOf(':');
              return colon <= 0 || entry.slice(0, colon) === mode;
            }),
        ),
      ]
    : [];
  return { trusted, allowedTools };
}

export function describeBridgePolicyState(
  input: Pick<CallGateInput, 'bridgeMode' | 'bridgePolicies' | 'trustedBridges' | 'allowedTools'>,
): BridgePolicyState {
  const scopedPolicy =
    input.bridgeMode && isPlainObject(input.bridgePolicies)
      ? normalizeBridgePolicy(input.bridgePolicies[input.bridgeMode], input.bridgeMode)
      : undefined;
  if (scopedPolicy) return 'explicit_policy';
  if (input.bridgeMode && LOCAL_BRIDGE_MODES.has(input.bridgeMode)) return 'local_default_deny';
  if (Array.isArray(input.trustedBridges) || Array.isArray(input.allowedTools)) return 'legacy_policy';
  return 'no_policy';
}

export interface LegacyBridgeMigrationResult {
  bridgePolicies: BridgePolicies;
  /** True when `bridgePolicies` gained at least one local entry from legacy keys. */
  migrated: boolean;
  /** True when legacy keys are ambiguous or apply to standard proxies and must stay active. */
  legacyRetained: boolean;
  /** True only when legacy keys contained unambiguous non-empty local-only entries and can be removed. */
  removeLegacyKeys: boolean;
}

/**
 * Migrates unambiguous local-bridge entries (`loopback` / `native`) from legacy
 * shared `mcpTrustedBridges` / `mcpAllowedTools` arrays into per-mode
 * `mcpBridgePolicies`.
 *
 * Preserves legacy keys whenever either array is empty (`[]`, ambiguous with
 * "revoked all trust") or contains non-local / unprefixed entries, so existing
 * restrictions on standard proxies are never silently loosened.
 */
export function migrateLegacyBridgePolicies(stored: {
  mcpBridgePolicies?: unknown;
  mcpTrustedBridges?: unknown;
  mcpAllowedTools?: unknown;
}): LegacyBridgeMigrationResult {
  const bridgePolicies: BridgePolicies = {};
  if (isPlainObject(stored.mcpBridgePolicies)) {
    for (const [mode, raw] of Object.entries(stored.mcpBridgePolicies)) {
      const normalized = normalizeBridgePolicy(raw, mode);
      if (normalized) bridgePolicies[mode] = normalized;
    }
  }

  const hasLegacyTrusted = Array.isArray(stored.mcpTrustedBridges);
  const hasLegacyAllowed = Array.isArray(stored.mcpAllowedTools);
  if (!hasLegacyTrusted && !hasLegacyAllowed) {
    return { bridgePolicies, migrated: false, legacyRetained: false, removeLegacyKeys: false };
  }

  const legacyTrusted = hasLegacyTrusted ? (stored.mcpTrustedBridges as unknown[]) : [];
  const legacyAllowed = hasLegacyAllowed ? (stored.mcpAllowedTools as unknown[]) : [];

  const localDraft: Record<string, { trusted: boolean; allowedTools: Set<string> }> = {};
  const ensureDraft = (mode: string) => (localDraft[mode] ??= { trusted: false, allowedTools: new Set<string>() });

  let unambiguousLocalOnly = true;
  if ((hasLegacyTrusted && legacyTrusted.length === 0) || (hasLegacyAllowed && legacyAllowed.length === 0)) {
    unambiguousLocalOnly = false;
  }

  for (const entry of legacyTrusted) {
    if (typeof entry === 'string' && LOCAL_BRIDGE_MODES.has(entry)) {
      ensureDraft(entry).trusted = true;
    } else {
      unambiguousLocalOnly = false;
    }
  }

  for (const entry of legacyAllowed) {
    if (typeof entry === 'string') {
      const colon = entry.indexOf(':');
      const prefix = colon > 0 ? entry.slice(0, colon) : '';
      const tool = colon > 0 ? entry.slice(colon + 1).trim() : '';
      if (LOCAL_BRIDGE_MODES.has(prefix) && tool) {
        ensureDraft(prefix).allowedTools.add(tool);
        continue;
      }
    }
    unambiguousLocalOnly = false;
  }

  let migrated = false;
  for (const [mode, draft] of Object.entries(localDraft)) {
    if (!bridgePolicies[mode]) {
      bridgePolicies[mode] = {
        trusted: draft.trusted,
        allowedTools: [...draft.allowedTools],
      };
      migrated = true;
    }
  }

  const removeLegacyKeys = unambiguousLocalOnly;
  return {
    bridgePolicies,
    migrated,
    legacyRetained: !removeLegacyKeys,
    removeLegacyKeys,
  };
}

function isToolAllowlisted(allowedList: unknown[], toolName: string, bridgeMode?: string): boolean {
  return allowedList.some(
    entry =>
      typeof entry === 'string' && (entry === toolName || (bridgeMode ? entry === `${bridgeMode}:${toolName}` : false)),
  );
}

/**
 * Single fail-closed tool execution gate shared by `mcp:call-tool` and `bridgeRequest('call')`.
 *
 * 1. Enforces sidebar tool enablement (`mcp_tool_enablement`): if enablement state exists
 *    in storage and `toolName` is not present, the call is rejected.
 * 2. Enforces Options-page trust & allowlist (`mcpTrustedBridges`, `mcpAllowedTools`) for
 *    automated calls when either policy store is configured:
 *    `allowlisted || (trustedBridge && readOnly && !destructive)`.
 */
export function evaluateCallGate(input: CallGateInput): CallGateDecision {
  const { toolName } = input;
  if (!toolName || typeof toolName !== 'string') {
    return { ok: false, code: 'validation_error', reason: 'Tool name is required.' };
  }

  const isBrowserTool = isLocalBrowserTool(toolName);
  if (
    !isBrowserTool &&
    Array.isArray(input.availableTools) &&
    input.availableTools.length > 0 &&
    !input.availableTools.includes(toolName)
  ) {
    return {
      ok: false,
      code: 'tool_unavailable',
      reason:
        toolName === 'dreamwalk.run'
          ? 'Tool "dreamwalk.run" is not exposed by the connected MCP proxy. Upgrade or restart your local Dreamwalk proxy (and ensure --no-code-mode is not set).'
          : `Tool "${toolName}" is not exposed by the connected MCP server.`,
    };
  }

  // Fail-closed: treat a missing or non-array enablement list as empty (nothing enabled).
  const enabledList = Array.isArray(input.storedEnablement) ? input.storedEnablement : [];
  if (!enabledList.includes(toolName)) {
    return {
      ok: false,
      code: 'tool_disabled',
      reason: `Tool "${toolName}" is disabled. Enable it in the Dreamwalk sidebar before calling.`,
    };
  }

  // Virtual browser_* tools execute locally and enforce their own browserToolsEnabled /
  // browserControlEnabled / denylist switches in executeBrowserTool, not an MCP bridge policy.
  // - Local bridges ('native' / 'loopback', configured in Options -> Local MCP bridge) ALWAYS
  //   require explicit bridge trust (read-only non-destructive) or tool allowlist on automated calls.
  // - Standard proxy transports ('sse' / 'websocket' / 'streamable-http') enforce the trust/allowlist
  //   policy whenever configured in storage; when no trust policy exists (fresh install), explicitly
  //   destructive automated calls are still blocked while enabled non-destructive tools may auto-run.
  // Manual approval is opt-in through Command Guardrail and defaults off: with the
  // guardrail off (or unset), automated calls need no approval. Enablement above still applies.
  if (!isBrowserTool && input.automated === true && input.commandGuardrail === true) {
    const scopedPolicy =
      input.bridgeMode && isPlainObject(input.bridgePolicies)
        ? normalizeBridgePolicy(input.bridgePolicies[input.bridgeMode], input.bridgeMode)
        : undefined;
    const policyState: BridgePolicyState = scopedPolicy
      ? 'explicit_policy'
      : input.bridgeMode && LOCAL_BRIDGE_MODES.has(input.bridgeMode)
        ? 'local_default_deny'
        : Array.isArray(input.trustedBridges) || Array.isArray(input.allowedTools)
          ? 'legacy_policy'
          : 'no_policy';
    const processTool = input.commandCompatible !== false && isProcessTool(toolName, input.providerId);

    if (policyState === 'local_default_deny') {
      return {
        ok: false,
        code: 'policy_denied',
        reason: `Automated call to "${toolName}" blocked by approval policy (revoked or not allowlisted).`,
      };
    }

    if (policyState !== 'no_policy') {
      const allowed = scopedPolicy?.allowedTools ?? (Array.isArray(input.allowedTools) ? input.allowedTools : []);
      const trusted =
        scopedPolicy?.trusted ??
        Boolean(
          input.bridgeMode && Array.isArray(input.trustedBridges) && input.trustedBridges.includes(input.bridgeMode),
        );
      const decision = approvalPolicy({
        trusted,
        allowlisted: isToolAllowlisted(allowed, toolName, input.bridgeMode),
        readOnlyHint:
          (input.readOnly === true ||
            (input.providerId === 'dreamwalk' && toolCapability(toolName, input.providerId) === 'job')) &&
          callEffect(toolName, input.args, input) === 'readonly',
        destructiveHint: input.destructive,
      });
      if (decision === 'manual') {
        return {
          ok: false,
          code: 'policy_denied',
          reason: `Automated call to "${toolName}" blocked by approval policy (revoked or not allowlisted).`,
        };
      }
    } else if (!processTool && input.destructive === true) {
      return {
        ok: false,
        code: 'approval_required',
        reason: `Automated call to destructive tool "${toolName}" requires manual approval or allowlisting.`,
      };
    }
  }

  return { ok: true };
}
