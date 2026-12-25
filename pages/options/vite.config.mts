import { resolve } from 'node:path';
import { withPageConfig } from '@extension/vite-config';
import tailwindcss from '@tailwindcss/postcss';

const rootDir = resolve(import.meta.dirname);
const srcDir = resolve(rootDir, 'src');

export default withPageConfig({
  resolve: {
    alias: {
      '@/components/liquid-glass': resolve(rootDir, '..', '..', 'packages', 'ui-glass', 'src', 'components', 'liquid-glass'),
      '@': srcDir,
      '@src': srcDir,
    },
  },
  build: {
    outDir: resolve(rootDir, '..', '..', 'dist', 'options'),
    rollupOptions: {
      input: [resolve(rootDir, 'index.html'),resolve(rootDir, 'trace.html')],
    },
  },
  css: {
    postcss: {
      plugins: [tailwindcss()],
    },
  },
});
