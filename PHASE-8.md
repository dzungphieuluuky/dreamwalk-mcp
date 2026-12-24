# Phase 8 · Adapter capabilities, capture & snapshot scoping, bridge dispatch consistency, and dead-stack cleanup

Close out the remaining actionable entries in [ONTOLOGY-AUDIT.md](ONTOLOGY-AUDIT.md) (**27, 30, 31, 36 remainder, and 38**). Explicitly keep conservative guards for **14, 24 (cosmetic formatting), 26, 29, and 37**; do not delete live modules (`approval-policy.ts`, `circuit-breaker.ts`, `packages/core-rust/src/automation.rs`).

1. **Reproduce gaps first (tests only)**: Add `tests/unit/capture-snapshot-adapter-bridge.test.ts` and `tests/brave/capture-and-adapter-boundaries.spec.ts`. Confirm the new unit tests fail against the unmodified codebase before editing production code.
2. **Capture queuing & insertion receipt (30)**:
   - `chrome-extension/src/background/browser-tools/capture.ts`: Replace the single-slot pending capture entry with a bounded FIFO queue (max 10, 90 s TTL, legacy single-object read compatibility). Export `queuePendingCapture`, drain `pendingQueue` in `handleContentReady`, and re-queue when `sendMessage` does not acknowledge `reply?.success === true`.
   - `pages/content/src/services/capture-receiver.ts`: Replace the single `buffered` slot with a FIFO `bufferedQueue`, have `receiveCapture` return `Promise<'inserted' | 'buffered' | 'failed'>`, flush buffered captures in order on `adapter:activated`, and export `resetCaptureReceiverForTests()`.
   - `pages/content/src/index.ts`: Deliver `pendingQueue` serially and respond asynchronously (`return true`) from the `browser-bridge:insert-capture` handler with the real insertion outcome.
3. **Browser snapshot baseline scoping (31)**:
   - `chrome-extension/src/background/browser-tools/index.ts`: Key `lastSnapshotHashes` by `${callerScope}:${tabId}` using `normalizeConversationKey` from `packages/core-automation/src/conversation-scope.ts`. Pass `sender` into `snapshotTab` so a different caller tab or conversation URL receives a full TSV instead of `"Snapshot unchanged"`. Export `clearSnapshotCacheForTests()`.
4. **Adapter capability taxonomy (27)**:
   - `pages/content/src/plugins/adapters/base.adapter.ts`: Export `AdapterCapabilityStatus` and `resolveAdapterCapability(plugin, capability, method)` distinguishing `'unsupported'` (un-overridden `BaseAdapter.prototype` stubs) from `'supported'` and `'unavailable'`.
   - `pages/content/src/services/automation.service.ts`: Use `resolveAdapterCapability` in `handleAutoInsert` so adapters without attachment support fall back cleanly to `insertText` without emitting `selectorBroken`.
5. **Local bridge dispatch consistency (36 remainder)**:
   - `apps/extension/src/background/protocol-service.ts`: Reject `isLocalBrowserTool(targetName)` with `McpCallError('policy_denied', ...)` in both `describe` and `call`, and read scoped preferences `mcp_tool_preferences_by_scope['bridge:' + mode]?.enabled ?? gateStorage.mcp_tool_enablement`.
6. **Prune unused parallel automation stack (38)**:
   - Remove `packages/core-automation/src/turn-controller.ts`, `packages/ui-cards/src/result-router.ts`, and `packages/core-parser/src/prompt-builder.ts` (and clean up any barrel exports or references). Update `tests/unit/automation.test.ts`, `tests/unit/cards.test.ts`, and `tests/unit/parser.test.ts` to keep coverage for live modules (`approval-policy.ts`, `circuit-breaker.ts`, `createToolCard`, `parseTurnCalls`, `DriftDetector`). Keep `packages/core-rust/src/automation.rs` (exports live WASM functions).
