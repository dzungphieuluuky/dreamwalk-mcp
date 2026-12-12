# MCP SuperAssistant — Visual Token Spec (warm-neutral, ink accent)

Status: **implemented (phase 1)** — `tokens.css` created and wired; tool cards,
popover, sidebar migrated. Deviations from the original plan are recorded in §7.1.
Screenshot matrix (§8.2) and CJK spot-check (§8.5) still pending. Source research:
4 subagent reports (GitHub peers, design systems, host-token survey, tokens/a11y) —
key provenances inline below. This file is the contract; deviations need a new
decision recorded here.

## 1. Locked decisions

1. **Palette family:** warm-neutral (between Claude/Grok warm greys and ChatGPT/GitHub
   cool greys), derived from the verified host denominator: light canvases
   `#ffffff`–`#faf9f5`, dark canvases `#101013`–`#212121`, 1px hairline borders,
   8–16px card radii, humanist sans falling back to Inter/system.
2. **Accent:** neutral ink (foreground colour inverted). No brand hue anywhere.
   Blue appears only as focus ring / info-running status.
3. **Fixed palette first:** one shared token set for all 14 hosts. No per-host
   palettes, no runtime host sampling in phase 1 (phase-2 candidate, §9).
4. **Border-first elevation** in-stream; shadow only on floating layers. No glass/blur.
5. **No webfonts.** System/Inter stack + CJK fallbacks (§4).

Rejected and not to re-litigate without new evidence: Material 3 Expressive,
glassmorphism, bento, neo-brutalism, Linear/Raycast dark-glow, Fluent 2 / Carbon
wholesale, per-host brand accents (ChatGPT teal, Claude clay, Gemini blue, T3 pink),
LibreChat teal as default (kept only as a documented alternative).

## 2. Token file contract

| Item | Spec |
|---|---|
| Proposed path | `packages/ui/lib/tokens.css` (single source of truth; `@extension/ui` already ships `dist/global.css`, `sideEffects: true`) |
| Format | Plain CSS custom properties, hex values only in phase 1. No `oklch`, `light-dark()`, `color-mix()` — zero derivation risk across hosts |
| Naming | `--ma-*` prefix (avoids collisions with host pages and gives a grep-able migration target). Semantic names only; components never reference raw ramp steps |
| Fork mechanism | Same token names, two value sets. Selector per consumption context (§3) — decided at implementation time, must not change token names |

Existing consumption points this file must serve (verified in repo):

- Sidebar/options Tailwind pages: `packages/ui/lib/global.css`,
  `pages/content/src/tailwind-input.css`, `pages/options/src/index.css`
  (Tailwind configs are near-empty: `packages/tailwind-config/tailwind.config.ts`,
  `pages/content/tailwind.config.ts` with `important: true` for Shadow DOM).
- Injected tool cards: plain-string CSS in
  `pages/content/src/render_prescript/src/renderer/styles.ts` (no Tailwind).
  Phase 1 must inline the *same* `--ma-*` names there; mechanism (generated block
  vs. duplicated literals) is an implementation decision, but drift between the
  two copies is a defect — acceptance §8 checks it.
- `pages/content/src/components/sidebar/styles/sidebar.css` — structural CSS;
  colour values move to tokens, layout stays.

## 3. Theme switching

| Context | Light selector | Dark selector | Decided by |
|---|---|---|---|
| Owned pages (options, sidepanel) | `:root` | `.dark` (shadcn convention) | Existing page mechanism — inventory first |
| Shadow-DOM sidebar | `:host` / root | `[data-ma-theme="dark"]` on shadow host | Host-page luminance |
| Injected tool cards | `.function-block` (existing) | `.function-block.theme-dark` (existing) | Existing `themeDetector` |

Rule: injected surfaces follow **host luminance**, never OS
`prefers-color-scheme`. The existing detector output already encodes this; phase 1
only re-points it at the token forks above.

## 4. Core tokens

Values: warm-neutral denominator (host survey) with status/ring values swapped to
AA-passing donors (§5). Contrast column = computed this session (WCAG relative
luminance, Python); re-verify with a checker tool at implementation (§8).

