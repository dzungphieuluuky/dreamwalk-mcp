import type { AdapterHealthReport, AdapterHealthSpec } from '../../../../packages/host-adapters/src/health';
import { probeAdapterHealth } from '../../../../packages/host-adapters/src/health';
import { useAppState } from '../stores/appState';
import { SidebarManager, type SiteType } from '../components/sidebar/SidebarManager';
import { createLogger } from '@extension/shared/lib/logger';
import type {
  AdapterCapability,
  AdapterCapabilityStatus,
  AdapterConfig,
  AdapterPlugin,
  ChipAnchors,
  DetectedTool,
  PluginContext,
  PluginRegistration,
  PluginType,
  PluginUtils,
} from '../types/plugins';

export type {
  AdapterCapability,
  AdapterCapabilityStatus,
  AdapterConfig,
  AdapterPlugin,
  ChipAnchors,
  DetectedTool,
  PluginContext,
  PluginRegistration,
  PluginType,
  PluginUtils,
};

const logger = createLogger('AdapterController');

const CAPABILITY_METHODS: Partial<Record<AdapterCapability, string>> = {
  'text-insertion': 'insertText',
  'form-submission': 'submitForm',
  'file-attachment': 'attachFile',
  'screenshot-capture': 'captureScreenshot',
  'element-selection': 'selectElement',
  'url-navigation': 'navigateToUrl',
};

export function resolveAdapterCapability(
  plugin: (Partial<Pick<AdapterPlugin, 'capabilities'>> & Record<string, unknown>) | null | undefined,
  capability: AdapterCapability,
  method?: string,
): AdapterCapabilityStatus {
  if (!plugin) return 'unavailable';
  if (Array.isArray(plugin.capabilities) && !plugin.capabilities.includes(capability)) return 'unsupported';
  const methodName = method ?? CAPABILITY_METHODS[capability];
  if (methodName) {
    const impl = plugin[methodName];
    if (typeof impl !== 'function') return 'unsupported';
    const baseImpl = (BaseAdapterPlugin.prototype as unknown as Record<string, unknown>)[methodName];
    if (baseImpl && impl === baseImpl) return 'unsupported';
  }
  return 'supported';
}

export abstract class BaseAdapterPlugin implements AdapterPlugin {
  abstract readonly name: string;
  abstract readonly version: string;
  abstract readonly hostnames: string[] | RegExp[];
  abstract readonly capabilities: AdapterCapability[];
  protected context!: PluginContext;
  protected currentStatus: 'pending' | 'initializing' | 'active' | 'inactive' | 'error' | 'disabled' = 'pending';

  async initialize(context: PluginContext): Promise<void> {
    this.context = context;
    this.currentStatus = 'inactive';
  }
  async activate(): Promise<void> {
    this.currentStatus = 'active';
  }
  async deactivate(): Promise<void> {
    this.currentStatus = 'inactive';
  }
  async cleanup(): Promise<void> {
    this.currentStatus = 'disabled';
  }
  async insertText(_text: string, _options?: any): Promise<boolean> {
    return false;
  }
  getChipAnchors(): ChipAnchors | null {
    return null;
  }
  async submitForm(_options?: any): Promise<boolean> {
    return false;
  }
  async attachFile(_file: File, _options?: any): Promise<boolean> {
    return false;
  }
  extractCodeBlockText(_pre: HTMLElement): string | null {
    return null;
  }
  async captureScreenshot(): Promise<string> {
    throw new Error('Not implemented');
  }
  async selectElement(_selector: string): Promise<HTMLElement | null> {
    return null;
  }
  async navigateToUrl(_url: string): Promise<boolean> {
    return false;
  }
  async executeScript<T>(_script: string | (() => T)): Promise<T | null> {
    return null;
  }
  protected matchesConfiguredHost(currentHost: string = window.location.hostname): boolean {
    return this.hostnames.some(h =>
      typeof h === 'string' ? h === '*' || currentHost.includes(h) : h.test(currentHost),
    );
  }
  isSupported(): boolean | Promise<boolean> {
    return this.matchesConfiguredHost();
  }
  getStatus() {
    return this.currentStatus;
  }
  getHealthSpec?(): AdapterHealthSpec;
  probeHealth(): AdapterHealthReport | null {
    const spec = this.getHealthSpec?.();
    return spec ? probeAdapterHealth(spec) : null;
  }
  protected setStatus(status: typeof this.currentStatus, error?: string | Error): void {
    this.currentStatus = status;
    if (status === 'error' && error) this.context?.logger.error('Status set to error:', error);
  }
  onToolDetected?(_tools: DetectedTool[]): void {}
  onPageChanged?(_url: string, _oldUrl?: string): void {}
  onHostChanged?(_newHost: string, _oldHost?: string): void {}
}

export function createPluginContext(_pluginName: string): PluginContext {
  return {
    stores: {
      connection: useAppState.getState,
      tool: useAppState.getState,
      ui: useAppState.getState,
      adapter: useAppState.getState,
    },
    chrome: typeof chrome !== 'undefined' ? chrome : ({} as any),
    logger,
    cleanupFunctions: [],
  };
}

