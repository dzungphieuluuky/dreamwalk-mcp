Save this document as **`IMPLEMENTATION_SPEC.md`** (or **`AGENTS.md`**) at the root of your new repository and instruct **Gemini Hydrogen** to execute **one phase at a time**, running the verification command before advancing to the next phase.

---

# MCP Dreamwalk v2 — Rust-First Implementation Spec

## 0. Agent Rules & Hard Constraints

Follow these non-negotiable rules throughout implementation:

1. **Rust Everywhere Possible:** All protocol parsing, schema compilation, handle storage, DAG scheduling, QuickJS sandboxing, MCP upstream networking, and browser-side Markdown parsing MUST be written in **Rust**. TypeScript is strictly restricted to the thin Chrome MV3 content-script/DOM shell (`extension/`).
2. **Minimum Toolchain:** Rust `>= 1.88` (required by `rmcp 3.10`), `wasm32-unknown-unknown` target, and `wasm-bindgen-cli` matching `wasm-bindgen = "0.2.130"`.
3. **Protocol Target:** Use the official **`rmcp 3.10`** crate targeting the **MCP `2026-07-28**` stateless specification (`server/discover`, per-request `_meta` capabilities, cacheable `tools/list`, explicit handles, backward-compatible with `2025-11-25` servers). **Do NOT copy legacy `rmcp 0.3` patterns or deprecated `Mcp-Session-Id` / SSE-only assumptions**.
4. **Fail-Closed Safety:** Per MCP `2026-07-28` tool annotation defaults, any tool without `readOnlyHint: true` MUST be treated as potentially mutating/destructive and require user approval.
5. **Mandatory QuickJS Sandboxing:** Whenever instantiating `rquickjs 0.15` (`AsyncRuntime`), ALWAYS call `set_max_stack_size(256 * 1024)`, `set_memory_limit(32 * 1024 * 1024)`, and `set_interrupt_handler(...)` with a wall-clock deadline. Never expose filesystem, env, or raw network globals inside JS.
6. **Never Print to `stdout` in Native Messaging / stdio Mode:** Route all `tracing` logs exclusively to `stderr` or a rotating file.
7. **One Phase at a Time:** Do not skip ahead. Every phase must pass `cargo test --workspace` and `cargo clippy --workspace -- -D warnings` before starting the next.

---

## 1. Repository & Cargo Workspace Layout

Create this exact workspace structure so pure logic compiles cleanly to both native and `wasm32`:

```text
mcp-dreamwalk-v2/
├── Cargo.toml                       # Workspace manifest
├── mcp_config.example.json          # Upstream MCP servers config
├── crates/
│   ├── dw-protocol/                 # PURE RUST (wasm-safe): wire types, ```mcp-v2``` parser
│   ├── dw-compiler/                 # JSON Schema -> Telegraphic catalog, lazy find(), risk tags
│   ├── dw-handles/                  # @h:<id> payload store, TTL eviction, schema preview stubs
│   ├── dw-executor/                 # Dual engine: DAG wave resolver + rquickjs PTC sandbox
│   ├── dw-gateway/                  # Single daemon binary: rmcp 3.10 client + Axum 0.8 + Native Msg
│   └── dw-wasm/                     # wasm-bindgen bridge exposing dw-protocol to browser extension
└── extension/                       # Minimal MV3 Chrome/Firefox shell (~400 LOC TS + dw-wasm)
    ├── manifest.json
    ├── package.json
    └── src/
        ├── background.ts            # WS / Native Messaging bridge to dw-gateway
        ├── content.ts               # DOM observer -> dw-wasm parser -> card mount -> paste/submit
        ├── ui/card.ts               # Compact DAG/PTC step card + Approve/Deny buttons
        └── platforms/               # Thin DOM selectors (chatgpt, claude, gemini, grok, perplexity)

```

### Root `Cargo.toml` (Pinned 2026 Versions)

