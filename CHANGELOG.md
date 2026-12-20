# Dreamwalk MCP changelog

## In development

- **Google Search AI Mode supports manual and automatic tool calls.** Open **MCP** beside the plus button to use your existing settings. Dreamwalk checks the result filename and upload status before sending and cancels pending delivery when you edit the draft or change conversations. Ordinary Search stays inactive.

- **Fixed a hidden MCP button in Google Search AI Mode.** The button now sits beside the plus control so its narrow container cannot clip it. Dreamwalk restores the button when Google redraws the toolbar.
- **Tool result attachments are easier to spot.** Filenames start with `dw-result-` and the call ID, as in `dw-result-013-pnpm-build.txt`. Failed calls include `FAILED`, as in `dw-result-017-FAILED-cargo-test.txt`.
- **Large tool calls and results take less time to process.** Dreamwalk now uses Rust compiled to WebAssembly to scan streamed XML calls, compare similar results and calculate tool fingerprints. In a local Node.js benchmark, scanning a 256 KiB XML sample took 1.28 ms, down from 15.12 ms. Existing tool fingerprints stay the same.
- **Tool cards still appear when a site blocks WebAssembly.** Dreamwalk falls back to JavaScript on those pages. Automatic execution stays off, so review each call and select **Run** to execute it.
- **Google AI Studio keeps processing tool calls when you switch tabs.** Previously, a call could stall if the assistant finished writing it while you were in another tab. Dreamwalk now processes streamed calls without waiting for the browser to redraw the page. A browser that freezes or discards the tab can still pause the chat.
