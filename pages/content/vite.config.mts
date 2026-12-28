import { resolve } from 'node:path';
import { build as viteBuild, type Plugin } from 'vite';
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
const outDir = resolve(rootDir, '..', '..', 'dist', 'content');

const sharedAliases = [
  { find: '@/components/liquid-glass', replacement: resolve(rootDir, '..', '..', 'packages', 'ui-glass', 'src', 'components', 'liquid-glass') },
  { find: '@src', replacement: srcDir },
  { find: '@', replacement: srcDir },
  { find: /^react\/jsx-dev-runtime$/, replacement: resolve(rootDir, 'node_modules/preact/jsx-runtime/dist/jsxRuntime.module.js') },
  { find: /^react\/jsx-runtime$/, replacement: resolve(rootDir, 'node_modules/preact/jsx-runtime/dist/jsxRuntime.module.js') },
  { find: /^react-dom\/client$/, replacement: resolve(rootDir, 'node_modules/preact/compat/client.mjs') },
  { find: /^react-dom\/test-utils$/, replacement: resolve(rootDir, 'node_modules/preact/test-utils/dist/testUtils.module.js') },
  { find: /^react-dom$/, replacement: resolve(rootDir, 'node_modules/preact/compat/dist/compat.module.js') },
  { find: /^react$/, replacement: resolve(rootDir, 'node_modules/preact/compat/dist/compat.module.js') },
  { find: /^preact\/hooks$/, replacement: resolve(rootDir, 'node_modules/preact/hooks/dist/hooks.module.js') },
  { find: /^preact$/, replacement: resolve(rootDir, 'node_modules/preact/dist/preact.module.js') },
];

const SIDEBAR_APP_STATE_ID = '\0dw-sidebar-app-state';
const SIDEBAR_BRIDGE_ID = '\0dw-sidebar-runtime-bridge';

