# Dreamwalk MCP changelog

## v0.11.0 (2027-01-02)

- **Code Mode daemon (`// @dw:run`) & SQLite WAL state (breaking wire-format upgrade).** Replaced legacy `@@DW_CALL` envelopes and client-side orchestration (`executionLedger`, `metaTools`, `call-coalescer`, `result-artifacts`, `result-delta`) with a zero-dependency Node ESM daemon (`scripts/proxy/daemon/`) backed by SQLite WAL (`~/.dreamwalk/state.db`), durable execution ledger, `/v1/*` HTTP + `dreamwalk/daemon` JSON-RPC APIs, copy-on-write multi-file checkpoints (`checkpoint.list`/`diff`/`rollback`), and `dreamwalk.run` programmatic tool execution (`mcp.fs.*`, `mcp.sh`, `mcp.browser.*`, `mcp.find`, `mcp.schema`, `mcp.artifact`).
- **OS sandbox, mounted roots & Sidebar management.** Added Linux `bwrap` / macOS Seatbelt / Windows IPC-jail sandbox support with strictness-monotonic `sandboxMode` (`readonly > strict > unsandboxed`), taint-triggered mid-script human approvals over SSE `/v1/events`, repeatable `--root <dir>` and `--sandbox-mode` CLI flags (`config.json` `mountedRoots` / `sandboxMode`), a live **Sidebar → Settings → Mounted Roots** UI, and developer-friendly CLI defaults (`unsandboxed` mode + `process.cwd()` default root) while keeping explicit `strict`/`readonly` isolation intact.
- **Modular prompt plugins & slimmer Code Mode instructions.** Added Pi-style instructions preamble and rules plus 4 toggleable **Prompt Sections** (`10-principles`, `20-anti-slop`, `30-performance`, `40-questions`) in the Sidebar Instructions tab, shrinking the prompt so all sections fit even with 160+ tools.
- **Single-panel live tool preview.** Live tool-call preview cards now hide the raw/source panel by default so only one panel is visible at a time (above parameters/code panel by default; `View raw` / `Hide raw` swaps cleanly to the `Code | Arguments | Raw` panel).
- **Full real-Firefox MV3 E2E parity & 6 Firefox bug fixes.** Added a real Firefox 159 RDP E2E suite (`pnpm test:firefox`) alongside Brave and fixed 6 Firefox WebExtension bugs across Gemini auto-submit, AI Studio `navigator.locks` and `DataTransfer` drag-drop Xray wrappers, keyboard popover focus, and 200% zoom layout.

### Fixes

- [x] Proxy upgrade clarity: distinguish `tool_unavailable` from `tool_disabled` when an older proxy omits `dreamwalk.run` (no misleading sidebar toggle prompt or `[SELF-REFLECTION]` loop).
- [x] Code Mode results: unwrap MCP `content` text, propagate `isError` and Hashline error codes, classify Chromium `Failed to fetch` correctly, isolate cross-conversation artifacts, and run inline `.json`/`.js`/`.mjs` post-edit syntax diagnostics.
- [x] Sandbox & roots: prefer `normalizedScopeUrl` for session root lookup, inherit `defaultMountedRoots` in `mcp.sh` `cwd` and direct built-in tools, emit actionable notices when zero roots are mounted in sandboxed mode, and keep CLI/config `defaultSandboxMode` in memory without poisoning persistent SQLite policies.
- [x] Firefox: suppress false `beforeinput.isTrusted` user-edit cancellation during `execCommand('insertText')` on Gemini adaptive auto-submit.
- [x] Firefox: bridge `navigator.locks.request()` and `DataTransfer`/`DragEvent` file drops across `window.wrappedJSObject` Xray boundaries on AI Studio, and exclude `#mcp-popover-portal` from host dialog checks.
- [x] Firefox UI: restore keyboard close-button focus after `Enter`/`Space` on the popover trigger and add `box-sizing: border-box` to `.dw-studio` to prevent 200% zoom clipping.
- [x] Inline delivery: format inline results with the same post-processed markdown pipeline as attachments.

