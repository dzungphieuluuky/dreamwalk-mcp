# Chrome Web Store Listing — Dreamwalk MCP

> Last Updated: 2026-12-22

## Store Listing

**Extension Name** `[REQUIRED]`
Dreamwalk MCP

**Short Description** `[REQUIRED]` (122 / 132 chars)
Connect ChatGPT, Claude, Gemini & 15+ AI chat sites to local MCP tools with inspectable cards, guardrails, and trace logs.

**Detailed Description** `[REQUIRED]`
Dreamwalk MCP connects your favorite AI chat websites to local Model Context Protocol (MCP) tools running on your own computer.

Every tool call in an assistant reply becomes a clear, inspectable card right inside the chat. Review the exact command or arguments, see whether the action is read-only or modifies state, run it manually with one click, and decide what results go back to the conversation.

Key features:
- Works across 15+ AI chat sites including ChatGPT, Claude, Gemini, Google AI Studio, Google Search AI Mode, Perplexity, Grok, GitHub Copilot, OpenRouter, DeepSeek, Mistral, Kimi, Qwen Chat, T3 Chat, and Z.ai.
- Clear risk badges (Read-only, Modifies state, Shell command) and live status indicators on every tool card.
- Optional automation (Auto Execute, Auto Attach, Auto Submit, and Command Guardrail) — all start OFF by default.
- Visible countdown bars with one-click Cancel before any automated command runs or submits.
- Duplicate-execution protection that prevents accidental re-runs after reloads or interruptions, with two-step confirmation for uncertain outcomes.
- Self-sufficient MCP popover showing live connection status, tool count, Reconnect, Trace, and one-click Insert or Attach instructions even while the sidebar is hidden.
- Read-only Automation Trace viewer (toolbar icon or Options -> Open Trace) that lets you inspect each step and copy a redacted diagnostic report.
- Built-in adapter health checks that pause only affected automation when a website changes its controls and explain how to recover.

How to use it:
1. Install Dreamwalk MCP and start the local Dreamwalk proxy on your computer: `npx -y dzungphieuluuky/dreamwalk-mcp`
2. Open a supported AI chat site. Hover the MCP button beside the message box and click Insert (or Attach) to add tool instructions.
3. Ask the assistant to run a local task, inspect the generated tool card, and click Run.
4. Review the output and insert or attach it back into the chat when ready.

Privacy and control:
Dreamwalk runs locally against your own proxy server. Your chat messages, tool arguments, and tool results stay between your browser, your local machine, and the AI chat site you actively use. You control which tools are enabled and whether automation is turned on.

Support and source code:
https://github.com/dzungphieuluuky/dreamwalk-mcp

**Category** `[REQUIRED]`
Developer Tools

**Single Purpose** `[REQUIRED]`
Connects supported AI chat websites to a user's local Model Context Protocol (MCP) server so tool calls can be inspected, executed, and returned to the chat.

**Primary Language** `[REQUIRED]`
English

## Graphics & Assets

| Asset | Dimensions | Status | Filename |
|-------|-----------|--------|----------|
| Store Icon `[REQUIRED]` | 128×128 PNG | ✅ Ready | `store-assets/icon-128.png` |
| Screenshot 1 `[REQUIRED]` | 1280×800 PNG | ✅ Ready | `store-assets/screenshot-1-popover-1280x800.png` |
| Screenshot 2 `[RECOMMENDED]` | 1280×800 PNG | ✅ Ready | `store-assets/screenshot-2-card-dark-1280x800.png` |
| Screenshot 3 `[RECOMMENDED]` | 1280×800 PNG | ✅ Ready | `store-assets/screenshot-3-countdown-1280x800.png` |
| Small Promo Tile `[RECOMMENDED]` | 440×280 PNG | ✅ Ready | `store-assets/promo-small-440x280.png` |
| Social OG Image (Homepage / X) | 1280×640 PNG | ✅ Ready | `store-assets/og-social-1280x640.png` |

## Permissions Justification

