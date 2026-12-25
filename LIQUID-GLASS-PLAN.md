# Liquid Glass UI Integration Plan

**Status:** Phases 0, 1, 2, 3, and 4 are complete and verified.

## 1. Goal & Non-Negotiable Constraints

- Reimplement selected Dreamwalk MCP controls using **Liquid Glass UI** ([llms.txt](https://liquidglass.onemorethink.dev/llms.txt)).
- Install strictly via **`npx shadcn@4.24.1 add https://liquidglass.onemorethink.dev/r/<item>.json`** (pinned `shadcn@4.24.1`, never `@latest`).
- **Never modify any file inside `components/liquid-glass/`**. Customize only through documented props and classes (`material`, `surface`, `size`, `className`, `bg-*`, `text-*`, `--glass-tint`, `pendingLabel`, `successLabel`, `errorLabel`, `resetAfter`, `resetKey`, `onAction`, `onActionError`, `icon`).
- Use **`GlassActionButton`** strictly as documented:
  - **One per visible screen** (the droplet merge is the kit's signature effect).
  - Async commit action returning a `Promise` from `onAction` (never `onClick`).
  - Reset with `resetKey` or `resetAfter` — never remount with `key`.
  - Omit `sweep` for ordinary inline actions.
- Preserve WCAG 2.2 AA accessibility, host-luminance theming (`data-ma-theme="dark"`), `prefers-reduced-motion`, the bundle budget (`dist/content/index.iife.js <= 1.35 MB`), and all Vitest + Brave E2E contracts (see `.agents/skills/dreamwalk-ui-ux/SKILL.md`).

## 2. Verified Prerequisites & Repo Gaps (Before Installing)

| Requirement | Current repo state | Required action |
| --- | --- | --- |
| **React 19** | `19.3.1` across root, `pages/content`, `pages/options` | Ready (no change). |
| **Tailwind CSS v4** | `tailwindcss: ^3.4.19` (`package.json`, `pages/content/package.json`, `pages/options/package.json`, `packages/tailwind-config/tailwind.config.ts`) | Upgrade to `tailwindcss@^4` + `@tailwindcss/postcss` (or `@tailwindcss/vite`); update `pages/content/src/tailwind-input.css` and `pages/options/src/index.css` to `@import "tailwindcss";` while preserving `packages/shared/lib/tokens.css` and Shadow DOM compatibility. |
| **`@/` import alias** | `pages/content/tsconfig.json`, `pages/content/vite.config.mts`, `pages/options/tsconfig.json`, `pages/options/vite.config.mts` only define `@src/*` | Add `@/*` → `src/*` alongside `@src/*`. |
| **`components.json`** | `pages/content/components.json` points to non-existent `src/styles/globals.css`; `pages/options/` has none | Update `pages/content/components.json` `"css"` to `"src/tailwind-input.css"`. Either add `pages/options/components.json` or install once into a shared workspace package (e.g. `packages/ui-glass/src/components/liquid-glass/`) aliased as `@/components/liquid-glass` so `pages/content` and `pages/options` do not duplicate ~560 KB of source. |
| **Icons** | Kit ships no icons | Keep Dreamwalk's existing inline SVG `Icon` helpers (smallest bundle; add `aria-label` on icon-only buttons). Optionally add `@hugeicons/react` + `@hugeicons/core-free-icons` only if desired. |
| **Design tokens spec** | `DESIGN-TOKENS.md` deleted; active rules consolidated into §2.1 below | Supersedes the old *"No glass/blur"* lock with the scoped WebGL2 glass vs. opaque Geist surface split in §2.1. |

### 2.1 Visual Design & `--ma-*` Token Contract (Consolidated from `DESIGN-TOKENS.md`)

- **Token source & mirrors:** `packages/shared/lib/tokens.css` is the single source of truth for exact hex values (do not duplicate hex tables in docs). Use plain CSS custom properties with the `--ma-*` prefix (hex values only — no `oklch`, `light-dark()`, or `color-mix()` for cross-host safety). Keep the inlined mirrors in `pages/content/src/render_prescript/src/renderer/styles.ts` and `pages/content/src/components/mcpPopover/mcpPopoverStyles.ts` in sync with `packages/shared/lib/tokens.css`.
- **Palette, accent & surface split:** Vercel Geist neutral palette with neutral ink accent (`--ma-primary`); blue appears only for the focus ring (`--ma-ring`) and info/running status (`--ma-info-*`). One shared fixed palette covers all supported hosts — only `--ma-radius-card` (∈ `{8, 10, 12, 16}`) and `--ma-font-sans` may vary per host in `HOST_OVERRIDES` (no per-host color overrides). **Surface split:** WebGL2 Liquid Glass applies *only* to the interactive/floating controls mapped in §4; opaque Geist solid surfaces remain locked for panels/shells (`--ma-bg-subtle`, `--ma-popover`), in-stream `.function-block` cards (`--ma-card`, `1px --ma-border-strong`), code/payload `<pre>` blocks (`--ma-muted`), status regions, and safety/destructive warnings.
- **Theme switching (host-luminance rule):**
  - Owned pages (`pages/options`, trace): `:root` (light) / `.dark` (dark).
  - Shadow-DOM sidebar: `:host` / `[data-ma-theme="dark"]` on shadow host (host luminance).
  - Light-DOM popover (`document.head` sheet): `:root` / `:root[data-ma-theme="dark"]` synced by `useInjectStyles(isDarkMode)` (host luminance).
  - Injected tool cards: `.function-block` / `.function-block.theme-dark` via `themeDetector` (host luminance).
  - **Hard rule:** injected surfaces always follow **host luminance**, never OS `prefers-color-scheme`.
- **Status pairing & WCAG 2.2 AA contrast:** All text pairs ≥ 4.5:1; control borders (`--ma-control-border`) ≥ 3:1. Every status (`--ma-success-*`, `--ma-error-*`, `--ma-warning-*`, `--ma-info-*`, disconnected muted) pairs **subtle bg + foreground text + icon + word label** (never color alone, WCAG 1.4.1). Solids (`--ma-*-solid`) are for dots/icons/borders only — never white text on solid at ≤ 13px (amber `#ffb224` is 1.8:1 standalone on white).
- **Typography, spacing & motion:** No webfonts. `--ma-font-sans` keeps CJK fallbacks (`PingFang SC`, `Hiragino Sans GB`, `Microsoft YaHei`, `Noto Sans CJK SC`) for Kimi/Qwen/DeepSeek/Z.ai tool names; `--ma-font-mono` is for tool names, params, payloads, and results only. UI text 13px/1.45, small 12px, meta ≥ 11px floor; interactive rows ≥ 28px height; `--ma-space-*` 4/6/8/12/16px scale. Use a spinner for running (never whole-card pulse); prefer instant/opacity reveal over layout-thrashing height animation in-stream; static fallbacks under `prefers-reduced-motion: reduce`.

## 3. Critical Extension Constraints & Phase 0 Feasibility Spike

1. **Bundle-size budget (`dist/content/index.iife.js` currently `907,446 B` / `1,350,000 B` = `67.2%`, `~443 KB` headroom):**
   - Registry measurements:
     - `action-button.json`: **10 files, ~563 KB raw TS** + `@ui-sdk/core@0.1.0-beta.13`, `@ui-sdk/react@0.1.0-beta.13`
     - `button.json`: 6 files, ~365 KB raw TS (shares engine files with `action-button`)
     - `button-group.json`: 7 files, ~473 KB raw TS
     - `tabs.json`: 8 files, ~413 KB raw TS
     - `popover.json`: 7 files, ~467 KB raw TS
     - `menu.json`: 8 files, ~480 KB raw TS
     - Full `liquid-glass.json`: **42 files, ~1.17 MB raw TS**
   - **Hard rule:** Do **not** install `three` or `controls/` (`Switch`, `Checkbox`, `RangeSlider`) into `pages/content`. Install only the specific registry items needed.
   - Run `pnpm build:chrome && pnpm check:bundle` immediately after installing `action-button.json` and `button.json` before migrating screens. (If minified size nears `1.35 MB`, either limit Liquid Glass to `pages/options/` or revisit the bundle budget explicitly.)
2. **Light DOM vs. Shadow DOM:**
   - Registry inspection confirmed `engine.ts`, `dom-snapshot.ts`, `glass-layer.tsx`, and `glass-sweep.ts` inject `<style>`/`<canvas>` into `document.head` / `document.body` and snapshot `document.body` using 2D canvas + `data:image` (zero `ShadowRoot` / `getRootNode` hooks).
   - **Light DOM surfaces** (`mcpPopover`, `PopoverPortal`, `TabPickerPanel`, `pages/options/*`) are directly compatible.
   - **Shadow DOM surface** (`Sidebar.tsx` inside `#mcp-sidebar-shadow-host`): **Phase 0 spike** must verify in Brave whether untouched `components/liquid-glass/` renders cleanly inside Shadow DOM. If it does not, keep `Sidebar.tsx` on solid Geist tokens (or migrate it out of Shadow DOM / to `chrome.sidePanel` in a separate task) rather than modifying `components/liquid-glass/`.
3. **Host CSP & WebGL2 fallback:**
   - Verify behavior on strict-CSP fixtures where WebGL2 or `data:image` canvas snapshots may be blocked.
   - Confirm privacy boundary (`SECRET_PHASE4_SENTINEL` in `tests/brave/adapter-health.spec.ts`) remains 100% clean when `dom-snapshot.ts` reads the DOM.

## 4. Exact Component Mapping (One Verb Each, Per `docs/layout.md`)

| Dreamwalk UI surface | Liquid Glass component | Install command | Props & layout rules |
| --- | --- | --- | --- |
| **MCP Popover primary async action** — pick **one** per visible view (`Insert` instructions *or* `Reconnect`) (`pages/content/src/components/mcpPopover/mcpPopover.tsx`, `PopoverControls.tsx`) | **`GlassActionButton`** (merge) | `npx shadcn@4.24.1 add https://liquidglass.onemorethink.dev/r/action-button.json` | `onAction` returns the async `Promise` (no `onClick`); `pendingLabel="Inserting…"`, `successLabel="Inserted!"`, `errorLabel="Insert failed"`, `resetAfter={1800}`, `resetKey={instructions}`, `material="tinted"`, `size="sm"` (32 px) or `"md"` (40 px) matching siblings; omit `sweep`. UI SDK handles double-press blocking, `aria-busy`, `aria-disabled`, and `role="status"`. |
| **MCP Popover secondary action row** (`Copy` + `Attach` group; status bar `Reconnect` + `Trace` + `Hide Sidebar` group; `Tabs` button) (`mcpPopover.tsx`, `PopoverControls.tsx`) | **`GlassButtonGroup`** (share) + **`GlassButton`** (press) | `npx shadcn@4.24.1 add https://liquidglass.onemorethink.dev/r/button-group.json` and `button.json` | Same `size` for every control in a row; keep separate glass buttons `>= 8 px` apart (`gap-2`+) so they do not melt together; use `material="tinted"` over flat popover panels; use `disabled` (never `opacity-*`). |
| **MCP Hover quick-action menu & Popover trigger** (`mcpPopover.tsx`, `PopoverPortal.tsx`, `TabPickerPanel.tsx`) | **`GlassMenu`** (grow) / **`GlassPopover`** (unfold) *(evaluated in Phase 2)* | `npx shadcn@4.24.1 add https://liquidglass.onemorethink.dev/r/menu.json` and/or `popover.json` | Preserve existing Brave E2E contracts (`.mcp-popover`, `.mcp-hover-overlay`, `.mcp-close-button`, `getByRole('button', { name: /MCP Settings -/ })`, keyboard focus restore, `hover-no-overlap`, `hover-short-viewport`). |
| **Options page primary async commit** (`Save` in `pages/options/src/Options.tsx`, `Save & Reconnect` in Sidebar `ServerStatus.tsx`) | **`GlassActionButton`** (merge) | *(shared from `action-button.json`)* | One per screen: `Options.tsx` uses `onAction={saveServer}`, `pendingLabel="Saving…"`, `successLabel="Saved"`, `errorLabel="Save failed — retry"`, `resetAfter={2400}`, `material="tinted"`; `ServerStatus.tsx` uses `onAction={handleSaveServerConfig}`, `pendingLabel="Connecting…"`, `successLabel="Connected"`, `errorLabel="Failed — retry"`, `resetAfter={2400}`, `material="tinted"`. |
| **Options page secondary buttons & switches** (`Options.tsx`, `LocalBridge.tsx`, `Grant.tsx`, `Consent.tsx`, `TraceInspector.tsx`) | **`GlassButton`** (press) + **`GlassTabs`** (travel) | `npx shadcn@4.24.1 add https://liquidglass.onemorethink.dev/r/tabs.json` | `GlassButton` for `Test connection`, `Grant access`, `Clear legacy proxy restrictions`, `Open Trace`. `GlassTabs` for `Loopback \| Native` mode and Trace filter tabs. |
| **Sidebar tabs & toolbar action** (`Sidebar.tsx`, `ServerStatus.tsx`, `InstructionManager.tsx`) *(gated on Phase 0 Shadow DOM spike)* | **`GlassTabs`** + **`GlassActionButton`** (1 per view) + **`GlassButton`** | *(reuses above)* | Only migrate if untouched `components/liquid-glass/` works inside Shadow DOM (or after moving Sidebar out of Shadow DOM). Otherwise keep solid Geist. |

### Explicitly Out of Scope (Keep Plain Solid DOM / Geist)

- **In-stream `.function-block` execution cards** (`pages/content/src/render_prescript/`): up to 100+ cards per chat; WebGL2 per card exceeds browser WebGL context limits and violates the 105-turn stress test.
- **`Switch`, `Checkbox`, `RangeSlider` from `controls/`**: require `three`, incompatible with the `1.35 MB` content-script budget.
- **`GlassCard` around sidebars, popovers, or whole pages**: violates `docs/layout.md` (*"Panels are plain elements, glass is for the controls"*).
- **`GlassBadge` for multi-word status text** (e.g. `"Connected · 19 tools"`): violates `docs/layout.md` (`GlassBadge` is 22×64 px for one short word ≤ ~6 letters).
- **Code, parameter, result, and instructions `<pre>` areas**, plus safety/destructive warnings (`CommandGuardrail`, `ConsentBanner`, `Blocked` / `Confirm rerun`).

## 5. Phased Execution Order & Gates

1. **Phase 0 · Tooling, Tailwind v4, `@/` alias, & Feasibility Spike — DONE** *(Tailwind v4 + `@extension/ui-glass` installed via `shadcn@4.24.1`; all 16 `components/liquid-glass/` files verified untouched via `artifacts/ui-ux/liquid-glass-sha256.txt`; `baseline`, `phase0-shadowfix`, and `phase0-spike` passed)*
   - Capture baseline Brave screenshots into `artifacts/ui-ux/baseline/`.
   - Upgrade Tailwind v3 → v4, add `@/` alias, fix `pages/content/components.json`, and decide shared package vs. per-package install.
   - Run `npx shadcn@4.24.1 add https://liquidglass.onemorethink.dev/r/action-button.json` and `button.json` (leave `components/liquid-glass/` strictly untouched).
   - Gate: `pnpm typecheck`, `pnpm build:chrome && pnpm check:bundle`, plus Brave spike testing WebGL2 rendering, strict CSP fallback, and Shadow DOM compatibility.
2. **Phase 1 · Options & Trace Pages (`pages/options/` — Light DOM, lowest risk) — DONE** *(migrated `Options.tsx`, `LocalBridge.tsx`, `Grant.tsx`, `Consent.tsx`, `TraceInspector.tsx`; `artifacts/ui-ux/phase1-2-verified` passed 22/22)*
   - Migrate `Save & Reconnect` to `GlassActionButton` and companion actions/mode switches to `GlassButton` / `GlassTabs`.
   - Gate: keyboard navigation (Tab/Shift+Tab/Enter/Space/Escape), light/dark themes, reduced motion, `transport-connection-state.spec.ts`, and `tool-schema-and-preferences.spec.ts`.
3. **Phase 2 · MCP Popover (`pages/content/src/components/mcpPopover/` — Light DOM portal) — DONE** *(migrated `mcpPopover.tsx`, `PopoverControls.tsx`, `mcpPopoverStyles.ts`, `popover-glass.css`; `GlassMenu`/`GlassPopover` not installed; `ui.spec.ts` and `verdict-fixes.spec.ts` passed in `artifacts/ui-ux/phase1-2-verified`)*
   - Replace the single primary async action (`Insert` or `Reconnect`) with `GlassActionButton` and companion actions with `GlassButton` / `GlassButtonGroup` (install `button-group.json` via `shadcn@4.24.1`).
   - Evaluate `GlassMenu` / `GlassPopover` only if all existing selectors, focus restoration, and short-viewport bounds pass cleanly.
   - Run `modern-web-guidance` checks for any custom popover/a11y glue.
   - Gate: `ui.spec.ts` (200% zoom, keyboard flow, guardrail warning) and `verdict-fixes.spec.ts` (`hover-no-overlap`, `hover-short-viewport`).
4. **Phase 3 · Sidebar (`pages/content/src/components/sidebar/` — conditional) — DONE** *(migrated `Sidebar.tsx` tabs to `GlassTabs`, `ServerStatus.tsx` `Save & Reconnect`/`Cancel` to `GlassActionButton`/`GlassButton`, and `InstructionManager.tsx` actions to `GlassButton`; fixed stale `McpClient.isHealthy()` cleanup race; `artifacts/ui-ux/phase3-sidebar-v3` passed 25/25; bundle at 1,254,971 B / 93.0% of 1.35 MB)*
   - Execute only if Phase 0 confirms untouched `components/liquid-glass/` works inside Shadow DOM (or after a separate Sidebar Light DOM / `chrome.sidePanel` refactor). Otherwise document deferral cleanly.
5. **Phase 4 · Full Verification & Visual Regression Audit — DONE** *(16/16 `liquid-glass/` files verified untouched via `sha256sum`; Rust 7/7, typecheck 18/18, Vitest 71/71 files / 773/773 tests, `build:firefox` + `build:chrome` 13/13, bundle 1,254,971 B / 93.0% of 1.35 MB, `verify-release.mjs --checks-only` 4/4 PASS; full `DW_MATRIX=1 DW_STRESS=1` Brave matrix 195/197 in `artifacts/ui-ux/phase4-final` with 172 screenshots + 11/11 re-verified in `artifacts/ui-ux/phase4-recheck` after updating `performance-memory.spec.ts` for `GlassActionButton` accessible name and `server.mjs` `slow` delay)*
   - Verify `git diff` shows **zero modifications** inside `components/liquid-glass/` after `shadcn@4.24.1 add`.
   - Run: `pnpm test:rust`, `pnpm typecheck`, `pnpm exec vitest run`, `pnpm build:chrome`, `pnpm build:firefox`, `pnpm check:bundle`, `node scripts/verify-release.mjs --checks-only`, and `DW_MATRIX=1 DW_STRESS=1 pnpm exec playwright test --config tests/brave/playwright.config.ts`.
   - Inspect screenshots in `artifacts/ui-ux/` across light/dark, 200% zoom, `1280×360`, and `prefers-reduced-motion: reduce`; confirm zero clipped warnings, zero host-style leakage, and bounded heap/WebGL contexts in the 105-turn stress test.

## 6. Risks & Mitigations

| Risk | Mitigation |
| --- | --- |
| **Tailwind v4 upgrade regressions (especially Shadow DOM `important: true`)** | Migrate CSS in Phase 0 alone, run full Brave screenshot matrix before adding any Liquid Glass component. |
| **`1.35 MB` content-script bundle budget exceeded** | Install only needed registry JSONs (no `three` / `controls/`); check `pnpm check:bundle` immediately after Phase 0 install. |
| **Browser WebGL2 context limit across tabs/re-renders** | Never use Liquid Glass on repeated in-stream cards; only on transient popover/options/single toolbar controls. |
| **Shadow DOM style injection & DOM snapshotting failures** | Phase 0 Brave spike gates Sidebar migration; keep `components/liquid-glass/` untouched either way. |
| **Strict host CSP blocking WebGL2 or `data:image` snapshots** | Verify fallback rendering and zero console errors on CSP-restricted Brave fixtures. |
| **Playwright selector & focus-order churn** | Preserve existing `aria-label`s, roles, `.mcp-*` classes, and keyboard restoration across `ui.spec.ts` and `verdict-fixes.spec.ts`. |
