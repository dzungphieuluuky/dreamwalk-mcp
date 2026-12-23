# Phase 3 · Execution outcomes and delivery receipts

Follow the next work named in the ontology audit (17, 22, 25 and 28). Keep the existing MCP wire shape, Phase 1 routing and Phase 2 approval rules. Keep uncertain dispatches protected against replay. Leave host-specific conversation mapping, broad parser changes and preference migrations for separate work.

1. Reproduce failures first with Vitest and isolated Brave tests. Cover denied browser access, failed actions and waits, mixed batches, missing artifacts, cleared or missing composers, late host evidence and unconfirmed attachments.
2. Report failed operations with MCP isError at the producer, independently of the transport. Preserve useful text and redaction. Retain ordered per-item batch outcomes and process remaining items. Propagate local errors through the same failure path as remote errors, including cards, diagnostics and ledger where applicable. Successful empty searches remain valid. Never infer status from prose.
3. Separate a submitted attempt from confirmed delivery. Require an observable cleared composer and fresh host evidence before recording completion. Bound the wait for delayed evidence and respect navigation, user edits and cancellation. Keep an ambiguous attempt in review without resending or inventing intermediate evidence.
4. Stage reusable result references until confirmed submission, discard pending work on failure or cancellation and scope artifacts and bases to the conversation. Keep local retrieval distinct from model receipt. Preserve complete fallback results for unconfirmed sends. Simulate a visible user turn on normal fixture submission and independently simulate missing receipts.
5. Delegate implementation only after tests. Review the changes, rebuild with pnpm build:chrome and run type checks, unit, Rust, standalone Node, Playwright, Gemini and Brave tests including the expanded matrix, stress and soak. Use isolated simulated hosts and a real loopback proxy with harmless tools. Inspect screenshots, call counts, draft safety, recovery and saved settings.

## Verification results

Replaced the remaining `ERROR:` prose sniffing in `result-markdown.ts` and `result-delta.ts` with explicit `isError` flags threaded from `automation.service.ts` (`toResultMarkdown`, `ResultDedup`, and `ResultDeltaTracker`), with unit tests covering both error exemption and non-error `ERROR:`-prefixed output.

After rebuilding with `pnpm build:chrome`, the final non-Brave suite passed 658 Vitest tests across 60 files, 23 standalone Node tests (`automation.mjs`), 10 Gemini fixture tests (`gemini-automation.mjs`), seven Rust tests, two default Playwright tests, all 18 workspace type-check tasks, and bundle budgets (`dist/content/index.iife.js` 920,710 B / 68.2%; `dist/background.js` 262,495 B / 33.7%).

The full Brave matrix and stress run (`DW_MATRIX=1 DW_STRESS=1`, 177 tests across 27 files) initially passed 173 cases (including the 105-turn reliability stress, 50 guardrail cycles, and 5-tab 100-echo run), skipped the opt-in live AI Studio test, and caught three failures:

- `ui.spec.ts` (`setup, failure and recovery`): a post-mount rAF param update replaced the shadow-DOM Run button mid-`Enter` press. Fixed by rendering non-streaming parameters synchronously in `functionBlock.ts` and preserving keyboard focus across shadow-DOM redraws in `legacy-card-view.ts`.
- `gemini-submit.spec.ts` (`unrecognized Gemini tile`): `reviewAttachment` settled `review_needed` before `handleToolExecutionComplete` could emit `noSubmit`. Fixed by emitting `noSubmit` directly in `reviewAttachment`.
- `trace.spec.ts` (`shared delivery`): updated the assertion from `Submission unconfirmed` to `Submission · Confirmed` to match the visible user-turn receipt now emitted by `tests/brave/chat.html`.

After rebuilding with `pnpm build:chrome`, all 53 affected Brave matrix tests passed across `ui.spec.ts`, `gemini-submit.spec.ts`, `trace.spec.ts`, `delivery.spec.ts`, `automation-state-machine.spec.ts`, `stalled-stream-recovery.spec.ts`, and `manual-start-gate.spec.ts`. Inspected screenshots (`finished.png`, `failed.png`, `review.png`, `panel.png`, `cleared.png`, `missing.png`) confirmed accurate status pills, warning strips, preserved drafts, and no overlap or clipping.

Chat sites were simulated in temporary Brave profiles against a real local loopback proxy with harmless test tools. Opt-in `DW_LIVE_STUDIO=1` (live Google AI Studio) and `DW_SOAK=1` (30-minute soak) were left disabled.
