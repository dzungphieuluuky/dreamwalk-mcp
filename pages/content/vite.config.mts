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

const SHIM_PREFIX = '\0dw-ui-dep:';

const SHIM_MODULES: Record<string, string> = {
  appState: [
    "import { useSyncExternalStore, useRef } from 'react';",
    'const s = () => globalThis.__DW_SIDEBAR_DEPS__.appState;',
    'const store = () => s().useAppState;',
    'const shallowEq = (a, b) => {',
    '  if (Object.is(a, b)) return true;',
    "  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;",
    '  const ka = Object.keys(a), kb = Object.keys(b);',
    '  if (ka.length !== kb.length) return false;',
    '  for (let i = 0; i < ka.length; i++) if (!Object.is(a[ka[i]], b[ka[i]])) return false;',
    '  return true;',
    '};',
    'const useShallowSel = (selector) => {',
    '  const ref = useRef(undefined);',
    '  return (state) => {',
    '    const next = selector(state);',
    '    if (ref.current !== undefined && shallowEq(ref.current, next)) return ref.current;',
    '    ref.current = next;',
    '    return next;',
    '  };',
    '};',
    'const hook = (selector) => {',
    '  const st = store();',
    '  const sel = selector || (x => x);',
    '  return useSyncExternalStore(st.subscribe, () => sel(st.getState()), () => sel(st.getState()));',
    '};',
    'export const useAppState = Object.assign(hook, {',
    '  getState: () => store().getState(),',
    '  setState: (...a) => store().setState(...a),',
    '  subscribe: (...a) => store().subscribe(...a),',
    '});',
    'export const useConnectionStatus = () => hook(useShallowSel(x => ({',
    "  status: x.status, isConnected: x.status === 'connected', isConnecting: x.status === 'connecting',",
    '  isReconnecting: x.isReconnecting, error: x.error, revision: x.revision, serverInfo: x.serverInfo,',
    '  discoveryStatus: x.discoveryStatus, serverConfig: x.serverConfig, lastConnectedAt: x.lastConnectedAt,',
    '  connectionAttempts: x.connectionAttempts, maxRetryAttempts: x.serverConfig.retryAttempts,',
    '})));',
    'export const useServerConfig = () => hook(useShallowSel(x => ({ config: x.serverConfig, setConfig: x.setServerConfig })));',
    'export const useAvailableTools = () => hook(useShallowSel(x => ({ tools: x.availableTools, setAvailableTools: x.setAvailableTools })));',
    'export const useToolExecution = () => hook(useShallowSel(x => ({',
    '  executions: x.toolExecutions, isExecuting: x.isExecuting, lastExecutionId: x.lastExecutionId,',
    '  startExecution: x.startToolExecution, updateExecution: x.updateToolExecution,',
    '  completeExecution: x.completeToolExecution, getExecution: x.getToolExecution,',
    '})));',
    'export const useToolEnablement = () => hook(useShallowSel(x => ({',
    '  enabledTools: x.enabledTools, isLoadingEnablement: x.isLoadingEnablement,',
    '  setToolsEnabled: x.setToolsEnabled, enablementError: x.enablementError,',
    '  isToolEnabled: x.isToolEnabled, loadToolEnablementState: x.loadToolEnablementState,',
    '})));',
    'export const useSidebarState = () => hook(useShallowSel(x => ({',
    '  isVisible: x.sidebar.isVisible, isMinimized: x.sidebar.isMinimized, position: x.sidebar.position,',
    '  width: x.sidebar.width, toggleSidebar: x.toggleSidebar, toggleMinimize: x.toggleMinimize,',
    '  resizeSidebar: x.resizeSidebar, setSidebarVisibility: x.setSidebarVisibility,',
    '})));',
    'export const useTheme = () => hook(useShallowSel(x => ({ theme: x.theme, setTheme: x.setTheme })));',
    'export const useUserPreferences = () => hook(useShallowSel(x => ({ preferences: x.preferences, updatePreferences: x.updatePreferences })));',
    'export const useMCPState = () => hook(useShallowSel(x => ({ mcpEnabled: x.mcpEnabled, setMCPEnabled: x.setMCPEnabled })));',
    'export const useCurrentAdapter = () => {',
    '  const slice = hook(useShallowSel(x => {',
    '    const reg = x.activeAdapterName ? x.registeredPlugins[x.activeAdapterName] : undefined;',
    '    return {',
    "      activeAdapterName: x.activeAdapterName, plugin: reg?.plugin, status: reg?.status ?? 'inactive',",
    "      isReady: Boolean(reg?.plugin && reg?.status === 'active'), capabilities: x.currentCapabilities,",
    '      error: x.lastAdapterError, health: x.adapterHealth, recheckHealth: x.recheckAdapterHealth,',
    '    };',
    '  }));',
    '  return {',
    '    ...slice,',
    '    hasCapability: (cap) => slice.capabilities.includes(cap),',
    '    insertText: async (text, opts) => (slice.plugin?.insertText ? slice.plugin.insertText(text, opts) : false),',
    '    attachFile: async (file, opts) => (slice.plugin?.attachFile ? slice.plugin.attachFile(file, opts) : false),',
    '    submitForm: async (opts) => (slice.plugin?.submitForm ? slice.plugin.submitForm(opts) : false),',
    '  };',
    '};',
    'export const initialUserPreferences = new Proxy({}, { get: (_, k) => s().initialUserPreferences[k] });',
  ].join('\n'),
  runtimeBridge: `
    const b = () => globalThis.__DW_SIDEBAR_DEPS__.runtimeBridge;
    export const runtimeBridge = new Proxy({}, {
      get: (_, k) => {
        const target = b();
        const v = target[k];
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
  `,
  chromeStateStorage: `
    const m = () => globalThis.__DW_SIDEBAR_DEPS__.chromeStateStorage;
    export const chromeStateStorage = new Proxy({}, { get: (_, k) => { const v = m().chromeStateStorage[k]; return typeof v === 'function' ? v.bind(m().chromeStateStorage) : v; } });
    export const peekPersistedState = (...a) => m().peekPersistedState(...a);
    export const loadChromeJson = (...a) => m().loadChromeJson(...a);
    export const saveChromeJson = (...a) => m().saveChromeJson(...a);
  `,
  themeDetector: `
    const m = () => globalThis.__DW_SIDEBAR_DEPS__.themeDetector;
    export const isDarkTheme = (...a) => m().isDarkTheme(...a);
    export const addThemeChangeListener = (...a) => m().addThemeChangeListener(...a);
    export const removeThemeChangeListener = (...a) => m().removeThemeChangeListener(...a);
  `,
  instructionsService: `
    const m = () => globalThis.__DW_SIDEBAR_DEPS__.instructionsService;
    export const instructionsState = new Proxy({}, {
      get: (_, k) => { const v = m().instructionsState[k]; return typeof v === 'function' ? v.bind(m().instructionsState) : v; },
      set: (_, k, v) => { m().instructionsState[k] = v; return true; },
    });
    export const computeInstructionsInputSignature = (...a) => m().computeInstructionsInputSignature(...a);
    export const buildCurrentInstructions = (...a) => m().buildCurrentInstructions(...a);
    export const buildCompactInstructions = (...a) => m().buildCompactInstructions(...a);
    export const syncInstructionsForConversation = (...a) => m().syncInstructionsForConversation(...a);
    export const ensureInstructionsSync = (...a) => m().ensureInstructionsSync(...a);
    export const getCurrentInstructions = (...a) => m().getCurrentInstructions(...a);
    export const resolveInstructionsForAction = (...a) => m().resolveInstructionsForAction(...a);
    export const resetInstructionsSyncForTests = (...a) => m().resetInstructionsSyncForTests(...a);
  `,
  instructionGeneratorCompact: `
    const m = () => globalThis.__DW_SIDEBAR_DEPS__.instructionGeneratorCompact;
    export const generateInstructionsCompact = (...a) => m().generateInstructionsCompact(...a);
    export const generateInstructionsJson = (...a) => m().generateInstructionsJson(...a);
  `,
  selfReflectionStore: `
    const m = () => globalThis.__DW_SIDEBAR_DEPS__.selfReflectionStore;
    export const getSelfReflections = (...a) => m().getSelfReflections(...a);
    export const addSelfReflections = (...a) => m().addSelfReflections(...a);
    export const clearSelfReflections = (...a) => m().clearSelfReflections(...a);
    export const promoteSelfReflectionsConversation = (...a) => m().promoteSelfReflectionsConversation(...a);
    export const hydrateSelfReflections = (...a) => m().hydrateSelfReflections(...a);
    export const subscribeSelfReflections = (...a) => m().subscribeSelfReflections(...a);
    export const resetSelfReflectionStoreForTests = (...a) => m().resetSelfReflectionStoreForTests(...a);
  `,
  selfReflection: `
    export const MAX_SELF_REFLECTIONS = 6;
  `,
  domHub: `
    const m = () => globalThis.__DW_SIDEBAR_DEPS__.domHub;
    export const subscribeDomHub = (...a) => m().subscribeDomHub(...a);
  `,
  cardTransparency: `
    const m = () => globalThis.__DW_SIDEBAR_DEPS__.cardTransparency;
    export const openTraceViewer = (...a) => m().openTraceViewer(...a);
  `,
  automationService: `
    const m = () => globalThis.__DW_SIDEBAR_DEPS__.automationService;
    export const AutomationService = new Proxy({}, { get: (_, k) => { const v = m().AutomationService[k]; return typeof v === 'function' ? v.bind(m().AutomationService) : v; } });
  `,
  metaTools: `
    const m = () => globalThis.__DW_SIDEBAR_DEPS__.metaTools;
    export const META_TOOLS = new Proxy(new Set(), { get: (_, k) => { const t = m().META_TOOLS; const v = t[k]; return typeof v === 'function' ? v.bind(t) : v; } });
  `,
  toolIdentity: `
    const m = () => globalThis.__DW_SIDEBAR_DEPS__.toolIdentity;
    export const isLocalBrowserTool = (...a) => m().isLocalBrowserTool(...a);
    export const toolParts = (...a) => m().toolParts(...a);
  `,
  telemetry: `
    const m = () => globalThis.__DW_SIDEBAR_DEPS__.telemetry;
    export const telemetry = (...a) => m().telemetry(...a);
  `,
  helpers: `
    const m = () => globalThis.__DW_SIDEBAR_DEPS__.helpers;
    export const logMessage = (...a) => m().logMessage(...a);
  `,
  aistudioCleanup: `
    const m = () => globalThis.__DW_SIDEBAR_DEPS__.aistudioCleanup;
    export const review = (...a) => m().review(...a);
    export const shouldClean = (...a) => m().shouldClean(...a);
    export const positive = (...a) => m().positive(...a);
    export const usage = (...a) => m().usage(...a);
    export const sameHistory = (...a) => m().sameHistory(...a);
    export const visibleHost = (...a) => m().visibleHost(...a);
  `,
  aistudioPass: `
    const m = () => globalThis.__DW_SIDEBAR_DEPS__.aistudioPass;
    export const startPass = (...a) => m().startPass(...a);
  `,
};

