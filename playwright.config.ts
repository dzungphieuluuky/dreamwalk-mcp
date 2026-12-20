import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: 'tests/e2e',
  use: { launchOptions: { executablePath: process.env.CHROMIUM_PATH } },
});
