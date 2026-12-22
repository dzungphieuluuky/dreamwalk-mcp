// plugins/plugin-registry.ts
import { eventBus } from '../events/event-bus';
import type { EventMap } from '../events';
import performanceMonitor from '../core/performance';
import globalErrorHandler from '../core/error-handler';
import { useAdapterStore } from '../stores/adapter.store';
import type {
  AdapterPlugin,
  PluginRegistration,
  PluginContext,
  AdapterConfig,
  AdapterCapability,
  PluginType,
} from './plugin-types';
import { createPluginContext } from './plugin-context';
import { createLogger } from '@extension/shared/lib/logger';
import { GoogleAIModeAdapter } from './adapters/google-ai-mode.adapter';
import { GeminiAdapter } from './adapters/gemini.adapter';
import { GitHubCopilotAdapter } from './adapters/ghcopilot.adapter';
import { DeepSeekAdapter } from './adapters/deepseek.adapter';
import { GrokAdapter } from './adapters/grok.adapter';
import { PerplexityAdapter } from './adapters/perplexity.adapter';
import { AIStudioAdapter } from './adapters/aistudio.adapter';
import { OpenRouterAdapter } from './adapters/openrouter.adapter';
import { T3ChatAdapter } from './adapters/t3chat.adapter';
import { MistralAdapter } from './adapters/mistral.adapter';
import { SidebarPlugin } from './sidebar.plugin';
import { ChatGPTAdapter } from './adapters/chatgpt.adapter';
import { KimiAdapter } from './adapters/kimi.adapter';
import { ZAdapter } from './adapters/z.adapter';
import { QwenAdapter } from './adapters/qwenchat.adapter';
import { ClaudeAdapter } from './adapters/claude.adapter';

const logger = createLogger('PluginRegistry');

interface AdapterFactory {
  name: string;
  version: string;
  type: PluginType;
  hostnames: (string | RegExp)[];
  capabilities: AdapterCapability[];
  create: () => AdapterPlugin;
  config: Partial<AdapterConfig>;
}

interface AdapterFactoryRegistration {
  factory: AdapterFactory;
  registeredAt: number;
}

interface BuiltInAdapterSpec {
  name: string;
  version: string;
  hostnames: (string | RegExp)[];
  capabilities?: AdapterCapability[];
  create: () => AdapterPlugin;
  displayName: string;
  description: string;
  configVersion?: string;
  priority?: number;
  settings?: Record<string, any>;
}

const DEFAULT_CAPABILITIES: AdapterCapability[] = ['text-insertion', 'form-submission', 'file-attachment'];
const NO_FILE_CAPABILITIES: AdapterCapability[] = ['text-insertion', 'form-submission'];
const DEFAULT_SETTINGS = { logLevel: 'info', urlCheckInterval: 1000 };

