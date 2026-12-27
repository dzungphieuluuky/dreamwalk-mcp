# Brave verification

After every implementation, test the affected workflow extensively in Brave before reporting completion. Run relevant automated tests too.

- Rebuild the extension with `pnpm build:chrome` and load the fresh `dist/` in a temporary Brave profile. Use Playwright with `/usr/bin/brave-browser` when available.
- Exercise the visible UI as a user would. Click, type, paste, and reload. Check the normal path, failures, recovery, and saved settings. Inspect screenshots for overlap, clipping, and misleading status indicators.
- For MCP changes, test setup, connection, tool discovery, successful and failed calls, and result delivery with a real local proxy and harmless test tools. Verify the actual effects, including draft preservation and whether calls or submissions were duplicated.
- Use isolated fixtures by default. Tell the user which sites or services were simulated. Keep personal profiles, accounts, and files untouched unless explicitly authorized.
- Fix regressions introduced by the implementation and rerun the affected flows. Report what passed, what failed, and what could not be tested. If Brave is unavailable, explain the blocker and identify any fallback used.

@RTK.md
