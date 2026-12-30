import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@/components/liquid-glass': resolve(__dirname, 'packages/ui-glass/src/components/liquid-glass'),
      '@': resolve(__dirname, 'pages/content/src'),
      '@src': resolve(__dirname, 'pages/content/src'),
    },
  },
  test: {
    include: [
      'tests/unit/**/*.test.ts',
      'tests/properties/**/*.test.ts',
      'formal/**/*.test.ts',
      'packages/core-*/**/*.test.ts',
      'packages/host-adapters/**/*.test.ts',
      'packages/ui-cards/**/*.test.ts',
    ],
  },
});
