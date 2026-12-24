# Phase 7 · Parsing parity, XML parameter typing, and typed error/control codes

Follow the next work named in the ontology audit (19, 20, 21 and 23). Preserve Phases 1–6 guarantees and backward compatibility for untyped XML numeric parameters (such as `42`). Leave adapter capability taxonomy, capture/snapshots, and dead/parallel stack removal (14, 26–27, 29–31, 36–38) for Phase 8.

1. Reproduce failures first with Vitest and isolated Brave E2E tests. Cover explicit XML `type="string"` and schema-typed string coercion (21), missing `call_id` acting as a wildcard in `callGroups` and WASM/restricted scanner parity (20), false-positive drift warnings on inline-code prose or valid `@@DW_CALL` envelopes (19), and prose-coupled error routing breaking when wording changes (23).
2. Fix `extractFunctionParameters` in `pages/content/src/render_prescript/src/renderer/components.ts` to distinguish explicit `type="string"` from omitted `type`, preserve verbatim strings (no trimming or number/boolean/JSON coercion) for explicit `type="string"` or schema-declared `type: 'string'` properties, and avoid coercing leading-zero identifiers (`"007"`, `"0123"`) when untyped (keeping canonical untyped numbers like `42` compatible). Pass the resolved tool's `input_schema` when extracting XML parameters in `addExecuteButton`.
3. Eliminate missing-`call_id` wildcard closing in `packages/core-rust/src/index.ts` `callGroups` (`(openCallId === null && endId === null) || (openCallId !== null && endId === openCallId)`), and verify exact parity between Rust WASM (`scan.rs`) and JS fallback (`restricted.ts`).
4. Tighten `diagnoseDrift` in `packages/core-parser/src/drift-detector.ts` to ignore inline code spans and valid `@@DW_CALL` / `~~~text` envelopes while preserving detection of genuinely malformed `<mcp_call>`, missing `<invoke name=...>`, and truncated JSONL/ANTML blocks.
5. Introduce `packages/core-protocol/src/call-error.ts` (`CallErrorCode`, `McpCallError`, `isCallErrorCode`, `getCallErrorCode`), emit structured `errorCode` alongside `error` from `chrome-extension/src/background/index.ts` (including `CallGateDecision.code`, `checkExecutionDuplicate`, `ProtocolError`, connection/timeout failures) and `apps/extension/src/background/protocol-service.ts`, reconstruct `McpCallError` in `pages/content/src/core/context-bridge.ts`, and route dedupe/approval/connection/timeout/validation handling by `CallErrorCode` in `pages/content/src/core/mcp-client.ts`, `functionHistory.ts` (`describeCallError`), and `components.ts` (keeping `ToolResultError` strictly `'tool_result_error'`).
6. Rebuild with `pnpm build:chrome` and run all workspace type checks, Vitest, Rust, standalone Node, Gemini fixture, default Playwright, and full Brave matrix + stress tests (`DW_MATRIX=1 DW_STRESS=1`). Inspect screenshots, call arguments, and card badges, then record `## Verification results` below.

## Verification results

- `pnpm exec vitest run tests/unit/parsing-and-typed-errors.test.ts`: **13 passed (13)**
- `pnpm build:chrome`: **13 successful (13)**
- `pnpm check:bundle`: `dist/content/index.iife.js` 926,433 B (68.6% of 1.35 MB budget); `dist/background.js` 274,990 B (35.3% of 0.78 MB budget)
- `pnpm typecheck`: **passed** (0 errors across root `tsconfig.base.json` and 18 turbo packages)
- `pnpm exec vitest run`: **64 test files passed (64), 705 tests passed (705)**
- `pnpm test:rust`: **7 passed (7), 0 failed**
- `CHROMIUM_PATH=/usr/bin/brave-browser node --test pages/content/tests/automation.mjs`: **23 passed (23), 0 failed**
- `CHROMIUM_PATH=/usr/bin/brave-browser node --test pages/content/tests/gemini-automation.mjs`: **10 passed (10), 0 failed**
- `CHROMIUM_PATH=/usr/bin/brave-browser pnpm exec playwright test`: **2 passed (2), 0 failed**
- `DW_MATRIX=1 DW_STRESS=1 pnpm exec playwright test --config tests/brave/playwright.config.ts`: **185 passed, 1 skipped (opt-in `DW_LIVE_STUDIO=1`), 1 test-setup failure** in the newly added `tests/brave/parsing-and-typed-errors.spec.ts` (test omitted clicking `Run` on the disabled card and enabling the `Command Guardrail` toggle before testing `start_process`). After fixing those two lines in the spec and re-running `pnpm exec playwright test --config tests/brave/playwright.config.ts tests/brave/parsing-and-typed-errors.spec.ts`: **2 passed (2), 0 failed** (effective Brave suite total: **186 passed, 1 skipped, 0 failed**).
- Screenshots inspected: `xml-string-preserved.png` (both `sample.echo` calls show `Completed (0.0s)` with 3-char and 4-char results) and `typed-errors.png` (`tool_disabled` → `Failed`, `approval_required` → amber `Blocked`, `ToolResultError` containing `"Already executed: not a dedupe"` → red `Failed`, no overlap or clipping).
- Simulated services: isolated local Brave fixture server (`tests/brave/server.mjs`) and synthetic chat host. Opt-in `DW_LIVE_STUDIO=1` and 30-min `DW_SOAK=1` were left disabled.
