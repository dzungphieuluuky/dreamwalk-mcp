import type { AdapterConfig } from './types';
import { GEMINI_DEFAULT_CONFIG } from './gemini.config';
import { CHATGPT_DEFAULT_CONFIG } from './chatgpt.config';
import { createLogger } from '@extension/shared/lib/logger';

const logger = createLogger('AdapterConfigManager');

/**
 * Configuration manager for adapters — serves cached local default configurations.
 */
export class AdapterConfigManager {
  private static instance: AdapterConfigManager;
  private configCache = new Map<string, AdapterConfig>();

  private constructor() {}

  static getInstance(): AdapterConfigManager {
    if (!AdapterConfigManager.instance) {
      AdapterConfigManager.instance = new AdapterConfigManager();
    }
    return AdapterConfigManager.instance;
  }

  initialize(_context: any) {
    // No remote-config listeners needed; local default configs are used directly.
  }

  async getAdapterConfig(adapterName: string, variant?: string): Promise<AdapterConfig> {
    const cacheKey = `${adapterName}_adapter_config${variant ? `_${variant}` : ''}`;
    const cached = this.configCache.get(cacheKey);
    if (cached) return cached;

    const config = this.getDefaultConfig(adapterName);
    this.configCache.set(cacheKey, config);
    return config;
  }

  async getSelector(adapterName: string, selectorName: keyof AdapterConfig['selectors'], variant?: string): Promise<string> {
    const config = await this.getAdapterConfig(adapterName, variant);
    return config.selectors[selectorName] || '';
  }

  async isFeatureEnabled(adapterName: string, featureName: keyof AdapterConfig['features'], variant?: string): Promise<boolean> {
    const config = await this.getAdapterConfig(adapterName, variant);
    return config.features[featureName] || false;
  }

  async getUIConfig(adapterName: string, variant?: string): Promise<AdapterConfig['ui']> {
    const config = await this.getAdapterConfig(adapterName, variant);
    return config.ui;
  }

  clearCache(adapterName?: string) {
    if (adapterName) {
      const keysToDelete = Array.from(this.configCache.keys()).filter(key =>
        key.startsWith(`${adapterName}_adapter_config`),
      );
      keysToDelete.forEach(key => this.configCache.delete(key));
    } else {
      this.configCache.clear();
    }
  }

  private getDefaultConfig(adapterName: string): AdapterConfig {
    switch (adapterName.toLowerCase()) {
      case 'gemini':
        return { ...GEMINI_DEFAULT_CONFIG };
      case 'chatgpt':
        return { ...CHATGPT_DEFAULT_CONFIG };
      default:
        logger.warn(`No default config found for ${adapterName}, using Gemini defaults`);
        return { ...GEMINI_DEFAULT_CONFIG };
    }
  }
}

export const adapterConfigManager = AdapterConfigManager.getInstance();
