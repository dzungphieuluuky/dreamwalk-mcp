import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  outputDir: '../../test-results/brave',
  timeout: 45000,
  expect: { timeout: 8000 },
  fullyParallel: true,
  workers: 3,
});