| Permission | Type | Justification |
|------------|------|---------------|
| `storage` | permissions | Stores user preferences (sidebar visibility, automation toggles, prompt mode, tool enablement, and local proxy endpoint) and persistent execution records to prevent duplicate tool runs across reloads. |
| `clipboardWrite` | permissions | Copies generated MCP instructions, tool call results, and redacted Trace diagnostics to the clipboard when the user clicks Copy. |
| `tabs` | permissions | Supports the optional Tabs context picker, page capture shortcut (`Alt+Shift+A`), and browser-bridge destination selection when explicitly enabled by the user. |
| `scripting` | permissions | Reads page content for the user-initiated Tabs context picker and page capture shortcut when the user selects a tab to share with their AI chat. |
| `activeTab` | permissions | Grants temporary access to the active tab when the user invokes the page capture shortcut (`Alt+Shift+A`) or clicks the extension toolbar icon. |
| `alarms` | permissions | Schedules periodic maintenance tasks such as optional connection checks without keeping background processes running continuously. |
| `sidePanel` | permissions | Displays the read-only Automation Trace inspector side panel when the user clicks the extension toolbar icon, Trace button, or Options -> Open Trace. |
| `nativeMessaging` | optional_permissions | Requested only if the user explicitly opts into the optional local native messaging bridge instead of the standard localhost proxy. |
| `<all_urls>` | optional_host_permissions | Requested only if the user explicitly grants access to additional sites for the optional Tabs picker or page capture feature. |
| Supported AI chat domains (`chatgpt.com`, `chat.openai.com`, `claude.ai`, `gemini.google.com`, `aistudio.google.com`, `perplexity.ai`, `grok.com`, `x.com`, `twitter.com`, `openrouter.ai`, `chat.deepseek.com`, `t3.chat`, `chat.mistral.ai`, `github.com`, `copilot.github.com`, `kimi.com`, `kimi.ai`, `chat.z.ai`, `chat.qwen.ai`, `kagi.com`, and `www.google.com/search`) | host_permissions | Needed solely to display the MCP button, turn assistant tool calls into inspectable cards, and insert or attach user-approved tool results on those AI chat websites. |

## Privacy & Data Use

### Data Collection

**Does the extension collect user data?** No (for Dreamwalk servers). Local preferences and execution records stay on the user's device; tool arguments/results go only to the user's own local proxy and the AI chat site they actively use.

| Data Type | Collected? | Transmitted Off-Device? | Purpose | Shared with Third Parties? |
|-----------|-----------|------------------------|---------|---------------------------|
| Personally identifiable info | No | No | — | No |
| Health info | No | No | — | No |
| Financial info | No | No | — | No |
| Authentication info | No | No | — | No |
| Personal communications | No | No | — | No |
| Location | No | No | — | No |
| Web history | No | No | — | No |
| User activity | No | No | — | No |
| Website content | No (stays local) | Only when user explicitly inserts/attaches a result or tab into their AI chat | Core user-initiated MCP workflow | No (no Dreamwalk-owned servers) |

### Remote Code Certification
- **Does the extension use remote code?** No. All scripts and WebAssembly modules are bundled inside the extension package.

### Data Use Certification
- [x] Data is NOT sold to third parties
- [x] Data is NOT used for purposes unrelated to the extension's core functionality
- [x] Data is NOT used for creditworthiness or lending purposes

## Privacy Policy

**Privacy Policy URL** `[REQUIRED]`
https://dzungphieuluuky.github.io/dreamwalk-mcp/privacy.html

## Distribution

- **Visibility:** Public
- **Regions:** All regions

## Developer Info

- **Publisher Name:** dzungphieuluuky
- **Contact Email:** *(add your verified CWS developer email before submitting)*
- **Support URL:** https://github.com/dzungphieuluuky/dreamwalk-mcp/issues
- **Homepage URL:** https://dzungphieuluuky.github.io/dreamwalk-mcp/

## Version History

| Version | Date | Changes | Status |
|---------|------|---------|--------|
| 0.8.0 | 2026-12-22 | Built-in zero-dependency proxy, duplicate execution protection, unified automation state machine, adapter health recovery, live card risk badges & cancellable countdowns, self-sufficient popover status bar, hidden-sidebar Insert/Attach, lazy-mounted sidebar, delegated events, exact icons (`16/34/48/128`), removed dead cover images and `google-analytics.com` host permission. | Ready to submit |