### Enhancements

- [x] Zero-dep Node ESM daemon with SQLite WAL ledger, multi-root symlink-safe path confinement, SSE reverse `browser_*` RPC bridge, pausable mid-script approval timers, and copy-on-write multi-file checkpoints.
- [x] Clean cutover to `// @dw:run <TOKEN> #<ID>` … `// @dw:end <TOKEN> #<ID>` programmatic Code Mode (`--no-code-mode` opt-out) with Sidebar → Daemon policy sync and net −2,226 LOC across the repo.
- [x] Sidebar **Settings → Mounted Roots** manager with live mount/remove, inline error alerts, persistence across reloads, and CLI `--root` / `--sandbox-mode` defaults (`unsandboxed` + current working directory).
- [x] Toggleable **Prompt Sections** plugins in the Sidebar Instructions tab plus Pi-style coding-assistant rules.
- [x] Single-panel live tool-call preview (raw hidden by default; `View raw` / `Hide raw` swaps panels cleanly in light and dark themes).
- [x] Real Firefox MV3 E2E test runner (`pnpm test:firefox`) plus shared dashboard/sidepanel metrics model and separate model-call validation error tracking.
- [x] Formal verification: added BFS proof that auto-submit never clicks the model selector and mirrored guardrail-off semantics in CallGate Z3 proofs.

## v0.10.6 (2027-01-01)

- **Manual approval is now opt-in (breaking behavior change).** Command Guardrail starts off and no manual approval is required by default; turn it on per tab to auto-run only checked `start_process`/`sh` commands and send risky or unrecognized blocks to manual review. Tool enablement and duplicate-execution protection still apply.
- **Gemini delivery hardening.** Send detection now matches the live Angular Material button shape (`aria-label="Send message"` plus `arrow_upward` icon), wrapped `gem-icon-button` sends, and sends beside the text field — and never mistakes the model selector for Send, so your selected model (e.g. Neon) survives insert + auto-submit instead of flipping to the default (Helium). Failed submissions after a successful run now read `Send failed` with the draft kept for manual send.
- **Background jobs, batch execution & live preview.** Completed background-job schemas with batch cancellation and shell parity checks, plus a live tool-call source preview in cards with follow/pause.
- **Dashboard & token metrics.** Proxy dashboard topbar redesign with a11y filter controls and net-delivery chart; estimated tokens now count confirmed prompts, tool attachments, and replies consistently.
- **Proxy & shell hardening.** Silent-stall detection, identical-failure loop breaker, stricter exit classification, noninteractive shell environment, and job scope validation with cancel/stderr race fixes.

### Fixes

- [x] Gemini: wrapped `gem-icon-button` Send button detected; inserted results no longer time out on `control=send` (`Page control not found`).
- [x] Gemini: model selector no longer matched as Send — inserting results no longer opens the model menu or changes the selected model.
- [x] Gemini: Send matched by exact live-DOM shape (`Send message` label + `arrow_upward` icon, `aria-disabled="true"` only).
- [x] Gemini: failed submission after a successful tool run labeled `Send failed`; composer draft preserved for manual send.
- [x] Gemini: Send found when it sits beside the text field outside the previous submit root.
- [x] Automation: current-session header errors delivered before manual Run without arming tools.
- [x] Trace: diagnostics restored from Options and the MCP popover, with a separate tab when the side panel is unavailable.
- [x] UI: transparent gap beside the sticky preview line-number gutter removed.
- [x] Jobs/proxy: cancel and stderr formatting preserved, spawn/close races closed, job scope metadata validated, job read-only shortcut restricted to the dreamwalk provider.
- [x] CI: typecheck, bundle budgets, and shared-policy guardrail test fixed.

### Enhancements