const BUILT_IN_ADAPTER_SPECS: BuiltInAdapterSpec[] = [
  {
    name: 'google-ai-mode-adapter',
    version: '1.0.0',
    hostnames: [/^www\.google\.com$/],
    create: () => new GoogleAIModeAdapter(),
    displayName: 'Google Search AI Mode',
    description: 'Google Search AI Mode composer',
    settings: {},
  },
  {
    name: 'gemini-adapter',
    version: '1.0.0',
    hostnames: ['gemini.google.com'],
    create: () => new GeminiAdapter(),
    displayName: 'Gemini Adapter',
    description: 'Specialized adapter for Google Gemini with chat input, form submission, and file attachment support',
  },
  {
    name: 'github-copilot-adapter',
    version: '2.0.0',
    hostnames: ['github.com'],
    capabilities: NO_FILE_CAPABILITIES,
    create: () => new GitHubCopilotAdapter(),
    displayName: 'GitHub Copilot Adapter',
    description: 'Specialized adapter for GitHub Copilot with chat input, form submission, and file attachment support',
  },
  {
    name: 'chatgpt-adapter',
    version: '2.0.0',
    hostnames: ['chatgpt.com'],
    create: () => new ChatGPTAdapter(),
    displayName: 'ChatGPT Adapter',
    description: 'Specialized adapter for OpenAI ChatGPT with chat input, form submission, and file attachment support',
  },
  {
    name: 'deepseek-adapter',
    version: '2.0.0',
    hostnames: ['chat.deepseek.com'],
    create: () => new DeepSeekAdapter(),
    displayName: 'DeepSeek Adapter',
    description: 'Specialized adapter for DeepSeek Chat with chat input, form submission, and file attachment support',
  },
  // Matching is by hostname only, so x.com must match as a whole; GrokAdapter gates on the /i/grok path itself.
  {
    name: 'grok-adapter',
    version: '2.0.0',
    hostnames: ['grok.com', /^(www\.)?(x|twitter)\.com$/],
    create: () => new GrokAdapter(),
    displayName: 'Grok Adapter',
    description:
      'Specialized adapter for Grok (X.com/Grok.com) with chat input, form submission, and file attachment support',
  },
  {
    name: 'perplexity-adapter',
    version: '2.0.0',
    hostnames: ['perplexity.ai'],
    create: () => new PerplexityAdapter(),
    displayName: 'Perplexity Adapter',
    description: 'Specialized adapter for Perplexity AI with chat input, form submission, and file attachment support',
  },
  {
    name: 'aistudio-adapter',
    version: '2.0.0',
    hostnames: ['aistudio.google.com'],
    create: () => new AIStudioAdapter(),
    displayName: 'AI Studio Adapter',
    description:
      'Specialized adapter for Google AI Studio with chat input, form submission, and file attachment support',
  },
  {
    name: 'openrouter-adapter',
    version: '2.0.0',
    hostnames: ['openrouter.ai'],
    create: () => new OpenRouterAdapter(),
    displayName: 'OpenRouter Adapter',
    description: 'Specialized adapter for OpenRouter with chat input, form submission, and file attachment support',
  },
  {
    name: 't3chat-adapter',
    version: '2.0.0',
    hostnames: ['t3.chat'],
    create: () => new T3ChatAdapter(),
    displayName: 'T3Chat Adapter',
    description: 'Specialized adapter for T3 Chat with chat input, form submission, and file attachment support',
  },
  {
    name: 'mistralchat-adapter',
    version: '2.0.0',
    hostnames: ['chat.mistral.ai'],
    create: () => new MistralAdapter(),
    displayName: 'Mistral Adapter',
    description: 'Specialized adapter for Mistral chat with chat input, form submission, and file attachment support',
  },
  {
    name: 'kimi-adapter',
    version: '2.0.0',
    hostnames: ['kimi.com', 'kimi.ai'],
    create: () => new KimiAdapter(),
    displayName: 'Kimi Adapter',
    description: 'Specialized adapter for Kimi AI with chat input, form submission, and file attachment support',
  },
  {
    name: 'z-adapter',
    version: '2.0.0',
    configVersion: '1.0.0',
    hostnames: ['z.ai'],
    create: () => new ZAdapter(),
    displayName: 'Z Adapter',
    description: 'Specialized adapter for Z (GLM) AI with chat input, form submission, and file attachment support',
  },
  {
    name: 'qwen-adapter',
    version: '2.0.0',
    hostnames: ['chat.qwen.ai'],
    create: () => new QwenAdapter(),
    displayName: 'Qwen Adapter',
    description: 'Specialized adapter for Qwen AI with chat input, form submission, and file attachment support',
  },
  {
    name: 'claude-adapter',
    version: '1.0.0',
    hostnames: ['claude.ai'],
    capabilities: NO_FILE_CAPABILITIES,
    create: () => new ClaudeAdapter(),
    displayName: 'Claude Adapter',
    description: 'Specialized adapter for Claude.ai with chat input and form submission support',
  },
];

function matchesHostname(hostnames: (string | RegExp)[], hostname: string): number {
  let bestLength = 0;
  for (const ph of hostnames) {
    if (typeof ph === 'string') {
      if (hostname.includes(ph) && ph.length > bestLength) bestLength = ph.length;
    } else if (ph.test(hostname) && ph.source.length > bestLength) {
      bestLength = ph.source.length;
    }
  }
  return bestLength;
}

const reportError = (error: unknown, operation: string, details: Record<string, any>): string => {
  const errorMessage = error instanceof Error ? error.message : `Unknown ${operation} error`;
  globalErrorHandler.handleError(error as Error, {
    component: 'plugin-registry',
    operation,
    source: '[PluginRegistry]',
    details,
  });
  return errorMessage;
};

