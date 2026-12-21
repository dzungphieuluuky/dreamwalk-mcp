# Dreamwalk MCP

Dreamwalk connects AI chat websites to [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) tools on your computer. The browser extension turns a tool call in an assistant reply into a card. You can inspect the arguments, run the tool and decide what to share back with the chat.

The extension and the local proxy are separate. **Install the extension once, then start the proxy whenever you want to use local tools.** You can use the sidebar to check the connection and choose which tools are available.

[Quick start](#quick-start) · [Automation](#automation-and-approvals) · [Configuration](#configure-the-proxy) · [Troubleshooting](#troubleshooting) · [Development](#development)

## Quick start

### 1. Load the extension

For Brave or Chrome, download the build artifact from a successful [extension build on `main`](https://github.com/dzungphieuluuky/dreamwalk-mcp/actions/workflows/build-zip.yml?query=branch%3Amain) and extract it. If you prefer to build from source, follow [Development](#development).

1. Open `brave://extensions` or `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select the extracted folder containing `manifest.json`. For a local build, select `dist/`.
3. Open a [supported chat site](#supported-chat-sites) or reload an existing chat tab.

### 2. Start the local proxy

Install Node.js 22.12 or newer and Git. Run this command in a terminal from any directory.

```sh
npx -y dzungphieuluuky/dreamwalk-mcp
```

Leave the terminal open. The default endpoint is `http://localhost:3006/sse`. Press **Ctrl+C** in that terminal to stop the proxy.

> **Before your first run**
>
> The launcher creates `~/.dreamwalk/config.json` with [Desktop Commander](https://github.com/wonderwhy-er/DesktopCommanderMCP) enabled. It can read and change files and run commands with your user permissions. To choose your own servers from the start, [supply a configuration file](#configure-the-proxy) instead.

### 3. Connect and run a first command

1. Expand the **Dreamwalk MCP** sidebar. If it shows **Disconnected**, click **Reconnect**. To change the endpoint, open **Server settings**, choose **Server-Sent Events (SSE)**, enter `http://localhost:3006/sse` under **Server URI** and click **Save & Reconnect**.
2. Once the sidebar shows **Connected**, open **Tools** and search for `start_process`. Check that the Desktop Commander tool is enabled.
3. Start a new chat. Click **MCP** beside the message box and choose **Insert** to add the tool instructions. Add the following request and send the message.

   > Use the local terminal to print “Hello from Dreamwalk” and wait for the result.

4. Expand the tool card in the assistant's reply. Check that the command only prints the greeting, then click **Run**.
5. Review the result. Choose **Insert** to add the output to your draft or **Attach File** to upload it on sites that support attachments. Send the message when you're ready.

The generated instructions focus on `start_process`. The **Tools** list can contain more tools than the model sees in that prompt. Insert the instructions again when you start a new conversation or change the available tools.

## Automation and approvals

Open **MCP** beside the message box. The three automation switches start off. **Command Guardrail** starts on.

| Control | What happens when enabled |
| --- | --- |
| **Auto Execute** | Runs eligible tool calls as the assistant finishes writing them. Calls that need approval wait for **Run**. |
| **Auto Attach** | Adds tool results and errors to the composer as files. Text insertion is available as a fallback. |
| **Auto Submit** | Sends the results when the chat is ready. Requires **Auto Attach**. An unsent draft or an edit during the delay prevents automatic submission. |
| **Command Guardrail** | Checks automated `start_process` commands. A risky or unrecognized step sends the entire command block to manual review. |

For a first session, leave automation off. To review the output before it goes to the AI provider, keep **Auto Submit** off. If the output may contain private data, keep **Auto Attach** off too. Uploads can happen before you press Send.

**Turning off Command Guardrail** requires confirmation and applies to the current site in the current tab. The exception survives a reload. Turn the switch back on or close the tab to clear it. Other tabs keep their own settings. Turning the guardrail off does not enable Auto Execute or override disabled tools and bridge permissions.

The guardrail checks command syntax. It cannot tell what a project's build or test scripts will do. Review unfamiliar projects before allowing automatic execution.

## Configure the proxy

The [launcher](scripts/dreamwalk.mjs) reuses the home configuration on subsequent runs. Edit it and restart the proxy to change servers. The starter file looks like this.

```json
{
  "mcpServers": {
    "desktop-commander": {
      "command": "npx",
      "args": ["-y", "@wonderwhy-er/desktop-commander@0.3.6", "--no-onboarding"]
    }
  }
}
```

To use an existing file without creating the starter file, pass `--config`. The default home configuration restricts HTTP CORS to extension origins. With an explicit config, pass that restriction yourself.

```sh
npx -y dzungphieuluuky/dreamwalk-mcp --config ./config.json --cors "/^(chrome|moz)-extension:/"
```

### Connection types

Match **Connection Type** and **Server URI** in the sidebar to the proxy you started. Append the flags below to the launcher command.

| Connection type | Launcher flags | Server URI |
| --- | --- | --- |
| Server-Sent Events (SSE) | Default | `http://localhost:3006/sse` |
| Streamable HTTP | `--outputTransport streamableHttp` | `http://localhost:3006/mcp` |
| WebSocket | `--outputTransport ws` | `ws://localhost:3006/message` |

If port 3006 is busy, add `--port 3007` and change the port in the sidebar too. Run `npx -y dzungphieuluuky/dreamwalk-mcp --help` for all proxy options. Keep the listener on localhost.

### Terminal logs

The default view shows the endpoint, connected servers, tool counts and timed calls. Add `--verbose` for proxy settings and RPC timings or `--quiet` for warnings and errors only. Set `NO_COLOR=1` to disable color. Dreamwalk writes these logs to stderr and leaves tool arguments and results out of the call summary.

Routine requests such as `tools/list` and `resources/list` stay hidden by default. Run `node scripts/dreamwalk.mjs --verbose` from this checkout to see one line per completed request, including numeric request IDs and list counts.

```text
  11:04:12  RPC      #140  tools/list  ·  25 tools                     2ms
  11:04:12  RPC      #141  resources/list  ·  0 resources              1ms
```

The underlying proxy's `--logLevel debug` prints raw traffic that can include sensitive data. Avoid sharing those logs.

The optional [native and authenticated loopback bridge](apps/native-host/README.md) has its own configuration. The standard setup above needs neither.

## Supported chat sites

Dreamwalk has adapters for the following sites. Tool cards, file uploads and automatic submission depend on each site's composer.

- [ChatGPT](https://chatgpt.com/), [Claude](https://claude.ai/), [Gemini](https://gemini.google.com/) and [Google AI Studio](https://aistudio.google.com/)
- [Google Search AI Mode](https://www.google.com/search?udm=50) on `www.google.com` when the AI Mode composer is visible
- [Perplexity](https://www.perplexity.ai/), [Grok](https://grok.com/) and [Grok on X](https://x.com/i/grok)
- [GitHub Copilot](https://github.com/copilot), [OpenRouter Chat](https://openrouter.ai/chat) and [T3 Chat](https://t3.chat/)
- [DeepSeek](https://chat.deepseek.com/), [Mistral](https://chat.mistral.ai/), [Kimi](https://www.kimi.com/), [Qwen Chat](https://chat.qwen.ai/) and [Z.ai](https://chat.z.ai/)

In Google Search AI Mode, look for **MCP** next to **+**. Ordinary Search stays inactive. After a reload, restored calls are available to run manually. Submit a new prompt to resume automatic calls. If Dreamwalk cannot confirm an upload, check the file preview before sending or retrying.

AI Mode was tested with a simulated Google page and a real local MCP proxy. File uploads currently require the English **Add files** menu item. AI Mode is unavailable as a Browser Bridge destination because it shares a hostname with ordinary Search.

## Browser access and privacy

- **Local tools.** The chat site receives your messages and any results you insert and send or upload. Check output for credentials, personal data and private source code before sharing it.
- **Tabs and page capture.** Use **Tabs** to select browser context. The default page capture shortcut is **Alt+Shift+A**. In the extension options, choose the destination and whether to send right away. **Browser access** has independent controls for reading and controlling tabs, plus a **Blocked sites** list.
- **Usage statistics.** Builds configured for PostHog or Google Analytics can report a random installation ID, version, browser, operating system, supported site, feature counts, connection status and error categories. The [telemetry code](chrome-extension/utils/telemetry.ts) excludes chat text, tool arguments and results. Unpacked builds skip reporting unless telemetry debugging is enabled. To opt out, disable **Share anonymous usage statistics** in the extension options.

## Automation trace

Open **Options → Open Trace** to inspect recent activity. Select a turn by site, tab and time. Expand a call for parsing, permissions, dispatch, execution and processing. Batch delivery shows what happened to the results. The settings shown are the ones observed at the time.

- **Blocked** means a check stopped the call. For a manual approval request, review the original card.
- **Execution in progress** means the call is still awaiting a result. Wait for it to finish. If another card requires approval, review that card separately.
- **Execution failed** means a tool returned an error. Check for partial effects before taking further action.
- **Execution unknown** means Trace cannot confirm the outcome. Dispatch alone does not prove the proxy received the command. Check the proxy or actual effects before doing anything that could duplicate work.
- **Execution succeeded** means the tool returned successfully. Check the attachment and the conversation separately. An upload attempt or Send click cannot confirm delivery.

**Copy diagnostics** copies the selected turn to your clipboard with local call and batch numbers. It excludes chat text, commands, tool names, arguments, results, filenames, URLs and raw errors. Trace has no execution controls and sends no reports.

History is limited to 200 events or 96,000 serialized bytes across tabs. It uses browser session storage where available. A worker restart can lose recent events, and a missing event proves nothing about whether a command ran. **Clear history** clears diagnostics across tabs and inspectors. It leaves execution records, approvals, drafts and chat history alone.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| MCP button missing in Google Search AI Mode | Confirm the **Ask anything** composer is visible on `www.google.com`. If you rebuilt the unpacked extension, open `brave://extensions` or `chrome://extensions`, click **Reload** on Dreamwalk MCP, then refresh the AI Mode tab. Look beside **+**. |
| No sidebar or MCP button | Confirm the extension is enabled and reload the chat tab. Check that the site is supported. |
| Disconnected | Check the terminal for startup errors. Verify the transport, port and path, then click **Save & Reconnect**. |
| Connected but no terminal tool | Check which configuration file the proxy loaded. Search **Tools** for `start_process` and check its switch. Restart the proxy after editing the file. |
| The assistant replies with text instead of a card | Use **MCP → Copy** to paste the full instructions into the chat and request a fresh, complete call. Check the [example](#tool-call-format) below. |
| A call needs approval | Expand the card and review the whole command before clicking **Run**. Check tool and bridge permissions if it remains blocked. |
| Result was not sent | Look for an existing draft, an upload error or an ongoing reply. Review the card and composer before retrying. If the tool already ran, reuse its result to avoid repeating the action. |

## Tool call format

The model receives the formatting rules in the initial instructions. Normal result messages use a short reminder. If formatting drifts, Dreamwalk can add a targeted correction.

Here is an example assistant reply for a Bash command. Use the exact tool name from your catalog.

````text
```jsonl
{"type":"function_call_start","name":"desktop-commander.start_process","call_id":1}
{"type":"parameter","key":"timeout_ms","value":30000}
{"type":"parameter_start","key":"command","delimiter":"END_COMMAND_1"}
printf '%s\n' 'Hello from Dreamwalk'
END_COMMAND_1
{"type":"function_call_end","call_id":1}
```
````

Use one JSON record per line, matching positive integer call IDs and a positive integer timeout in milliseconds. Write the script literally after `parameter_start`. Put the delimiter alone on a line with no extra spaces. Choose a delimiter that never appears alone in the script. Close the fence and wait for the result before sending another call.

## Development

Use Node.js 24 (see [`.nvmrc`](.nvmrc)), Git and pnpm 9.15.1. From a terminal, run the following commands.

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
pnpm test:gemini-fixture
pnpm test:brave
```

`pnpm test:brave` rebuilds the extension and runs [Playwright scenarios](tests/brave/) in temporary Brave profiles. Set `BRAVE_PATH` if the executable is outside `/usr/bin/brave-browser`. The suite uses simulated chat pages and a real local proxy with harmless test tools. It needs no AI account.

Look in `test-results/brave/` for screenshots, call logs and failure traces. To keep evidence across runs, choose a new output directory each time. For example, after building the extension, run the seven-turn calculator test with the following command.

```sh
pnpm exec playwright test --config tests/brave/playwright.config.ts --grep calculator --output=artifacts/ui-ux/calculator
```

For additional coverage, set `DW_MATRIX=1` for all zoom and theme combinations, `DW_STRESS=1` for concurrency and recovery tests, or `DW_SOAK=1` for the 30-minute delivery test. Set `DW_AUDIT` to the path of a local `axe.min.js` to run accessibility and simulated adapter checks.

### Rust and WebAssembly

The extension bundles the [Rust core](packages/core-rust/) as WebAssembly. The normal build reuses the checked-in module while its source checksum matches. If you change the Rust code, install stable Rust with rustup and run the following commands.

```sh
rustup target add wasm32-unknown-unknown
pnpm test:rust
pnpm build:rust
pnpm test
```

## License and credits

Dreamwalk MCP builds on MCP SuperAssistant by [Saurabh Patel](https://github.com/srbhptl39) and the [Chrome Extension Boilerplate](https://github.com/Jonghakseo/chrome-extension-boilerplate-react-vite). See the [MIT license](LICENSE) for copyright and terms.
