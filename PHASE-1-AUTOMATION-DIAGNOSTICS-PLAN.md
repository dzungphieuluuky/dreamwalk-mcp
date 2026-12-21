# Phase 1 — Automation diagnostics and execution history

**Status** Implemented · 2026-12-21. See verification notes below for outstanding checks.

## Goal

When a tool card stalls, the user should be able to open Trace, select the turn and answer three questions without reading console logs.

1. Did the command reach the proxy, and do we know its outcome?
2. Which step blocked execution or delivery?
3. What can I safely do next without running the command twice?

The first release covers the shared extension workflow, with regression cases for Google AI Studio, Gemini, Google AI Mode and ChatGPT. Preserve existing execution, approval, attachment and submission behavior. Diagnostics must never authorize, retry, cancel or submit a call.

## Starting point

- Options already has **Open Trace**. `pages/options/src/trace.tsx` renders `apps/extension/src/sidepanel/TraceInspector.tsx` in the extension side panel or a standalone extension tab. Extend this surface.
- `apps/extension/src/background/trace-store.ts` holds the latest 200 events in worker memory and streams snapshots and updates to the inspector. The inspector also caps its local list at 200. A worker restart loses this history.
- `chrome-extension/src/background/index.ts` accepts `mcp:trace`. The content scripts currently lack a corresponding producer. `apps/extension/src/background/protocol-service.ts` writes RPC events separately. Audit both paths before showing or copying any details.
- The existing inspector copies raw event JSON and offers Submit Now and Abort Turn. No matching content handler for `mcp:turn-control` was found. Keep these actions unavailable for diagnostic records. Do not add a control channel in this phase.
- `packages/core-automation/src/trace-bus.ts` has a generic event envelope. Reuse it where useful, but validate the unknown detail field before storage. Instrument the code that actually runs in the extension.

## First user-visible result

In **Options → Open Trace**, show recent turns grouped by tab and adapter, newest activity first. Select the latest turn initially. Preserve a manual selection as events arrive. Expand one call to inspect its timeline and show shared delivery once per batch.

```text
Gemini    Tab 3    Turn 12
Auto Execute on    Auto Submit on    Connected

Call 5    Execution succeeded
  Tool resolved          Unique short name
  Permission             Allowed
  Execution              Succeeded        39.3 s
  Result processing      Completed

Batch delivery    Review needed
  File attachment        Attempted
  Preview verification   Unconfirmed
  Submission             Skipped

Check the attachment in the composer before sending.
The tool already ran.

[Copy diagnostics]   [Clear history]
```

Show only observed facts. A paste event cannot prove upload success. A click cannot prove submission. A missing response after dispatch leaves execution uncertain. Never tell the user to rerun an uncertain command. Mark gaps explicitly when history is incomplete.

## Implementation sequence

### 1. Define the event contract and write failing tests

- [x] Define a discriminated union alongside the existing trace types. Use a schema version, opaque turn ID, optional call attempt and batch IDs, adapter ID, stage, outcome, reason code and optional elapsed milliseconds. Capture the relevant settings and connection state at the time of the event. Never infer past settings from current toggles.
- [x] Generate internal IDs independently of model-supplied call IDs, URLs, tool arguments and chat text. Keep one turn ID across streaming rerenders, separate parallel calls and manual reruns, and link calls to their shared delivery batch. A repeated model call ID in another turn or tab must remain distinct.
- [x] Assign tab identity from the runtime sender and sequence in the background. Use wall time for display and monotonic elapsed time measured within one execution context. Preserve ordering without comparing clocks from different contexts.
- [x] Add tests for duplicate notifications, out-of-order completion, repeated IDs, missing starts, multiple calls per batch, tab isolation and navigation. A partial trace must never imply success.

### 2. Protect the trace boundary and retain recent history