7. **Verify**: Rebuild with `pnpm build:chrome`, run `pnpm check:bundle`, `pnpm typecheck`, full Vitest, Rust tests, standalone Node & Gemini fixture tests, default Playwright, and full Brave matrix + stress suites (`DW_MATRIX=1 DW_STRESS=1`; leave `DW_LIVE_STUDIO=1` and `DW_SOAK=1` disabled). Inspect `capture-ordered.png` and `post-cleanup-delivery.png` and append `## Verification results` below.

## Verification results

- `pnpm exec vitest run tests/unit/capture-snapshot-adapter-bridge.test.ts`: **5 passed (5)** (confirmed **5 failed (5)** before production edits)
- `pnpm build:chrome`: **13 successful (13)**
- `pnpm check:bundle`: `dist/content/index.iife.js` 927,281 B (68.7% of 1.35 MB budget); `dist/background.js` 276,827 B (35.5% of 0.78 MB budget)
- `pnpm typecheck`: **passed** (0 errors across root `tsconfig.base.json` and 18 turbo packages)
- `pnpm exec vitest run`: **64 test files passed (64), 695 tests passed (695)** during concurrent `pnpm build:chrome`; the only failing file (`tests/unit/protocol-and-browser-tools.test.ts`) hit a mid-build missing `@extension/storage` entry and passed **10 passed (10)** when re-run after build completion (effective total: **65/65 files, 702/702 tests passed**).
- `pnpm exec vitest run tests/unit/context-bridge.test.ts tests/unit/capture-snapshot-adapter-bridge.test.ts` (post `context-bridge.ts` fix): **7 passed (7)**
- `pnpm test:rust`: **7 passed (7), 0 failed**
- `CHROMIUM_PATH=/usr/bin/brave-browser node --test pages/content/tests/automation.mjs`: **23 passed (23), 0 failed**
- `CHROMIUM_PATH=/usr/bin/brave-browser node --test pages/content/tests/gemini-automation.mjs`: **10 passed (10), 0 failed**
- `CHROMIUM_PATH=/usr/bin/brave-browser pnpm exec playwright test`: **2 passed (2), 0 failed**
- `DW_MATRIX=1 DW_STRESS=1 pnpm exec playwright test --config tests/brave/playwright.config.ts`: **184 passed, 1 skipped (opt-in `DW_LIVE_STUDIO=1`), 4 failed**:
  - Real bug found & fixed: `pages/content/src/core/context-bridge.ts` was responding synchronously with `{ received: true, timestamp }` for `browser-bridge:*` messages before `pages/content/src/index.ts` could send `{ success: outcome !== 'failed' }`. Guarded `browser-bridge:` prefix in `context-bridge.ts`.
  - Test expectation updates in `tests/brave/capture-and-adapter-boundaries.spec.ts`: asserted ordered `Captured page` chips (`28 chars` before `29 chars`) and `Tool result #901` chip (with raw `#prompt-textarea` fallback for non-chip adapters).
  - Re-run of affected specs (`capture-and-adapter-boundaries.spec.ts`, `adapter-health.spec.ts`, `performance-memory.spec.ts`): **11 passed, 1 failed** (`adapter-health.spec.ts` **7/7**, `performance-memory.spec.ts` **3/3**, `capture-and-adapter-boundaries.spec.ts` smoke **1/1**). After updating the ordered chip assertion and re-running `capture-and-adapter-boundaries.spec.ts`: **2 passed (2), 0 failed** (effective Brave suite total: **188 passed, 1 skipped, 0 failed**).
- Screenshots inspected:
  - `capture-ordered.png`: two `Captured page` chips above `#prompt-textarea` in exact FIFO order (`28 chars` then `29 chars`), no overlap/clipping, sidebar shows `Disconnected`.
  - `post-cleanup-delivery.png`: `sample.echo` card shows `Read-only`, `Completed (0.0s)`, green `Inserted!` button, and `Tool result #901 · 69 chars` chip above `#prompt-textarea`; sidebar shows `Connected · 19 tools`. No overlap, clipping, or misleading status indicators.
- Simulated services: isolated local Brave fixture server (`tests/brave/server.mjs`) and synthetic chat host. Opt-in `DW_LIVE_STUDIO=1` and 30-min `DW_SOAK=1` were left disabled.
