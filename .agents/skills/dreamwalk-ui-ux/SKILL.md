---
name: dreamwalk-ui-ux
description: Audit or change Dreamwalk MCP extension interfaces, including chat popovers, execution cards, sidebar, setup and options. Use for interaction design, accessibility, visual regression and Brave verification.
---

Read AGENTS.md, packages/shared/lib/tokens.css, and LIQUID-GLASS-PLAN.md (visual & token contract). Identify the rendering context before styling. The sidebar uses Shadow DOM, the popover portals into document.body, and execution cards have injected styles. Verify computed --ma-* colors in each affected context after a live host theme change. Keep the neutral palette, status text, focus rings, system fonts and existing spacing scale.

Capture the current behavior in a temporary Brave profile before editing. Use tests/brave/fixture.ts for simulated chat and the real loopback proxy. Save evidence with a unique Playwright --output directory under artifacts/ui-ux for each run. Screenshot the visible state before and after suspicious transitions and retain the failure trace. Keep personal data out of fixtures and screenshots.

Target WCAG 2.2 AA. Operate controls with Tab, Shift+Tab, Enter, Space and Escape where applicable. Check accessible names, focus visibility and restoration, error announcements, contrast, target size and reflow at narrow widths and 200% zoom. Inspect the screenshot for clipped warnings, covered actions, and host styles leaking into controls. Record open issues separately from regressions.

For command controls, verify cancellation, trusted activation, tab isolation, reload, re-enabling and close cleanup. Preserve tool permissions, approval boundaries and storage compatibility. Use a recording start_process fixture. Check actual call counts, uploads, drafts and submissions after failures and retries.

Rebuild with pnpm build:chrome after changes. Run relevant unit tests and the Brave suite with node_modules/.bin/playwright test --config tests/brave/playwright.config.ts. Inspect evidence, fix introduced regressions and retest. Report simulated hosts, coverage gaps and evidence paths. Keep baseline updates separate from assertions so a regression cannot approve itself.