```toml
[workspace]
resolver = "2"
members = [
    "crates/dw-protocol",
    "crates/dw-compiler",
    "crates/dw-handles",
    "crates/dw-executor",
    "crates/dw-gateway",
    "crates/dw-wasm",
]

[workspace.package]
edition = "2024"
rust-version = "1.88"

[workspace.dependencies]
serde = { version = "1.0", features = ["derive"] }
serde_json = "1.0"
thiserror = "2.0"
anyhow = "1.0"
tokio = { version = "1.44", features = ["full"] }
axum = { version = "0.8", features = ["ws"] }           # 0.8.9
tower-http = { version = "0.6", features = ["cors"] }
rmcp = { version = "3.10", default-features = false, features = [
    "client",
    "transport-child-process",
    "transport-streamable-http-client-reqwest",
    "reqwest",
    "auth",
] }                                                      # Official MCP 2026-07-28 SDK
rquickjs = { version = "0.15", features = ["futures"] }  # QuickJS-NG async sandbox
dashmap = "6.1"
notify = "8.0"
tracing = "0.1"
tracing-subscriber = { version = "0.3", features = ["env-filter"] }
wasm-bindgen = "0.2.130"                                 # Match CLI version
serde-wasm-bindgen = "0.6"

```

---

## 2. Canonical Wire Contracts (Source of Truth)

All crates and the extension MUST share these exact formats.

### A. LLM Block Format (`mcp-v2` Fence)

Models emit a single fenced code block tagged `mcp-v2` supporting two modes:

1. **Declarative DAG Mode (`exec`):**

```markdown
```mcp-v2
{"kind":"exec","mode":"dag","fail_fast":true,"ctx":{"r":"acme/core"},"ops":[
  {"id":"d","op":"gd.get","a":{"id":"doc_991"},"pick":["title"]},
  {"id":"i","op":"gh.iss+","a":{"R":"@c.r","t":"Sync: $d.title","b":"$d.body"},"pick":["num","url"]}
]}
```

```

2. **Local Programmatic Tool Calling Mode (`ptc`):**

```markdown
```mcp-v2
{"kind":"ptc","timeout_ms":8000,"code":"const team = await tools.hr_team({dept:'eng'}); const big = await Promise.all(team.map(m => tools.exp_list({uid:m.id}))); emit(big.filter(x => x.total > 10000));"}
```

```

### B. Handle Stub Format (`@h:<id>`)

Whenever an op result (after `pick[]`) or PTC `emit()` output exceeds `max_inline_bytes` (default `1500`), `dw-handles` stores the full JSON/text locally and returns:

```json
{
  "handle": "@h:9f3a1c",
  "kind": "json_array",
  "bytes": 48210,
  "rows": 412,
  "keys": ["id", "err", "ts"],
  "preview": [{"id": 1, "err": "timeout", "ts": 1765001}]
}

```

### C. Extension ↔ Gateway WebSocket Protocol (`/ws`)

All messages are tagged JSON enums defined in `dw-protocol`:

* **Extension → Gateway:**
* `{"type":"get_catalog","hot_limit":12}` → returns compiled telegraphic system prompt + token stats.
* `{"type":"run_block","run_id":"...","block":{...}}` → starts DAG or PTC execution.
* `{"type":"approve_step","run_id":"...","step_id":"...","approved":true}` → resumes paused mutating op.
* `{"type":"inspect_handle","handle":"@h:9f3a1c","offset":0,"limit":2000}` → lets sidebar preview full stored payload.


* **Gateway → Extension:**
* `{"type":"catalog","prompt":"...","raw_tokens_est":18400,"compiled_tokens_est":1120}`
* `{"type":"step_state","run_id":"...","step_id":"...","op":"gh.iss+","tier":"write","status":"awaiting_approval","args_preview":{...}}`
* `{"type":"run_complete","run_id":"...","compact_result":"...","handles":["@h:9f3a1c"],"elapsed_ms":142}`



---

## 3. Phased Build Instructions

