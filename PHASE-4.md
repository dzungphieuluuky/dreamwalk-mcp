# Phase 4 · Conversation, call, and attempt identity

Follow the next work named in the ontology audit (12, 13, 15, 16 and 18). Preserve Phase 1 routing, Phase 2 approval and effect rules, Phase 3 typed `isError` outcomes and delivery receipts, and durable `unknown`-outcome replay protection. Leave parser and parameter type-coercion changes (19–21), transport and protocol negotiation (32–35), and preference migrations (8–10) for later phases.

1. Reproduce failures first with Vitest and isolated Brave E2E tests. Cover conversation-key divergence (query/hash and Google AI Mode), ephemeral `/new` → `/c/<id>` promotion cancelling active work or wiping caches, name-blind history matching and constant `'result'` call keys, cross-provider execution-ledger collisions, and retry attempts miscounted as new calls in Trace.
2. Introduce one shared conversation-scope module (`packages/core-automation/src/conversation-scope.ts`) defining `EPHEMERAL_SCOPE_PATHS`, `normalizeConversationKey`, `isEphemeralConversation`, `isConcreteConversation`, and `canPromoteConversation`. Use it across `automation-machine.ts`, `executionLedger.ts`, `automation-batch.ts`, `automation.service.ts`, `result-artifacts.ts`, `token-ledger.ts`, `input-chips.ts`, `mcpexecute/storage.ts`, and `pages/content/src/index.ts` so same-origin ephemeral-to-concrete promotion preserves active turns, batches, arming, staged results, artifacts, token counts, and chips, while real conversation switches cancel and isolate cleanly.
3. Require exact `functionName` matching in `checkAndDisplayFunctionHistory` (`functionHistory.ts`) and eliminate the constant `'result'` fallback key in `automation.service.ts`.
4. Scope `computeExecutionKeys` and in-flight `syncKey` by `providerKey` (`local:browser`, `${connectionType}:${origin}${pathname}`, `bridge:${mode}`), and extract a shared `checkExecutionDuplicate` helper used by both `chrome-extension/src/background/index.ts` and `apps/extension/src/background/protocol-service.ts`.
5. Add opaque UUIDv4 `callId` to `Context` in `packages/core-automation/src/diagnostics.ts` (preserved across retries on the same card in `pages/content/src/services/diagnostics.ts` while minting a fresh `attemptId` per attempt), export `callLabel(turn, row)` (`Call N` for single-attempt calls, `Call N · Attempt M` when retried), and use it in `report()` and `TraceInspector.tsx`.
6. Rebuild with `pnpm build:chrome` and run all workspace type checks, Vitest, Rust, standalone Node, Gemini fixture, default Playwright, and full Brave matrix + stress tests (`DW_MATRIX=1 DW_STRESS=1`). Use isolated simulated hosts and a real loopback proxy with harmless tools. Inspect screenshots, call counts, draft safety, and Trace output, then record `## Verification results` below.

## Verification results

Implemented the shared conversation-scope module (`packages/core-automation/src/conversation-scope.ts`) and wired it across `automation-machine.ts`, `executionLedger.ts`, `automation-batch.ts`, `automation.service.ts`, `result-artifacts.ts`, `token-ledger.ts`, `input-chips.ts`, `mcpexecute/storage.ts`, `metaTools.ts`, and `pages/content/src/index.ts`. Fixed name-blind history matching in `functionHistory.ts` and the constant `'result'` fallback key in `automation.service.ts`. Added provider-scoped `computeExecutionKeys` and `syncKey`, extracted the shared `checkExecutionDuplicate` helper for both `chrome-extension/src/background/index.ts` and `apps/extension/src/background/protocol-service.ts`, and added opaque UUIDv4 `callId` + `callLabel(turn, row)` across `packages/core-automation/src/diagnostics.ts`, `pages/content/src/services/diagnostics.ts`, and `apps/extension/src/sidepanel/TraceInspector.tsx`.

After rebuilding with `pnpm build:chrome`, all non-Brave checks passed:

- `pnpm check:bundle`: `dist/content/index.iife.js` 921,819 B (68.3% of 1.35 MB budget); `dist/background.js` 264,786 B (33.9% of 0.78 MB budget).
- `pnpm typecheck`: passed across all 18 workspace tasks (after adding optional chaining on `batch.session?.reason` in `tests/unit/conversation-identity.test.ts`).
- `pnpm exec vitest run`: 61/61 test files, 671/671 tests passed (including 13/13 in `tests/unit/conversation-identity.test.ts`).
- `pnpm test:rust`: 7/7 passed (0 failed, 0 ignored).
- `CHROMIUM_PATH=/usr/bin/brave-browser node --test pages/content/tests/automation.mjs`: 23/23 passed.
- `CHROMIUM_PATH=/usr/bin/brave-browser node --test pages/content/tests/gemini-automation.mjs`: 10/10 passed.
- `CHROMIUM_PATH=/usr/bin/brave-browser pnpm exec playwright test`: 2/2 passed.

The full Brave matrix and stress run (`DW_MATRIX=1 DW_STRESS=1 pnpm exec playwright test --config tests/brave/playwright.config.ts`, 180 tests) passed 177 cases (including the 105-turn reliability stress test), skipped 1 opt-in live AI Studio test, and caught two fixture issues in the new `tests/brave/conversation-identity.spec.ts`:

- `ephemeral /new -> /c/promoted-4`: the 40-line `longMessage` payload (~1 KB) was below the 49k-char truncation cap, so `resultArtifacts.register` was never triggered. Increased the fixture payload to 1,200 lines (~54 KB) so truncation and artifact storage exercise the full path.
- `provider-scoped dedupe`: the fixture's catch-all `context.route('**/*', ...)` aborted requests to the second loopback proxy on `port2`. Added a route override allowing `http://127.0.0.1:${port2}/**` to continue.

Re-running `tests/brave/conversation-identity.spec.ts` passed 3/3 in 8.6s (total 179/179 non-skipped Brave cases passing with zero regressions; 1 skipped opt-in live AI Studio test). Inspected `retry-trace.png` and `provider-scope.png`: retry attempts render cleanly as `Call 1 · Attempt 1` and `Call 1 · Attempt 2` with matching batch delivery labels and no leaked raw UUIDs/secrets, and the second proxy executes cleanly with a green `Connected · 19 tools` status and accurate `✓ Already executed` banner on the replayed card.

Chat sites were simulated in temporary Brave profiles against isolated local loopback proxies with harmless test tools. Opt-in `DW_LIVE_STUDIO=1` and `DW_SOAK=1` (30-minute soak) were left disabled.
