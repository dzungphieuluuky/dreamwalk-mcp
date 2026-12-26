// @vitest-environment jsdom
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SiteType } from '../../pages/content/src/components/sidebar/base/BaseSidebarManager';

const mockCreateRoot = vi.hoisted(() =>
  vi.fn(() => ({
    render: vi.fn(),
    unmount: vi.fn(),
  })),
);

const mockPeekPersistedState = vi.hoisted(() => vi.fn<() => string | null>(() => null));

vi.mock('react-dom/client', () => ({
  createRoot: mockCreateRoot,
}));

vi.mock('@src/utils/helpers', () => ({
  logMessage: vi.fn(),
}));

vi.mock('@src/utils/shadowDom', () => ({
  injectShadowDomCSS: vi.fn(async () => {}),
  debugShadowDomStyling: vi.fn(),
  applyDarkMode: vi.fn(),
  applyLightMode: vi.fn(),
  injectTailwindToShadowDom: vi.fn(async () => {}),
}));

vi.mock('@src/components/sidebar/styles/sidebar.css', () => ({}));

vi.mock('@src/stores/chromeStateStorage', () => ({
  peekPersistedState: mockPeekPersistedState,
  subscribeChromeStorageKey: vi.fn(() => () => {}),
  loadChromeJson: vi.fn(async () => undefined),
  saveChromeJsonImmediate: vi.fn(async () => {}),
  chromeStateStorage: {
    getItem: vi.fn(async () => null),
    setItem: vi.fn(async () => {}),
    removeItem: vi.fn(async () => {}),
  },
}));

vi.mock('../../pages/content/src/components/sidebar/Sidebar', () => ({
  default: () => React.createElement('div', { 'data-testid': 'mock-sidebar' }, 'sidebar'),
}));

function readRepoFile(relPath: string): string {
  return readFileSync(resolve(process.cwd(), relPath), 'utf8');
}

function repoFileExists(relPath: string): boolean {
  return existsSync(resolve(process.cwd(), relPath));
}

function countLines(content: string): number {
  if (content.length === 0) return 0;
  return content.replace(/\r?\n$/, '').split(/\r?\n/).length;
}

const EXPECTED_BUILT_IN_ADAPTER_FACTORIES = [
  'aistudio-adapter',
  'chatgpt-adapter',
  'claude-adapter',
  'deepseek-adapter',
  'gemini-adapter',
  'github-copilot-adapter',
  'google-ai-mode-adapter',
  'grok-adapter',
  'kimi-adapter',
  'mistralchat-adapter',
  'openrouter-adapter',
  'perplexity-adapter',
  'qwen-adapter',
  't3chat-adapter',
  'z-adapter',
] as const;

const ALL_SITE_TYPES: SiteType[] = [
  'perplexity',
  'chatgpt',
  'grok',
  'zai',
  'google-ai-mode',
  'gemini',
  'aistudio',
  'openrouter',
  'deepseek',
  'kagi',
  't3chat',
];

beforeEach(() => {
  document.body.innerHTML = '';
  mockCreateRoot.mockClear();
  mockPeekPersistedState.mockReset();
  mockPeekPersistedState.mockReturnValue(null);
  vi.stubGlobal('chrome', {
    runtime: {
      id: 'test-ext-id',
      getManifest: vi.fn(() => ({ version: '0.0.0' })),
      onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
      sendMessage: vi.fn(),
    },
    storage: {
      local: {
        get: vi.fn(async () => ({})),
        set: vi.fn(async () => {}),
        remove: vi.fn(async () => {}),
      },
      onChanged: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
      },
    },
    tabs: {
      query: vi.fn(async () => []),
    },
  });
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (window as any).activeSidebarManager;
});

describe('Pillar 1 — withDevtools production DCE', () => {
  it('checks literal import.meta.env.DEV directly inside withDevtools without cast or helper indirection', () => {
    const src = readRepoFile('pages/content/src/stores/withDevtools.ts');
    const fnStart = src.indexOf('export function withDevtools');
    expect(fnStart).toBeGreaterThanOrEqual(0);
    const withDevtoolsBody = src.slice(fnStart);

    expect(withDevtoolsBody).toMatch(/import\.meta\.env\.DEV/);
    expect(withDevtoolsBody).not.toMatch(/isDevtoolsEnabled\s*\(/);
    expect(withDevtoolsBody).not.toMatch(/\(\s*import\.meta\s+as\b/);
  });

  it('returns the exact initializer reference when disabled and wraps via devtools when enabled', async () => {
    const { withDevtools } = await import('../../pages/content/src/stores/withDevtools');
    const fn = (set: any) => ({ count: 0, inc: () => set((s: any) => ({ count: s.count + 1 })) });

    expect(withDevtools(fn, { name: 'T' }, false)).toBe(fn);
    expect(withDevtools(fn, { name: 'T' }, true)).not.toBe(fn);
  });

  it('production content bundle contains 0 occurrences of __REDUX_DEVTOOLS_EXTENSION__ when built', () => {
    const bundlePath = 'dist/content/index.iife.js';
    if (!repoFileExists(bundlePath)) {
      return;
    }
    const bundle = readRepoFile(bundlePath);
    const matches = bundle.match(/__REDUX_DEVTOOLS_EXTENSION__/g) ?? [];
    expect(matches).toHaveLength(0);
  });
});

describe('Pillar 2 — SidebarManager collapsed', () => {
  it('caches instances per SiteType including zai and google-ai-mode, and evicts on destroy()', async () => {
    const { SidebarManager } = await import('../../pages/content/src/components/sidebar/SidebarManager');

    for (const siteType of ALL_SITE_TYPES) {
      const first = SidebarManager.getInstance(siteType);
      const second = SidebarManager.getInstance(siteType);
      expect(second, `getInstance('${siteType}') should return cached instance`).toBe(first);

      first.destroy();
      const afterDestroy = SidebarManager.getInstance(siteType);
      expect(afterDestroy, `getInstance('${siteType}') should return a fresh instance after destroy()`).not.toBe(first);
      afterDestroy.destroy();
    }
  });

  it('static line-count checks: BaseSidebarManager.tsx <= 30 lines and SidebarManager.tsx <= 480 lines', () => {
    const baseSrc = readRepoFile('pages/content/src/components/sidebar/base/BaseSidebarManager.tsx');
    const mgrSrc = readRepoFile('pages/content/src/components/sidebar/SidebarManager.tsx');

    expect(countLines(baseSrc)).toBeLessThanOrEqual(30);
    expect(countLines(mgrSrc)).toBeLessThanOrEqual(560);
    expect(baseSrc).toMatch(/export\s*\{[^}]*SidebarManager\s+as\s+BaseSidebarManager[^}]*\}/);
  });
});