### Phase 1: `dw-protocol` (Pure Rust Core + Streaming Parser)

**Goal:** Define all shared types and a fault-tolerant streaming parser for ````mcp-v2` blocks. Zero OS/Tokio dependencies.

**Files to implement in `crates/dw-protocol/src/`:**

* `lib.rs` — re-exports.
* `block.rs` — `McpV2Block` enum (`Exec(ExecBlock)` | `Ptc(PtcBlock)`), `ExecMode` (`Seq`, `Par`, `Dag`), `ExecOp { id: Option<String>, op: String, a: Value, pick: Option<Vec<String>> }`.
* `wire.rs` — `ClientMsg`, `ServerMsg`, `RiskTier` (`ReadOnly`, `Mutating`, `Destructive`), `StepStatus`, `HandleStub`.
* `parser.rs` — `extract_blocks(markdown: &str) -> Vec<ParsedBlock>`:
* Must scan line-by-line for ````mcp-v2` fences (ignoring fences inside inline backticks).
* Must distinguish `ParsedBlock::Streaming` (open fence not closed yet) from `ParsedBlock::Complete(Result<McpV2Block, ParseErr>)` so the browser UI shows a live spinner while the LLM streams.
* Must extract pointer dependencies via `extract_dep_ids(args: &Value) -> BTreeSet<String>` scanning strings for `$<id>.<path>` tokens.



**Phase 1 Verification:**

* Unit tests covering: partial streaming blocks, multiple blocks in one message, malformed JSON error reporting, `$id.path` dependency extraction inside nested arrays/objects, and `cargo check -p dw-protocol --target wasm32-unknown-unknown`.

---

### Phase 2: `dw-compiler` (Telegraphic Schema Compiler + Risk Tagger)

**Goal:** Automatically compress verbose MCP `tools/list` schemas into a ~15–25 token/tool telegraphic catalog with lazy discovery (`mcp.find`) and fail-closed risk tags.

**Files to implement in `crates/dw-compiler/src/`:**

* `alias.rs` — Deterministic alias generator:
* Maps `(server_name, tool_name)` → short alias using prefix + verb symbol: `+` (`create/add/post/insert`), `?` (`get/list/search/query/read/find`), `~` (`update/edit/patch/set`), `-` (`delete/remove/drop`).
* Stores bidirectional map `AliasTable` (`alias -> (server, raw_tool)` and JS-safe identifier `server_tool` for PTC).
* Deduplicates collisions with numeric suffixes (`gh.iss2+`).


* `risk.rs` — Risk classifier reading MCP tool annotations (`readOnlyHint`, `destructiveHint`, `openWorldHint`):
* `readOnlyHint == Some(true)` → `RiskTier::ReadOnly`.
* `destructiveHint == Some(true)` → `RiskTier::Destructive`.
* **Default when annotations are absent:** `RiskTier::Mutating` (strictly fail-closed per MCP `2026-07-28`).


* `telegraphic.rs` — `compile_catalog(tools: &[UpstreamTool], hot_limit: usize) -> CompiledCatalog`:
* Detects parameters appearing in `>= 40%` of a server's tools (e.g., `owner`, `repo`, `channel_id`) and hoists them into a shared `PTRS:` header (`R=owner/repo`).
* Formats each hot tool as one line: `- gh.iss+(R,t,b?,lbl?[]) [W] #Create GH issue` (`?` = optional, `[]` = array, `[R]/[W]/[D]` = risk badge, description truncated to `<= 8` words).
* If total tools > `hot_limit`, collapses remaining tools into 1-line domain summaries (`+14 jira.* tools -> use mcp.find(q)`) and registers the built-in `mcp.find(q,lim?:5)` meta-tool.
* Generates a crisp, self-correcting signature error helper: `format_arg_error(alias, reason) -> String`.


* `search.rs` — Lightweight BM25 / token-overlap search over full tool names, descriptions, and arg keys powering `mcp.find`.

