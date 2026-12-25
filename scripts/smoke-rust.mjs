import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

// Exercise the packaged extension through the same isolated MCP proxy as the browser suite.
execFileSync(
  process.execPath,
  [
    fileURLToPath(import.meta.resolve('@playwright/test/cli')),
    'test',
    '--config=tests/brave/playwright.config.ts',
    '--output=test-results/packaged-smoke',
    'tests/brave/packaged-smoke.spec.ts',
  ],
  { stdio: 'inherit', env: { ...process.env, BRAVE_PATH: process.env.CHROMIUM_PATH || process.env.BRAVE_PATH } },
);
