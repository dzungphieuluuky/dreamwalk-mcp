# Dreamwalk MCP changelog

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