**Phase 2 Verification:**

* Unit test feeding a fixture of 25 verbose GitHub/Filesystem/Slack JSON Schemas: assert compiled prompt character count is `< 25%` of raw JSON Schema size, assert `mcp.find("slack")` returns the compiled Slack signatures, and assert an unannotated tool classifies as `RiskTier::Mutating`.

---

### Phase 3: `dw-handles` (Proxy-Side Handle Store `@h:<id>`)

**Goal:** Keep large payloads out of browser chat textareas while letting models thread explicit handles across turns (per MCP `2026-07-28` handle design).

**Files to implement in `crates/dw-handles/src/`:**

* `store.rs` — `HandleStore` backed by `Arc<DashMap<String, StoredPayload>>`:
* `put(&self, value: Value) -> HandleStub` — generates short 6-hex ID (`@h:a1b2c3`), stores full value with timestamp + TTL (default 30 min), and computes a compact `HandleStub`:
* For JSON arrays: counts `rows`, extracts top-level `keys` from element 0, includes first 2 items truncated to `<= 400` chars.
* For JSON objects: lists top-level `keys` and compact preview.
* For long strings: stores `bytes`, line count, and first 300 chars.


* `maybe_spill(&self, value: Value, max_inline_bytes: usize) -> Value` — returns `value` inline if serialized size `<= max_inline_bytes`, otherwise returns `serde_json::to_value(self.put(value))`.
* `get(&self, handle: &str) -> Option<Value>` and `get_slice(&self, handle: &str, offset: usize, limit: usize) -> Option<String>`.
* `evict_expired(&self)` + max capacity LRU cap (e.g., 256 handles / 128 MB cap) so memory never grows unbounded.



**Phase 3 Verification:**

* Unit tests: small payload returns inline unchanged; 50 KB JSON array spills into `@h:<id>` stub under 600 bytes; `get("@h:<id>")` restores exact original array; TTL expiry removes handle.

---

### Phase 4: `dw-executor` (Dual Engine: DAG Resolver + `rquickjs` PTC Sandbox)

**Goal:** Execute multi-op DAGs and local JS PTC scripts through one unified `ToolInvoker` trait and one unified **pause-on-write approval gate**.

**Core Trait (`crates/dw-executor/src/invoker.rs`):**

```rust
#[async_trait::async_trait]
pub trait ToolInvoker: Send + Sync {
    fn risk_tier(&self, op: &str) -> RiskTier;
    async fn call_tool(&self, op: &str, args: Value) -> Result<Value, String>;
}

```

**Approval Gate (`crates/dw-executor/src/gate.rs`):**

* Holds a `DashMap<(RunId, StepId), tokio::sync::oneshot::Sender<bool>>` plus an `mpsc::Sender<ServerMsg>` to notify the browser UI.
* `async fn check_approval(&self, run_id, step_id, op, args, auto_read: bool) -> Result<(), ExecError>`:
* If `tier == RiskTier::ReadOnly && auto_read`: emit `Running` status and return `Ok(())` immediately.
* Otherwise: emit `StepStatus::AwaitingApproval` with `args_preview`, create a `oneshot::channel()`, store the sender, and `await` the receiver (with a 5-minute timeout). If `false`, return `ExecError::DeniedByUser`.



**Part A — Declarative DAG Engine (`crates/dw-executor/src/dag.rs`):**

* `resolve_value(val, ctx, store, handles)`:
* Exact match `"@h:xxxxxx"` → replaces with full `Value` from `HandleStore` (enabling zero-copy handle piping across turns).
* Exact match `"@c.<path>"` or `"$<id>.<path>"` → replaces with typed `Value` (preserving arrays/numbers/booleans).
* Substring interpolation inside strings (e.g., `"Filed #$i.num: $i.url"`) → replaces matches with stringified values.