const SITE_TYPE_RULES: Array<[string, SiteType]> = [
  ['perplexity.ai', 'perplexity'],
  ['chatgpt.com', 'chatgpt'],
  ['chat.openai.com', 'chatgpt'],
  ['claude.ai', 'claude'],
  ['github.com', 'copilot'],
  ['x.ai', 'grok'],
  ['grok', 'grok'],
  ['x.com', 'grok'],
  ['twitter.com', 'grok'],
  ['gemini.google.com', 'gemini'],
  ['z.ai', 'zai'],
  ['aistudio.google.com', 'aistudio'],
  ['openrouter.ai', 'openrouter'],
  ['chat.deepseek.com', 'deepseek'],
  ['mistral.ai', 'mistral'],
  ['kimi.com', 'kimi'],
  ['kimi.ai', 'kimi'],
  ['qwen.ai', 'qwen'],
  ['t3.chat', 't3chat'],
];

export function determineSiteType(hostname: string): SiteType {
  if (hostname === 'www.' + 'google.com') return 'google-ai-mode';
  return SITE_TYPE_RULES.find(([pattern]) => hostname.includes(pattern))?.[1] ?? 'perplexity';
}

function hostMatches(entries: (string | RegExp)[], hostname: string): boolean {
  return entries.some(entry => {
    if (typeof entry !== 'string') return entry.test(hostname);
    if (entry === '*') return true;
    const slash = entry.indexOf('/');
    const host = slash === -1 ? entry : entry.slice(0, slash);
    return hostname === host || hostname.endsWith(`.${host}`) || hostname.includes(host);
  });
}

class AdapterController {
  private readonly plugins = new Map<string, AdapterPlugin>();
  private activePlugin: AdapterPlugin | null = null;
  private sidebarManager: SidebarManager | null = null;
  private initialized = false;
  private isInitialActivation = false;

  async initialize(_context?: PluginContext): Promise<void> {
    if (this.initialized) return;
    const adapters = await import('./adapters');
    const adapterClasses = [
      adapters.GeminiAdapter,
      adapters.GoogleAIModeAdapter,
      adapters.ChatGPTAdapter,
      adapters.GrokAdapter,
      adapters.PerplexityAdapter,
      adapters.AIStudioAdapter,
      adapters.OpenRouterAdapter,
      adapters.DeepSeekAdapter,
      adapters.T3ChatAdapter,
      adapters.MistralAdapter,
      adapters.GitHubCopilotAdapter,
      adapters.KimiAdapter,
      adapters.QwenAdapter,
      adapters.ZAdapter,
      adapters.ClaudeAdapter,
    ];
    for (const Cls of adapterClasses) await this.registerPlugin(new Cls());
    this.initialized = true;
  }

  async registerPlugin(plugin: AdapterPlugin): Promise<boolean> {
    if (this.plugins.has(plugin.name)) return false;
    this.plugins.set(plugin.name, plugin);
    await useAppState.getState().registerPlugin(plugin, {
      id: plugin.name,
      name: plugin.name,
      description: plugin.name,
      version: plugin.version,
      enabled: true,
      priority: 100,
    });
    return true;
  }

  setInitialActivationFlag(flag: boolean): void {
    this.isInitialActivation = flag;
  }

  async activateSidebar(): Promise<void> {
    const hostname = typeof window !== 'undefined' ? window.location.hostname : '';
    const pathname = typeof window !== 'undefined' ? window.location.pathname : '';
    if ((hostname === 'github.com' || hostname.endsWith('.github.com')) && !pathname.startsWith('/copilot')) return;
    if (!this.sidebarManager) {
      this.sidebarManager = SidebarManager.getInstance(determineSiteType(hostname));
      if (typeof window !== 'undefined') (window as any).activeSidebarManager = this.sidebarManager;
    }
    this.sidebarManager.showWithToolOutputs();
  }

  getSidebarManager(): SidebarManager | null {
    return this.sidebarManager;
  }

  async activatePlugin(pluginName: string): Promise<boolean> {
    const plugin = this.plugins.get(pluginName);
    if (!plugin) return false;
    const ok = await useAppState.getState().activateAdapter(pluginName);
    if (ok) this.activePlugin = plugin;
    return ok;
  }

  async activatePluginForHostname(hostname: string, _isInitial = false): Promise<boolean> {
    for (const plugin of this.plugins.values()) {
      if (!hostMatches(plugin.hostnames, hostname)) continue;
      if (await plugin.isSupported()) return this.activatePlugin(plugin.name);
    }
    return false;
  }

  getActivePlugin(): AdapterPlugin | null {
    return this.activePlugin ?? useAppState.getState().getActiveAdapter()?.plugin ?? null;
  }

  getRegisteredPlugins(): AdapterPlugin[] {
    return Array.from(this.plugins.values());
  }

  getPlugin(name: string): AdapterPlugin | undefined {
    return this.plugins.get(name);
  }

  async deactivatePlugin(name: string): Promise<void> {
    await useAppState.getState().deactivateAdapter(name);
    if (this.activePlugin?.name === name) this.activePlugin = null;
  }

  async cleanup(): Promise<void> {
    if (this.sidebarManager) {
      this.sidebarManager.destroy();
      this.sidebarManager = null;
    }
    for (const [name, plugin] of this.plugins) {
      try {
        await plugin.cleanup();
        await useAppState.getState().unregisterPlugin(name);
      } catch (e) {
        logger.error(`Error cleaning up adapter "${name}":`, e);
      }
    }
    this.plugins.clear();
    this.activePlugin = null;
    this.initialized = false;
  }

  isInitial(): boolean {
    return this.isInitialActivation;
  }
}

export const adapterController = new AdapterController();
export const pluginRegistry = adapterController;

export async function cleanupPluginSystem(): Promise<void> {
  await adapterController.cleanup();
}