- [x] Command Guardrail is opt-in manual approval: on = checked commands auto-run, risky blocks wait for review; off (default) = no approval gate.
- [x] Playful tool-result announcements: funny, encouraging trailers and attachment prompts that still end with a clear next action (answer now or emit the next `@@DW_CALL`).
- [x] Background jobs and batch execution completed: schemas, batch cancellation, and identical guardrail/policy checks for foreground and background shell calls.
- [x] Live tool-call source preview in cards with follow/pause and view-source.
- [x] Dashboard redesign (topbar, a11y filters, net-delivery chart) and consistent confirmed-token accounting across prompts, attachments, and replies.
- [x] Shell reliability: stall detection, identical-failure loop breaker, exit classification hardening, noninteractive environment isolation, search-probe isolation.
- [x] Docs: recorded first-run demo GIF, verified capability and browser matrices, `sidePanel` permission documented.

## v0.10.5 (2026-12-31)

- **Adaptive, batched & compressed result delivery (Phases 5–7).** Added `adaptive`/`inline` result delivery (now the default: text up to 4 KiB stays inline, larger results attach), event-driven submission that fires as soon as the turn is ready, batched inline insertion for result bursts, and semantic compression of successful Hashline edit diffs with exact on-demand retrieval via `get_tool_result_range`.
- **Execution-ledger hardening & reliability fixes.** Persisted hashed tab/call identity across service-worker restarts with legacy-record replay blocking and session-bound scope promotion, so tab-ID reuse after a browser restart can no longer promote records; distinct merged-read call identities cannot collide with fallback reads. Refreshed semantic status on the gated-call TOCTOU, made command staleness canonical, suppressed envelope drift, stabilized the session delimiter, honored bridge `executionMode`, and preserved the HTTP connection on timeout (`-32001`) errors.
- **Bounded hot paths & broader secret redaction.** Capped SSE buffers (8 MiB), result-delta and history storage, and stale-preview scans, and switched line indexing, ripgrep scanning, fragmented native-host assembly, and paginated file reads to single-pass or linear scans. Broadened log redaction to `Basic` auth, GitHub/Slack/Google token shapes, URL userinfo, and quoted secrets across previews, cwd, and file paths.
- **Dashboard redesign.** Applied the Sumi Ink & Washi Swiss-grid redesign to the proxy `/dashboard` with a hanko favicon.
- **Host selector extensibility.** Host adapters can now register host-specific stop selectors.

## v0.10.4 (2026-12-30)

- **Unified TypeBox tool schemas & batch call coalescing.** Consolidated tool schemas onto TypeBox with sync/check scripts (`pnpm sync:schemas` / `pnpm check:schemas`) and coalesced multi-read `@@DW_CALL` batches.
- **Updated MCP tool-call instructions.** Replaced `instructionGeneratorCompact.ts` prompt text with the streamlined `[Dreamwalk MCP Instructions]` format (`# How to call the tools`, `python3` codemode guidance, short RTK line, and `# Theory of mind`), keeping token/catalog/tool names dynamic.
- **Mechanical a11y, token & doc-integrity gates.** Added `eslint.a11y.config.mjs` (`pnpm lint:a11y` + CI), expanded `scripts/check-tokens-sync.mjs` to enforce `--ma-*` token coverage, ban `@media (prefers-color-scheme)` in content scripts, verify rendering-context boundaries and `.dw-action-btn` `>= 24×24px` / `:disabled` / `:focus-visible` contracts, plus `tests/unit/doc-integrity.test.ts` and Brave `ui-contracts.spec.ts`.
- **Context ablation & doc footprint pruning.** Completed the 3-condition blinded ablation (`A` winner in pooled scorecard, `0` leaks), restored the winning `AGENTS.md` + `.agents/skills/dreamwalk-ui-ux/SKILL.md` footprint on `main`, and removed unused `agents/openai.yaml` metadata.

## v0.10.3 (2026-12-30)

