# Google Search AI Mode adapter

## Goal

Support manual and automatic MCP calls in Google Search AI Mode on `https://www.google.com`. Keep ordinary Search, the Google homepage, and other Google services inactive. Preserve drafts, tool permissions, Command Guardrail, and existing automation preferences.

## Implementation status

Implemented and verified in Brave with a simulated Google page and a real loopback MCP proxy. The signed-out live checks did not expose the AI Mode composer on either entry path. No prompt or file was sent to Google.

## Baseline before implementation

- [Unit tests](tests/unit/google-ai-mode.test.ts) pass for highlighted JSONL, Send and Stop visibility, and attachment readiness. All 301 unit tests passed before implementation.
- [Brave tests](tests/brave/google-ai-mode.spec.ts) use a [sanitized Google fixture](tests/brave/google-ai-mode.html) and a real local MCP proxy. Ordinary Search isolation passed. Switching modes, manual delivery and automatic delivery initially failed at the missing MCP controls or cards.
- Local captures are in `temp/google-ai-mode/`. Keep account details, thread history, tracking parameters, and raw captures out of committed fixtures.

## Implementation sequence

### 1. Activate only inside AI Mode

- [x] In [the manifest](chrome-extension/manifest.ts), limit Google Search content script matches to HTTPS on `www.google.com` for `/webhp` and `/search`, including query strings. Check the actual pathname at runtime.
- [x] Require a visible AI Mode composer with `textarea.ITIRGe` and the associated `[data-is-aim-input-menu="true"]` marker. The menu can be closed. A search URL, query parameter, or code block alone cannot establish AI Mode.
- [x] Gate [content startup](pages/content/src/index.ts) before the renderer, sidebar, MCP connection, capture receiver, and retry paths run. Google uses a dedicated observer after adapter registration. On ordinary Search, watch only for mode changes.
- [x] Handle delayed mounting, same-page navigation, Back/Forward, and composer replacement. On exit or thread change, cancel pending delivery, detach observers and controls, and prevent results from reaching another conversation. A pathname check alone misses changes between two `/search` URLs.
- [x] Verify that ordinary Search stays inactive before entry and after exit, including when a result contains valid tool-call JSONL.

### 2. Register the adapter and integrate the composer

- [x] Add `GoogleAIModeAdapter` under [adapters](pages/content/src/plugins/adapters/), register its factory in [the registry](pages/content/src/plugins/plugin-registry.ts), and update the adapter exports and sidebar site mapping.
- [x] Use the existing MCP settings button and sidebar. Mount one button next to the plus control, restore it after a remount, and verify keyboard access and focus.
- [x] Keep Gemini and AI Studio independent. Review [browser bridge routing](packages/storage/lib/impl/browserBridgeStorage.ts) before exposing AI Mode as a destination. Hostname-only matching could select an ordinary Search tab.
- [x] Target the composer textarea, preserve existing drafts and selection, and dispatch the input events Google expects. Respect the captured 30,000-character limit. Report overflow without silently truncating a result.

### 3. Render and execute only eligible assistant calls

- [x] Scope discovery to assistant responses. Use `[data-container-id="main-col"]` and `.aiModeUiCodeBlock__Container pre > code` as candidate anchors. Exclude user queries, source panels, search snippets, copied examples outside the answer, and Dreamwalk's own cards.
- [x] Reuse the existing JSONL and XML parsers. Preserve syntax-highlighted spans, newlines, and Unicode. Exclude the language heading and copy footer.
- [x] Treat `data-complete="true"` on the code block as a candidate completion signal. Observe attribute changes as well as text changes. Verify the current block is complete, stable, and still belongs to the current assistant turn before execution.
- [x] Reuse existing approval, enablement, history, and duplicate checks. Test malformed calls, a corrected follow-up, repeated DOM rendering, and restored history. Never auto-run a previous turn on reload.

### 4. Deliver results exactly once

- [x] Open the attachment menu and target the file input inside the **Add files** menu item. The image and Drive pickers are separate. Reuse [attachment helpers](packages/host-adapters/src/result-attachments.ts) and [result filenames](pages/content/src/services/result-filename.ts).
- [x] Match the expected filename in the current composer preview. Wait for visible upload progress to clear. On rejection or uncertain completion, preserve the draft and avoid sending a false receipt or attaching a second copy.
- [x] Reuse [automation batching](pages/content/src/services/automation-batch.ts). Target `button[data-xid="input-plate-send-button"]` only when visible and enabled. The captured Stop control uses a different identifier, `ljhwxf`. A visible Stop blocks submission. A hidden or absent Stop alone does not prove completion.
- [x] Recheck the active turn, draft, upload, and Send control immediately before submission. Cancel on user edits or navigation. Test multiple results in one turn, failed calls, attachment failure, and recovery.

## Verification and release

1. Run the focused unit suite with `node_modules/.bin/vitest run --no-cache tests/unit/google-ai-mode.test.ts`.
2. Rebuild with `pnpm build:chrome`. Run `node_modules/.bin/playwright test --config tests/brave/playwright.config.ts google-ai-mode.spec.ts` against the fresh bundle in temporary Brave profiles. Require all four baseline cases to pass before expanding coverage.
3. Add regression cases for same-path thread changes, a draft edited during upload, stale history, ambiguous upload failure, and a disabled Send control. Check actual proxy calls, file names and contents, receipts, and submission counts. Inspect screenshots for overlapping controls, clipping, and misleading status.
4. Run TypeScript, the full project suite, Rust tests, Gemini fixtures, the strict-CSP smoke test, and the complete Brave suite including accessibility, viewport, stress, and 30-minute delivery checks. Keep simulated Google results separate from any live-site findings.
5. Update the supported-sites documentation and changelog after verification. Record any remaining live-site limitations.

## Verification results

- The four baseline cases passed before coverage expanded to 16 Google cases. The fixture gives the progress bar a visible height so Brave can distinguish uploading from hidden progress.
- TypeScript, 301 unit tests, two project end-to-end tests, seven Rust tests, ten Gemini fixtures and the strict-CSP smoke test passed.
- The main Brave run passed 57 tests including accessibility, 40 viewport and theme combinations, and stress checks. The separate 30-minute simulated ChatGPT run verified one call, attachment and submission for each of 61 turns.
- After the toolbar fix, all 17 Google cases and two shared UI cases passed in Brave. The new test checks that the entire MCP button is visible and clickable beside a narrow plus control and that keyboard access survives a toolbar redraw.
- Browser Bridge destinations remain unchanged. Uploads require the English **Add files** menu item.

## Open validation questions

The captures establish the controls and final code markup. They do not establish when Google sets the completion attribute, whether upload progress disappears or becomes hidden, or whether all conversation changes replace the composer. Validate those transitions in an isolated live session when available. Keep automatic actions pending if the active turn or delivery state is uncertain.
