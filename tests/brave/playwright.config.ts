import { defineConfig } from '@playwright/test';
import { cpus } from 'node:os';

export default defineConfig({
  testDir: '.',
  outputDir: '../../test-results/brave',
  timeout: process.env.CI ? 90_000 : 45_000,
  expect: { timeout: process.env.CI ? 15_000 : 8_000 },
  fullyParallel: true,
  workers: process.env.CI ? 2 : Math.min(Math.max(3, Math.floor(cpus().length / 2)), 6),
  retries: process.env.CI ? 1 : 0,
});
