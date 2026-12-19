export interface CallGateInput {
  toolName: string;
  automated?: boolean;
  /** Transport or bridge mode (e.g. 'loopback', 'native', 'websocket', 'sse', 'streamable-http'). */
  bridgeMode?: string;
  readOnly?: boolean;
  destructive?: boolean;
  /** Stored `mcp_tool_enablement` list from `chrome.storage.local` (undefined if never initialized). */
  storedEnablement?: unknown;
  /** Stored `mcpTrustedBridges` list from `chrome.storage.local`. */
  trustedBridges?: unknown;
  /** Stored `mcpAllowedTools` list from `chrome.storage.local` (supports plain `tool` or `${mode}:${tool}`). */
  allowedTools?: unknown;
}

export interface CallGateDecision {
  ok: boolean;
  reason?: string;
}

function isToolAllowlisted(allowedList: unknown[], toolName: string, bridgeMode?: string): boolean {
  return allowedList.some(
    entry =>
      typeof entry === 'string' &&
      (entry === toolName || (bridgeMode ? entry === `${bridgeMode}:${toolName}` : false)),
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
    return { ok: false, reason: 'Tool name is required.' };
  }

  // Fail-closed: treat a missing or non-array enablement list as empty (nothing enabled).
  const enabledList = Array.isArray(input.storedEnablement) ? input.storedEnablement : [];
  if (!enabledList.includes(toolName)) {
    return {
      ok: false,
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
  const isBrowserTool = toolName.startsWith('browser_');
  if (!isBrowserTool && input.automated === true) {
    const isLocalBridge = input.bridgeMode === 'native' || input.bridgeMode === 'loopback';
    const hasTrustPolicy = Array.isArray(input.trustedBridges) || Array.isArray(input.allowedTools);
    const readOnly = input.readOnly === true;
    const destructive = input.destructive === true;

    if (isLocalBridge || hasTrustPolicy) {
      const allowedList = Array.isArray(input.allowedTools) ? input.allowedTools : [];
      const trustedList = Array.isArray(input.trustedBridges) ? input.trustedBridges : [];
      const allowlisted = isToolAllowlisted(allowedList, toolName, input.bridgeMode);
      const trusted = Boolean(input.bridgeMode && trustedList.includes(input.bridgeMode));

      if (!(allowlisted || (trusted && readOnly && !destructive))) {
        return {
          ok: false,
          reason: `Automated call to "${toolName}" blocked by approval policy (revoked or not allowlisted).`,
        };
      }
    } else if (destructive) {
      return {
        ok: false,
        reason: `Automated call to destructive tool "${toolName}" requires manual approval or allowlisting.`,
      };
    }
  }

  return { ok: true };
}