const matchShimKey = (source: string): string | null => {
  const s = source.replace(/\.(?:ts|tsx|js|mjs)$/, '');
  if (s === '@src/stores/appState' || s.endsWith('/stores/appState')) return 'appState';
  if (s === '@src/core/runtime-bridge' || s.endsWith('/core/runtime-bridge')) return 'runtimeBridge';
  if (s === '@src/stores/chromeStateStorage' || s.endsWith('/stores/chromeStateStorage')) return 'chromeStateStorage';
  if (s.endsWith('/utils/themeDetector')) return 'themeDetector';
  if (s === './instructionsService' || s.endsWith('/Instructions/instructionsService')) return 'instructionsService';
  if (s === './instructionGeneratorCompact' || s.endsWith('/Instructions/instructionGeneratorCompact')) return 'instructionGeneratorCompact';
  if (s.endsWith('/services/self-reflection-store')) return 'selfReflectionStore';
  if (s.endsWith('/core-parser/src/self-reflection')) return 'selfReflection';
  if (s === '@src/core/dom-hub' || s.endsWith('/core/dom-hub')) return 'domHub';
  if (s.endsWith('/renderer/cardTransparency')) return 'cardTransparency';
  if (s.endsWith('/services/automation.service')) return 'automationService';
  if (s === '@src/core/metaTools' || s.endsWith('/core/metaTools')) return 'metaTools';
  if (s.endsWith('/core-protocol/src/tool-identity')) return 'toolIdentity';
  if (s === '@src/utils/telemetry' || s.endsWith('/utils/telemetry')) return 'telemetry';
  if (s === '@src/utils/helpers' || s.endsWith('/utils/helpers')) return 'helpers';
  if (s.endsWith('/plugins/adapters/aistudio-cleanup')) return 'aistudioCleanup';
  if (s.endsWith('/plugins/adapters/aistudio-pass')) return 'aistudioPass';
  return null;
};