class PluginRegistry {
  private plugins = new Map<string, PluginRegistration>();
  private adapterFactories = new Map<string, AdapterFactoryRegistration>();
  private activePlugin: AdapterPlugin | null = null;
  private context: PluginContext | null = null;
  private isInitialized = false;
  private initializationPromise: Promise<void> | null = null;
  private isPerformingInitialActivation = false;

  async initialize(context: PluginContext): Promise<void> {
    if (this.initializationPromise) return this.initializationPromise;
    this.initializationPromise = this.performInitialization(context);
    return this.initializationPromise;
  }

  private async performInitialization(context: PluginContext): Promise<void> {
    try {
      this.context = context;
      this.setupEventListeners();
      this.isInitialized = true;
      await this.registerBuiltInAdapters();
      eventBus.emit('plugin:registry-initialized', { registeredPlugins: this.plugins.size, timestamp: Date.now() });
      logger.debug('[PluginRegistry] Initialized with', this.plugins.size, 'plugins');
    } catch (error) {
      this.isInitialized = false;
      this.context = null;
      const msg = reportError(error, 'initialization', { pluginCount: this.plugins.size });
      throw new Error(`Plugin registry initialization failed: ${msg}`);
    }
  }

  private setupEventListeners(): void {
    if (!this.context) return;
    const unsubs = [
      eventBus.on('app:site-changed', async ({ hostname }: EventMap['app:site-changed']) => {
        if (!this.isPerformingInitialActivation) await this.activatePluginForHostname(hostname);
      }),
      eventBus.on('plugin:activation-requested', async ({ pluginName }: EventMap['plugin:activation-requested']) => {
        await this.activatePlugin(pluginName);
      }),
      eventBus.on(
        'plugin:deactivation-requested',
        async ({ pluginName }: EventMap['plugin:deactivation-requested']) => {
          if (this.activePlugin?.name === pluginName) await this.deactivateCurrentPlugin();
        },
      ),
    ];
    this.context.cleanupFunctions = [...(this.context.cleanupFunctions || []), ...unsubs];
  }

  async register(plugin: AdapterPlugin, config?: Partial<AdapterConfig>): Promise<void> {
    if (!this.isInitialized || !this.context) throw new Error('Plugin registry not initialized');
    const pluginName = plugin.name;
    if (this.plugins.has(pluginName)) {
      logger.warn(` Plugin ${pluginName} is already registered`);
      return;
    }

    try {
      this.validatePlugin(plugin);
      const registration: PluginRegistration = {
        plugin,
        config: this.createPluginConfig(plugin, config),
        registeredAt: Date.now(),
        lastUsedAt: undefined,
        status: 'registered',
      };
      await plugin.initialize(this.context);
      this.plugins.set(pluginName, registration);

      try {
        await useAdapterStore.getState().registerPlugin(plugin, {
          id: registration.config.id,
          name: registration.config.name,
          description: registration.config.description,
          version: registration.config.version,
          enabled: registration.config.enabled,
          priority: registration.config.priority || 0,
          settings: registration.config.settings || {},
        });
      } catch (err) {
        logger.warn(` Failed to register ${pluginName} in AdapterStore:`, err);
      }

      eventBus.emit('plugin:registered', { name: pluginName, version: plugin.version });
      logger.debug(` Registered plugin: ${pluginName} v${plugin.version}`);
    } catch (error) {
      const msg = reportError(error, 'registration', {
        pluginName,
        error: error instanceof Error ? error.message : String(error),
      });
      eventBus.emit('adapter:error', { name: pluginName, error: msg });
      throw new Error(`Failed to register plugin ${pluginName}: ${msg}`);
    }
  }

  registerAdapterFactory(factory: AdapterFactory): void {
    if (!this.isInitialized) throw new Error('Plugin registry not initialized');
    const factoryName = factory.name;
    if (this.adapterFactories.has(factoryName)) {
      logger.warn(` Adapter factory ${factoryName} is already registered`);
      return;
    }
    if (this.plugins.has(factoryName)) {
      logger.warn(` Plugin ${factoryName} is already registered as instance`);
      return;
    }

    try {
      this.validateAdapterFactory(factory);
      this.adapterFactories.set(factoryName, { factory, registeredAt: Date.now() });
      logger.debug(` Registered adapter factory: ${factoryName} v${factory.version}`);
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Unknown factory registration error';
      logger.error(` Failed to register adapter factory ${factoryName}:`, msg);
      throw new Error(`Failed to register adapter factory ${factoryName}: ${msg}`);
    }
  }