- **Live proxy observability & session handoff.** Added live proxy `/dashboard` metrics streaming and a compact session handoff follow-up prompt; retired duplicate extension `apps/extension/` side panel and `pages/options/trace.html` so `/dashboard` is the sole observability UI.
- **Protocol & codebase simplification (−21.4K LOC / −19.7%).** Standardized on self-framed `@@DW_CALL` v2 envelopes (including generic envelopes for external and meta tools) and Streamable HTTP (`/mcp`) + Native Messaging transports; retired SSE, WebSocket framing, legacy XML/JSONL parsers, `packages/core-rust`, and legacy `replace` edit mode in favor of Hashline/`write`/`append`.
- **Self-reflection failure recovery, coercion & discovery.** Added bounded 3-attempt auto-recovery with per-conversation `[SELF-REFLECTION]` rules, discovery-first `tool_lookup`/`get_tool_schema` prompts, compact `Expected signature` error hints, safe scalar/null coercion (`coerceToolArgs` and built-in `read`/`search`/`sh` header coercion), local shallow `validateToolArgs`, and inline capped artifact continuation hints.
- **Hot-path performance engineering (1.5×–66× speedups).** Replaced regex/split parsing with zero-split offset-based `@@DW_CALL` scanning (up to **22.7×** faster on 100 KB streams), added O(1) `ExecutionLedger` secondary indices (up to **59.5×–66.2×** faster lookups) with sync FIPS 180-4 SHA-256 and fast `canonicalJson`, moved Command Guardrail and `CallGate` to zero-sub-array scans, single-pass `applyHashline` (up to **4.8×** faster), O(1) `Float64Array` proxy metrics rings, and precomputed proxy auth hashes.
- **Lazy MCP Popover split & CSS trimming (−132.9 KB / −15.5% content UI).** Extracted `MCPPopover`, Preact, and `ui-glass` out of `dist/content/index.iife.js` (`582 KB → 482 KB`, **−17.2%**, zero Preact in initial content script) into lazy `popover.js` (`86 KB`) + shared `ui-shared.js` (`47 KB`), deduplicated shared modules from `sidebar.js` (`198 KB → 47 KB`, **−76.1%**), trimmed `sidebar.css` (`77.5 KB → 62.1 KB`, **−19.9%**), and tightened `check-bundle-size.mjs` budgets with forbidden `preact`/`dw-glass-scope` markers.
- **Property testing, formal verification & reliability fixes.** Added 8 `fast-check` property suites covering 88 historical bug commits, 4 Quint specs (`7/7` invariants), exhaustive BFS model checks, and Z3 SMT proofs. Fixed 5 confirmed live races (`ExecutionLedger` TOCTOU, `McpSession` `connectEpoch`, `chromeStateStorage` failed-write deafness, `AutomationStateMachine` `reopenSkippedCall`, `pendingEdits` rejection poisoning) plus Google AI Mode incomplete-block and promotion-anchor races, `ServerStatus` failed-save `resetKey` resets, and Vite `outDir` propagation for multi-entry fixture builds.
- **Streamable HTTP CORS preflight fix.** Allowed `MCP-Protocol-Version`, `Mcp-Method`, `Mcp-Name`, `Last-Event-ID`, and conditional `Access-Control-Allow-Private-Network` on extension CORS preflights in both `scripts/proxy/transports.mjs` and `apps/native-host/src/proxy.ts`, with unit tests and an unrouted Brave regression test.

## v0.10.2 (2026-12-28)

