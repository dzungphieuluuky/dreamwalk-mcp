# Dreamwalk MCP (`@dzungphieuluuky/dreamwalk-mcp`)

Rust-first MCP v2 gateway (`dreamwalk-daemon`) with telegraphic schema compilation, LZ4 handle store, TOON/delta result compaction, and sandboxed QuickJS PTC runtime.

## Quick Start

```bash
npx -y @dzungphieuluuky/dreamwalk-mcp@latest --config ./config.json
```

## CLI Flags

- `-c, --config <PATH>` — Path to `mcp_config.json` (`{ "mcpServers": { ... } }`)
- `-p, --port <PORT>` — Localhost port for HTTP/WebSocket server (default: `3006`)
- `--native-messaging` — Run Chrome Native Messaging stdio framing
- `--auth-token <TOKEN>` — Optional bearer token required on HTTP/WS requests
- `-V, --version` — Print `dreamwalk-daemon` version
- `-h, --help` — Print help

## Browser Extension

Download the MV3 Chrome/Firefox extension archive (`dreamwalk-mcp-extension.zip`) from [GitHub Releases](https://github.com/dzungphieuluuky/dreamwalk-mcp/releases).