const sidebarDepsBridgePlugin = (): Plugin => ({
  name: 'dw-sidebar-deps-bridge',
  enforce: 'pre',
  resolveId(source) {
    if (source === '@src/stores/appState' || source.endsWith('/stores/appState') || source.endsWith('/stores/appState.ts')) {
      return SIDEBAR_APP_STATE_ID;
    }
    if (
      source === '@src/core/runtime-bridge' ||
      source.endsWith('/core/runtime-bridge') ||
      source.endsWith('/core/runtime-bridge.ts')
    ) {
      return SIDEBAR_BRIDGE_ID;
    }
    return null;
  },
  load(id) {
    if (id === SIDEBAR_APP_STATE_ID) {
      return [
        "import { useSyncExternalStore, useRef } from 'react';",
        "const s = () => globalThis.__DW_SIDEBAR_DEPS__.appState;",
        "const store = () => s().useAppState;",
        "const shallowEq = (a, b) => {",
        "  if (Object.is(a, b)) return true;",
        "  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;",
        "  const ka = Object.keys(a), kb = Object.keys(b);",
        "  if (ka.length !== kb.length) return false;",
        "  for (let i = 0; i < ka.length; i++) if (!Object.is(a[ka[i]], b[ka[i]])) return false;",
        "  return true;",
        "};",
        "const useShallowSel = (selector) => {",
        "  const ref = useRef(undefined);",
        "  return (state) => {",
        "    const next = selector(state);",
        "    if (ref.current !== undefined && shallowEq(ref.current, next)) return ref.current;",
        "    ref.current = next;",
        "    return next;",
        "  };",
        "};",
        "const hook = (selector) => {",
        "  const st = store();",
        "  const sel = selector || (x => x);",
        "  return useSyncExternalStore(st.subscribe, () => sel(st.getState()), () => sel(st.getState()));",
        "};",
        "export const useAppState = Object.assign(hook, {",
        "  getState: () => store().getState(),",
        "  setState: (...a) => store().setState(...a),",
        "  subscribe: (...a) => store().subscribe(...a),",
        "});",
        "export const useConnectionStore = useAppState;",
        "export const useToolStore = useAppState;",
        "export const useUIStore = useAppState;",
        "export const useAdapterStore = useAppState;",
        "export const useConnectionStatus = () => hook(useShallowSel(x => ({",
        "  status: x.status, isConnected: x.status === 'connected', isConnecting: x.status === 'connecting',",
        "  isReconnecting: x.isReconnecting, error: x.error, revision: x.revision, serverInfo: x.serverInfo,",
        "  discoveryStatus: x.discoveryStatus, serverConfig: x.serverConfig, lastConnectedAt: x.lastConnectedAt,",
        "  connectionAttempts: x.connectionAttempts, maxRetryAttempts: x.serverConfig.retryAttempts,",
        "})));",
        "export const useServerConfig = () => hook(useShallowSel(x => ({ config: x.serverConfig, setConfig: x.setServerConfig })));",
        "export const useAvailableTools = () => hook(useShallowSel(x => ({ tools: x.availableTools, setAvailableTools: x.setAvailableTools })));",
        "export const useToolExecution = () => hook(useShallowSel(x => ({",
        "  executions: x.toolExecutions, isExecuting: x.isExecuting, lastExecutionId: x.lastExecutionId,",
        "  startExecution: x.startToolExecution, updateExecution: x.updateToolExecution,",
        "  completeExecution: x.completeToolExecution, getExecution: x.getToolExecution,",
        "})));",
        "export const useToolEnablement = () => hook(useShallowSel(x => ({",
        "  enabledTools: x.enabledTools, isLoadingEnablement: x.isLoadingEnablement,",
        "  setToolsEnabled: x.setToolsEnabled, enablementError: x.enablementError,",
        "  isToolEnabled: x.isToolEnabled, loadToolEnablementState: x.loadToolEnablementState,",
        "})));",
        "export const useSidebarState = () => hook(useShallowSel(x => ({",
        "  isVisible: x.sidebar.isVisible, isMinimized: x.sidebar.isMinimized, position: x.sidebar.position,",
        "  width: x.sidebar.width, toggleSidebar: x.toggleSidebar, toggleMinimize: x.toggleMinimize,",
        "  resizeSidebar: x.resizeSidebar, setSidebarVisibility: x.setSidebarVisibility,",
        "})));",
        "export const useTheme = () => hook(useShallowSel(x => ({ theme: x.theme, setTheme: x.setTheme })));",
        "export const useUserPreferences = () => hook(useShallowSel(x => ({ preferences: x.preferences, updatePreferences: x.updatePreferences })));",
        "export const useMCPState = () => hook(useShallowSel(x => ({ mcpEnabled: x.mcpEnabled, setMCPEnabled: x.setMCPEnabled })));",
        "export const useCurrentAdapter = () => {",
        "  const slice = hook(useShallowSel(x => {",
        "    const reg = x.activeAdapterName ? x.registeredPlugins[x.activeAdapterName] : undefined;",
        "    return {",
        "      activeAdapterName: x.activeAdapterName, plugin: reg?.plugin, status: reg?.status ?? 'inactive',",
        "      isReady: Boolean(reg?.plugin && reg?.status === 'active'), capabilities: x.currentCapabilities,",
        "      error: x.lastAdapterError, health: x.adapterHealth, recheckHealth: x.recheckAdapterHealth,",
        "    };",
        "  }));",
        "  return {",
        "    ...slice,",
        "    hasCapability: (cap) => slice.capabilities.includes(cap),",
        "    insertText: async (text, opts) => (slice.plugin?.insertText ? slice.plugin.insertText(text, opts) : false),",
        "    attachFile: async (file, opts) => (slice.plugin?.attachFile ? slice.plugin.attachFile(file, opts) : false),",
        "    submitForm: async (opts) => (slice.plugin?.submitForm ? slice.plugin.submitForm(opts) : false),",
        "  };",
        "};",
        "export const initialUserPreferences = new Proxy({}, { get: (_, k) => s().initialUserPreferences[k] });",
      ].join('\n');
    }
    if (id === SIDEBAR_BRIDGE_ID) {
      return `
        const b = () => globalThis.__DW_SIDEBAR_DEPS__.runtimeBridge;
        export const runtimeBridge = new Proxy({}, {
          get: (_, k) => {
            const target = b();
            const v = target[k];
            return typeof v === 'function' ? v.bind(target) : v;
          },
        });
        export const contextBridge = runtimeBridge;
        export const mcpClient = runtimeBridge;
      `;
    }
    return null;
  },
});

const buildLazySidebarPlugin = (): Plugin => {
  let built = false;
  return {
    name: 'dw-build-lazy-sidebar',
    async closeBundle() {
      if (built) return;
      built = true;
      await viteBuild({
        configFile: false,
        root: rootDir,
        resolve: { alias: sharedAliases },
        plugins: [sidebarDepsBridgePlugin()],
        define: { 'process.env.NODE_ENV': JSON.stringify(IS_DEV ? 'development' : 'production') },
        css: { postcss: { plugins: [tailwindcss()] } },
        build: {
          emptyOutDir: false,
          outDir,
          minify: !IS_DEV,
          sourcemap: IS_DEV,
          lib: {
            entry: resolve(srcDir, 'components', 'sidebar', 'sidebar-entry.tsx'),
            formats: ['es'],
            fileName: () => 'sidebar.js',
          },
          rollupOptions: {
            output: {
              entryFileNames: 'sidebar.js',
              assetFileNames: 'sidebar.[ext]',
            },
          },
          cssCodeSplit: false,
        },
      });
    },
  };
};

export default withPageConfig({
  resolve: { alias: sharedAliases },
  publicDir: resolve(rootDir, 'public'),
  plugins: [IS_DEV && makeEntryPointPlugin(), buildLazySidebarPlugin()],
  build: {
    lib: {
      name: 'ContentScript',
      fileName: 'index',
      formats: ['iife'],
      entry: resolve(srcDir, 'index.ts'),
    },
    outDir,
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