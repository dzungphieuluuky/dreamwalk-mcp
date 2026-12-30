# Domain notes

- Rendering contexts: sidebar uses Shadow DOM, popover portals into `document.body`, execution cards inject styles into the host page; theme changes follow host luminance, not OS `prefers-color-scheme`.
- Verification: use isolated fixtures (`tests/brave/fixture.ts`) and a temporary Brave profile; never touch personal browser profiles, accounts, or files.
- Before claiming MCP/UI changes work, inspect live behavior (draft preservation, duplicate calls/submissions, visual overlap/clipping, misleading status) and report simulated hosts, failures, and untested gaps honestly.
- When capturing UI evidence, save before/after runs to unique `artifacts/ui-ux/<run>` dirs and keep baseline updates separate from assertions.
