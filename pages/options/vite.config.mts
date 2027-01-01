import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { withPageConfig } from '@extension/vite-config';
import tailwindcss from '@tailwindcss/postcss';

const rootDir = resolve(import.meta.dirname);
const srcDir = resolve(rootDir, 'src');
const require = createRequire(import.meta.url);

export default withPageConfig({
  resolve: {
    alias: {
      '@/components/liquid-glass': resolve(rootDir, '..', '..', 'packages', 'ui-glass', 'src', 'components', 'liquid-glass'),
      '@src': srcDir,
      '@': srcDir,
      'react/jsx-dev-runtime': require.resolve('preact/jsx-dev-runtime'),
      'react/jsx-runtime': require.resolve('preact/jsx-runtime'),
      'react-dom/client': require.resolve('preact/compat/client'),
      'react-dom/test-utils': require.resolve('preact/test-utils'),
      'react-dom': require.resolve('preact/compat'),
      react: require.resolve('preact/compat'),
    },
  },
  build: {
    outDir: resolve(rootDir, '..', '..', 'dist', 'options'),
    rollupOptions: {
      input: [resolve(rootDir, 'index.html'), resolve(rootDir, 'trace.html')],
    },
  },
  css: {
    postcss: {
      plugins: [tailwindcss()],
    },
  },
});
