import type { DetectedTool } from '../types/stores';
import type { AdapterHealthReport, AdapterHealthSpec } from '../../../../packages/host-adapters/src/health';
import { probeAdapterHealth } from '../../../../packages/host-adapters/src/health';
import { useAppState } from '../stores/appState';
import { SidebarManager, type SiteType } from '../components/sidebar/SidebarManager';
import { createLogger } from '@extension/shared/lib/logger';

export type { DetectedTool };

const logger = createLogger('AdapterController');

export type AdapterCapability =
  | 'text-insertion'
  | 'form-submission'
  | 'file-attachment'
  | 'url-navigation'
  | 'element-selection'
  | 'screenshot-capture'
  | 'dom-manipulation';

export type PluginType = 'sidebar' | 'website-adapter' | 'core-ui' | 'extension';

export type AdapterCapabilityStatus = 'supported' | 'unsupported' | 'unavailable';

export interface PluginEventBus {
  emit(event: string, data: unknown): void;
  on(event: string, callback: (data: any) => void): () => void;
  once(event: string, callback: (data: any) => void): () => void;
  off(event: string, callback: (data: any) => void): void;
}

export interface PluginUtils {
  createElement: <K extends keyof HTMLElementTagNameMap>(
    tag: K,
    attrs?: Record<string, any>,
    children?: (Node | string)[],
  ) => HTMLElementTagNameMap[K];
  waitForElement: (selector: string, timeout?: number, root?: Document | Element) => Promise<HTMLElement | null>;
  injectCSS: (css: string, id?: string) => HTMLStyleElement;
  observeChanges: (targetNode: Node, callback: MutationCallback, options: MutationObserverInit) => MutationObserver;
  debounce: <T extends (...args: any[]) => any>(func: T, delay: number) => T;
  throttle: <T extends (...args: any[]) => any>(func: T, delay: number) => T;
  getUniqueId: (prefix?: string) => string;
}

export interface PluginContext {
  eventBus?: PluginEventBus;
  stores: {
    connection: () => ReturnType<typeof useAppState.getState>;
    tool: () => ReturnType<typeof useAppState.getState>;
    ui: () => ReturnType<typeof useAppState.getState>;
    adapter: () => ReturnType<typeof useAppState.getState>;
  };
  utils: PluginUtils;
  chrome: {
    runtime: typeof chrome.runtime;
    storage: typeof chrome.storage;
    tabs?: typeof chrome.tabs;
  };
  logger: {
    debug: (...args: any[]) => void;
    info: (...args: any[]) => void;
    warn: (...args: any[]) => void;
    error: (...args: any[]) => void;
  };
  getConfig?: <T extends Record<string, any>>() => T | undefined;
  cleanupFunctions?: (() => void)[];
}

export interface ChipAnchors {
  input: HTMLElement;
  container: HTMLElement;
  submitButtonSelector: string;
}

export interface AdapterPlugin {
  readonly name: string;
  readonly version: string;
  readonly type?: PluginType;
  readonly hostnames: (string | RegExp)[];
  readonly capabilities: AdapterCapability[];
  initialize(context: PluginContext): Promise<void>;
  activate(): Promise<void>;
  deactivate(): Promise<void>;
  cleanup(): Promise<void>;
  insertText?(
    text: string,
    options?: {
      targetElement?: HTMLElement;
      source?: 'instructions' | 'tool-result' | 'capture' | 'tab-content' | 'unknown';
      label?: string;
      raw?: boolean;
    },
  ): Promise<boolean>;
  getChipAnchors?(): ChipAnchors | null;
  submitForm?(options?: { formElement?: HTMLFormElement; automatic?: boolean }): Promise<boolean>;
  attachFile?(file: File, options?: { inputElement?: HTMLInputElement }): Promise<boolean>;
  extractCodeBlockText?(pre: HTMLElement): string | null;
  captureScreenshot?(): Promise<string>;
  selectElement?(selector: string): Promise<HTMLElement | null>;
  navigateToUrl?(url: string): Promise<boolean>;
  executeScript?<T>(script: string | (() => T)): Promise<T | null>;
  isSupported(): boolean | Promise<boolean>;
  getStatus(): 'active' | 'inactive' | 'error' | 'initializing' | 'disabled' | 'pending';
  getHealthSpec?(): AdapterHealthSpec;
  probeHealth?(): AdapterHealthReport | null;
  onToolDetected?(tools: DetectedTool[]): void;
  onPageChanged?(url: string, oldUrl?: string): void;
  onHostChanged?(newHost: string, oldHost?: string): void;
}