* `project_pick(val, pick: Option<&[String]>)`:
* `None` → keep full value.
* `Some(&[])` → return `{"ok": 1}` (pipe-only suppression; full output still lives in `store[id]` for downstream ops!).
* `Some(fields)` → extract dotted paths for object or each element of array.


* **Topological Wave Loop:**
1. Build dependency set for each op from `$id.` references (or linear chain if `mode == Seq`, empty deps if `mode == Par`). Reject cycles upfront with a clear error.
2. In each wave, spawn all ready ops concurrently via `tokio::task::JoinSet`.
3. Each spawned op resolves pointers → runs `gate.check_approval(...)` → invokes `ToolInvoker::call_tool` → saves raw output into `store[id]` → stores `handles.maybe_spill(project_pick(raw, op.pick))` into the return map.
4. If `fail_fast == true` and any op errors, abort remaining tasks in the wave and return partial results + structured error.



**Part B — Local PTC Sandbox (`crates/dw-executor/src/ptc.rs`):**

* Build an isolated `rquickjs::AsyncRuntime` + `AsyncContext` per execution (`rquickjs 0.15` with `futures` feature):
```rust
let rt = rquickjs::AsyncRuntime::new()?;
rt.set_max_stack_size(256 * 1024).await;              // Mandatory for QuickJS-NG safety
rt.set_memory_limit(32 * 1024 * 1024).await;          // 32 MB heap cap
let deadline = Instant::now() + Duration::from_millis(timeout_ms.clamp(500, 30_000));
rt.set_interrupt_handler(Some(Box::new(move || Instant::now() > deadline))).await;

```


* Inject exactly three globals into the JS context (nothing else):
1. `tools`: frozen JS object where each registered tool alias (JS-safe name, e.g. `tools.gh_iss_create(args)`) is an async Rust closure that calls `gate.check_approval(...)` (pausing the JS `await` cleanly until the user clicks Approve!) and then `invoker.call_tool(...)`.
2. `mem`: `{ get: async (handle) => ... }` backed by `HandleStore` so scripts can process huge handles locally.
3. `emit(val)` and `console.log(...)`: captures structured output into a bounded `Arc<Mutex<Vec<Value>>>` buffer.


* Wrap user code in `(async () => { <user_code> })()`, run `ctx.async_with(...)`, await the promise, and pass the captured `emit` buffer through `HandleStore::maybe_spill`.

**Phase 4 Verification:**

* Mock `ToolInvoker` tests proving:
1. DAG runs independent ops concurrently (verify elapsed time `<` sum of individual sleeps).
2. Pipe-only op (`"pick": []`) passes a 30 KB string to step 2 via `"$s1.body"` without returning it in final output.
3. Write op pauses in both DAG and PTC (`await tools.write_op(...)`) and resumes immediately when `approve_step(..., true)` is triggered.
4. PTC infinite loop `while(true){}` terminates cleanly via interrupt handler; deep recursion hits catchable `RangeError` rather than crashing the process.



---

### Phase 5: `dw-gateway` (Single-Binary Rust Daemon with `rmcp 3.10` + `axum 0.8`)

**Goal:** Combine upstream MCP client management, schema caching, hot-reload, local HTTP/WebSocket server, and optional Chrome Native Messaging into one standalone binary (`dreamwalk-daemon`).

**Files to implement in `crates/dw-gateway/src/`:**

* `config.rs` — Parses standard `mcp_config.json` (`mcpServers` with either `command`/`args`/`env` for stdio child processes or `url`/`headers` for Streamable HTTP). Uses `notify` crate to watch the config file and atomically swap upstream registry on change.
* `upstream.rs` — `UpstreamRegistry` using **`rmcp 3.10`**:
* Spawns stdio servers via `rmcp`'s `transport-child-process` and connects to remote servers via `transport-streamable-http-client-reqwest` (pure-Rust `rustls`).
* Uses MCP `2026-07-28` stateless `server/discover` + cached `tools/list` where supported, automatically falling back to `2025-11-25` handshake via `rmcp`.
* Implements `ToolInvoker`: routes `mcp.find` locally to `dw-compiler::search`, and forwards all other aliases to the owning upstream `rmcp` client with automatic arg-error enrichment (`dw-compiler::format_arg_error`).