| Token | Light | Dark | Notes |
|---|---|---|---|
| `--ma-bg` | `#ffffff` | `#1c1c1b` | Owned-page canvas |
| `--ma-bg-subtle` | `#f5f5f3` | `#232322` | Sidebar shell; inset regions step |
| `--ma-card` | `#ffffff` | `#262625` | Tool cards, panels. Dark: one lightness step above typical host canvas (`#171717`–`#212121`) |
| `--ma-popover` | `#ffffff` | `#2f2f2e` | MCP popover, menus |
| `--ma-muted` | `#f5f5f3` | `#262625` | Inset/code/payload backgrounds |
| `--ma-surface-hover` | `#f0efeb` | `#2d2d2b` | Hover for rows/buttons |
| `--ma-surface-active` | `#ecebe6` | `#333331` | Pressed/selected |
| `--ma-foreground` | `#1c1c1a` | `#ececea` | 17.1:1 / 12.8–14.4:1 on card ✓ |
| `--ma-muted-foreground` | `#6b6a63` | `#a3a29b` | 5.4:1 on white, 5.0:1 on subtle; 6.7:1 / 5.9:1 dark ✓ (small text OK) |
| `--ma-primary` | `#1c1c1a` | `#ececea` | Ink fill: Run/primary buttons, toggles on |
| `--ma-primary-foreground` | `#ffffff` | `#1c1c1b` | 17.1:1 / 14.4:1 ✓ |
| `--ma-border` | `#e4e3dd` | `#333331` | Decorative separator (opaque, not alpha) |
| `--ma-border-strong` | `#c9c8c0` | `#3f3f3c` | Card boundary; reinforced by surface step + shadow. Below 3:1 like every host's own borders — decorative, never the sole indicator of an interactive control |
| `--ma-control-border` | `#93928a` | `#83827b` | Inputs, buttons: 3.13:1 / 3.93:1 vs card (WCAG non-text ≥3:1 ✓) |
| `--ma-ring` | `#0969da` | `#4493f8` | Focus ring only: 5.2:1 / 4.9:1 ✓ |
| `--ma-disabled` | `#ecebe6` surface | `#2d2d2b` surface | Surface only. Disabled *text* uses `--ma-muted-foreground` — no low-contrast text token |

