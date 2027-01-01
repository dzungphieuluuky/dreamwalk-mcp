import type { AdapterHealthReport, AdapterHealthSpec } from '../../../../packages/host-adapters/src/health';
import type { useAppState } from '../stores/appState';
import type { DetectedTool } from './stores';

export type { DetectedTool };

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
  stores: {
    connection: () => ReturnType<typeof useAppState.getState>;
    tool: () => ReturnType<typeof useAppState.getState>;
    ui: () => ReturnType<typeof useAppState.getState>;
    adapter: () => ReturnType<typeof useAppState.getState>;
  };
  utils?: PluginUtils;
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
  isSubmitTarget?: (target: Element) => boolean;
}

export interface ResultUsage {
  mode: string;
  fileChars: number;
  fileTokens: number;
  savedChars: number;
  savedTokens: number;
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
      blocks?: string[];
      usage?: ResultUsage[];
    },
  ): Promise<boolean>;
  getChipAnchors?(): ChipAnchors | null;
  hasPendingChips?(): boolean;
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