* `server.rs` — **`axum 0.8`** router bound strictly to `127.0.0.1:3006` (default port matching Dreamwalk conventions):
* `GET /health` → daemon version, connected server count, cached tool count, handle count.
* `GET /ws` → WebSocket handler dispatching `ClientMsg` → `dw-executor` and streaming `ServerMsg` live.
* Strict origin check middleware: only allow `chrome-extension://`, `moz-extension://`, and `http://localhost` origins to block drive-by browser CSRF against localhost.


* `native_msg.rs` — Optional `--native-messaging` CLI mode implementing Chrome's 4-byte native-endian `u32` length-prefixed JSON framing over `stdin`/`stdout` so users can install once with zero terminal window.
* `main.rs` — `clap` CLI: `dreamwalk-daemon --config ~/.config/dreamwalk/mcp_config.json --port 3006 [--native-messaging]`.

**Phase 5 Verification:**

* Integration test spinning up a tiny mock `rmcp` stdio echo/calc server + `dw-gateway`, connecting a Rust `tokio-tungstenite` WebSocket client to `/ws`, requesting `get_catalog`, running a 2-step DAG + 1 PTC script, and asserting exact `run_complete` JSON output.

---

### Phase 6: `dw-wasm` + Thin MV3 Browser Extension

**Goal:** Keep parsing in Rust via WebAssembly and minimize TypeScript to pure DOM observation and UI rendering.

**1. `crates/dw-wasm/src/lib.rs` (`crate-type = ["cdylib"]`):**
Export three `#[wasm_bindgen]` functions wrapping `dw-protocol`:

* `parse_markdown_blocks(md: &str) -> JsValue` — returns serialized `Vec<ParsedBlock>`.
* `build_result_paste(run_complete_json: &str) -> String` — formats the compact `mcp-v2-result` snippet pasted back into the chat box.
* `estimate_tokens(text: &str) -> u32` — fast heuristic counter for the sidebar savings badge.

Build step:

```bash
cargo build -p dw-wasm --target wasm32-unknown-unknown --release
wasm-bindgen --target web --out-dir extension/src/wasm target/wasm32-unknown-unknown/release/dw_wasm.wasm

```

**2. `extension/` (Minimal TypeScript Shell):**

* `platforms/base.ts` + thin site adapters (ChatGPT, Claude, Gemini, Grok, Perplexity): expose just 3 methods per site: `getAssistantMessageNodes()`, `insertPrompt(text)`, `clickSubmit()`.
* `content.ts`:
* Injects the compiled telegraphic catalog from `get_catalog` via a single **"Attach MCP v2 Context"** button (or auto-attach on first turn) showing live token savings (`18.4k → 1.1k tokens`).
* Uses a debounced `MutationObserver` calling `dw_wasm.parse_markdown_blocks(node.innerText)` on the latest assistant message.
* When a `Complete` block appears, mounts a Shadow DOM card (`ui/card.ts`) directly below the code block showing each DAG/PTC step, risk badge (`[R]` / `[W]` / `[D]`), and **Approve / Deny** buttons for paused mutating ops.
* Clicking any `@h:<id>` pill opens a drawer calling `inspect_handle` so the user inspects large payloads without pasting them into chat.
* On `run_complete`, formats output with `dw_wasm.build_result_paste(...)`, pastes into chat input, and triggers `clickSubmit()` only if Auto-Submit is enabled and zero errors occurred.



**Phase 6 Verification:**

* `wasm-bindgen` artifact compiles with zero warnings; `pnpm build` in `extension/` outputs a valid MV3 `dist/` bundle; manual smoke test loads unpacked extension in `chrome://extensions` against a local test HTML harness mimicking a streaming chat UI and completes a read+write DAG with manual write approval.

---