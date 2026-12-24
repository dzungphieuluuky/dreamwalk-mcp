# Phase 6 · Tool schema canonicalization, provider-scoped preferences, and explicit grant state

Follow the next work named in the ontology audit (8, 9 and the remainder of 10). Preserve Phases 1–5 guarantees (routing, shared effects/approvals, typed `isError` outcomes and delivery receipts, conversation/call/attempt identity, explicit transport, and monotonic connection snapshots) and keep existing stored hashes and preferences backward-compatible on upgrade. Leave parser/XML typing and typed error codes (19–21, 23) and adapter/dead-code cleanup (27, 30–31, 36, 38) for later phases.

1. Reproduce failures first with Vitest and isolated Brave E2E tests. Cover `outputSchema` omitted from `toolDefinitionHash` and multi-format tool translation (8), cross-server enablement and rug-pull hash collisions when two servers expose the same tool name (9), and cross-mode prefix bleed or implicit policy-state ambiguity in bridge grants (10).
2. Centralize tool definition canonicalization in `packages/core-protocol/src/schema-sanitizer.ts` (`normalizeToolRecord` / `toolDefinitionHash` including `outputSchema` when present without altering hashes when absent), preserve `outputSchema` through discovery (`McpClient.ts`, `chrome-extension/src/mcpclient/index.ts`, `pages/content/src/core/mcp-client.ts`, `useMcpCommunication.ts`, `types/stores.ts`), and remove ad-hoc `schema`/`input_schema` string-vs-object translations in `AvailableTools.tsx`, `instructionsService.ts`, and `mcp-client.ts`.
3. Scope tool enablement preferences and rug-pull definition hashes by endpoint/provider scope (`mcp_tool_preferences_by_scope`, separating `local:browser` from `${connectionType}:${normalizeConversationKey(uri)}`) in `chrome-extension/src/background/tool-enablement.ts`, `chrome-extension/src/background/index.ts`, and `pages/content/src/stores/tool.store.ts`. Preserve flat `mcp_tool_enablement` as the active-scope projection and migrate legacy flat state cleanly for the initial scope without leaking disabled state or false rug-pull warnings to a different server.
4. Make bridge grant resolution explicit in `chrome-extension/src/background/callGate.ts` (`describeBridgePolicyState` distinguishing `'explicit_policy' | 'legacy_policy' | 'local_default_deny' | 'no_policy'`), prevent cross-mode allowlist prefixes (e.g. `sse:foo` inside `loopback`'s scoped policy) from matching in `normalizeBridgePolicy` / `evaluateCallGate`, and surface the explicit policy state clearly in `pages/options/src/LocalBridge.tsx`.
5. Rebuild with `pnpm build:chrome` and run all workspace type checks, Vitest, Rust, standalone Node, Gemini fixture, default Playwright, and full Brave matrix + stress tests (`DW_MATRIX=1 DW_STRESS=1`). Inspect screenshots, saved settings, and cross-server tool switching, then record `## Verification results` below.

## Verification results

Implemented canonical tool definition normalization and `outputSchema` hashing (`packages/core-protocol/src/schema-sanitizer.ts`, preserving `'8b2cea1685c6a406'` when `outputSchema` is absent), preserved `outputSchema` through discovery (`chrome-extension/src/mcpclient/types/primitives.ts`, `chrome-extension/src/mcpclient/core/McpClient.ts`, `chrome-extension/src/mcpclient/index.ts`, `pages/content/src/types/stores.ts`), and replaced ad-hoc `schema`/`input_schema` translations in `pages/content/src/core/mcp-client.ts`, `pages/content/src/hooks/useMcpCommunication.ts`, `pages/content/src/components/sidebar/AvailableTools/AvailableTools.tsx`, and `pages/content/src/components/sidebar/Instructions/instructionsService.ts`.

Scoped tool enablement preferences and rug-pull hashes under `mcp_tool_preferences_by_scope` (`local:browser` separated from `${connectionType}:${normalizeExecutionScope(getServerUrl())}`) with one-time legacy migration and active-scope `mcp_tool_enablement` projection (`chrome-extension/src/background/tool-enablement.ts`, `chrome-extension/src/background/index.ts`).

Made bridge grant resolution explicit with `describeBridgePolicyState` (`'explicit_policy' | 'legacy_policy' | 'local_default_deny' | 'no_policy'`) and cross-mode allowlist prefix filtering in `normalizeBridgePolicy` / `evaluateCallGate` (`chrome-extension/src/background/callGate.ts`), and surfaced the explicit policy state in `pages/options/src/LocalBridge.tsx`.

After rebuilding with `pnpm build:chrome`, all non-Brave checks passed:

- `pnpm check:bundle`: `dist/content/index.iife.js` 924,096 B (68.5% of 1.35 MB budget); `dist/background.js` 273,185 B (35.0% of 0.78 MB budget).
- `pnpm typecheck`: passed across all 18 workspace tasks.
- `pnpm exec vitest run`: 63/63 test files, 692/692 tests passed (including 9/9 in `tests/unit/tool-schema-and-preferences.test.ts`).
- `pnpm test:rust`: 7/7 passed (0 failed, 0 ignored).
- `CHROMIUM_PATH=/usr/bin/brave-browser node --test pages/content/tests/automation.mjs`: 23/23 passed.
- `CHROMIUM_PATH=/usr/bin/brave-browser node --test pages/content/tests/gemini-automation.mjs`: 10/10 passed.
- `CHROMIUM_PATH=/usr/bin/brave-browser pnpm exec playwright test`: 2/2 passed.

The full Brave matrix and stress run (`DW_MATRIX=1 DW_STRESS=1 pnpm exec playwright test --config tests/brave/playwright.config.ts`, 185 tests) passed 183 cases, skipped 1 opt-in live AI Studio test, and surfaced 1 failure in `tests/brave/tool-schema-and-preferences.spec.ts` (`options local bridge surfaces legacy restrictions and explicit policy state`):

- Selecting `loopback` via the `<select>` triggered `chrome.permissions.request(...)` without an interactive browser prompt approval, leaving mode at `off`. Updated the spec to set `mcpBridgeMode: 'loopback'` in `chrome.storage.local` and reload (matching `tests/brave/tools.spec.ts`), and adjusted the `local_default_deny` label in `pages/options/src/LocalBridge.tsx` to `Default-deny (fail-closed; no tools auto-approved)`.

After rebuilding with `pnpm build:chrome` and checking bundle budgets, `tests/brave/tool-schema-and-preferences.spec.ts` passed 2/2 in 9.2s (184/184 non-skipped Brave cases passing; 1 skipped opt-in live AI Studio test). Inspected `proxy2-enabled.png`, `proxy1-restored-disabled.png`, and `local-bridge-policy.png`: layout is clean with no overlap or clipping, proxy 2 displays `Tools 19/19` / `echo` checked, restored proxy 1 displays `Tools 18/19` / `echo` unchecked, and Options displays `Policy state: Default-deny (fail-closed; no tools auto-approved)` with the legacy banner cleared.

Chat sites were simulated in temporary Brave profiles against isolated local loopback proxies with harmless test tools. Opt-in `DW_LIVE_STUDIO=1` and `DW_SOAK=1` (30-minute soak) were left disabled.
