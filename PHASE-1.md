# Phase 1 · Tool identity and routing

## Scope

Give discovery and dispatch one source of truth about the owner of each public name. Keep existing wire names, stored checkboxes, approval rules, built-in override behavior and supported unique short names. Capability inference, approval redesign, persistent identity migrations, execution ledger and delivery changes belong in later phases.

## Implementation plan

1. Add regression tests before implementation. Reproduce dotted-name collisions, wrong routes, duplicate URIs and the remote browser-prefix exemption. Exercise a dotted provider through the real proxy and Brave sidebar.
2. In scripts/proxy/server-manager.mjs derive an owner/member index from each connected provider's advertised tools, prompts and resources. Track the actual entry and original member separately from the public name. Use the same index for listing and invocation. Keep it current through disconnects, reconnects and built-in replacement. Do not route arbitrary names by prefix.
3. Omit ambiguous public keys from discovery and reject them without dispatch. Preserve unrelated entries. Exact public keys take priority over optional unique member aliases. Never substitute a different target for an ambiguous alias. A provider's name can contain dots. Reject duplicate resource URIs instead of selecting the first owner.
4. Carry the proxy's provider/member pair through discovery for sidebar grouping and alias resolution. Validate the pair against the public name. Treat external metadata as display and lookup data only. Preserve compatibility with plain MCP servers and never infer local privileges from metadata.
5. Share exact registered local names across sanitizer, gate, dispatch, status checks, discovery and UI. Keep nonlocal browser-prefixed names remote. Use existing tool definitions and catalog where possible.
6. Run targeted regression tests, full Vitest, Rust, default Playwright, Gemini fixture, and rebuilt Brave tests including stress coverage. Inspect screenshots, calls, drafts, submissions and saved state in isolated profiles. Record failures and limitations.

## Review criteria

Every listed name must round-trip to the same owner and member. No rejected request reaches an upstream handler. Changing provider order must not change ownership. Browser access remains subject to its existing controls. No personal sites, files or credentials are needed.

## Verification results

The original implementation failed the first four routing cases. All six final routing cases pass. The full run passed 633 Vitest tests, 21 standalone Node tests, seven Rust tests, two default Playwright tests, ten Gemini renderer tests and all 18 workspace type-check tasks.

The rebuilt Brave suite with the expanded display matrix passed 164 cases initially. One AI Studio checkbox assertion ran before its asynchronous update. After switching to click plus a retrying assertion, that scenario passed three consecutive runs. The opt-in live AI Studio test stayed disabled. The Gemini fixture now explicitly models an armed conversation, with a real Run click in the cross-turn case.

All seven extended stress scenarios passed across runs. After two interrupted runners, the isolated 105-turn test completed with 126 calls and 105 submissions. Final heap usage was 13,793,208 bytes. The provider test verified one failed short call, one successful qualified call, one attachment, no submission and an unchanged draft.

The chat sites were simulated. The local proxy and Brave were real. Older proxies without provider metadata still use first-dot grouping. Screenshots confirmed that a failed or disabled card can show a green Completed badge after a later success. That lifecycle issue remains for the execution-outcome phase.