- **Performance, RAM & codebase slimming (PR-1–PR-7).** Reduced tracked production code by **17,412 lines (−28.2%)** across 232 files and tightened bundle budgets (`dist/content/index.iife.js` ~566 KB, lazy-loaded `sidebar.js` ~254 KB + `sidebar.css` ~78 KB, `dist/background.js` ~151 KB, `dist/google-bootstrap.js` ~3.6 KB). Fixed Preact ESM alias deduplication, pruned unused devDependencies and HOCs, and slimmed `Logger`, `storage/base.ts`, `automation.service.ts`, `input-chips.ts`, and `packages/core-rust`.
- **Direct Shadow DOM cards & incremental parsing.** Migrated execution cards to direct Shadow DOM hosts sharing a single `CSSStyleSheet` with compacted card styles, renderers, and execution history storage. Added per-element `WeakMap` incremental parsing with an 8-entry LRU cache and cursor-based JSONL scanning.
- **Unified content plumbing & Gemini declarative profiles.** Removed legacy store, bridge, event bus, and sidebar shims in favor of direct `appState`, `runtimeBridge`, and `adapterController` imports, and unified Gemini into declarative `site-profiles.ts`.
- **Slimmer background worker & zero-dep proxy.** Collapsed `McpClient` into `McpSession`, modularized background routing via `MCP_ROUTES`, slimmed `browser-tools` and `executionLedger`, extracted shared `scripts/proxy/tool-utils.mjs` across built-in tools, and added opt-in `--log-calls` with site, command preview, and RL/SFT JSONL logging.
- **Diagnostics v2, parse-error retry guidance & varied trailers.** Added diagnostics schema v2 metadata, coalescing, and JSON export; appended compact MCP format instructions inline on every parse-error retry; and diversified tool-output announcement pools with non-repeating random picks.
- **Reliability & Google AI Mode fixes.** Guarded Zustand `persist` against pre-hydration default clobbering (`guardedUiStorage` + awaited store hydration), added synchronous `DomMutationHub` delivery (`immediate: true`) for Google AI Mode toolbar restoration, switched to timer-based DOM flushing while dropping `review_needed` pauses, and resolved Shadow DOM trace and Gemini auto-submit edge cases.

## v0.10.0 (2026-12-26)

- **Performance, Preact & pure-CSS UI.** Replaced the WebGL `ui-glass` engine with pure CSS, switched production extension UI builds to Preact (`dist/content/index.iife.js` down **44.3%** to ~715 KB; Options shared chunk down **83.6%**), dropped `@ui-sdk`, `tailwind-merge`, and `class-variance-authority`, collapsed 13 declarative site adapters into `site-profiles.ts`, consolidated streaming observers and watchdog timers, and ported the Rust/WASM scanner to pure TypeScript (`dist/background.js` down **16.8%** to ~222 KB, `'wasm-unsafe-eval'` removed from extension CSP, no Rust toolchain required).
- **Scoped injection & lazy mounting.** Restricted GitHub Copilot and X/Twitter Grok content scripts to AI routes, added a 3.6 KB `google-bootstrap.js` stub so ordinary Google Search pages skip the full bundle, and lazily mounted `#mcp-popover-portal` only while open.
- **Built-in tools, Hashline editing & RTK.** Added snapshot-based Hashline editing with structured error nudges, a 250-line default read window for `dreamwalk.read`, proxy secret environment scrubbing for `dreamwalk.sh`, automatic 3-failure per-file edit retry pause, auto-detected `rtk` shell instructions, and strict read-only `rtk` unwrapping in Command Guardrail.
- **Resumable SSE & reliability.** Added `Last-Event-ID` resumable SSE with session-scoped bounded replay buffers and `minUptime` reconnect gating, plus proxy token auth, host OS instructions, and audit fixes (`#1`–`#18`).
- **Google AI Mode auto-execute.** Restored `Paused · Click Run` on unarmed/restored calls, added `ArmedFollowUp` conversation-scope promotion for trusted follow-ups, cleared `request.restored` on manual **Run**, and fixed a debounce race that could swallow fresh turns.
- **Faster builds & Brave tests.** Added worker-scoped Brave test contexts with a gated warm SSE proxy and Turbo `ready` task caching (full Brave suite down from ~13.9m to ~5.5m).

## v0.9.4 (2026-12-25)

- **Google AI Mode auto-submit.** Dreamwalk now recognizes Send when Google places it outside the composer. It waits when multiple external buttons match and recognizes manual sends after a reload.
- **Tool result prompts.** Across supported platforms, Dreamwalk picks one of five prompts asking the assistant to search the attached results for information relevant to the original request. Each automatic batch gets one prompt, lists its files, and flags tool errors. Consecutive prompts differ within a session.
- **Attachment recovery.** Dreamwalk checks upload previews before sending. If an upload fails, it can fall back to inline text. If the upload status is unclear, it pauses for review and offers recovery actions without rerunning the tool.

