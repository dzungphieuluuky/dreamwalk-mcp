#!/usr/bin/env node
/**
 * Verifies that every --ma-* token inlined in mcpPopoverStyles.ts and
 * render_prescript/src/renderer/styles.ts matches packages/shared/lib/tokens.css
 * identically in both light and dark blocks.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function normalizeValue(v) {
  return v.replace(/\s+/g, ' ').trim();
}

function parseTokensFromBlock(blockText) {
  const tokens = new Map();
  // Strip CSS comments
  const cleaned = blockText.replace(/\/\*[\s\S]*?\*\//g, '');
  const re = /(--ma-[a-z0-9-]+)\s*:\s*([^;]+);/g;
  let m;
  while ((m = re.exec(cleaned)) !== null) {
    tokens.set(m[1], normalizeValue(m[2]));
  }
  return tokens;
}

function extractRuleBlocks(cssText) {
  const blocks = [];
  const cleaned = cssText.replace(/\/\*[\s\S]*?\*\//g, '');
  const re = /([^{}]+)\{([^{}]+)\}/g;
  let m;
  while ((m = re.exec(cleaned)) !== null) {
    blocks.push({ selector: m[1].trim(), body: m[2] });
  }
  return blocks;
}

function loadCanonicalTokens() {
  const src = fs.readFileSync(path.join(ROOT, 'packages/shared/lib/tokens.css'), 'utf8');
  const blocks = extractRuleBlocks(src);
  const light = new Map();
  const dark = new Map();
  for (const b of blocks) {
    const isDark = /dark/.test(b.selector);
    const target = isDark ? dark : light;
    for (const [k, v] of parseTokensFromBlock(b.body)) {
      target.set(k, v);
    }
  }
  return { light, dark };
}

function checkFile(relPath, canonical) {
  const src = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
  const blocks = extractRuleBlocks(src);
  const errors = [];
  let checkedLight = 0;
  let checkedDark = 0;

  for (const b of blocks) {
    // Skip host-specific overrides (e.g., gemini.google.com radius/font overrides)
    if (/gemini\.google|aistudio\.google|chatgpt\.com|perplexity\.ai|deepseek\.com|grok\.com/.test(b.selector)) {
      continue;
    }
    const tokens = parseTokensFromBlock(b.body);
    if (tokens.size === 0) continue;
    // Only check blocks that define the core --ma-bg token (canonical token definition blocks)
    if (!tokens.has('--ma-bg')) continue;

    const isDark = /dark/.test(b.selector);
    const expected = isDark ? canonical.dark : canonical.light;
    for (const [k, v] of tokens) {
      if (isDark) checkedDark++;
      else checkedLight++;
      if (!expected.has(k)) {
        errors.push(`${relPath} (${isDark ? 'dark' : 'light'}): unknown token ${k}`);
      } else if (expected.get(k) !== v) {
        errors.push(
          `${relPath} (${isDark ? 'dark' : 'light'}): ${k} mismatch\n  expected: ${expected.get(k)}\n  actual:   ${v}`,
        );
      }
    }
  }

  if (checkedLight === 0 || checkedDark === 0) {
    errors.push(`${relPath}: failed to locate both light (${checkedLight}) and dark (${checkedDark}) --ma-* token blocks`);
  }
  return { errors, checkedLight, checkedDark };
}

export function runTokenSyncCheck() {
  const canonical = loadCanonicalTokens();
  const targets = [
    'pages/content/src/components/mcpPopover/mcp-popover.css',
    'pages/content/src/render_prescript/src/renderer/card-styles.css',
  ];
  const allErrors = [];
  const summary = [];
  for (const t of targets) {
    const res = checkFile(t, canonical);
    summary.push(`${t}: ${res.checkedLight} light, ${res.checkedDark} dark tokens checked`);
    allErrors.push(...res.errors);
  }
  return { ok: allErrors.length === 0, errors: allErrors, summary };
}

function walkSourceFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'build') continue;
      walkSourceFiles(full, out);
    } else if (/\.(css|ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

export function runUiSurfaceContractCheck() {
  const canonical = loadCanonicalTokens();
  const defined = new Set([...canonical.light.keys(), ...canonical.dark.keys()]);
  const errors = [];

  // 1. Every var(--ma-*) referenced across UI packages must exist in packages/shared/lib/tokens.css
  const scanDirs = ['pages/content/src', 'pages/options/src', 'packages/ui-cards/src'];
  let checkedVarRefs = 0;
  for (const relDir of scanDirs) {
    for (const file of walkSourceFiles(path.join(ROOT, relDir))) {
      const rel = path.relative(ROOT, file);
      const src = fs.readFileSync(file, 'utf8');
      for (const m of src.matchAll(/var\(\s*(--ma-[a-z0-9-]+)/g)) {
        checkedVarRefs++;
        if (!defined.has(m[1])) {
          errors.push(`${rel}: undefined token reference ${m[1]}`);
        }
      }
    }
  }

  // 2. Zero @media (prefers-color-scheme ...) rules in content-script styles/sources
  let checkedContentFiles = 0;
  for (const file of walkSourceFiles(path.join(ROOT, 'pages/content/src'))) {
    checkedContentFiles++;
    const rel = path.relative(ROOT, file);
    const src = fs.readFileSync(file, 'utf8');
    if (/@media\s*\(\s*prefers-color-scheme\b/i.test(src)) {
      errors.push(`${rel}: forbidden @media (prefers-color-scheme) rule — injected surfaces must follow host luminance`);
    }
  }

  // 3. Rendering-context isolation boundaries must remain intact in source
  const boundaries = [
    { file: 'pages/content/src/components/sidebar/SidebarManager.tsx', pattern: /attachShadow\s*\(/, desc: 'Shadow DOM sidebar host' },
    { file: 'pages/content/src/components/mcpPopover/PopoverPortal.tsx', pattern: /createPortal\s*\(/, desc: 'document.body popover portal' },
    { file: 'pages/content/src/render_prescript/src/renderer/card-styles.css', pattern: /\.function-block\b/, desc: 'injected execution card styles' },
  ];
  for (const b of boundaries) {
    const src = fs.readFileSync(path.join(ROOT, b.file), 'utf8');
    if (!b.pattern.test(src)) {
      errors.push(`${b.file}: missing expected rendering-context boundary (${b.desc})`);
    }
  }

  // 4. Execution card interactive controls must enforce focus-visible ring, >= 24px target floor, and disabled state
  const cardCssPath = 'pages/content/src/render_prescript/src/renderer/card-styles.css';
  const cardCss = fs.readFileSync(path.join(ROOT, cardCssPath), 'utf8');
  const cardContracts = [
    { pattern: /\.function-block\s+:focus-visible\s*\{[^}]*var\(--ma-ring\)/, desc: '.function-block :focus-visible outline using var(--ma-ring)' },
    { pattern: /\.function-block\s+\.dw-action-btn\s*\{[^}]*min-width:\s*24px[^}]*min-height:\s*24px/, desc: '.dw-action-btn >= 24x24px target size' },
    { pattern: /\.function-block\s+\.dw-action-btn:disabled\s*\{/, desc: '.dw-action-btn:disabled state' },
  ];
  for (const c of cardContracts) {
    if (!c.pattern.test(cardCss)) {
      errors.push(`${cardCssPath}: missing required UI contract (${c.desc})`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    summary: [
      `${defined.size} canonical tokens loaded`,
      `${checkedVarRefs} var(--ma-*) references verified`,
      `${checkedContentFiles} content-script files checked for @media (prefers-color-scheme)`,
      `${boundaries.length} rendering-context boundaries verified`,
      `${cardContracts.length} execution-card a11y contracts verified`,
    ],
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const res = runTokenSyncCheck();
  const surface = runUiSurfaceContractCheck();
  for (const line of [...res.summary, ...surface.summary]) console.log(`[check:tokens] ${line}`);
  const errors = [...res.errors, ...surface.errors];
  if (errors.length > 0) {
    console.error('[check:tokens] FAILED:');
    for (const err of errors) console.error('  - ' + err);
    process.exit(1);
  }
  console.log('[check:tokens] OK — all inlined --ma-* tokens and UI surface contracts match packages/shared/lib/tokens.css');
}
