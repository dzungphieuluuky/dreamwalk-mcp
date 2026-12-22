import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@src': resolve(__dirname, 'pages/content/src'),
    },
  },
  test: {
    include: [
      'tests/unit/**/*.test.ts',
      'packages/core-*/**/*.test.ts',
      'packages/host-adapters/**/*.test.ts',
      'packages/ui-cards/**/*.test.ts',
    ],
  },
});