  private async initializeAdapterFromFactory(factoryName: string): Promise<AdapterPlugin | null> {
    const reg = this.adapterFactories.get(factoryName);
    if (!reg || !this.context) return null;
    try {
      const adapter = reg.factory.create();
      await this.register(adapter, reg.factory.config);
      this.adapterFactories.delete(factoryName);
      logger.debug(` Successfully initialized adapter: ${factoryName}`);
      return adapter;
    } catch (error) {
      const msg = reportError(error, 'lazy-initialization', { factoryName });
      logger.error(` Failed to initialize adapter ${factoryName}:`, msg);
      return null;
    }
  }

  async unregister(pluginName: string): Promise<void> {
    const registration = this.plugins.get(pluginName);
    if (!registration) {
      logger.warn(` Plugin ${pluginName} is not registered`);
      return;
    }
    try {
      if (this.activePlugin?.name === pluginName) await this.deactivateCurrentPlugin();
      await registration.plugin.cleanup();
      this.plugins.delete(pluginName);
      eventBus.emit('plugin:unregistered', { name: pluginName });
      logger.debug(` Unregistered plugin: ${pluginName}`);
    } catch (error) {
      reportError(error, 'unregistration', { pluginName });
      throw error;
    }
  }

  async activatePluginForHostname(hostname: string, isInitialActivation = false): Promise<void> {
    if (isInitialActivation) this.isPerformingInitialActivation = true;
    try {
      const plugin = await this.findOrInitializePluginForHostname(hostname);
      if (!plugin) {
        if (this.activePlugin) await this.deactivateCurrentPlugin();
        return;
      }
      if (this.activePlugin?.name === plugin.name) return;
      await this.activatePlugin(plugin.name);
    } finally {
      if (isInitialActivation) this.isPerformingInitialActivation = false;
    }
  }

  async activatePlugin(pluginName: string): Promise<void> {
    const registration = this.plugins.get(pluginName);
    if (!registration) throw new Error(`Plugin ${pluginName} is not registered`);
    if (this.activePlugin?.name === pluginName && registration.status === 'active') return;

    try {
      if (this.activePlugin && this.activePlugin.name !== pluginName && this.activePlugin.name !== 'sidebar-plugin') {
        await this.deactivateCurrentPlugin();
      }
      const pluginInstance = registration.plugin;
      await performanceMonitor.time(`plugin-activation-${pluginName}`, () => pluginInstance.activate());

      if (pluginName !== 'sidebar-plugin') this.activePlugin = pluginInstance;
      registration.instance = pluginInstance;
      registration.status = 'active';
      registration.lastUsedAt = Date.now();

      try {
        await useAdapterStore.getState().activateAdapter(pluginName);
      } catch (err) {
        logger.warn(` Failed to activate ${pluginName} in AdapterStore:`, err);
      }
      eventBus.emit('adapter:activated', { pluginName, timestamp: Date.now() });
      logger.debug(` Activated plugin: ${pluginName}`);
    } catch (error) {
      const msg = reportError(error, 'activation', { pluginName });
      eventBus.emit('plugin:activation-failed', { name: pluginName, error: msg });
      throw new Error(`Failed to activate plugin ${pluginName}: ${msg}`);
    }
  }

  async deactivateCurrentPlugin(): Promise<void> {
    if (!this.activePlugin) return;
    const pluginName = this.activePlugin.name;
    try {
      await performanceMonitor.time(`plugin-deactivation-${pluginName}`, () => this.activePlugin!.deactivate());
      try {
        await useAdapterStore.getState().deactivateAdapter(pluginName, 'manual-deactivation');
      } catch (err) {
        logger.warn(` Failed to deactivate ${pluginName} in AdapterStore:`, err);
      }
      eventBus.emit('adapter:deactivated', { pluginName, reason: 'manual-deactivation', timestamp: Date.now() });
      this.activePlugin = null;
      logger.debug(` Deactivated plugin: ${pluginName}`);
    } catch (error) {
      const msg = reportError(error, 'deactivation', { pluginName });
      this.activePlugin = null;
      eventBus.emit('adapter:error', { name: pluginName, error: msg });
    }
  }