Provenance: neutrals = host-denominator derivation; ring/info = Primer accent
family (`#0969da`/`#4493f8`, verified live Primer CSS); ink-primary pattern =
Browser MCP monochrome tokens ([repo](https://github.com/BrowserMCP/mcp/blob/main/apps/extension/src/entrypoints/popup/style.css),
7,479★, Apache-2.0).

### Radius

| Token | Value |
|---|---|
| `--ma-radius-sm` | `6px` (chips, small controls) |
| `--ma-radius-md` | `8px` (buttons, inputs) |
| `--ma-radius-card` | `10px` default — **only token allowed per-host variance**, ∈ {8, 10, 12, 16} (preserves today's `HOST_OVERRIDES` radii) |
| `--ma-radius-lg` | `14px` (popover, large panels) |
| `--ma-radius-pill` | `999px` (instruction chip, status dots) |

### Typography

| Token | Spec |
|---|---|
| `--ma-font-sans` | `Inter, ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif` (CJK fallbacks required for Kimi/Qwen/DeepSeek/Z.ai tool names) |
| `--ma-font-mono` | `ui-monospace, "SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace` — tool names, params, raw payloads, results only; never body copy |
| Text sizes | UI 13px/1.45, small 12px, meta 11px. Dense by design (devtool), ≥11px floor |

### Spacing, elevation, motion

| Token | Spec |
|---|---|
| `--ma-space-*` | `4 / 6 / 8 / 12 / 16` px scale |
| `--ma-control-h` | `28px` small, `32px` default; status chip `20px`; interactive rows ≥28px touch height |
| `--ma-shadow-card` | Light: `0 1px 2px rgb(28 28 26 / 0.06)`; Dark: `none` (lightness step carries it) |
| `--ma-shadow-float` | Light: `0 8px 24px rgb(28 28 26 / 0.12)`; Dark: `0 8px 24px rgb(0 0 0 / 0.45)` — popover/sidebar overlay only |
| `--ma-motion-fast` | `150ms` ease (hover/press) |
| `--ma-motion-expand` | `200ms` ease (chevron/disclosure) |

Motion rules: spinner for running, never whole-card pulse; under
`prefers-reduced-motion` spinner/pulse/chevron-rotation become static;
prefer instant/opacity reveal over height animation in-stream (layout thrash
in host chat — existing flicker-free requirement wins over animation).

## 5. Status tokens

Pairing rule (all statuses): **subtle bg + foreground text**, always with icon +
word label (never colour alone, WCAG 1.4.1). Solids are for dots/icons/borders
only — never white text on solid at ≤13px. Ratios computed this session against
the *subtle* background (worst case) and against card white/dark.

| Status | Token stem | Light fg / subtle / solid | Dark fg / subtle / solid | AA (fg on subtle) |
|---|---|---|---|---|
| Success | `--ma-success-*` | `#0e700e` / `#e9f5ee` / `#1f883d` | `#3dd68c` / `#132d21` / `#3fb950` | 5.6:1 ✓ / 7.9:1 ✓ |
| Error | `--ma-error-*` | `#b10e1c` / `#fdecea` / `#d1242f` | `#ff9592` / `#3b1219` / `#f85149` | 6.2:1 ✓ / 7.8:1 ✓ |
| Warning | `--ma-warning-*` | `#8a3707` / `#fff4d6` / `#b54708` | `#f5b722` / `#33270a` / `#d29922` | 7.3:1 ✓ / 8.1:1 ✓ |
| Running/info | `--ma-info-*` | `#0969da` / `#e8f0fe` / `#0969da` | `#70b8ff` / `#0d2847` / `#4493f8` | 4.5:1 ✓ / 7.1:1 ✓ |
| Disconnected | (uses muted) | fg = `--ma-muted-foreground`, dot `#8f8e87` | fg = `--ma-muted-foreground`, dot `#83827b` | Text ✓; dot graphic-only |

Each stem expands to `-foreground`, `-subtle`, `-solid`, `-border` (solid at
full opacity for 1px chip borders). Donors: Fluent 2 light foregrounds
(`#0e700e`, `#8a3707`, `#b10e1c` — Radix light step-11 fails AA on tints:
green/blue ~4.3:1, amber ~4.2:1), Radix dark step-11s, Primer solids
(`#1f883d`, `#d1242f`, `#d29922` — all ≥4.5:1 vs card even as graphics),
MCP Inspector's connected/connecting/disconnected semantics + dark-lift rule
([theme](https://github.com/modelcontextprotocol/inspector/blob/main/clients/web/src/theme/theme.ts)).

## 6. Per-surface application

| Surface | Tokens |
|---|---|
| Sidebar shell | `--ma-bg-subtle` bg, `--ma-border` inline edge, `--ma-shadow-float` when overlaying (never in push mode). Collapsed rail: same bg, ink iconography |
| Sidebar header/rows | `--ma-foreground` / `--ma-muted-foreground` meta; hover `--ma-surface-hover`; selected `--ma-surface-active` |
| Tool card (in-stream) | `--ma-card` bg, `1px --ma-border-strong`, `--ma-radius-card`, `--ma-shadow-card`; header row: tool name mono `--ma-foreground`, description `--ma-muted-foreground`, Run = `--ma-primary` ink button |
| Tool card expanded | Payload/code inset `--ma-muted` + mono; result/error region uses status subtle+fg pair; chevron `150ms` |
| Tool card states | Running `--ma-info-*` (spinner+word), Success/Error/Warning `--ma-*-*` per §5, Disconnected muted + icon |
| MCP popover / TabPicker | `--ma-popover`, `--ma-border-strong`, `--ma-radius-lg`, `--ma-shadow-float` |
| Instruction chip | `--ma-muted` bg, `--ma-muted-foreground` text, `--ma-radius-pill` |
| Options / consent / trace pages | Same tokens via owned-page fork (§3); trace inspector log levels map to status stems |

## 7. Migration map (current → spec)

From `pages/content/src/render_prescript/src/renderer/styles.ts` today:

| Current | → Spec |
|---|---|
| `--light-primary #1a73e8`, `--dark-primary #8ab4f8`, primary surfaces | **Removed.** `--ma-primary` ink; blue survives only as `--ma-ring`/`--ma-info-*` |
| `--light-success #34a853`, `--dark-success #34a853` | Split: `--ma-success-foreground` (text) + `--ma-success-solid` (dot/icon) |
| `--light-error #ea4335` / `--dark-error #f28b82` | `--ma-error-foreground` `#b10e1c` / `#ff9592`; solid `#d1242f` / `#f85149` |
| `--light-warning #fbbc04` (fails everything on white) | `--ma-warning-*` (§5); `#fbbc04`-class fills forbidden |
| `--dark-bg #1e1e1e`, `--dark-surface #2d2d2d`, `--dark-surface-secondary #282828` | `--ma-card #262625`, `--ma-popover #2f2f2e`, `--ma-bg #1c1c1b` (card now sits one step above host canvas instead of flat) |
| `--light-border*`, `--dark-border*` alpha triplets | `--ma-border` / `--ma-border-strong` / `--ma-control-border` (opaque) |
| `--border-radius*` + `HOST_OVERRIDES` (radius + font + ChatGPT dark bg `#303030`) | `--ma-radius-*` scale; host overrides shrink to `--ma-radius-card` + `--ma-font-sans` name only; per-host colour overrides deleted |
| Hard-coded `rgba(26,115,232,…)` tints (Google blue alphas) | `--ma-info-subtle` / `--ma-ring` |

Sidebar (`sidebar.css` + Tailwind utilities): colours move behind the same
`--ma-*` names via Tailwind theme mapping at implementation; layout/spacing
classes unchanged.

### 7.1 Implementation notes (phase 1, as built)

- **Popover is light DOM, not Shadow DOM.** Its sheet injects into
  `document.head`, so it defines the `--ma-*` set on `:root` itself and forks
  dark via `:root[data-ma-theme="dark"]`, synced from the existing
  host-luminance detector in `useInjectStyles(isDarkMode)`. `var()` uses in
  that file carry light-hex fallbacks so first paint before injection is safe.
- **Sidebar `slate-*`/`neutral-*` utilities were not rewritten** to semantic
  classes (~380 occurrences). Instead the existing force-remap generators in
  `pages/content/src/utils/shadowDom.ts` were re-pointed at warm values and
  extended with `neutral-*` rules — same visible result, no class churn.
  Semantic-class migration remains a future cleanup.
- **Excluded from the legacy purge:** host-adapter inline styles that mimic
  host chrome (`deepseek.adapter.ts`, `gemini.adapter.ts`) and the
  unreferenced legacy `render_prescript/prescript.js`.
- **Verified at implementation:** content-script `tsc --noEmit` clean;
  `tests/unit/cards.test.ts` 3/3; Vite production builds of content script
  and options pass with tokens present in output CSS; legacy-hex grep clean
  in migrated files; token-drift check across the three copies clean for
  colour values (whitespace/subset differences only).
- **Still pending:** §8.1 checker-tool contrast re-verification, §8.2
  screenshot matrix, §8.5 CJK spot-check.

## 8. Acceptance criteria

1. Every text pair in §4–§5 re-verified ≥4.5:1 with a contrast checker tool
   (this spec's ratios are hand-computed ±0.2).
2. Screenshot matrix: 14 hosts × light/dark for tool card (all states),
   sidebar, popover. Minimum smoke set if all 14 is impractical: ChatGPT,
   Claude, Gemini, GitHub Copilot — both modes each.
3. No colour-only status; icon+word present; `prefers-reduced-motion` checked.
4. Shadow-DOM isolation: no host-variable leakage in either direction;
   tokens resolve identically in Tailwind pages and string-CSS cards
   (drift check between `tokens.css` and the inlined copy).
5. CJK tool-name rendering spot-check (Kimi or Qwen).
6. No external font requests; no per-host colour overrides remain in
   `HOST_OVERRIDES`; grep for legacy hexes (`#1a73e8`, `#34a853`, `#fbbc04`,
   `26,115,232`) returns zero hits in UI code.

## 9. Out of scope / phase 2 candidates

- Runtime host sampling (Continue-style `var(--host-var, fallback)` chains,
  clamped `color-mix` tinting) — only behind the fixed fallback, never
  load-bearing; code-block surfaces must never be sampled.
- Manual theme toggle / density setting in sidebar; OS-following owned pages.
- Geist hex adoption (unverified from primary source) — borrow structure only.
- Any per-host palettes for DeepSeek/Qwen/Z.ai (dark tokens unverified —
  fixed palette covers them until measured directly).

## 10. Sources

- Radix Colors — scale semantics + dark step-11s: https://www.radix-ui.com/colors/docs/palette-composition/understanding-the-scale , https://github.com/radix-ui/colors
- shadcn/ui semantic token convention: https://ui.shadcn.com/docs/theming
- Browser MCP tokens: https://github.com/BrowserMCP/mcp/blob/main/apps/extension/src/entrypoints/popup/style.css
- MCP Inspector status tokens: https://github.com/modelcontextprotocol/inspector/blob/main/clients/web/src/theme/theme.ts
- Fluent 2 status foregrounds: https://fluent2.microsoft.design/color-tokens
- Primer primitives (ring/solids): https://github.com/primer/primer-primitives
- Host token survey (ChatGPT SDK tokens, Gemini `--gem-sys-color--*`, Grok
  `--grok-*`, Kimi bundles, Primer live CSS): per-host URLs in subagent report
  `HostNative`, summarised in §1.1
- WCAG: https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum ,
  https://www.w3.org/WAI/WCAG22/Understanding/use-of-color
