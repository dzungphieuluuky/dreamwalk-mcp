import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { makeEntryPointPlugin } from '@extension/hmr';
import { withPageConfig } from '@extension/vite-config';
import { IS_DEV } from '@extension/env';
import tailwindcss from '@tailwindcss/postcss';

const SCOPE_CLASS = '.dw-glass-scope';

const scopePopoverGlassCss = () => ({
  postcssPlugin: 'scope-popover-glass-css',
  Once(root: import('postcss').Root) {
    const file = (root.source?.input?.file ?? '').split('?')[0];
    if (!file.endsWith('popover-glass.css')) return;

    const isInsideAtRule = (node: import('postcss').Node, re: RegExp): boolean => {
      let cur = node.parent;
      while (cur) {
        if (cur.type === 'atrule' && re.test((cur as import('postcss').AtRule).name)) return true;
        cur = cur.parent;
      }
      return false;
    };

    const isNestedInsideRule = (node: import('postcss').Node): boolean => {
      let cur = node.parent;
      while (cur) {
        if (cur.type === 'rule') return true;
        cur = cur.parent;
      }
      return false;
    };

    const scopeSelector = (raw: string): string[] => {
      const sel = raw.trim();
      if (!sel) return [];
      if (sel.includes(SCOPE_CLASS)) return [sel];
      if (sel === ':root' || sel === ':host') return [SCOPE_CLASS];
      if (sel === '*') return [`:where(${SCOPE_CLASS})`, `:where(${SCOPE_CLASS}) *`];
      if (sel === '::before' || sel === '::after' || sel === '::backdrop') {
        return [`:where(${SCOPE_CLASS})${sel}`, `:where(${SCOPE_CLASS}) ${sel}`];
      }
      if (/^:(root|host)(?=[\s.:#[\]>+~]|$)/.test(sel)) {
        return [sel.replace(/^:(root|host)/g, SCOPE_CLASS)];
      }
      return [`:where(${SCOPE_CLASS}) ${sel}`];
    };

    root.walkRules(rule => {
      if (isInsideAtRule(rule, /^(keyframes|font-face|property)$/i)) return;
      if (isNestedInsideRule(rule)) return;
      const scoped = rule.selectors.flatMap(scopeSelector);
      rule.selectors = Array.from(new Set(scoped));
    });

    // Unwrap @layer wrappers so scoped utilities beat unlayered host resets
    // (e.g. `button { background: red; padding: 0; }`).
    const unwrapLayers = () => {
      let unwrapped = false;
      root.walkAtRules('layer', atRule => {
        if (!atRule.nodes || atRule.nodes.length === 0) {
          atRule.remove();
          unwrapped = true;
          return;
        }
        atRule.replaceWith(...atRule.nodes);
        unwrapped = true;
      });
      if (unwrapped) unwrapLayers();
    };
    unwrapLayers();
  },
});
scopePopoverGlassCss.postcss = true;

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
  publicDir: resolve(rootDir, 'public'),
  plugins: [IS_DEV && makeEntryPointPlugin()],
  build: {
    lib: {
      name: 'ContentScript',
      fileName: 'index',
      formats: ['iife'],
      entry: resolve(srcDir, 'index.ts'),
    },
    outDir: resolve(rootDir, '..', '..', 'dist', 'content'),
    rollupOptions: {
      input: {
        content: resolve(srcDir, 'index.ts'),
      },
      output: {
        entryFileNames: 'index.iife.js',
        assetFileNames: '[name].[ext]',
      },
    },
    cssCodeSplit: false,
  },
  css: {
    postcss: {
      plugins: [tailwindcss(), scopePopoverGlassCss()],
    },
  },
});