  private findPluginForHostname(hostname: string): AdapterPlugin | null {
    let bestMatch: AdapterPlugin | null = null;
    let bestScore = 0;
    for (const [, { plugin, config }] of this.plugins) {
      if (!config.enabled || plugin.name === 'sidebar-plugin') continue;
      if ((plugin.type || 'website-adapter') !== 'website-adapter') continue;
      const len = matchesHostname(plugin.hostnames, hostname);
      if (len > 0 && len + (config.priority || 0) > bestScore) {
        bestMatch = plugin;
        bestScore = len + (config.priority || 0);
      }
    }
    return bestMatch;
  }

  private findFactoryForHostname(hostname: string): AdapterFactory | null {
    let bestMatch: AdapterFactory | null = null;
    let bestScore = 0;
    for (const [, { factory }] of this.adapterFactories) {
      if (factory.type !== 'website-adapter') continue;
      const len = matchesHostname(factory.hostnames, hostname);
      const priority = factory.config.priority || 0;
      if (len > 0 && len + priority > bestScore) {
        bestMatch = factory;
        bestScore = len + priority;
      }
    }
    return bestMatch;
  }

  private async findOrInitializePluginForHostname(hostname: string): Promise<AdapterPlugin | null> {
    const plugin = this.findPluginForHostname(hostname);
    if (plugin) return plugin;
    const factory = this.findFactoryForHostname(hostname);
    return factory ? this.initializeAdapterFromFactory(factory.name) : null;
  }

  private validatePlugin(plugin: AdapterPlugin): void {
    for (const prop of [
      'name',
      'version',
      'hostnames',
      'capabilities',
      'initialize',
      'activate',
      'deactivate',
      'cleanup',
    ]) {
      if (!(prop in plugin)) throw new Error(`Plugin missing required property: ${prop}`);
    }
    if (!Array.isArray(plugin.hostnames) || plugin.hostnames.length === 0)
      throw new Error('Plugin must specify at least one hostname');
    if (!Array.isArray(plugin.capabilities) || plugin.capabilities.length === 0)
      throw new Error('Plugin must specify at least one capability');
    if (plugin.type && !['sidebar', 'website-adapter', 'core-ui', 'extension'].includes(plugin.type)) {
      throw new Error(`Plugin has invalid type: ${plugin.type}`);
    }
  }

  private validateAdapterFactory(factory: AdapterFactory): void {
    for (const prop of ['name', 'version', 'type', 'hostnames', 'capabilities', 'create']) {
      if (!(prop in factory)) throw new Error(`Adapter factory missing required property: ${prop}`);
    }
    if (!Array.isArray(factory.hostnames) || factory.hostnames.length === 0)
      throw new Error('Adapter factory must specify at least one hostname');
    if (!Array.isArray(factory.capabilities) || factory.capabilities.length === 0)
      throw new Error('Adapter factory must specify at least one capability');
    if (typeof factory.create !== 'function') throw new Error('Adapter factory must have a create function');
  }

  private createPluginConfig(plugin: AdapterPlugin, overrides?: Partial<AdapterConfig>): AdapterConfig {
    const features: Partial<Record<AdapterCapability, boolean>> = {};
    if (plugin.capabilities) for (const cap of plugin.capabilities) features[cap] = true;
    return {
      id: overrides?.id || plugin.name,
      name: overrides?.name || plugin.name,
      description: overrides?.description || `Configuration for ${plugin.name}`,
      version: overrides?.version || plugin.version,
      enabled: overrides?.enabled !== undefined ? overrides.enabled : true,
      priority: overrides?.priority || 0,
      settings: overrides?.settings || {},
      customSelectors: overrides?.customSelectors || {},
      features: { ...features, ...(overrides?.features || {}) },
    };
  }