export interface AdapterConfig {
  id: string;
  name: string;
  description: string;
  version: string;
  enabled: boolean;
  priority: number;
  settings?: Record<string, any>;
  customSelectors?: Record<string, string>;
  features?: Partial<Record<AdapterCapability, boolean>>;
}

export interface PluginRegistration {
  plugin: AdapterPlugin;
  config: AdapterConfig;
  readonly registeredAt: number;
  lastUsedAt?: number;
  instance?: AdapterPlugin;
  status?: 'registered' | 'initialized' | 'active' | 'inactive' | 'error' | 'disabled' | 'pending_activation';
  error?: string | Error | null;
}

export function resolveAdapterCapability(
  plugin: (Partial<Pick<AdapterPlugin, 'capabilities'>> & Record<string, unknown>) | null | undefined,
  capability: AdapterCapability,
  method?: string,
): AdapterCapabilityStatus {
  if (!plugin) return 'unavailable';
  if (Array.isArray(plugin.capabilities) && !plugin.capabilities.includes(capability)) return 'unsupported';
  const methodMap: Partial<Record<AdapterCapability, string>> = {
    'text-insertion': 'insertText',
    'form-submission': 'submitForm',
    'file-attachment': 'attachFile',
    'screenshot-capture': 'captureScreenshot',
    'element-selection': 'selectElement',
    'url-navigation': 'navigateToUrl',
  };
  const methodName = method ?? methodMap[capability];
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
  const noopBus: PluginEventBus = {
    emit(event, data) {
      if (event === 'tool:execution-completed' && data && typeof data === 'object' && 'execution' in data) {
        useAppState.getState().recordExecutionCompleted((data as { execution: any }).execution);
      } else if (event === 'tool:execution-failed' && data && typeof data === 'object') {
        const d = data as { toolName: string; error: string; callId?: string };
        useAppState.getState().recordExecutionFailed(d.toolName, d.error, d.callId);
      }
    },
    on: () => () => {},
    once: () => () => {},
    off: () => {},
  };
  return {
    eventBus: noopBus,
    stores: {
      connection: useAppState.getState,
      tool: useAppState.getState,
      ui: useAppState.getState,
      adapter: useAppState.getState,
    },
    utils: {
      createElement: (tag, attrs, children) => {
        const el = document.createElement(tag);
        if (attrs) {
          for (const [k, v] of Object.entries(attrs)) {
            if (v !== undefined && v !== null) el.setAttribute(k, String(v));
          }
        }
        if (children) {
          for (const c of children) el.append(typeof c === 'string' ? document.createTextNode(c) : c);
        }
        return el;
      },
      waitForElement: (selector, timeout = 5000, root = document) =>
        new Promise(resolve => {
          const found = root.querySelector<HTMLElement>(selector);
          if (found) return resolve(found);
          const obs = new MutationObserver(() => {
            const el = root.querySelector<HTMLElement>(selector);
            if (el) {
              obs.disconnect();
              clearTimeout(timer);
              resolve(el);
            }
          });
          obs.observe(root === document ? document.documentElement : root, { childList: true, subtree: true });
          const timer = setTimeout(() => {
            obs.disconnect();
            resolve(null);
          }, timeout);
        }),
      injectCSS: (css, id) => {
        const existing = id ? (document.getElementById(id) as HTMLStyleElement | null) : null;
        if (existing) {
          existing.textContent = css;
          return existing;
        }
        const style = document.createElement('style');
        if (id) style.id = id;
        style.textContent = css;
        (document.head || document.documentElement).appendChild(style);
        return style;
      },
      observeChanges: (node, cb, options) => {
        const obs = new MutationObserver(cb);
        obs.observe(node, options);
        return obs;
      },
      debounce: (fn, delay) => {
        let t: ReturnType<typeof setTimeout> | null = null;
        return ((...args: any[]) => {
          if (t) clearTimeout(t);
          t = setTimeout(() => fn(...args), delay);
        }) as typeof fn;
      },
      throttle: (fn, delay) => {
        let last = 0;
        return ((...args: any[]) => {
          const now = Date.now();
          if (now - last >= delay) {
            last = now;
            return fn(...args);
          }
        }) as typeof fn;
      },
      getUniqueId: (prefix = 'dw') => `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`,
    },
    chrome: typeof chrome !== 'undefined' ? chrome : ({} as any),
    logger,
    cleanupFunctions: [],
  };
}

