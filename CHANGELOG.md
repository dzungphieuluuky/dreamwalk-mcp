# Dreamwalk MCP changelog

## In development

- **Automation trace** groups tool attempts and shared delivery by tab and turn in **Options → Open Trace**. Inspect permission blocks, proxy responses, attachment checks and submission attempts. Copy a redacted report for one turn or clear session history. Diagnostics are read-only and best effort. Missing responses and unconfirmed uploads or submissions remain uncertain.

- **Verbose proxy logs** show one line per completed RPC with its numeric ID and duration. Tool and resource listings include counts. Routine requests stay hidden by default.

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