- [x] Construct new records from allowed fields at ingestion. Validate enums, lengths, numeric ranges and generated ID shapes. Reject unrecognized payloads. Map exceptions to fixed reason codes and local explanatory text. Apply the same rules to RPC events and restored snapshots.
- [x] Exclude prompts, commands, arguments, results, raw exception text, filenames, tool descriptions, URLs, credentials, tokens and page HTML. Record name resolution as exact, unique short match, ambiguous or missing. Keep arbitrary tool names out of exports. Use local call numbers for correlation.
- [x] Preserve the inspector port origin check. Keep history in extension-owned memory with a bounded `chrome.storage.session` snapshot where supported. Retain the current 200-event global limit and enforce a serialized size limit. Evict oldest complete turns first, mark truncated turns, and ensure the live view matches the stored snapshot.
- [x] Serialize restoration, writes and clear operations. Coalesce writes outside the execution path. On worker restart restore before merging new events, reconnect the inspector and avoid duplicate rows. Show a gap if the latest events were lost. If storage fails, continue in memory with a visible notice.
- [x] Clear history on explicit user request across all connected inspectors and prevent delayed writes from restoring cleared records. Explain session lifetime and the scope of clearing. Never use trace history for execution deduplication, authorization or telemetry.

### 3. Instrument the real workflow

Record meaningful transitions once. Avoid events per DOM mutation, streaming token or polling attempt. Trace delivery is best effort. No tool operation should wait for a diagnostic message or storage write.

| Location | Evidence to capture |
| --- | --- |
| Content parser and execution card in `pages/content/src/render_prescript/src/` | Candidate detected, parsing completed or rejected, automation skipped, trusted manual run, rerun |
| `pages/content/src/core/mcp-client.ts` | Name resolution, enablement, connection readiness, bridge request and result |
| `chrome-extension/src/background/index.ts` | Approval decision, in-flight duplicate, dispatch attempt, observed response, timeout or disconnect |
| `pages/content/src/services/automation-batch.ts` | Expected and completed calls, shared batch identity, cancellation and navigation |
| `pages/content/src/services/automation.service.ts` and adapter delivery methods | Processing, insertion or attachment, verification, draft protection, submission attempt and available confirmation |

- [x] Pass opaque correlation metadata through internal extension messages only. Never add it to MCP tool arguments, user messages or idempotency keys. Distinguish a background dispatch from an acknowledged proxy result.
- [x] Record separate outcomes for execution and delivery. Include explicit reasons for an ambiguous name, disabled tool, approval required, invalid JSONL, connection loss, attachment unconfirmed, user edit, host busy, navigation and submission unconfirmed. Use an unknown reason when the adapter cannot distinguish causes.
- [x] Verify that a failed or disconnected inspector, invalid event or exhausted quota cannot change call counts, settings, timing decisions, approvals or draft content.

### 4. Extend the existing inspector

- [x] Display adapter, tab, turn, call, settings snapshot, stage durations, outcome and next safe action. Separate pending, blocked, failed, skipped and unknown outcomes. Show the first actionable blocker without hiding later recovery.
- [x] Replace raw JSON copying with **Copy diagnostics** for the selected turn only. Rebuild the export from allowed fields, include extension and schema versions, remap IDs to local labels and report clipboard failure. Keep copying user initiated and local.
- [x] Handle empty history, disconnected inspector, truncated history, cleared selection and clipboard denial. Keep diagnostic rows read-only. Avoid automatic focus changes when new activity arrives.
- [x] Follow `DESIGN-TOKENS.md` in the extension-owned page. Check text and icon status, focus visibility, keyboard navigation, screen-reader announcements, light and dark themes, narrow panels and 200% zoom.

### 5. Verify before release

Write regression tests before each implementation slice. Use a real loopback proxy with recording tools, isolated host fixtures and temporary headless Brave profiles. Save baseline and final screenshots, call counts and failure traces in separate directories under `artifacts/ui-ux/`. Use synthetic data only.

| Scenario | Required evidence |
| --- | --- |
| AI Studio emits `start_process` | Unique match reaches the enabled tool once. Ambiguous and disabled cases show distinct blockers and zero dispatches. A guarded command waits for a trusted click. |
| Gemini shows an extensionless TXT tile | Verified attachment advances to delivery. An unrecognized tile shows review needed, zero automatic submissions and one completed execution. |
| Google AI Mode emits malformed or repeated JSONL | Rejected input is distinguishable from an approval wait. No diagnostic action triggers a command. |
| ChatGPT receives multiple results | Each call is visible. A shared batch shows one submission, and an edited draft cancels submission without losing text. |
| Proxy disconnects after dispatch | Show unknown execution outcome unless a response was observed. Inspect the proxy log for actual effects. Reconnection alone cannot turn unknown into success. |
| Worker restarts, inspector reopens, two tabs reuse call IDs | Restore available history, identify gaps, keep turns separate and avoid duplicate rows. Verify clear survives reload. |
| Secret values injected into every input and error path | No sentinel appears in stored events, inspector messages, rendered text or clipboard export. An unavailable trace sink leaves automation unchanged. |

