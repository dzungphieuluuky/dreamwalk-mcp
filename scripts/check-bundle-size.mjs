#!/usr/bin/env node
/**
 * Bundle size budget gate — fails (exit 1) when dist bundles exceed their
 * budgets, so regressions surface in CI instead of in host tabs.
 * Budgets are uncompressed bytes, set ~5-8% above Dec 2026 baseline
 * (content 1,255,300 B / background 706,288 B). Tighten as the
 * per-host split / lazy-hydration work lands.
 */
import { statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const BUDGETS = [
  { file: 'dist/content/index.iife.js', maxBytes: 1_350_000 },
  { file: 'dist/background.js', maxBytes: 780_000 },
];

let failed = false;
for (const { file, maxBytes } of BUDGETS) {
  let size;
  try {
    size = statSync(join(root, file)).size;
  } catch {
    console.error(`MISSING ${file} — build first (pnpm build:chrome)`);
    failed = true;
    continue;
  }
  const pct = ((size / maxBytes) * 100).toFixed(1);
  const status = size > maxBytes ? 'OVER' : 'ok';
  if (size > maxBytes) failed = true;
  console.log(`${status} ${file}: ${size.toLocaleString()} B (${pct}% of ${(maxBytes / 1e6).toFixed(2)} MB budget)`);
}

process.exit(failed ? 1 : 0);
