# Dreamwalk (`dw`) v2 — npm Distribution & Release Plan

Target: **Gemini Hydrogen (Medium Effort)**  
Goal: Ship `dreamwalk-daemon` on npm via the zero-`postinstall` `optionalDependencies` pattern so users can run:

```bash
npx -y @dzungphieuluuky/dreamwalk-mcp@latest --config ./config.json
```

*(If you want an unscoped package name like `dreamwalk-mcp`, confirm availability with `npm view dreamwalk-mcp` first and drop the `@dzungphieuluuky/` prefix across `npm/` and `scripts/stage-npm-packages.mjs`.)*

---

## 0. Hard Invariants

1. **Zero `postinstall` scripts:** Binaries are installed strictly through npm `optionalDependencies` (`os` + `cpu` filters) so `npx --ignore-scripts` and strict registries work cleanly.
2. **100% Drop-In CLI Parity:** Existing `npx ... --config ./config.json`, `-c ./config.json`, `--port 3006`, `-p 3006`, and legacy `--outputTransport ws` flags MUST work out of the box alongside `--native-messaging` and `--auth-token`.
3. **No Committed Binaries:** Compiled binaries under `npm/platforms/*/bin/` MUST stay gitignored and be staged dynamically by `scripts/stage-npm-packages.mjs`.
4. **Zero Regressions:** `cargo test --workspace`, `cargo clippy --workspace --all-targets -- -D warnings`, `wasm32` checks, extension `typecheck` + `build`, and the local `npm pack` smoke test MUST all pass.

---

## 1. CLI Compatibility Patch (`crates/dw-daemon/src/main.rs`)

Update `parse_args` in `crates/dw-daemon/src/main.rs` so drop-in replacement commands work seamlessly:

1. Support short & `=`-delimited flag forms:
   - `-c <path>`, `--config <path>`, `--config=<path>`
   - `-p <u16>`, `--port <u16>`, `--port=<u16>`
   - `--auth-token <str>`, `--auth-token=<str>`
   - `-h` / `--help` and `-V` / `--version` (printing `dreamwalk-daemon <CARGO_PKG_VERSION>`)
2. Accept legacy transport flag as a no-op compatibility alias:
   - `--outputTransport <val>` / `--output-transport <val>` (and `=` variants): accept `ws` / `websocket` silently; if another value is supplied, log a clear warning to `stderr` that Dreamwalk v2 serves WebSocket on `127.0.0.1:<port>/ws` (or `--native-messaging` for stdio) and continue.
3. Verify `crates/dw-daemon/src/config.rs` loads relative paths such as `./config.json` with standard `{ "mcpServers": { ... } }` format without errors.
4. Expand the existing `cli_parses_defaults_flags_and_rejects_invalid` unit test in `crates/dw-daemon/src/main.rs` to assert `-c`, `-p`, `--config=./config.json`, `--port=4000`, `--outputTransport ws`, and `-V`.

---

## 2. npm Package Files (`npm/` & `scripts/stage-npm-packages.mjs`)

- `npm/dreamwalk-mcp/package.json`
- `npm/dreamwalk-mcp/bin/dreamwalk.js` (executable `chmod +x`)
- `npm/dreamwalk-mcp/README.md`
- `scripts/stage-npm-packages.mjs`
- `.gitignore` (`npm/platforms/`)

---

## 3. Release & npm Publish Workflow (`.github/workflows/release-npm.yml`)

Create `.github/workflows/release-npm.yml` and remove duplicate tag release steps from `.github/workflows/ci.yml` (`tags: ['v*']` and `Create GitHub Release on tag`).

---

## 4. Local Verification Gate

1. `cargo test --workspace`
2. `cargo clippy --workspace --all-targets -- -D warnings`
3. `cargo build --release -p dw-daemon --bin dreamwalk-daemon`
4. Stage local `linux-x64` package and run isolated `npm pack` + `npx --no-install dreamwalk-mcp --version` & `--help` smoke test.
5. Verify `git status` shows **no** tracked binaries under `npm/platforms/`.