Run the relevant unit suites, `pnpm typecheck`, `pnpm build:chrome` and `node_modules/.bin/playwright test --config tests/brave/playwright.config.ts`. Verify setup, discovery, permission changes, result delivery, recovery and saved settings from the visible UI. Compare timeline claims against independent proxy, upload and submission counters. Record simulated sites and any unverified live behavior separately.

## Release checklist

- [x] A user can distinguish a blocked command, a failed command, an unknown outcome and a successful command with failed delivery from the panel alone.
- [x] A copied report explains the selected turn without exposing private content or unrelated tabs.
- [x] History stays bounded, survives a normal worker restart where session storage is available and clears reliably.
- [x] Brave automation and guardrail tests pass with the inspector open, closed and disconnected. No extra tool calls, uploads or submissions were observed.
- [ ] Resolve the pre-existing failures in the standalone automation fixture separately. See verification notes.
- [x] README documents how to open Trace, interpret outcomes, copy a report and clear history. CHANGELOG describes coverage and limits.

## Verification notes

The final Brave run passed 113 tests, including both execution guidance regressions, SSE disconnect handling and the light and dark accessibility audit. Three more stress cases passed, including 100 unique calls in five concurrent tabs. The live AI Studio case skipped on the sign-in redirect even when enabled. The separate legacy fixture remains open below. See `artifacts/ui-ux/phase1-outcomes/` for corrected screenshots. Build, typecheck, 348 unit tests, two end-to-end tests, 21 additional Node tests, ten Gemini fixture tests and seven Rust tests passed. The optional 30-minute soak was not run.

- Trace uses a global limit of 200 events and 96,000 serialized bytes. The background rebuilds every record from allowed fields. An unmatched response is displayed as unknown, and worker restoration warns about possible gaps.
- Brave uses simulated chat sites and a real loopback proxy with recording tools. Evidence is in `artifacts/ui-ux/phase1-before/`, `phase1-final/` and `phase1-verification/`. The Trace tests cover the standalone fallback, actual clipboard paste, denial, worker restart, two tabs reusing IDs, a disconnected proxy and failed session writes.
- The narrow panel, keyboard controls, live region markup, 200% zoom and light and dark themes were checked. In Brave, Orca announced the running, succeeded and manual approval states as focus moved between calls. The speech logs in `artifacts/ui-ux/trace-bugs-after2/` confirm keyboard navigation and expansion. They did not confirm unsolicited live announcements.
- In a fresh anonymous Brave session, Gemini generated a two-call response. Trace showed execution in progress during the 4.71-second call, then “Call 1 succeeded. Call 2 requires manual approval.” The local proxy received exactly one no-op slow call and no write. Automatic insertion and submission were off. See `artifacts/ui-ux/guest-connected-2.png` and `guest-connected-3.png`.
- Google AI Mode returned a response and Trace showed the disabled-tool block. A subsequent request triggered a CAPTCHA. ChatGPT returned Bad Request twice on submission. AI Studio redirected to sign-in. No personal profile or account was used.
- The separate `pages/content/tests/automation.mjs` fixture reports 18 failures, including the parent suite, both on the implementation and on the content sources from `8c6820e`. Track the 13 adapter readiness timeouts, the chip after upload rejection, and the three result formatting or receipt mismatches separately. Compare `control.log` and `release-legacy.log` in the verification directory. A separate ChatGPT fixture probe produced one file with concurrent test completions and two with serialized completions. Both completions use the same fallback filename. The test helper bypasses the production completion queue and can hit the in-flight attachment guard. The rejection case stages a fallback result. The other assertions expect older result text. Phase 1 leaves these execution and delivery decisions unchanged.

## Deferred work

Phase 2 owns persistent duplicate execution protection. Phase 3 owns automation lifecycle changes. Adapter health probes, automatic recovery, retry buttons, remote reporting and long-term history remain outside this phase. If diagnostics reveal an execution bug, preserve the reproduction as a separate regression test and track the fix independently.
