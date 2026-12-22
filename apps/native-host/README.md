# Local MCP bridge

Build with `pnpm --filter @extension/native-host build` using Node 22.12 or newer. The bridge reads its child command only from the local user's configuration. Create a user-readable-only file at `~/.dreamwalk/native.json` (or set `MCP_NATIVE_CONFIG` to its path).

```json
{
  "command": "/absolute/path/to/mcp-server",
  "args": [],
  "port": 3006,
  "token": "replace-with-your-extension-installation-token"
}
```

For HTTP, start `apps/native-host/dist/index.mjs --http` and connect to `http://127.0.0.1:3006/mcp`. Pair the token with the extension's `mcpLoopbackToken` in extension-local storage. The listener authenticates before forwarding to the child process.

For Native Messaging, replace the path and extension ID in `native-manifest.template.json` and install it as `ai.dreamwalk.bridge.json` in Chrome's NativeMessagingHosts directory. Chrome starts the bridge on connection. It launches the configured stdio server and terminates it when the native connection ends.

On Windows, Chrome cannot execute a `.mjs` script directly via shebang. Create a `.cmd` wrapper (for example, `node "C:\path\to\apps\native-host\dist\index.mjs" %*`), point the manifest's `path` to that `.cmd` file, and register the manifest path under `HKCU\Software\Google\Chrome\NativeMessagingHosts\ai.dreamwalk.bridge`.