## v0.9.3 (2026-12-25)

- **Liquid Glass UI integration.** Added `@extension/ui-glass` (verbatim `shadcn@4.24.1` registry components) and migrated interactive controls across Options (`Save`, `LocalBridge` mode tabs, `Grant`, `Consent`), Trace (`All` / `Issues` filter tabs and action buttons), the MCP Popover (`Insert` `GlassActionButton`, `Copy`/`Attach` and status-bar `GlassButtonGroup`s, `Tabs` `GlassButton`), and the Shadow-DOM Sidebar (`GlassTabs`, `ServerStatus` `Save & Reconnect` / `Cancel`, and `InstructionManager` actions), while keeping panels, `.function-block` execution cards, `<pre>` payloads, and safety warnings on opaque Geist surfaces.
- **Tailwind CSS v4 & cross-host isolation.** Upgraded the workspace to Tailwind CSS v4 with `@tailwindcss/postcss`, added a Shadow DOM `@property` fallback in `shadowDom.ts`, scoped Light-DOM popover glass styles under `.dw-glass-scope` with a UA button reset, and converted legacy `@media (prefers-color-scheme: dark)` popover rules to host-luminance `[data-ma-theme="dark"]`.
- **Reliability fixes.** Propagated `ServerStatus` save/reconnect failures to `GlassActionButton` (`Failed — retry` with settings kept open), and guarded `McpClient.isHealthy()` against tearing down a newly connected transport when an older ping fails during reconnect.

## v0.9.2 (2026-12-24)

- **Local proxy security & bounds.** Removed default `http://localhost:*` / `http://127.0.0.1:*` web-origin access (extension origins only unless `--cors` is passed), added optional `--token` / `DREAMWALK_TOKEN` bearer auth checked with `timingSafeEqual`, added readable errors for malformed `--cors` regexes, and bounded `httpSessions` with LRU eviction (1,024 max, 24 h idle TTL).
- **Built-in tool hardening.** Spawned non-Windows child processes in their own process group and killed the full group on timeout; resolved existing symlinks and preserved file permissions (`+x`) in `dreamwalk.edit`; rejected non-regular files (FIFOs/devices) in `dreamwalk.read`.
- **Hover menu clamping & transition fix.** Clamped `.mcp-hover-overlay` inside short/zoomed viewports with scrolling, avoided redundant pre-mount/no-op position updates, and narrowed CSS transitions to `opacity, transform, visibility` so the menu never sweeps across the **MCP** button.
- **Smaller background bundle & fewer deps.** Removed unused `dialog.tsx`, dropped `webextension-polyfill` (`dist/background.js` down **24.5 KB / −8.8%** to 252,992 B), and removed 12 unused dependencies (−973 lines in `pnpm-lock.yaml`).

## v0.9.1 (2026-12-24)

- **Fix MCP hover overlay positioning.** Measured actual overlay dimensions inside `useLayoutEffect` so `.mcp-hover-overlay` no longer overlaps the **MCP** button or intercepts clicks.
- **Fix Command Guardrail warning hit-test on Linux fonts.** Made the warning `<strong>` block-level so wrapped multi-line text forms one solid hit-test box.
- **CI hardening & Node 24 actions.** Added CI-aware Brave Playwright timeouts/parallelism, workflow `concurrency` cancellation groups, and upgraded GitHub Actions to Node 24-native majors (`checkout@v7`, `setup-node@v7`, `upload-artifact@v7`, `pnpm/action-setup@v6`, Pages actions).

## v0.9.0 (2026-12-24)

