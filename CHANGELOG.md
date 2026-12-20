# Dreamwalk MCP changelog

## In development

- **Google Search AI Mode supports manual and automatic tool calls.** Open **MCP** beside the plus button to use your existing settings. Dreamwalk checks the result filename and upload status before sending and cancels pending delivery when you edit the draft or change conversations. Ordinary Search stays inactive.

- **Fixed a hidden MCP button in Google Search AI Mode.** The button now sits beside the plus control so its narrow container cannot clip it. Dreamwalk restores the button when Google redraws the toolbar.
- **Tool result attachments are easier to spot.** Filenames start with `dw-result-` and the call ID, as in `dw-result-013-pnpm-build.txt`. Failed calls include `FAILED`, as in `dw-result-017-FAILED-cargo-test.txt`.
