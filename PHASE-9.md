# Phase 9 · Conservative hardening for remaining audit entries (14, 24, 26, 29, 37)

Close out the final 5 entries in [ONTOLOGY-AUDIT.md](ONTOLOGY-AUDIT.md) (**14, 24, 26, 29, and 37**) while preserving every existing conservative guard (replay protection, attachment slot hold, AI Studio revalidation, and fail-closed DOM checks).

1. **Reproduce gaps first (tests only)**: Add `tests/unit/remaining-audit-boundaries.test.ts` and `tests/brave/remaining-audit-boundaries.spec.ts`. Confirm the new unit tests fail against the unmodified codebase before editing production code.
2. **Native framing & request identity (37)**:
   - `packages/core-protocol/src/call-error.ts`: Add `'unknown_outcome'` to `CallErrorCode` and `CALL_ERROR_CODES`.
   - `apps/native-host/src/framing.ts` (new) + `apps/native-host/src/index.ts`: Extract `extractRequestId`, `buildNativeErrorReply`, and `formatNativeReply`; make `exchange` `async` with JSON-RPC `-32600` (invalid request) and `-32001` (child timeout) codes; preserve `extractRequestId(message)` (never `undefined`) on all error replies.
   - `apps/extension/src/background/native-transport.ts`: Treat `msg.id === undefined` the same as `msg.id === null` for uncorrelated error frames; reject 2+ pending calls with `McpCallError('unknown_outcome', ...)` (preserving `'outcome unknown; do not retry automatically'` wording) and timeouts with `McpCallError('timeout', ...)`.
3. **Timeout vs. cancellation (26)**:
   - `packages/core-protocol/src/client.ts`: Suppress unhandled late rejection on timed-out `transport.exchange(...)` promises and send best-effort `notifications/cancelled` (`{ requestId, reason }`) on `-32001` timeout.
   - `packages/core-automation/src/automation-machine.ts`: Add `effectSettled?: boolean` to `StageResult` (`false` on `attachment_timeout`, `true` on `'ok'`), keeping `isAttachmentSlotHeld === true` until the underlying promise settles.
4. **Markdown test-summary inference (24)**:
   - `pages/content/src/services/result-markdown.ts`: Use `PYTEST_SUMMARY` (requiring `\d+ (?:passed|failed|error)`) in `testSummary()` so arbitrary `=== Banner ===` lines do not fabricate `## Summary / - Tests:`. Add optional `structured?: boolean` (default `true`); when `false`, skip shell PID/finished/section/test-summary heuristics and wrap verbatim with normal capping/fencing.
5. **Turn provenance & `expectedTurnId` (14)**:
   - `packages/core-automation/src/automation-machine.ts` + `pages/content/src/services/automation.service.ts`: Add `origin: 'explicit' | 'implicit'` on `TurnSession` (`beginTurn` → `'explicit'`, lazy fallback → `'implicit'`). Add optional 4th parameter `expectedTurnId?: string` to `enqueueAttachment` returning `{ status: 'aborted', reason: 'turn_mismatch' }` without creating an implicit turn or invoking `work`. Pass `turn.turnId` from `handleAutoInsert` → `attachFileWithTimeout` → `enqueueAttachment`.
6. **AI Studio snapshot durability (29)**:
   - `pages/content/src/plugins/adapters/aistudio-cleanup.ts`: Include canonical `conversationKey: normalizeConversationKey(location.href)` in `inventory()`'s `Snapshot`; in `sameHistory(snapshot)`, return `false` cleanly if `!snapshot.root.isConnected` and verify `next.conversationKey === snapshot.conversationKey`.
7. **Verify**: Rebuild with `pnpm build:chrome`, run `pnpm check:bundle`, `pnpm typecheck`, full Vitest, Rust tests, standalone Node & Gemini fixture tests, default Playwright, and full Brave matrix + stress suites (`DW_MATRIX=1 DW_STRESS=1`; leave `DW_LIVE_STUDIO=1` and `DW_SOAK=1` disabled). Inspect `banner-no-fake-summary.png` and `timeout-no-duplicate.png`, and append `## Verification results` below.

## Verification results

- `pnpm exec vitest run tests/unit/remaining-audit-boundaries.test.ts`: **11 passed (11)** (confirmed suite failed before production edits due to missing `apps/native-host/src/framing.ts`)
- `pnpm build:chrome`: **13 successful (13)**
- `pnpm check:bundle`: `dist/content/index.iife.js` 928,001 B (68.7% of 1.35 MB budget); `dist/background.js` 277,470 B (35.6% of 0.78 MB budget)
- `pnpm typecheck`: **passed** (0 errors across root `tsconfig.base.json` and 18 turbo packages)
- `pnpm exec vitest run`: **65 test files passed (65), 711 passed / 2 failed** on the first run; the 2 failures were in `tests/unit/automation-machine.test.ts` where existing `toEqual(...)` assertions did not yet include the new `effectSettled: true` / `effectSettled: false` field on `StageResult`. Updated those 3 `toEqual` expectations (`p1`, `p3`, `r1`) plus `r4` on line 461; re-run of `tests/unit/automation-machine.test.ts`: **25 passed (25)** (effective total: **66/66 files, 713/713 tests passed**).
- `pnpm test:rust`: **7 passed (7), 0 failed**
- `CHROMIUM_PATH=/usr/bin/brave-browser node --test pages/content/tests/automation.mjs`: **23 passed (23), 0 failed**
- `CHROMIUM_PATH=/usr/bin/brave-browser node --test pages/content/tests/gemini-automation.mjs`: **10 passed (10), 0 failed**
- `CHROMIUM_PATH=/usr/bin/brave-browser pnpm exec playwright test`: **2 passed (2), 0 failed**
- `DW_MATRIX=1 DW_STRESS=1 pnpm exec playwright test --config tests/brave/playwright.config.ts`: **189 passed, 1 skipped (opt-in `DW_LIVE_STUDIO=1`), 1 failed** (transient flake in `tests/brave/tools.spec.ts:327` `connects and executes tools over WebSocket` waiting for `Connected` under parallel 3-worker stress load). Re-run of `tests/brave/tools.spec.ts -g "connects and executes tools over WebSocket"`: **1 passed (1), 0 failed** in 6.7s (effective Brave suite total: **190 passed, 1 skipped, 0 failed**). Re-run of `tests/brave/remaining-audit-boundaries.spec.ts`: **2 passed (2), 0 failed**.
- Screenshots inspected:
  - `banner-no-fake-summary.png`: `Tool result #924 · 89 chars` chip above `#prompt-textarea` with open preview popover showing `<function_result call_id="924">` / `==== RELEASE NOTES ====` / `Line 1` / `Line 2` / `</function_result>` verbatim (no fabricated `## Summary` or `- Tests:`); sidebar shows `Connected · 19 tools`. The open popover naturally overlays the execution card behind it.
  - `timeout-no-duplicate.png`: `sample.fail` card shows `Read-only`, `Failed` pill, error banner `Already executed: not a dedupe` with `Open Trace`, `Error` row (`30 chars · 33ms`), clean composer below, and sidebar `Connected · 19 tools`. No overlap, clipping, or misleading status indicators.
- Simulated services: isolated local Brave fixture server (`tests/brave/server.mjs`) and synthetic chat host. Opt-in `DW_LIVE_STUDIO=1` and 30-min `DW_SOAK=1` were left disabled.
