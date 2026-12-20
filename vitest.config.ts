import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: [
      'tests/unit/**/*.test.ts',
      'packages/core-*/**/*.test.ts',
      'packages/host-adapters/**/*.test.ts',
      'packages/ui-cards/**/*.test.ts',
    ],
  },
});
