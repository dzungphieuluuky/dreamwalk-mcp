<div align="center">
  <h1>Dreamwalk MCP v2</h1>
  <p>
    <strong>Rust-first MCP <code>2026-07-28</code> gateway, telegraphic schema compiler, DAG + QuickJS PTC engine, and thin MV3 browser extension.</strong>
  </p>
</div>

---

## Overview

**Dreamwalk MCP v2** brings Model Context Protocol (MCP) tools to web AI chat interfaces (ChatGPT, Claude, Gemini, Grok, Perplexity) with minimal token overhead, single-turn multi-step execution, and fail-closed safety.

Instead of dumping verbose JSON Schemas and large tool payloads into browser chat textareas, Dreamwalk runs a Rust daemon (`dreamwalk-daemon`) on `127.0.0.1:3006` paired with a Rust/WebAssembly parser (`dw-wasm`) and a minimal TypeScript MV3 shell (`extension/`).

```mermaid
flowchart LR
    UI["Chat UI + extension/"] -->|"code.textContent"| WASM["dw-wasm (dw-protocol)"]
    UI <-->|"WS /ws or Native Messaging"| GW["dreamwalk-daemon (dw-gateway)"]
    GW --> CMP["dw-compiler (Telegraphic + mcp.find)"]
    GW --> EXE["dw-executor (DAG + rquickjs PTC)"]
    EXE <--> HND["dw-handles (@h:<id> Store)"]
    GW <-->|"rmcp 3.10 (stdio / Streamable HTTP)"| MCP["Upstream MCP Servers"]
```

---

## Workspace Architecture

| Crate / Dir | Purpose |
| --- | --- |
| `crates/dw-protocol` | Pure Rust (WASM-safe) wire types (`McpV2Block`, `ClientMsg`, `ServerMsg`, `HandleStub`, `RiskTier`) and fault-tolerant streaming ```` ```mcp-v2 ```` parser. |
| `crates/dw-compiler` | Compresses verbose MCP `tools/list` schemas (>75% smaller) into telegraphic signatures (`PTRS:` hoisting, `[R]`/`[W]`/`[D]` fail-closed risk badges), `mcp.find` search, and bidirectional `expand_args`. |
| `crates/dw-handles` | `@h:<id>` `DashMap` store spilling payloads >1500 B into <600 B stubs, with TTL expiry, slice inspection, and 256-handle / 128 MB capacity caps. |
| `crates/dw-executor` | Dual engine: topological DAG wave scheduler (single-pass pointer resolution, `pick[]` projection) + `rquickjs` QuickJS-NG sandbox (256 KB stack, 32 MB heap, OS thread CPU-time budget, unified `ApprovalGate`). |
| `crates/dw-gateway` | Single binary (`dreamwalk-daemon`) using `rmcp 3.10`, debounced parent-directory `notify` hot-reload, `axum 0.8` `/health` + `/ws` with origin guard, and `--native-messaging` stdio framing. |
| `crates/dw-wasm` | `wasm-bindgen` bridge exposing `parse_markdown_blocks`, `build_result_paste`, and `estimate_tokens`. |
| `crates/dw-chaos-tests` | Adversarial integration & chaos suite covering QuickJS timeouts, approval pauses, disconnect races, pointer injection, handle bombs, and mock `rmcp` round-trips. |
| `extension/` | Minimal MV3 Chrome/Firefox shell (~400 LOC TS) with Shadow DOM approval/handle cards, `chrome.storage.session` reload fingerprinting, and cross-chat paste isolation. |

---

## Quick Start

### 1. Build & Test the Rust Workspace

```bash
# Prebuild the mock MCP server used by gateway & chaos integration tests
cargo build -p dw-gateway --example mock_mcp_server

# Run all unit, integration, and chaos tests
cargo test --workspace

# Run Clippy with warnings denied
cargo clippy --workspace --all-targets -- -D warnings

# Verify wasm32 compilation
cargo check -p dw-protocol -p dw-wasm --target wasm32-unknown-unknown
```

### 2. Run `dreamwalk-daemon`

```bash
cargo run -p dw-gateway --bin dreamwalk-daemon -- \
  --config ~/.config/dreamwalk/mcp_config.json \
  --port 3006
```

Use `--native-messaging` for Chrome Native Messaging stdio framing (all `tracing` logs are routed exclusively to `stderr`).

### 3. Build `dw-wasm` & the MV3 Extension

```bash
cargo build -p dw-wasm --target wasm32-unknown-unknown --release
wasm-bindgen --target web --out-dir extension/dist/wasm \
  target/wasm32-unknown-unknown/release/dw_wasm.wasm

cd extension
npm install
npm run typecheck
npm run build
```

Load `extension/` (with `dist/`) as an unpacked extension in `chrome://extensions`.

---

## Security & Safety Guarantees

- **Fail-Closed Tool Classification:** Tools without `readOnlyHint: true` default to `RiskTier::Mutating` (`[W]`) and pause for explicit user approval in both DAG and PTC modes.
- **Second-Order Pointer Injection Immunity:** `resolve_value` performs single-pass substitution—untrusted tool outputs containing `@h:...` or `$id.path` are never re-scanned.
- **QuickJS-NG Sandboxing:** `rquickjs` runs with a 256 KB stack cap, 32 MB heap cap, OS thread CPU-time interrupt handler, frozen `tools`/`mem`/`console`, and zero `fs`/`os`/`fetch`/`process` globals.
- **Localhost Origin Guard:** `dw-gateway` binds strictly to `127.0.0.1` and rejects requests with non-extension/non-localhost `Origin` headers (`403 Forbidden`).

---

## License

MIT