- **Self-framed v2 tool-call envelope (`@@DW_CALL` / `@@DW_PART` / `@@DW_END`).** Per-session random tokens, `~~~text` outer fences, verbatim script and edit bodies (no JSON-escaping), split-block diagnostics, and raw-view inspection.
- **Built-in local proxy tools (`dreamwalk.read`, `dreamwalk.edit`, `dreamwalk.sh`).** Enabled out of the box with zero external MCP servers required (override with explicit config or disable with `--no-builtin`).
- **Cross-platform Windows & macOS support.** Unified proxy process spawning, command guardrails, and OS-aware prompts (`PowerShell` vs `Bash`).
- **9-phase ontology & reliability hardening (Phases 1–9).** Explicit `(owner, member)` routing rejecting ambiguous dotted names, exact registered local browser tools, argument-bound single-use manual approval tokens, explicit `isError` & delivery receipts, canonical `conversationKey` scoping, negotiated protocol versions & monotonic connection snapshots, provider-scoped preferences & canonical schema hashing, typed `CallErrorCode` error routing, FIFO capture queues & scoped browser snapshot baselines, adapter capability taxonomy, native-host framing ID preservation, best-effort `notifications/cancelled` on timeout, and dead parallel-stack removal.
- **Prompt, RAM & runtime efficiency (Phases A–D).** 52–67% smaller MCP system instructions (`1,097–1,128` chars core suite), hash-only `ResultDedup` (−99% dedup RAM), detached DOM pruning & bounded stream maps, Navigation API zero-polling & hidden-tab timer pausing, lazy WASM loading above 16 KB / 256 rows, consolidated single `document.body` `MutationObserver`, and 12 dead/redundant modules pruned (`dist/content/index.iife.js` ~907 KB / 67.2% budget).
- **Visual & store polish.** New Lunar Bridge icon and favicon, Chrome Web Store package prep, and manual **Run** click required to arm automation on page open.

## v0.8.0 (2026-12-22)

- **Self-contained, zero-dependency proxy.** `npx -y dzungphieuluuky/dreamwalk-mcp` now runs Dreamwalk's built-in Node.js proxy supporting SSE, Streamable HTTP, and WebSocket without external proxy packages.
- **Duplicate execution protection.** Persistent execution records survive reloads and service worker restarts. Repeated mutating calls require manual review, and unknown outcomes require two-step **Confirm rerun** confirmation.
- **Unified automation state machine & adapter health checks.** Every call moves through explicit timeout and cancellation stages; when a host site changes its DOM or shows a restriction, Dreamwalk pauses only affected capabilities and surfaces **Re-check page controls**.
- **Live execution card transparency & self-sufficient popover.** Cards now display risk badges (`Read-only`, `Modifies state`, `Shell command`), compact lifecycle pills, cancellable countdown bars (`Cancel`), and contextual **Open Trace** / recovery actions. The **MCP** popover shows live connection status, **Reconnect**, **Trace**, and **Show Sidebar** / **Hide Sidebar**—and **Insert / Attach** instructions work even before opening the sidebar.
- **Default-off safety & lighter runtime.** The sidebar starts hidden and lazy-mounts on demand, all automation switches and Command Guardrail start off, card interactions use delegated listeners (cutting long-chat listener growth by >92%), 13 host adapters share a single `DeclarativeHostAdapter`, the background worker drops duplicate SDK/Zod/polyfill deps (`background.js` down 71%), and Zustand `devtools` is tree-shaken out of production builds.
- **Automation trace** groups tool attempts and shared delivery by tab and turn in **Options → Open Trace**. Inspect permission blocks, proxy responses, attachment checks and submission attempts. Copy a redacted report for one turn or clear session history. Diagnostics are read-only and best effort. Missing responses and unconfirmed uploads or submissions remain uncertain.

- **Gemini Auto Submit** recognizes attachment tiles that show the filename and TXT extension separately. Dreamwalk waits for upload completion and an enabled Send button, then verifies the attachment is still present. Auto Attach and Auto Submit keep independent settings.

- **Preview context cleanup in Google AI Studio.** Open **MCP Settings → Context management** to check token usage, set absolute limits and preview the oldest eligible exchanges. Dreamwalk preserves the first exchange and at least five recent exchanges by default. This release leaves saved history untouched.

