import type { AdapterPlugin, PluginContext, AdapterCapability, DetectedTool, ChipAnchors } from '../plugin-types';
import {
  probeAdapterHealth,
  type AdapterHealthReport,
  type AdapterHealthSpec,
} from '../../../../../packages/host-adapters/src/health';

export type AdapterCapabilityStatus = 'supported' | 'unsupported' | 'unavailable';

const CAPABILITY_METHOD_MAP: Partial<Record<AdapterCapability, keyof BaseAdapterPlugin>> = {
  'text-insertion': 'insertText',
  'form-submission': 'submitForm',
  'file-attachment': 'attachFile',
  'screenshot-capture': 'captureScreenshot',
  'element-selection': 'selectElement',
  'url-navigation': 'navigateToUrl',
};

/**
 * Resolve whether a plugin genuinely supports a capability or merely inherits
 * an un-overridden BaseAdapterPlugin stub.
 */
export function resolveAdapterCapability(
  plugin: (Partial<Pick<AdapterPlugin, 'capabilities'>> & Record<string, unknown>) | null | undefined,
  capability: AdapterCapability,
  method?: string,
): AdapterCapabilityStatus {
  if (!plugin) return 'unavailable';
  if (Array.isArray(plugin.capabilities) && !plugin.capabilities.includes(capability)) {
    return 'unsupported';
  }
  const methodName = method ?? CAPABILITY_METHOD_MAP[capability];
  if (methodName) {
    const impl = plugin[methodName];
    if (typeof impl !== 'function') return 'unsupported';
    const baseImpl = (BaseAdapterPlugin.prototype as unknown as Record<string, unknown>)[methodName];
    if (baseImpl && impl === baseImpl) return 'unsupported';
  }
  return 'supported';
}

/**
 * BaseAdapterPlugin provides a foundational class for all adapter plugins.
 * It includes common lifecycle methods and utility functions that can be overridden or extended by specific adapters.
 */
export abstract class BaseAdapterPlugin implements AdapterPlugin {
  abstract readonly name: string;
  abstract readonly version: string;
  abstract readonly hostnames: string[] | RegExp[];
  abstract readonly capabilities: AdapterCapability[];

  protected context!: PluginContext;
  protected currentStatus: 'pending' | 'initializing' | 'active' | 'inactive' | 'error' | 'disabled' = 'pending';

  constructor() {
    // Constructor can be used for initial setup common to all plugins derived from BaseAdapterPlugin
    // but before context is available.
  }

  async initialize(context: PluginContext): Promise<void> {
    this.context = context;
    this.currentStatus = 'initializing';
    this.context.logger.debug(`Initializing (Base)`);
    // Basic initialization logic common to all plugins
    // Specific plugins should override this and call super.initialize(context) if needed.
    this.currentStatus = 'inactive'; // Default to inactive after base initialization
  }

  async activate(): Promise<void> {
    this.context.logger.debug(`Activating (Base)`);
    // Basic activation logic
    // Specific plugins should override this and call super.activate() if needed.
    this.currentStatus = 'active';
  }

  async deactivate(): Promise<void> {
    this.context.logger.debug(`Deactivating (Base)`);
    // Basic deactivation logic
    // Specific plugins should override this and call super.deactivate() if needed.
    this.currentStatus = 'inactive';
  }

  async cleanup(): Promise<void> {
    this.context.logger.debug(`Cleaning up (Base)`);
    // Basic cleanup logic
    // Specific plugins should override this and call super.cleanup() if needed.
    this.currentStatus = 'disabled'; // Or 'pending' if it can be reinitialized
  }

  // Core functionality - to be implemented by specific adapters if capability is supported
  async insertText(
    text: string,
    options?: {
      targetElement?: HTMLElement;
      source?: 'instructions' | 'tool-result' | 'capture' | 'tab-content' | 'unknown';
      label?: string;
    },
  ): Promise<boolean> {
    this.context.logger.warn('insertText not implemented by this adapter.');
    return false;
  }

