# MCP SuperAssistant — Visual Token Spec (Vercel Geist, ink accent)

Status: **implemented (phase 1)** — `tokens.css` created and wired; tool cards,
popover, sidebar migrated. Deviations from the original plan are recorded in §7.1.
Screenshot matrix (§8.2) and CJK spot-check (§8.5) still pending. Source research:
4 subagent reports (GitHub peers, design systems, host-token survey, tokens/a11y) —
key provenances inline below. This file is the contract; deviations need a new
decision recorded here.

## 1. Locked decisions

1. **Palette family:** Vercel Geist (user-directed switch from the original
   warm-neutral). Geist `--ds-*` steps mapped by role: backgrounds 100/200,
   gray-100/200/300 fills, gray-400/500 borders, gray-900 secondary text,
   gray-1000 primary text; status fg = 900 step, solid = 700, tint = 100.
   Cool-neutral grays trade the warm host blend for Geist's black/white
   precision; panels sit on host canvases via hairline borders, as Geist does.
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

Values: Geist `--ds-*` steps (vercel.com/geist/colors) converted HSL→sRGB.
Contrast = computed (WCAG relative luminance, Python): all text pairs ≥4.5:1,
control borders ≥3:1 (gray-700 `#8f8f8f` light chosen over Geist gray-600
`#a8a8a8` at 2.35:1 to keep the non-text floor; dark uses gray-600 `#878787`).
Warning solid `#ffb224` is 1.8:1 on white as a graphic — Geist-faithful, and
safe only because status always pairs dot + icon + word.

| Token | Light | Dark | Notes |
|---|---|---|---|
| `--ma-bg` | `#ffffff` | `#0a0a0a` | Geist background-100 |
| `--ma-bg-subtle` | `#fafafa` | `#000000` | Geist background-200; sidebar shell |
| `--ma-card` | `#ffffff` | `#1a1a1a` | Geist gray-100 dark; hairline border carries it on host canvas |
| `--ma-popover` | `#ffffff` | `#1f1f1f` | Geist gray-200 dark |
| `--ma-muted` | `#fafafa` | `#111111` | Inset/code/payload backgrounds |
| `--ma-surface-hover` | `#f2f2f2` | `#1f1f1f` | Geist gray-100/200 |
| `--ma-surface-active` | `#ebebeb` | `#292929` | Geist gray-200/300 |
| `--ma-foreground` | `#171717` | `#ededed` | Geist gray-1000: 17.9:1 / 14.9:1 ✓ |
| `--ma-muted-foreground` | `#4d4d4d` | `#a1a1a1` | Geist gray-900: 8.1:1 / 6.7:1 ✓ small text OK |
| `--ma-primary` | `#171717` | `#ededed` | Geist primary button ink (black/white inverted) |
| `--ma-primary-foreground` | `#ffffff` | `#000000` | 17.9:1 both modes ✓ |
| `--ma-border` | `#ebebeb` | `#2e2e2e` | Geist gray-400, decorative separator (opaque) |
| `--ma-border-strong` | `#c9c9c9` | `#454545` | Geist gray-500; card boundary, never sole interactive indicator |
| `--ma-control-border` | `#8f8f8f` | `#878787` | Geist gray-700/600: 3.23:1 / 4.84:1 vs card (WCAG non-text ≥3:1 ✓) |
| `--ma-ring` | `#0072f5` | `#0072f5` | Geist blue-700 focus only: 4.5:1 / 3.9:1 ✓ |
| `--ma-disabled` | `#f2f2f2` surface | `#1a1a1a` surface | Surface only; disabled text uses `--ma-muted-foreground` |

Provenance: Geist `--ds-*` scales (https://vercel.com/geist/colors) — step
semantics 100 default bg / 200 hover / 300 active / 400 border / 900 text /
1000 primary text; hex converted from the live HSL triplets.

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
| `--ma-shadow-card` | Light: `0 2px 2px rgb(0 0 0 / 0.04)` (Geist shadow-small); Dark: `none` |
| `--ma-shadow-float` | Light: `0 16px 24px -8px rgb(0 0 0 / 0.08)`; Dark: `0 16px 24px -8px rgb(0 0 0 / 0.45)` — popover/sidebar overlay only |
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
| Success | `--ma-success-*` | `#297a3a` / `#effbef` / `#45a557` | `#62c073` / `#0b2212` / `#45a557` | 5.0:1 ✓ / 7.4:1 ✓ |
| Error | `--ma-error-*` | `#cb2a2f` / `#fff0f0` / `#da2f35` | `#ff6166` / `#2a1314` / `#da2f35` | 4.9:1 ✓ / 6.0:1 ✓ |
| Warning | `--ma-warning-*` | `#a35200` / `#fff6e5` / `#ffb224` | `#ff990a` / `#291800` / `#ffb224` | 5.2:1 ✓ / 8.0:1 ✓ |
| Running/info | `--ma-info-*` | `#0068d6` / `#f0f7ff` / `#0072f5` | `#52a8ff` / `#0f1c2e` / `#0072f5` | ≥4.5:1 ✓ / 6.9:1 ✓ |
| Disconnected | (uses muted) | fg = `--ma-muted-foreground`, dot `#8f8f8f` | fg = `--ma-muted-foreground`, dot `#878787` | Text ✓; dot graphic-only |

Each stem expands to `-foreground`, `-subtle`, `-solid`, `-border` (solid at
full opacity for 1px chip borders). Geist step semantics: 900 = text shade,
700 = solid/dot, 100 = tint — the AA-passing combination per scale. Warning
solid amber-700 is deliberately Geist-faithful despite low standalone
contrast; status is never color alone (dot + icon + word, §5 pairing rule).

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
  `pages/content/src/utils/shadowDom.ts` were re-pointed at Geist values and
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
