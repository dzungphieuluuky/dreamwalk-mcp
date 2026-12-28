#!/usr/bin/env node
/**
 * Bundle size budget gate — fails (exit 1) when dist bundles exceed their
 * budgets, so regressions surface in CI instead of in host tabs.
 * Budgets are uncompressed bytes, set ~5-8% above Dec 2026 baseline
 * (content 1,255,300 B / background 706,288 B). Tighten as the
 * per-host split / lazy-hydration work lands.
 */
import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const BUDGETS = [
  { file: 'dist/content/index.iife.js', maxBytes: 610_000 },
  { file: 'dist/content/sidebar.js', maxBytes: 310_000 },
  { file: 'dist/content/sidebar.css', maxBytes: 90_000 },
  { file: 'dist/background.js', maxBytes: 260_000 },
  { file: 'dist/google-bootstrap.js', maxBytes: 4_096 },
];

const FORBIDDEN_MARKERS = [
  {
    file: 'dist/content/index.iife.js',
    markers: [
      'gl_FragColor',
      'createShader',
      '@ui-sdk',
      'tailwind-merge',
      'react-dom',
      'react.production',
      'react-dom-client',
      '__REACT_DEVTOOLS_GLOBAL_HOOK__',
      'AGFzbQ',
      'WebAssembly.Module',
    ],
  },
  {
    file: 'dist/background.js',
    markers: ['AGFzbQ', 'WebAssembly.Module'],
  },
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

for (const { file, markers } of FORBIDDEN_MARKERS) {
  try {
    const body = readFileSync(join(root, file), 'utf8');
    for (const marker of markers) {
      if (body.includes(marker)) {
        console.error(`FORBIDDEN ${file} still contains "${marker}"`);
        failed = true;
      }
    }
  } catch {
    // Already reported as MISSING above.
  }
}

process.exit(failed ? 1 : 0);