  getChipAnchors(): ChipAnchors | null {
    return null; // ponytail: chip support is opt-in per adapter; null = raw-insert fallback
  }

  async submitForm(options?: { formElement?: HTMLFormElement }): Promise<boolean> {
    this.context.logger.warn('submitForm not implemented by this adapter.');
    return false;
  }

  async attachFile(file: File, options?: { inputElement?: HTMLInputElement }): Promise<boolean> {
    this.context.logger.warn('attachFile not implemented by this adapter.');
    return false;
  }

  // Optional capabilities - to be implemented by specific adapters
  extractCodeBlockText(_pre: HTMLElement): string | null {
    return null;
  }

  async captureScreenshot(): Promise<string> {
    this.context.logger.warn('captureScreenshot not implemented by this adapter.');
    throw new Error('Not implemented');
  }

  async selectElement(selector: string): Promise<HTMLElement | null> {
    this.context.logger.warn('selectElement not implemented by this adapter.');
    return null;
  }

  async navigateToUrl(url: string): Promise<boolean> {
    this.context.logger.warn('navigateToUrl not implemented by this adapter.');
    return false;
  }

  async executeScript<T>(script: string | (() => T)): Promise<T | null> {
    this.context.logger.warn('executeScript not implemented by this adapter.');
    return null;
  }

  // Utility methods
  protected matchesConfiguredHost(currentHost: string = window.location.hostname): boolean {
    return this.hostnames.some(hostname => {
      if (typeof hostname === 'string') {
        return hostname === '*' || currentHost.includes(hostname);
      }
      return hostname.test(currentHost);
    });
  }

  isSupported(): boolean | Promise<boolean> {
    return this.matchesConfiguredHost();
  }

  getStatus(): 'active' | 'inactive' | 'error' | 'initializing' | 'disabled' | 'pending' {
    return this.currentStatus;
  }

  getHealthSpec?(): AdapterHealthSpec;

  probeHealth(): AdapterHealthReport | null {
    const spec = this.getHealthSpec?.();
    if (!spec) return null;
    return probeAdapterHealth(spec);
  }

  protected setStatus(
    status: 'active' | 'inactive' | 'error' | 'initializing' | 'disabled' | 'pending',
    error?: string | Error,
  ): void {
    this.currentStatus = status;
    if (status === 'error' && error) {
      this.context.logger.error('Status set to error:', error);
      // Optionally emit an event or update store directly if context allows
    }
  }

  // Event handlers - can be overridden by specific adapters
  onToolDetected?(tools: DetectedTool[]): void {
    this.context.logger.debug('onToolDetected (Base):', tools);
  }

  onPageChanged?(url: string, oldUrl?: string): void {
    this.context.logger.debug(`onPageChanged (Base): from ${oldUrl || 'N/A'} to ${url}`);
  }

  onHostChanged?(newHost: string, oldHost?: string): void {
    this.context.logger.debug(`onHostChanged (Base): from ${oldHost || 'N/A'} to ${newHost}`);
    // Base implementation could re-check isSupported or trigger adapter re-evaluation
    // For example, if an adapter is only for a specific path on a host.
  }

  /**
   * Check if this adapter should handle events
   * Only active adapters on supported sites should handle events
   */
  protected shouldHandleEvents(): boolean {
    // Only handle events if adapter is active
    if (this.currentStatus !== 'active') {
      return false;
    }

    // Only handle events if the current site is supported
    try {
      const isSupported = this.isSupported();
      // Handle both sync and async isSupported implementations
      if (typeof isSupported === 'boolean') {
        return isSupported;
      }
      // For async implementations, we assume supported for now
      // (this could be improved with caching)
      return true;
    } catch (error) {
      this.context.logger.error('Error checking if site is supported:', error);
      return false;
    }
  }
}