  private async registerBuiltInAdapters(): Promise<void> {
    try {
      await this.register(new SidebarPlugin(), {
        id: 'sidebar-plugin',
        name: 'Sidebar Plugin',
        description: 'Universal sidebar management plugin that auto-shows on page load',
        version: '1.0.0',
        enabled: true,
        priority: 1,
        settings: { logLevel: 'info', autoShow: true, showDelay: 1000 },
      });
      for (const spec of BUILT_IN_ADAPTER_SPECS) {
        this.registerAdapterFactory({
          name: spec.name,
          version: spec.version,
          type: 'website-adapter',
          hostnames: spec.hostnames,
          capabilities: spec.capabilities ?? DEFAULT_CAPABILITIES,
          create: spec.create,
          config: {
            id: spec.name,
            name: spec.displayName,
            description: spec.description,
            version: spec.configVersion ?? spec.version,
            enabled: true,
            priority: spec.priority ?? 5,
            settings: spec.settings ?? DEFAULT_SETTINGS,
          },
        });
      }
      logger.debug(
        ` Successfully registered SidebarPlugin (initialized) and ${this.adapterFactories.size} adapter factories (lazy)`,
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Unknown registration error';
      logger.error('[PluginRegistry] Failed to register built-in adapters:', msg);
      throw new Error(`Built-in adapter registration failed: ${msg}`);
    }
  }

  getActivePlugin(): AdapterPlugin | null {
    return this.activePlugin;
  }
  getRegisteredPlugins(): Array<{ name: string; plugin: AdapterPlugin; config: AdapterConfig }> {
    return Array.from(this.plugins.entries()).map(([name, reg]) => ({ name, plugin: reg.plugin, config: reg.config }));
  }
  getRegisteredFactories(): Array<{ name: string; factory: AdapterFactory }> {
    return Array.from(this.adapterFactories.entries()).map(([name, reg]) => ({ name, factory: reg.factory }));
  }
  getPluginByName(name: string): AdapterPlugin | null {
    return this.plugins.get(name)?.plugin ?? null;
  }
  isPluginRegistered(name: string): boolean {
    return this.plugins.has(name);
  }
  isFactoryRegistered(name: string): boolean {
    return this.adapterFactories.has(name);
  }

  updatePluginConfig(pluginName: string, config: Partial<AdapterConfig>): void {
    const registration = this.plugins.get(pluginName);
    if (!registration) throw new Error(`Plugin ${pluginName} is not registered`);
    const updatedConfig = { ...registration.config, ...config };
    registration.config = updatedConfig;
    eventBus.emit('plugin:config-updated', { name: pluginName, config: updatedConfig, timestamp: Date.now() });
  }

  setInitialActivationFlag(flag: boolean): void {
    this.isPerformingInitialActivation = flag;
  }

  getDebugInfo(): object {
    return {
      isInitialized: this.isInitialized,
      activePlugin: this.activePlugin?.name || null,
      registeredPluginsCount: this.plugins.size,
      registeredFactoriesCount: this.adapterFactories.size,
      plugins: Array.from(this.plugins.keys()),
      factories: Array.from(this.adapterFactories.keys()),
    };
  }

  async cleanup(): Promise<void> {
    try {
      await this.deactivateCurrentPlugin();
      for (const [name, registration] of this.plugins.entries()) {
        try {
          await registration.plugin.cleanup();
          await useAdapterStore.getState().unregisterPlugin(name);
        } catch (err) {
          logger.error(
            ` Failed to cleanup plugin ${name}:`,
            err instanceof Error ? err.message : 'Unknown cleanup error',
          );
        }
      }
      this.plugins.clear();
      this.adapterFactories.clear();
      if (this.context?.cleanupFunctions) {
        for (const cleanup of this.context.cleanupFunctions) {
          try {
            cleanup();
          } catch (err) {
            logger.error('[PluginRegistry] Error during context cleanup:', err);
          }
        }
        this.context.cleanupFunctions = [];
      }
      this.isInitialized = false;
      this.activePlugin = null;
      this.context = null;
      this.initializationPromise = null;
      logger.debug('[PluginRegistry] Cleanup completed');
    } catch (error) {
      logger.error(
        '[PluginRegistry] Cleanup failed:',
        error instanceof Error ? error.message : 'Unknown cleanup error',
      );
      throw error;
    }
  }
}

export const pluginRegistry = new PluginRegistry();

export async function initializePluginRegistry(): Promise<void> {
  await pluginRegistry.initialize(createPluginContext('registry'));
}

export async function cleanupPluginRegistry(): Promise<void> {
  await pluginRegistry.cleanup();
}
