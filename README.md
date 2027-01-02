# Dreamwalk MCP

[![Latest Release](https://img.shields.io/github/v/release/dzungphieuluuky/dreamwalk-mcp)](https://github.com/dzungphieuluuky/dreamwalk-mcp/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/dzungphieuluuky/dreamwalk-mcp/total)](https://github.com/dzungphieuluuky/dreamwalk-mcp/releases)
[![Stars](https://img.shields.io/github/stars/dzungphieuluuky/dreamwalk-mcp?style=flat)](https://github.com/dzungphieuluuky/dreamwalk-mcp/stargazers)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Build Extension](https://github.com/dzungphieuluuky/dreamwalk-mcp/actions/workflows/build-zip.yml/badge.svg?branch=main)](https://github.com/dzungphieuluuky/dreamwalk-mcp/actions/workflows/build-zip.yml)

**Dreamwalk MCP — a Chrome & Brave extension that runs local [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) tools inside ChatGPT, Claude, Gemini, Google AI Studio, DeepSeek, and 15+ AI chat websites, with inspectable, guarded tool calls.** Every tool call becomes an inspectable card inside the chat: review the arguments, run it manually or with guardrails, and decide what goes back to the model.

> [!WARNING]
> The launcher includes built-in, zero-dependency `read`, `edit`, and `sh` tools out of the box. They run with your user permissions and can read and change files and run commands. Pass `--no-builtin` to disable them. See [Security model](#privacy-security-and-permissions).

- **Zero-dependency built-in proxy:** Run `npx -y dzungphieuluuky/dreamwalk-mcp` to serve Streamable HTTP at `http://localhost:3006/mcp`.
- **Safe & transparent execution:** Live risk badges (`Read-only`, `Modifies state`, `Shell command`), cancellable countdowns, a persistent duplicate-execution ledger across restarts, opt-in Command Guardrail, and a redacted Trace inspector. Automation always starts paused when opening or reloading a chat so old tool calls never auto-run — click **Run** on any tool card to start the auto chain for that conversation.
- **Fast & lightweight:** Works across 15+ AI chat sites with a lazy-mounted sidebar, delegated card events, and one-click **Insert / Attach** straight from the **MCP** hover menu.

[Homepage](https://dzungphieuluuky.github.io/dreamwalk-mcp/) · [Preview](#preview) · [Quick start](#quick-start) · [Automation](#automation-and-approvals) · [Configuration](#configure-the-proxy) · [Privacy Policy](https://dzungphieuluuky.github.io/dreamwalk-mcp/privacy.html) · [Development](#development)

<details>
<summary>Contents</summary>

- **User guide:** [Preview](#preview) · [Quick start](#quick-start) · [Automation and approvals](#automation-and-approvals) · [Privacy, security, and permissions](#privacy-security-and-permissions) · [Configure the proxy](#configure-the-proxy) · [Supported chat sites](#supported-chat-sites) · [FAQ & troubleshooting](#faq--troubleshooting)
- **Reference:** [Browser access and privacy](#browser-access-and-privacy) · [Automation trace](#automation-trace) · [Tool call format](#tool-call-format)
- **Develop:** [Development](#development) · [Tests](#tests) · [License and credits](#license-and-credits)

</details>

## Preview

**First run, end to end** — type a request, review the tool card, click **Run**, insert the result:

![Demo: type a request in the chat, the assistant returns a sample.echo tool card with a Read-only badge, click Run to execute it, then Insert the result into the composer and send](assets/demo-first-run.gif)

*Recorded on a simulated chat page with the real extension and a real local proxy. The sample `echo` tool stands in for your MCP tools. Re-record with `DW_DEMO=1` — see [tests/brave/demo-record.spec.ts](tests/brave/demo-record.spec.ts).*

| Self-sufficient MCP popover | Live tool card (dark mode) | Cancellable countdown |
| --- | --- | --- |
| ![MCP popover showing Connected status, tool count, Reconnect, Trace, and Insert/Attach](assets/screenshots/popover.png) | ![Dark mode tool card with Read-only risk badge and Completed status](assets/screenshots/card-dark.png) | ![Auto-run countdown progress bar with one-click Cancel button](assets/screenshots/countdown.png) |

Dreamwalk is a bridge between three parts. The chat site never runs commands itself.

```mermaid
flowchart LR
  chat[AI chat website] --> ext[Extension: tool cards + guardrail]
  ext -->|localhost :3006| proxy[Built-in zero-dependency proxy]
  proxy --> servers[Your local MCP servers]
  servers --> proxy
  proxy --> ext
  ext -->|Insert / Attach, after your approval| chat
```

## Quick start

Works in about 2 minutes. You need Chrome, Brave, or Edge, Node.js 22.12 or newer, and Git. The three steps below are the whole setup. Optional token, port, and transport detail lives in [Configure the proxy](#configure-the-proxy).

### 1. Load the extension

Download the extension ZIP from the [latest GitHub Release](https://github.com/dzungphieuluuky/dreamwalk-mcp/releases/latest) and extract it. (If no release ZIP is published yet, you can grab a build artifact from [extension builds on `main`](https://github.com/dzungphieuluuky/dreamwalk-mcp/actions/workflows/build-zip.yml?query=branch%3Amain) while signed into GitHub, or build from source in [Development](#development).)

1. Open `brave://extensions` or `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select the extracted folder containing `manifest.json`. For a local build, select `dist/`.
3. Open a [supported chat site](#supported-chat-sites) or reload an existing chat tab.

### 2. Start the local proxy

Install Node.js 22.12 or newer and Git. The built extension and local proxy run on Linux, macOS, and Windows (Windows `.cmd`/`.bat` shims such as `npx.cmd` are resolved automatically). Run this command in a terminal from any directory.

```sh
npx -y dzungphieuluuky/dreamwalk-mcp
```

The launcher starts Dreamwalk's built-in Streamable HTTP proxy at `http://localhost:3006/mcp`. Leave the terminal open. Press **Ctrl+C** in that terminal to stop the proxy.

For a local proxy started with `--token` or `DREAMWALK_TOKEN`, open extension Options → MCP server, enter the matching URL and transport, fill in **Proxy token**, and save. The token is tied to that exact loopback URL for the browser session. Clear the field and save to remove it. The extension sends the token in a Bearer header. Remote servers require `https://`.

### 3. Connect and run a first command

1. Click **MCP** beside the message box to see the live connection status (`Connected · N tools`) and **Reconnect** without opening the sidebar. Opening the sidebar (**Show Sidebar**) is optional—use it anytime to browse/toggle tools or change **Server settings** (Streamable HTTP at `http://localhost:3006/mcp`).
2. Start a new chat. Hover **MCP** beside the message box and click **Insert** (or **Attach**) to add the tool instructions—this works immediately even while the sidebar is hidden. Add the following request and send the message.

   > Use the local terminal to print “Hello from Dreamwalk” and wait for the result.

3. Expand the tool card in the assistant's reply. Check the risk badge and that the command only prints the greeting, then click **Run**.
4. Review the result. Choose **Insert** to add the output to your draft or **Attach File** to upload it on sites that support attachments. Send the message when you're ready.

The starter configuration includes `dreamwalk.read`, `dreamwalk.edit`, `dreamwalk.search`, and `dreamwalk.sh`. The **Tools** list can contain more tools than the model sees in that prompt. Insert the instructions again when you start a new conversation or change the available tools.

## Privacy, security, and permissions

### Privacy — local by default

Dreamwalk has no servers of its own. Tool arguments and results go only to the local proxy and MCP servers you configure, and to the AI chat site in the tab you are using.

| Data | Leaves your device? | When |
| --- | --- | --- |
| Messages and results you send in the chat | Yes — to that AI chat site | Only when you insert, attach, and send them |
| Tool arguments and results | No — local proxy and your MCP servers only | When a tool runs |
| Preferences and execution records | No — stored locally in the browser | Never |
| Proxy token | To your proxy only, bound to its exact loopback URL | When the proxy is started with a token |
| Usage statistics | Only in builds configured for PostHog or Google Analytics | Feature counts and error categories; opt out in Options |

See [Browser access and privacy](#browser-access-and-privacy) and the [Privacy Policy](https://dzungphieuluuky.github.io/dreamwalk-mcp/privacy.html) for the full policy.

### Security model

| Boundary | Default rule | Your control |
| --- | --- | --- |
| Proxy listener | Localhost only (`http://localhost:3006`) | Remote servers require `https://` or `wss://`; add `--token` for bearer auth |
| Extension code | No remote code; Content Security Policy allows only bundled scripts (`script-src 'self'`) | Load unpacked builds run the same bundled code |
| Automation | All switches off; restored calls stay paused until you click **Run** | Enable per site in the MCP popover |
| Shell commands | Run without manual approval by default. Turn Command Guardrail on to check commands; risky or unrecognized commands then need approval. | Turn the guardrail on per tab |
| Unknown outcomes | Never retried automatically after a disconnect or timeout | Two-step **Confirm rerun** after you check for partial effects |
| Built-in tools | `read`, `edit`, and `sh` run with your user permissions | Pass `--no-builtin` to disable them |
| Duplicate execution | A persistent ledger blocks replay across reloads and restarts | Inspect outcomes in [Automation trace](#automation-trace) |

Report a vulnerability privately — see [SECURITY.md](SECURITY.md). Do not open a public issue with exploit details.

### Permissions — why your browser asks

| Permission | Required? | Why |
| --- | --- | --- |
| `storage` | Required | Preferences, tool enablement, proxy endpoint, and persistent execution records |
| `clipboardWrite` | Required | Copy instructions, results, and redacted Trace diagnostics when you click **Copy** |
| `tabs` | Required | Tabs picker, page capture shortcut, and bridge destination selection you enable |
| `scripting` | Required | Read page content for the Tabs picker and page capture you initiate |
| `activeTab` | Required | Temporary access when you invoke page capture (`Alt+Shift+A`) |
| `alarms` | Required | Periodic maintenance such as connection checks |
| `sidePanel` | Required | Open the Trace panel beside the chat; falls back to a Trace tab where unavailable |
| `nativeMessaging` | Optional | Only if you opt into the local native messaging bridge |
| `<all_urls>` | Optional host permission | Only if you grant access to additional sites for Tabs or page capture |
| Supported chat sites (host permissions) | Required | Show the MCP button, render tool cards, and insert approved results on those sites only |

## Automation and approvals

Open **MCP** beside the message box. All automation switches (**Auto Execute**, **Auto Attach**, **Auto Submit**, and **Auto Discovery**) and **Command Guardrail** start **off**, and the sidebar starts hidden.

| Control | What happens when enabled |
| --- | --- |
| **Auto Execute** | Runs eligible tool calls as the assistant finishes writing them. Calls that need approval wait for **Run**. |
| **Auto Attach** | Adds tool results and errors to the composer using the selected result delivery mode. |
| **Auto Submit** | Sends the results when the chat is ready. Requires **Auto Attach**. An unsent draft or an edit during the delay prevents automatic submission. |
| **Command Guardrail** | Opt-in manual approval. When on, Auto Execute runs only checked `start_process` and `sh` commands; a risky or unrecognized step sends the entire command block to manual review. When off (default), no manual approval is required. |

Before the first **Run**, Dreamwalk can request a correction for an invalid `@@DW_CALL` header when **Auto Execute** and **Auto Attach** are enabled. The latest reply must use the current session token and include the closing marker. **Auto Submit** controls whether the request is sent. Corrected commands still wait for **Run**.

Choose **Settings → Result delivery** in the sidebar. **Adaptive** (default) skips uploads for text results up to 4 KiB (4,096 UTF-8 bytes) and attaches larger results. **Attachment** uploads files where supported, with a text fallback. **Inline** prefers text even for larger results, subject to existing output limits. Manual **Insert** and **Attach File** actions stay independent.

For a first session, leave automation off. To review the output before it goes to the AI provider, keep **Auto Submit** off. If the output may contain private data, keep **Auto Attach** off too. Uploads can happen before you press Send.

**Command Guardrail** is opt-in per site and tab. Turning it on applies to the current site in the current tab and survives reloads until you turn it back off (which asks for confirmation) or close the tab. Other tabs keep their own settings. Turning the guardrail off does not enable Auto Execute. Auto Execute and tool enablement still apply.

The guardrail checks command syntax. A build, test or project check can pass that check and still change files. Dreamwalk labels those calls **Shell command** and asks for approval before repeating them automatically. Review unfamiliar projects before allowing automatic execution.

For other tools, **Read-only** reflects the discovery hints supplied by the server. **Action** means the effect is unknown. A manual approval applies once to the reviewed tool and arguments in the current tab and connection. If they change, review the call again.

- **Duplicate execution protection:** Persistent execution records survive page reloads and service worker restarts. Repeated model-generated mutating commands require manual approval. Calls with unknown outcomes (for example after a disconnect, timeout, or worker restart mid-call) are never auto-retried and require two-step confirmation (**Confirm rerun**) before running again.
- **Adapter health & recovery:** When a chat website changes its controls or shows a restriction (such as a CAPTCHA, sign-in gate, or read-only conversation), Dreamwalk pauses only the affected automation capabilities and shows recovery guidance with a **Re-check page controls** button in the **MCP** popover.

## Preview context cleanup in Google AI Studio

In a saved conversation on `aistudio.google.com`, open **MCP Settings → Context management**. Enter a trigger and a lower target in tokens. For example, use 250,000 and 200,000. Choose how many recent exchanges to keep (five by default) and select **Preview cleanup**. A successful preview saves these numbers. The preview may briefly scroll to load older turns.

Dreamwalk lists up to three exchanges, oldest first, with the number of parts in each. It keeps the first exchange, recent history, system instructions and pinned content. If it cannot verify the counter, history or parts, check the conversation and preview again. Changing settings or conversations invalidates the preview.

**This release only previews cleanup.** AI Studio removes individual parts from saved history immediately. Dreamwalk cannot undo a deletion. If a manual deletion is interrupted, inspect the remaining parts before continuing.

## Configure the proxy

The [launcher](scripts/dreamwalk.mjs) reuses the home configuration on subsequent runs. Edit it and restart the proxy to change servers. The starter file enables the four built-in tools. This example adds Desktop Commander and pins one tool in the prompt.

```json
{
  "eagerTools": ["desktop-commander.start_process"],
  "mcpServers": {
    "desktop-commander": {
      "command": "npx",
      "args": ["-y", "@wonderwhy-er/desktop-commander@0.3.6", "--no-onboarding"]
    }
  }
}
```

With built-ins active, the first `tools/list` page contains the four Dreamwalk tools plus exact, fully qualified names from `eagerTools`. Omit the array or use `[]` to defer all upstream tools. Clients follow `nextCursor` for the remaining definitions. The extension keeps enabled tools available through `tool_lookup` and `get_tool_schema`. Pinning does not grant permission to run a tool. With built-ins disabled, omit `eagerTools` to keep the existing upstream-only catalog.

To use an existing file without creating the starter file, pass `--config`. The default home configuration restricts HTTP CORS to extension origins. With an explicit config, pass that restriction yourself.

```sh
npx -y dzungphieuluuky/dreamwalk-mcp --config ./config.json --cors "/^(chrome|moz)-extension:/"
```

### Tool and prompt names

Use the full name shown by the proxy, such as `lab.team.echo` for tool `echo` on server `lab.team`. A short name works when it identifies one listed member. An exact public name takes priority.

If two servers advertise the same full tool name, prompt name or resource URI, the proxy hides the conflicting entries and rejects requests for that key. For example, server `lab` with tool `team.echo` collides with server `lab.team` with tool `echo`. Rename one server in the configuration and restart the proxy. For duplicate resource URIs, change the URI upstream or disconnect one provider.

### Connection types

Choose **Streamable HTTP** and enter `http://localhost:3006/mcp` as the **Server URI**. This is the only supported transport. The launcher selects it automatically.

The proxy gives servers up to 250 ms to join the first catalog. Slower servers continue connecting in the background. If a tool is missing, check the server status in the dashboard and refresh **Tools** after it connects.

If port 3006 is busy, add `--port 3007` and change the port in the sidebar too. Run `npx -y dzungphieuluuky/dreamwalk-mcp --help` for all proxy options. Keep the listener on localhost.

### Terminal logs

The default view shows the endpoint, connected servers, tool counts and timed calls. Add `--verbose` for proxy settings and RPC timings or `--quiet` for warnings and errors only. Set `NO_COLOR=1` to disable color. Dreamwalk writes these logs to stderr and leaves tool arguments and results out of the call summary.

Routine requests such as `tools/list` and `resources/list` stay hidden by default. Run `node scripts/dreamwalk.mjs --verbose` from this checkout to see one line per completed request, including numeric request IDs and list counts.

```text
  11:04:12  RPC      #140  tools/list  ·  25 tools                     2ms
  11:04:12  RPC      #141  resources/list  ·  0 resources              1ms
```

Dreamwalk's built-in proxy logs only sanitized event summaries to stderr without tool arguments, results, or raw JSON-RPC traffic.

The optional [native and authenticated loopback bridge](apps/native-host/README.md) has its own configuration. The standard setup above needs neither.

## Supported chat sites

Dreamwalk has adapters for the following sites. Capabilities depend on each site's composer, so the matrix distinguishes what Brave tests verified on simulated pages from adapter profiles that ship but are not yet Brave-verified for that site. Kagi Assistant is not supported: its adapter was dropped during the declarative-adapter unification, and the leftover host matches were removed.

Legend: ✓ verified on a simulated page in Brave with a real local proxy · ◐ adapter profile shipped, not yet Brave-verified for this site · ✗ not available

| Site | Cards | Insert | Attach | Auto-submit | Page capture destination |
| --- | --- | --- | --- | --- | --- |
| [ChatGPT](https://chatgpt.com/) | ✓ | ✓ | ✓ | ✓ | ✓ |
| [Claude](https://claude.ai/) | ✓ | ✓ | ◐ | ✓ | ◐ |
| [DeepSeek](https://chat.deepseek.com/) | ✓ | ✓ | ◐ | ✓ | ◐ |
| [Google AI Studio](https://aistudio.google.com/) | ✓ | ◐ | ✓ | ✓ | ◐ |
| [Gemini](https://gemini.google.com/) | ✓ | ◐ | ◐ | ✓ | ◐ |
| [Google Search AI Mode](https://www.google.com/search?udm=50) | ✓ | ✓ | ✓ | ✓ | ✗ |
| [GitHub Copilot](https://github.com/copilot) (`/copilot` only) | ◐ | ◐ | ◐ | ◐ | ◐ |
| [Perplexity](https://www.perplexity.ai/) | ◐ | ◐ | ◐ | ◐ | ◐ |
| [Grok](https://grok.com/) and [Grok on X](https://x.com/i/grok) | ◐ | ◐ | ◐ | ◐ | ◐ |
| [OpenRouter Chat](https://openrouter.ai/chat) | ◐ | ◐ | ◐ | ◐ | ◐ |
| [T3 Chat](https://t3.chat/) | ◐ | ◐ | ◐ | ◐ | ◐ |
| [Mistral](https://chat.mistral.ai/) | ◐ | ◐ | ◐ | ◐ | ◐ |
| [Kimi](https://www.kimi.com/) | ◐ | ◐ | ◐ | ◐ | ◐ |
| [Qwen Chat](https://chat.qwen.ai/) | ◐ | ◐ | ◐ | ◐ | ◐ |
| [Z.ai](https://chat.z.ai/) | ◐ | ◐ | ◐ | ◐ | ◐ |

### Supported browsers

| Browser | Install | Status |
| --- | --- | --- |
| Brave | Release ZIP, Load unpacked | ✓ Verified — the Brave test suite runs in Brave |
| Chrome | Release ZIP, Load unpacked | ✓ Same Chromium build; not yet verified in Chrome itself |
| Edge | Release ZIP, Load unpacked | ◐ Same Chromium build; not yet verified |
| Firefox | XPI attached to releases (temporary load until signed) | ◐ Build and manifest verified for v0.10.5; runtime not yet verified |
| Safari | — | ✗ No build |

In Google Search AI Mode, look for **MCP** next to **+**. Ordinary Search stays inactive. After a reload, restored calls are available to run manually. Submit a new prompt to resume automatic calls. For hands-free delivery, enable **Auto Execute**, **Auto Attach** and **Auto Submit**. If Dreamwalk cannot confirm an upload, check the file preview before sending or retrying.

If AI Mode repeats a literal command inside one block, Dreamwalk rejects the block. With **Auto Submit** on and an empty composer, Dreamwalk can ask once for a clean replacement when both copies match. The reminder contains no command text. The replacement must match the original tool and call ID and still goes through command approval. Conflicting copies, drafts and attachments stop automatic recovery.

Tests used simulated Google Search and AI Mode pages, including the composer and upload picker, with a real local MCP proxy. A live signed-in Google response was not verified. File uploads recognize **Add files** in English and **Thêm tệp** in Vietnamese. AI Mode is unavailable as a Browser Bridge destination because it shares a hostname with ordinary Search.

## Browser access and privacy

- **Local tools.** The chat site receives your messages and any results you insert and send or upload. Check output for credentials, personal data and private source code before sharing it.
- **Tabs and page capture.** Use **Tabs** to select browser context. The default page capture shortcut is **Alt+Shift+A**. In the extension options, choose the destination and whether to send right away. **Browser access** has independent controls for reading and controlling tabs, plus a **Blocked sites** list.
- **Usage statistics.** Builds configured for PostHog or Google Analytics can report a random installation ID, version, browser, operating system, supported site, feature counts, connection status and error categories. The [telemetry code](chrome-extension/utils/telemetry.ts) excludes chat text, tool arguments and results. Unpacked builds skip reporting unless telemetry debugging is enabled. To opt out, disable **Share anonymous usage statistics** in the extension options.

## Automation trace

Choose **Options → Open Trace** or click **Trace** in the **MCP** popover to inspect recent calls and copy diagnostics for a selected turn. If the side panel is unavailable, Trace opens in a separate tab.

Each tool card shows progress through parsing, permissions, dispatch, execution, and processing.

- **Blocked** means a check stopped the call. For a manual approval request, review the original card.
- **Execution in progress** means the call is still awaiting a result. Wait for it to finish. If another card requires approval, review that card separately.
- **Execution failed** means a tool returned an error. Check for partial effects before taking further action.
- **Execution unknown** means Dreamwalk cannot confirm the outcome. Dispatch alone does not prove the proxy received the command. Check the proxy or actual effects before doing anything that could duplicate work.
- **Execution succeeded** means the tool returned successfully. Check the attachment and the conversation separately. An upload attempt or Send click cannot confirm delivery.
- **Delivery** requires a cleared composer and a new user message or a fresh busy signal from the host. If Dreamwalk cannot verify both, check the conversation before sending anything again. Dreamwalk only replaces repeated output with a reference after it observes a confirmed submission in the same conversation.

Use **Options → Open Dashboard** for live proxy activity. The proxy `/dashboard` logs sanitized event summaries without chat text, commands, arguments, or raw results.

**Model call error rate** shows the fraction of checked model calls with malformed blocks, unknown tool names, or invalid arguments after automatic corrections. It includes automatic calls, the first Run on a generated card, and each checked batch item. Reruns and direct sidebar calls are excluded. A valid call still counts as valid if a command fails, a dependency is missing, or tests fail. The separate **Error rate** tracks tool and RPC failures. Model counts start when the updated extension and proxy are connected.

**Estimated tokens** adds confirmed prompt text, Dreamwalk tool-result text files, and observed assistant replies. Raw tool traffic is tracked separately. Repeated history, hidden reasoning, and other uploads are outside the estimate.

## Known limitations

| Site or page | Limitation | Workaround |
| --- | --- | --- |
| Any chat site | If the site changes its page controls, affected automation pauses | Click **Re-check page controls** in the MCP popover; manual **Run** still works |
| Google AI Studio | Context cleanup is preview-only; Dreamwalk cannot undo a manual deletion | Inspect the remaining parts before continuing |
| Google Search AI Mode | Needs the visible AI Mode composer; restored calls wait for a new prompt | Submit a new prompt to resume automatic calls |
| File upload pickers | Upload labels recognized in English and Vietnamese only | Attach the downloaded result file manually |
| Google Search AI Mode | A live signed-in Google response was not verified; tests used simulated pages with a real local proxy | Report differences via [Issues](https://github.com/dzungphieuluuky/dreamwalk-mcp/issues) |

## FAQ & troubleshooting

Common questions: Can the chat run my local tools? Only after you click **Run** (or enable Auto Execute). Will results auto-send? Only with Auto Attach and Auto Submit on. Can a call run twice? The execution ledger blocks replays; unknown outcomes need **Confirm rerun**. Why unpacked load instead of a store? No store listing is published yet — see [Quick start](#quick-start).



| Symptom | What to check |
| --- | --- |
| MCP button missing in Google Search AI Mode | Confirm the **Ask anything** composer is visible on `www.google.com`. If you rebuilt the unpacked extension, open `brave://extensions` or `chrome://extensions`, click **Reload** on Dreamwalk MCP, then refresh the AI Mode tab. Look beside **+**. |
| No sidebar or MCP button | The sidebar starts hidden by default—hover **MCP** beside the message box and click **Show Sidebar**. If the **MCP** button is missing, confirm the extension is enabled, check that the site is supported, and reload the chat tab. |
| Page control not found or website restricted | Open the **MCP** popover to see which capability was paused. Clear any sign-in gate or verification challenge, then click **Re-check page controls**. Manual **Run** and copying results still work while affected automation is paused. |
| Disconnected | Check the terminal for startup errors. Verify the transport, port and path, then click **Save & Reconnect**. |
| Connected but no terminal tool | Check which configuration file the proxy loaded. Search **Tools** for `dreamwalk.sh` or your configured `start_process` tool and check its switch. Restart the proxy after editing the file. |
| The assistant replies with text instead of a card | Use **MCP → Copy** to paste the full instructions into the chat and request a fresh, complete call. Check the [example](#tool-call-format) below. |
| A tool is disabled after upgrading | Dreamwalk now includes the effect hints from discovery when checking a saved definition. An older fingerprint may differ. Review that tool in **Tools** before enabling it again. |
| A call needs approval | Expand the card and review the whole command before clicking **Run**. Check tool and bridge permissions if it remains blocked. |
| Result was not sent | Look for an existing draft, an upload error or an ongoing reply. Review the card and composer before retrying. If the tool already ran, reuse its result to avoid repeating the action. |

## Tool call format

The model receives the formatting rules in the initial instructions. Normal result messages use a short reminder. If formatting drifts, Dreamwalk can add a targeted correction.

Here is an example assistant reply for a shell command. Use the exact tool name and session token from your instructions.

~~~text
@@DW_CALL DEMO01 {"id":1,"tool":"dreamwalk.sh","timeout_ms":30000}
printf '%s\n' 'Hello from Dreamwalk'
@@DW_END DEMO01 1
~~~

Wrap the envelope inside a `~~~text` code fence (use 4+ tildes if the payload contains `~~~`, or `"encoding":"base64"` when needed). Put `@@DW_END <token> <id>` alone on its line with matching positive integer ID, then close the fence and wait for the result before sending another call.

## Development

Use Node.js 24 (see [`.nvmrc`](.nvmrc)), Git and pnpm 9.15.1. On Windows, building from source requires Git Bash or WSL because the build scripts invoke `bash`. See [CONTRIBUTING.md](CONTRIBUTING.md) for prerequisites, test workflow, and reporting rules. From a terminal, run the following commands.

```sh
git clone https://github.com/dzungphieuluuky/dreamwalk-mcp.git
cd dreamwalk-mcp
corepack enable
pnpm install --frozen-lockfile
pnpm build:chrome
```

Load `dist/` as described in [Quick start](#quick-start). After rebuilding, reload the extension and refresh any open chat tabs.

| Command | Purpose |
| --- | --- |
| `pnpm dev` | Watch extension sources during development |
| `pnpm build:chrome` / `pnpm build:firefox` | Build the selected browser target in `dist/` |
| `pnpm zip` / `pnpm zip:firefox` | Create a ZIP or XPI in `dist-zip/` |
| `pnpm typecheck` | Check the root project and workspace packages |
| `pnpm check:bundle` | Check bundle sizes after a production build |

### Tests

```sh
pnpm exec playwright install chromium
pnpm test
pnpm test:brave
```

`pnpm test:brave` rebuilds the extension and runs [Playwright scenarios](tests/brave/) in temporary Brave profiles. Set `BRAVE_PATH` if the executable is outside `/usr/bin/brave-browser`. The suite uses simulated chat pages and a real local proxy with harmless test tools. It needs no AI account.

Look in `test-results/brave/` for screenshots, call logs and failure traces. To keep evidence across runs, choose a new output directory each time. For example, after building the extension, run the seven-turn calculator test with the following command.

```sh
pnpm exec playwright test --config tests/brave/playwright.config.ts --grep calculator --output=artifacts/ui-ux/calculator
```

For additional coverage, set `DW_MATRIX=1` for all zoom and theme combinations, `DW_STRESS=1` for concurrency and recovery tests, or `DW_SOAK=1` for the 30-minute delivery test. Set `DW_AUDIT` to the path of a local `axe.min.js` to run accessibility and simulated adapter checks.

## License and credits

**Community:** [Issues](https://github.com/dzungphieuluuky/dreamwalk-mcp/issues) for bugs and broken site adapters · [Releases](https://github.com/dzungphieuluuky/dreamwalk-mcp/releases) for changelogs and [Watch](https://github.com/dzungphieuluuky/dreamwalk-mcp/releases) for release notifications · [CONTRIBUTING.md](CONTRIBUTING.md) to build and test · [SECURITY.md](SECURITY.md) to report vulnerabilities privately · [Privacy Policy](https://dzungphieuluuky.github.io/dreamwalk-mcp/privacy.html)

Dreamwalk MCP builds on MCP SuperAssistant by [Saurabh Patel](https://github.com/srbhptl39) and the [Chrome Extension Boilerplate](https://github.com/Jonghakseo/chrome-extension-boilerplate-react-vite). See the [MIT license](LICENSE) for copyright and terms.