- **Verbose proxy logs** show one line per completed RPC with its numeric ID and duration. Tool and resource listings include counts. Routine requests stay hidden by default.

- **MCP appears before you open the + menu** in Google AI Mode. Dreamwalk can also select the Vietnamese **Thêm tệp** file picker.

- **Google AI Mode resumes automation after a reload** when Google takes a moment to clear a new prompt. Dreamwalk also saves pending settings when you leave the page, so an immediate refresh keeps your switches.

- **Google Search AI Mode explains repeated command blocks.** If both copies match and Auto Submit is on, Dreamwalk can request one clean replacement. It leaves drafts and attachments untouched and checks the replacement through the usual command guardrails.

- **Google Search AI Mode supports manual and automatic tool calls.** Open **MCP** beside the plus button to use your existing settings. Dreamwalk checks the result filename and upload status before sending and cancels pending delivery when you edit the draft or change conversations. Ordinary Search stays inactive.

- **Fixed a hidden MCP button in Google Search AI Mode.** The button now sits beside the plus control so its narrow container cannot clip it. Dreamwalk restores the button when Google redraws the toolbar.
- **Tool result attachments are easier to spot.** Filenames start with `dw-result-` and the call ID, as in `dw-result-013-pnpm-build.txt`. Failed calls include `FAILED`, as in `dw-result-017-FAILED-cargo-test.txt`.
- **Large tool calls and results take less time to process.** Dreamwalk now uses Rust compiled to WebAssembly to scan streamed XML calls, compare similar results and calculate tool fingerprints. In a local Node.js benchmark, scanning a 256 KiB XML sample took 1.28 ms, down from 15.12 ms. Existing tool fingerprints stay the same.
- **Tool cards still appear when a site blocks WebAssembly.** Dreamwalk falls back to JavaScript on those pages. Automatic execution stays off, so review each call and select **Run** to execute it.
- **Google AI Studio keeps processing tool calls when you switch tabs.** Previously, a call could stall if the assistant finished writing it while you were in another tab. Dreamwalk now processes streamed calls without waiting for the browser to redraw the page. A browser that freezes or discards the tab can still pause the chat.
- **Terminal logs are easier to scan.** The local proxy shows the connection address, servers and tool counts at startup. Each tool call gets a timestamp, a success or failure label and a duration. Routine network messages, tool arguments and results stay out of the default summary.
- **Choose how much you see.** Add `--verbose` for connection settings and request timings or `--quiet` for warnings and errors only. Set `NO_COLOR=1` to turn off colors.

## December 20, 2026 · Setup and command approval

### Start Dreamwalk with one command

With Node.js 22.12 or newer and Git installed, run this from any directory.

```sh
npx -y dzungphieuluuky/dreamwalk-mcp
```

The first run creates `~/.dreamwalk/config.json` with Desktop Commander enabled. It can read and change files and run commands with your permissions. Later runs keep your edits. See the [setup guide](README.md#quick-start) to connect the extension or choose your own servers.

### Control command approval per tab

**Command Guardrail** is on by default. If any step in an automated command looks risky or is unfamiliar, Dreamwalk asks you to review the entire command before it runs.

You can turn the guardrail off from the **MCP** menu after confirming. The exception applies only to the current site in that tab and survives a reload. Turn it back on or close the tab to clear it. **Auto Execute** stays under your control.

### Shorter conversations and smoother recovery

- Tool results no longer repeat the full instructions for writing the next call. This leaves more room in the conversation for your work.
- After a connection drops, you can reconnect manually while Dreamwalk is waiting to retry. Reconnecting won’t replay a failed call.

## December 19, 2026 · Drafts and tool results

- **Your draft stays yours.** Auto Submit leaves an existing draft unsent. Typing during the countdown also cancels the automatic send.
- **Multiline commands are easier to review.** Dreamwalk preserves line breaks and quotes, and waits for the full command before running it.
- **Failed uploads are easier to recover from.** If an attachment fails, Dreamwalk keeps the result available. You can retry the attachment from the card without running the tool again.