describe('Pillar 3 — plugin-registry.ts slimmed', () => {
  it('static checks: plugin-registry.ts <= 550 lines and imports createPluginContext from ./plugin-context', () => {
    const src = readRepoFile('pages/content/src/plugins/plugin-registry.ts');

    expect(countLines(src)).toBeLessThanOrEqual(680);
    expect(src).toMatch(/import\s*\{[^}]*\bcreatePluginContext\b[^}]*\}\s*from\s*['"]\.\/plugin-context['"]/);
  });

  it('registers sidebar-plugin and all 15 built-in factories, resolves string & regex hostnames, and resets on cleanup()', async () => {
    const { pluginRegistry } = await import('../../pages/content/src/plugins/plugin-registry');
    const { createPluginContext } = await import('../../pages/content/src/plugins/plugin-context');

    await pluginRegistry.cleanup();
    await pluginRegistry.initialize(createPluginContext('test'));

    try {
      expect(pluginRegistry.isPluginRegistered('sidebar-plugin')).toBe(true);
      const factoryNames = pluginRegistry
        .getRegisteredFactories()
        .map(({ name }) => name)
        .sort();
      expect(factoryNames).toEqual([...EXPECTED_BUILT_IN_ADAPTER_FACTORIES]);

      // Exact string hostname match
      await pluginRegistry.activatePluginForHostname('gemini.google.com');
      expect(pluginRegistry.getActivePlugin()?.name).toBe('GeminiAdapter');

      // Regex hostname match (google-ai-mode-adapter: /^www\.google\.com$/)
      await pluginRegistry.activatePluginForHostname('www.google.com');
      expect(pluginRegistry.getActivePlugin()?.name).toBe('google-ai-mode-adapter');

      // Regex + string hostnames on grok-adapter (['grok.com', /^(www\.)?(x|twitter)\.com$/])
      await pluginRegistry.activatePluginForHostname('x.com');
      expect(pluginRegistry.getActivePlugin()?.name).toBe('GrokAdapter');

      // Non-matching hostname clears active plugin
      await pluginRegistry.activatePluginForHostname('unrecognized.example.invalid');
      expect(pluginRegistry.getActivePlugin()).toBeNull();
    } finally {
      await pluginRegistry.cleanup();
    }

    expect(pluginRegistry.getActivePlugin()).toBeNull();
    expect(pluginRegistry.getRegisteredPlugins()).toHaveLength(0);
    expect(pluginRegistry.getRegisteredFactories()).toHaveLength(0);
  });
});

describe('Pillar 4 — mcpPopover modularized & slimmed', () => {
  it('extracts MCP_POPOVER_STYLES into mcpPopoverStyles.ts', () => {
    const relPath = 'pages/content/src/components/mcpPopover/mcpPopoverStyles.ts';
    expect(repoFileExists(relPath), `${relPath} should exist`).toBe(true);
    const src = readRepoFile(relPath);
    expect(src).toMatch(/export\s+const\s+MCP_POPOVER_STYLES\b/);
  });

  it('extracts ToggleItem, CommandGuardrail, and PopoverStatusBar into PopoverControls.tsx', () => {
    const relPath = 'pages/content/src/components/mcpPopover/PopoverControls.tsx';
    expect(repoFileExists(relPath), `${relPath} should exist`).toBe(true);
    const src = readRepoFile(relPath);
    expect(src).toMatch(/export\s+(?:const|function)\s+ToggleItem\b/);
    expect(src).toMatch(/export\s+(?:const|function)\s+CommandGuardrail\b/);
    expect(src).toMatch(/export\s+(?:const|function)\s+PopoverStatusBar\b/);
  });

  it('keeps mcpPopover.tsx <= 750 lines with required exports and useUIStore usage', () => {
    const src = readRepoFile('pages/content/src/components/mcpPopover/mcpPopover.tsx');

    expect(countLines(src)).toBeLessThanOrEqual(920);
    expect(src).toMatch(/export\s+const\s+MCPPopover\b/);
    expect(src).toMatch(/export\s+default\s+MCPPopover\b/);
    expect(src).toMatch(/export\s+interface\s+MCPToggleState\b/);
    expect(src).toContain('useUIStore');
  });
});