export function determineSiteType(hostname: string): SiteType {
  if (hostname.includes('perplexity.ai')) return 'perplexity';
  if (hostname.includes('chatgpt.com') || hostname.includes('chat.openai.com')) return 'chatgpt';
  if (hostname.includes('x.ai') || hostname.includes('grok')) return 'grok';
  if (hostname === 'www.' + 'google.com') return 'google-ai-mode';
  if (hostname.includes('gemini.google.com')) return 'gemini';
  if (hostname.includes('z.ai')) return 'zai';
  if (hostname.includes('aistudio.google.com')) return 'aistudio';
  if (hostname.includes('openrouter.ai')) return 'openrouter';
  if (hostname.includes('chat.deepseek.com')) return 'deepseek';
  if (hostname.includes('kagi.com')) return 'kagi';
  if (hostname.includes('t3.chat')) return 't3chat';
  return 'perplexity';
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
  private context: PluginContext | null = null;
  private isInitialActivation = false;

  async initialize(context?: PluginContext): Promise<void> {
    if (this.initialized) return;
    this.context = context ?? createPluginContext('controller');
    const {
      GeminiAdapter,
      GoogleAIModeAdapter,
      ChatGPTAdapter,
      GrokAdapter,
      PerplexityAdapter,
      AIStudioAdapter,
      OpenRouterAdapter,
      DeepSeekAdapter,
      T3ChatAdapter,
      MistralAdapter,
      GitHubCopilotAdapter,
      KimiAdapter,
      QwenAdapter,
      ZAdapter,
      ClaudeAdapter,
    } = await import('./adapters');
    for (const Cls of [
      GeminiAdapter,
      GoogleAIModeAdapter,
      ChatGPTAdapter,
      GrokAdapter,
      PerplexityAdapter,
      AIStudioAdapter,
      OpenRouterAdapter,
      DeepSeekAdapter,
      T3ChatAdapter,
      MistralAdapter,
      GitHubCopilotAdapter,
      KimiAdapter,
      QwenAdapter,
      ZAdapter,
      ClaudeAdapter,
    ]) {
      await this.registerPlugin(new Cls());
    }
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
    if (pluginName === 'sidebar-plugin') {
      await this.activateSidebar();
      return true;
    }
    const plugin = this.plugins.get(pluginName);
    if (!plugin) return false;
    const ok = await useAppState.getState().activateAdapter(pluginName);
    if (ok) this.activePlugin = plugin;
    return ok;
  }

  async activatePluginForHostname(hostname: string, _isInitial = false): Promise<boolean> {
    for (const plugin of this.plugins.values()) {
      if (!hostMatches(plugin.hostnames, hostname)) continue;
      if (await plugin.isSupported()) {
        return this.activatePlugin(plugin.name);
      }
    }
    return false;
  }

  getActivePlugin(): AdapterPlugin | null {
    if (this.activePlugin) return this.activePlugin;
    return useAppState.getState().getActiveAdapter()?.plugin ?? null;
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

export async function initializePluginRegistry(): Promise<void> {
  await adapterController.initialize(createPluginContext('registry'));
}

export async function cleanupPluginRegistry(): Promise<void> {
  await adapterController.cleanup();
}

export async function cleanupPluginSystem(): Promise<void> {
  await adapterController.cleanup();
}
