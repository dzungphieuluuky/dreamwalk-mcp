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

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const res = runTokenSyncCheck();
  for (const line of res.summary) console.log(`[check:tokens] ${line}`);
  if (!res.ok) {
    console.error('[check:tokens] FAILED:');
    for (const err of res.errors) console.error('  - ' + err);
    process.exit(1);
  }
  console.log('[check:tokens] OK — all inlined --ma-* tokens match packages/shared/lib/tokens.css');
}
