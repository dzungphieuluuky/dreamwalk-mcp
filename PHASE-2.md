# Phase 2 · Shared tool capabilities, effects and approvals

## Scope and compatibility

The background owns authorization. Content scripts can display the same evidence but cannot grant privileges. Preserve Phase 1 routing, default transport behavior, enabled-tool checks, manual start, command validation, browser settings, migration and allowlist precedence. Keep intentional manual reruns. Leave result handling, conversation keys, delivery and persisted preference migrations for later phases.

## Sequence

1. Test the current behavior first. Cover automatic project scripts versus repeat safety, misleading names, competing hints, scoped and legacy trust, literal and prompt roles, and manual approval identity. Use the existing Brave fixture with harmless tools.
2. Centralize compatibility recognition for read, edit, sh and start_process. Respect provider boundaries and supported legacy names. Use it for prompts, literal envelopes, filenames and command handling. Do not synthesize a read/edit/sh contract across different providers. Preserve generic JSONL callers and the legacy shell guard. A name or caller-provided hint cannot establish trust.
3. Separate guardrail eligibility from effects using the existing command parser. An accepted build/test/check stage makes the entire pipeline potentially mutating. Unknown commands remain conservative even with guardrail off. Keep the existing automatic command subset. Use one effect decision for both execution paths, status queries, duplicate protection and the risk badge. Missing or conflicting evidence must never grant read-only trust.
4. Reuse the existing approval policy for scoped and legacy grants. Explicit allowlisting still cannot override disabled tools or failed command validation. Use the discovered catalog in both paths. Keep local browser controls. Carry annotations through discovery, resolve aliases against the full catalog for badges, and stop sending unused content-side authority hints. Unknown effects should display Action, never an inferred Read-only.
5. Bind the single-use manual token to the tab, resolved tool, canonical arguments and current connection. Update both Run and Run again. Reject mismatches and replay without silently switching a rejected token to automatic execution. Retain expiry, confirmation and the options sender path. Keep arguments out of persistent storage and logs.
6. Review changes, run full workspace types, Vitest, Node, Rust, default Playwright, Gemini and fresh Brave integration, matrix and stress suites. Verify actual call counts, errors, draft preservation, saved choices and screenshots using isolated simulated sites and the real local proxy.

## Browser review follow-up

The first review of a blocked script repeat showed a success badge after the turn processed the denial, with two Open Trace actions. Preserve the blocked state until the next attempt and keep one actionable warning. Verify the transition to Completed on explicit approval. No changes to result delivery are required.

## Acceptance

A permitted project script runs once automatically, a repeat needs an intentional click, and a read-only inspection stays repeatable. A name alone cannot produce read-only status. A trusted bridge cannot mistake a script for a read. A stale approval cannot authorize a changed operation.

## Verification results

Before implementation, 10 of the first 11 unit cases failed, and Brave reproduced the script classification and approval problems. The final suite passed 651 Vitest cases, 21 standalone Node tests, seven Rust tests, two default Playwright tests, ten Gemini renderer tests and 18 workspace type checks.

After rebuilding with pnpm build:chrome, 171 distinct Brave stress and matrix cases passed across batches. The first process was interrupted, so results were checked against the full Playwright list. The disconnected instructions now fit without scrolling. The keyboard test connects to the fixture and verifies overflow before pressing Page Down. All three UI cases passed on rerun, including 40 warning visibility checks. Both the separate 15-turn run and the 105-turn run with 126 calls passed.

Temporary Brave profiles used simulated chat sites and a real local proxy with harmless tools. The live AI Studio case and optional 30-minute soak were left off. Existing saved tool fingerprints may change when annotations become visible. Review and re-enable affected tools as described in README.md.