const sidebarDepsBridgePlugin = (): Plugin => ({
  name: 'dw-sidebar-deps-bridge',
  enforce: 'pre',
  resolveId(source) {
    const key = matchShimKey(source);
    return key ? SHIM_PREFIX + key : null;
  },
  load(id) {
    if (!id.startsWith(SHIM_PREFIX)) return null;
    return SHIM_MODULES[id.slice(SHIM_PREFIX.length)] ?? null;
  },
});

const buildLazySidebarPlugin = (): Plugin => {
  let built = false;
  let buildMode = IS_DEV ? 'development' : 'production';
  let resolvedOutDir = outDir;
  return {
    name: 'dw-build-lazy-sidebar',
    configResolved(cfg) {
      buildMode = cfg.mode || buildMode;
      if (cfg.build?.outDir) resolvedOutDir = resolve(rootDir, cfg.build.outDir);
    },
    async closeBundle() {
      if (built) return;
      built = true;
      await viteBuild({
        configFile: false,
        mode: buildMode,
        root: rootDir,
        resolve: { alias: sharedAliases },
        plugins: [sidebarDepsBridgePlugin()],
        define: { 'process.env.NODE_ENV': JSON.stringify(IS_DEV ? 'development' : 'production') },
        css: { postcss: { plugins: [tailwindcss(), scopePopoverGlassCss()] } },
        build: {
          emptyOutDir: false,
          outDir: resolvedOutDir,
          minify: !IS_DEV,
          sourcemap: IS_DEV,
          cssCodeSplit: false,
          rollupOptions: {
            preserveEntrySignatures: 'strict',
            input: {
              sidebar: resolve(srcDir, 'components', 'sidebar', 'sidebar-entry.tsx'),
              popover: resolve(srcDir, 'components', 'mcpPopover', 'popover-entry.tsx'),
            },
            output: {
              format: 'es',
              entryFileNames: '[name].js',
              chunkFileNames: 'ui-shared.js',
              assetFileNames: 'sidebar.[ext]',
              manualChunks(id) {
                if (id.startsWith(SHIM_PREFIX)) return 'ui-shared';
                if (
                  !id.includes('sidebar-entry') &&
                  !id.includes('popover-entry') &&
                  (id.includes('node_modules') ||
                    id.includes('packages/ui-glass') ||
                    id.includes('SetupHelp') ||
                    id.includes('packages/shared'))
                ) {
                  return 'ui-shared';
                }
                return undefined;
              },
            },
            external: ['chrome'],
          },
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
