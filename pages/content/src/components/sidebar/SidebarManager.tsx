import React from 'react';
import { createRoot } from 'react-dom/client';
import { logMessage } from '@src/utils/helpers';
import { applyDarkMode, applyLightMode, injectTailwindToShadowDom } from '@src/utils/shadowDom';
import { isDarkTheme } from '../../render_prescript/src/utils/themeDetector';
import '@src/components/sidebar/styles/sidebar.css';
import Sidebar from './Sidebar';
import type { UserPreferences } from '@src/types/stores';
import { initialUserPreferences, useAppState as useUIStore } from '@src/stores/appState';
import { chromeStateStorage, peekPersistedState } from '@src/stores/chromeStateStorage';

export type SiteType =
  | 'perplexity'
  | 'chatgpt'
  | 'grok'
  | 'zai'
  | 'google-ai-mode'
  | 'gemini'
  | 'aistudio'
  | 'openrouter'
  | 'deepseek'
  | 'kagi'
  | 't3chat';

const UI_STORE_KEY = 'dreamwalk-ui-store';
const PUSH_STYLE_ID = 'mcp-sidebar-push-styles';

const PUSH_MODE_CSS = `
  html.push-mode-enabled {
    overflow-x: hidden !important; position: relative !important; box-sizing: border-box !important;
    transition: margin-right 0.4s cubic-bezier(0.25, 0.8, 0.25, 1) !important, width 0.4s cubic-bezier(0.25, 0.8, 0.25, 1) !important, transform 0.4s cubic-bezier(0.25, 0.8, 0.25, 1) !important;
  }
  html.push-mode-enabled.push-mode-transform { transform: translateX(calc(var(--sidebar-width-mcp, 320px) * -1)) !important; width: 100vw !important; margin-right: 0 !important; }
  html.push-mode-enabled body { margin-right: 0 !important; padding-right: 0 !important; overflow-x: hidden !important; box-sizing: border-box !important; }
  html.push-mode-enabled .sidebar { right: 0; }
  .sidebar { transition: width 0.4s cubic-bezier(0.25, 0.8, 0.25, 1); }
  .sidebar.resizing { transition: none !important; }
  #mcp-sidebar-shadow-host { opacity: 0; transform: translateX(8px); transition: opacity 0.2s ease-out, transform 0.2s ease-out; }
  #mcp-sidebar-shadow-host.initialized { opacity: 1; transform: translateX(0); }
  #mcp-sidebar-shadow-host.showing { transition-duration: 0s; }
  #mcp-sidebar-shadow-host.hiding { opacity: 0; transform: translateX(8px); transition: opacity 0.2s ease-out, transform 0.2s ease-out; }
  body:has(#mcp-sidebar-shadow-host.initialized) { transition: filter 0.3s ease; }
  body { transition: transform 0.4s cubic-bezier(0.25, 0.8, 0.25, 1); }
`;

const readPersistedUIState = (): Record<string, any> => {
  try {
    return JSON.parse(peekPersistedState(UI_STORE_KEY) || '{}');
  } catch (error) {
    logMessage(`[SidebarManager] Error reading Zustand store: ${error}`);
    return {};
  }
};

const getZustandPreferences = (): UserPreferences => ({
  ...initialUserPreferences,
  ...readPersistedUIState().state?.preferences,
});

declare global {
  interface Window {
    activeSidebarManager?: SidebarManager;
  }
}

export class SidebarManager {
  private static instances = new Map<SiteType, SidebarManager>();

  protected container: HTMLDivElement | null = null;
  protected root: ReturnType<typeof createRoot> | null = null;
  protected _isVisible = false;
  protected siteType: SiteType;
  protected shadowHost: HTMLDivElement | null = null;
  protected shadowRoot: ShadowRoot | null = null;
  protected _isPushContentMode = false;
  protected hideTimer: ReturnType<typeof setTimeout> | null = null;
  protected showRenderTimer: ReturnType<typeof setTimeout> | null = null;
  protected refreshInterval: NodeJS.Timeout | null = null;

  private _initializationPromise: Promise<void> | null = null;
  private _mountPromise: Promise<void> | null = null;
  private _isMounted = false;
  private _isInitialized = false;
  private isFirstLoad = true;
  private isRendering = false;
  private lastRenderTime = 0;
  private isInitializing = false;
  private initializationTimeout: NodeJS.Timeout | null = null;

  private constructor(siteType: SiteType) {
    this.siteType = siteType;
    window.activeSidebarManager = this;
  }

  public static getInstance(siteType: SiteType): SidebarManager {
    let instance = SidebarManager.instances.get(siteType);
    if (!instance) {
      instance = new SidebarManager(siteType);
      SidebarManager.instances.set(siteType, instance);
    }
    return instance;
  }

  private ensureActiveWindowRef(): void {
    if (window.activeSidebarManager !== this) window.activeSidebarManager = this;
  }

  protected ensureReactRoot(): void {
    if (this.container && !this.root) this.root = createRoot(this.container);
  }

  protected unmountReactRoot(): void {
    if (this.root) {
      try {
        this.root.unmount();
      } catch (error) {
        console.error('Error unmounting React root:', error);
      }
      this.root = null;
    }
    this.lastRenderTime = 0;
    this.isRendering = false;
  }

  public getShadowHost(): HTMLDivElement | null {
    return this.shadowHost;
  }
  public getPushContentMode(): boolean {
    return this._isPushContentMode;
  }
  public getIsVisible(): boolean {
    return this._isVisible;
  }
  public getIsInitialized(): boolean {
    return !this.isFirstLoad;
  }

  public applyThemeClass(theme: 'host' | 'light' | 'dark' | 'system'): boolean {
    if (!this.shadowHost || !this.shadowRoot) return false;
    const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    const isDark = theme === 'dark' || (theme === 'host' && isDarkTheme()) || (theme === 'system' && prefersDark);
    this.shadowHost.classList.remove('light', 'dark');
    if (isDark) {
      this.shadowHost.classList.add('dark');
      applyDarkMode(this.shadowRoot);
    } else {
      this.shadowHost.classList.add('light');
      applyLightMode(this.shadowRoot);
    }
    return true;
  }

  public setPushContentMode(enabled: boolean, sidebarWidth?: number, isCollapsed?: boolean): void {
    this._isPushContentMode = enabled;
    const { documentElement: html, body } = document;
    if (enabled) {
      const width = isCollapsed ? 56 : sidebarWidth || 320;
      html.style.setProperty('--sidebar-width-mcp', `${width}px`);
      html.style.setProperty('position', 'relative', 'important');
      html.style.setProperty('margin-right', `${width}px`, 'important');
      html.style.setProperty('width', `calc(100% - ${width}px)`, 'important');
      html.style.setProperty('min-height', '100vh', 'important');
      html.style.setProperty('box-sizing', 'border-box', 'important');
      body.style.setProperty('margin-right', '0', 'important');
      body.style.setProperty('padding-right', '0', 'important');
      body.style.setProperty('box-sizing', 'border-box', 'important');
      body.style.setProperty('max-width', 'none', 'important');
      html.classList.add('push-mode-enabled');
      html.classList.toggle('sidebar-collapsed', Boolean(isCollapsed));
      if (!this._isVisible || (this.shadowHost && this.shadowHost.style.display !== 'block')) {
        this.forceVisibility();
      }
    } else {
      ['position', 'margin-right', 'width', 'min-height', 'box-sizing', 'transform'].forEach(p =>
        html.style.removeProperty(p),
      );
      ['margin-right', 'padding-right', 'box-sizing', 'max-width'].forEach(p => body.style.removeProperty(p));
      html.classList.remove('push-mode-enabled', 'sidebar-collapsed', 'push-mode-transform');
    }
    this.ensurePushModeStyles();
  }

  public updatePushModeStyles(width: number): void {
    if (!this._isPushContentMode) return;
    const html = document.documentElement;
    html.style.setProperty('--sidebar-width-mcp', `${width}px`);
    html.style.setProperty('margin-right', `${width}px`, 'important');
    html.style.setProperty('width', `calc(100% - ${width}px)`, 'important');
  }

  public removePushModeStyles(): void {
    const html = document.documentElement;
    ['position', 'margin-right', 'width', 'min-height'].forEach(p => html.style.removeProperty(p));
    html.classList.remove('push-mode-enabled', 'sidebar-collapsed');
  }

  private ensurePushModeStyles(): void {
    if (document.getElementById(PUSH_STYLE_ID)) return;
    const styleEl = document.createElement('style');
    styleEl.id = PUSH_STYLE_ID;
    styleEl.textContent = PUSH_MODE_CSS;
    document.head.appendChild(styleEl);
  }

  private forceVisibility(): void {
    if (!this._isInitialized || !this.shadowHost) return;
    this._isVisible = true;
    Object.assign(this.shadowHost.style, { display: 'block', opacity: '1' });
    this.shadowHost.classList.add('initialized');
    this.shadowHost.classList.remove('showing');
    void this.shadowHost.offsetHeight;
    this.ensureReactRoot();
    this.render();
  }

  private async waitForBody(): Promise<void> {
    if (document.body) return;
    await new Promise<void>(resolve => {
      const checkBody = () => {
        if (document.body) return resolve();
        if (document.readyState === 'complete' || document.readyState === 'interactive') {
          if (!document.body) document.body = document.createElement('body');
          return resolve();
        }
        setTimeout(checkBody, 10);
      };
      checkBody();
    });
  }

  private clearVisibilityTimers(): void {
    if (this.hideTimer) {
      clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
    if (this.showRenderTimer) {
      clearTimeout(this.showRenderTimer);
      this.showRenderTimer = null;
    }
  }

  public async initialize(): Promise<void> {
    if (this._isInitialized) return;
    this._isInitialized = true;
    if (!this._isVisible) return;
    try {
      await this.ensureMounted();
    } catch (error) {
      logMessage(`[SidebarManager] Initialization failed: ${error instanceof Error ? error.message : String(error)}`);
      this._isInitialized = false;
      this.destroy();
      throw error;
    }
  }

  private async ensureMounted(): Promise<void> {
    if (this._isMounted && this.shadowHost?.isConnected) return;
    if (this._mountPromise) return this._mountPromise;

    this._mountPromise = (async () => {
      try {
        await this.waitForBody();
        const host = document.createElement('div');
        host.id = 'mcp-sidebar-shadow-host';
        Object.assign(host.style, {
          position: 'fixed',
          top: '0',
          right: '0',
          zIndex: '9999',
          height: '100vh',
          pointerEvents: 'none',
          display: 'none',
        });
        host.setAttribute('data-shadow-host', 'true');
        document.body.appendChild(host);
        this.shadowHost = host;
        this.shadowRoot = host.attachShadow({ mode: 'open' });

        const container = document.createElement('div');
        container.id = 'sidebar-container';
        Object.assign(container.style, { pointerEvents: 'auto', height: '100%', width: '100%' });
        this.shadowRoot.appendChild(container);
        this.container = container;

        try {
          await injectTailwindToShadowDom(this.shadowRoot);
        } catch (err) {
          logMessage(`[SidebarManager] CSS injection failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        this.ensureReactRoot();
        try {
          this.applyThemeClass('host');
        } catch (err) {
          logMessage(`[SidebarManager] Theme application failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        this._isMounted = true;
      } catch (error) {
        this._isMounted = false;
        this.destroy();
        throw error;
      } finally {
        this._mountPromise = null;
      }
    })();

    return this._mountPromise;
  }

  public async show(syncState = true): Promise<void> {
    this.ensureActiveWindowRef();
    this.clearVisibilityTimers();
    this._isVisible = true;

    try {
      const userPreferences = getZustandPreferences();
      await this.initialize();
      await this.ensureMounted();
      if (this.shadowHost) {
        this.shadowHost.setAttribute('data-initial-minimized', userPreferences.isMinimized ? 'true' : 'false');
      }
      if (syncState) this.syncZustandVisibilityState(true);
    } catch (error) {
      logMessage(
        `[SidebarManager] Error loading preferences in show(): ${error instanceof Error ? error.message : String(error)}`,
      );
      try {
        await this.initialize();
        await this.ensureMounted();
      } catch {
        this._isVisible = false;
        return;
      }
    }

    if (!this._isVisible) return;
    this.ensureReactRoot();
    if (!this.shadowHost || !this.root) {
      this._isVisible = false;
      return;
    }

    const host = this.shadowHost;
    host.classList.remove('hiding');
    Object.assign(host.style, { display: 'block', opacity: '0', transform: 'translateX(8px)' });
    host.classList.add('showing');
    void host.offsetHeight;

    requestAnimationFrame(() => {
      if (!this.shadowHost || !this._isVisible) return;
      Object.assign(this.shadowHost.style, {
        transition: 'opacity 0.2s ease-out, transform 0.2s ease-out',
        opacity: '1',
        transform: 'translateX(0)',
      });
      setTimeout(() => {
        if (this.shadowHost && this._isVisible) {
          this.shadowHost.classList.add('initialized');
          this.shadowHost.classList.remove('showing');
        }
      }, 100);
    });

    this.showRenderTimer = setTimeout(() => {
      this.showRenderTimer = null;
      if (this._isVisible) this.render();
    }, 50);
  }

  public async hide(): Promise<void> {
    this.lastRenderTime = 0;
    this.isRendering = false;
    this.syncZustandVisibilityState(false);
    this.clearVisibilityTimers();
    this._isVisible = false;
    this.setPushContentMode(false);
    if (!this.shadowHost) return;

    const host = this.shadowHost;
    host.classList.add('hiding');
    host.classList.remove('initialized', 'showing');
    Object.assign(host.style, {
      transition: 'opacity 0.2s ease-out, transform 0.2s ease-out',
      opacity: '0',
      transform: 'translateX(8px)',
    });

    this.hideTimer = setTimeout(() => {
      this.hideTimer = null;
      if (!this._isVisible && this.shadowHost) {
        this.shadowHost.style.display = 'none';
        this.shadowHost.classList.remove('hiding');
        this.shadowHost.style.transform = '';
        this.unmountReactRoot();
      }
    }, 200);
  }

  public toggle(): void {
    void (this._isVisible ? this.hide() : this.show());
  }

  public showWithToolOutputs(): void {
    this.ensureActiveWindowRef();
    if (this.isInitializing) return;
    if (this.initializationTimeout) clearTimeout(this.initializationTimeout);

    this.isInitializing = true;
    this.initializationTimeout = setTimeout(async () => {
      try {
        this.ensureActiveWindowRef();
        const zustandState = readPersistedUIState();
        const mcpEnabled = zustandState.state?.mcpEnabled ?? true;
        const sidebarState = zustandState.state?.sidebar;
        const lastVisibleState =
          sidebarState && typeof sidebarState.isVisible === 'boolean' ? sidebarState.isVisible : false;
        if (!mcpEnabled) return;
        if (!lastVisibleState) {
          this._isVisible = false;
          this.isFirstLoad = false;
          return;
        }
        await this.initializeCollapsedState(true);
      } catch (error) {
        logMessage(`[SidebarManager] Initialization error: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        this.isInitializing = false;
        this.isFirstLoad = false;
        this.initializationTimeout = null;
      }
    }, 500);
  }

  private async initializeCollapsedState(visible = false): Promise<void> {
    this.isFirstLoad = false;
    this.ensureActiveWindowRef();
    await this.initialize();
    if (!visible) {
      this._isVisible = false;
      return;
    }
    await this.ensureMounted();
    try {
      const preferences = getZustandPreferences();
      const wasMinimized = preferences.isMinimized ?? false;
      const isPushMode = preferences.isPushMode ?? false;
      const sidebarWidth = preferences.sidebarWidth || 320;
      if (this.shadowHost) {
        this.shadowHost.setAttribute('data-initial-minimized', wasMinimized ? 'true' : 'false');
        if (wasMinimized) this.shadowHost.style.width = '56px';
        Object.assign(this.shadowHost.style, { display: 'block', opacity: '1' });
        this.shadowHost.classList.add('initialized');
      }
      this._isVisible = true;
      if (isPushMode) this.setPushContentMode(true, wasMinimized ? 56 : sidebarWidth, wasMinimized);
      setTimeout(() => {
        this.ensureActiveWindowRef();
        this.render();
      }, 20);
    } catch (error) {
      logMessage(`[SidebarManager] Collapsed init error: ${error instanceof Error ? error.message : String(error)}`);
      if (this.shadowHost) {
        this.shadowHost.setAttribute('data-initial-minimized', 'false');
        Object.assign(this.shadowHost.style, { display: 'block', opacity: '1' });
        this.shadowHost.classList.add('initialized');
        this._isVisible = true;
        this.render();
      }
    }
  }

  protected createSidebarContent(): React.ReactNode {
    return <Sidebar initialPreferences={getZustandPreferences()} />;
  }

  protected render(): void {
    if (!this.root || !this.container) return;
    const now = Date.now();
    if (this.isRendering || now - this.lastRenderTime < 100) return;
    this.isRendering = true;
    this.lastRenderTime = now;
    try {
      this.root.render(this.createSidebarContent() ?? null);
    } catch (error) {
      logMessage(`[SidebarManager] Render error: ${error instanceof Error ? error.message : String(error)}`);
      this.root.render(
        React.createElement('div', { style: { color: 'red', padding: '10px' } }, 'Error rendering sidebar content.'),
      );
    } finally {
      setTimeout(() => {
        this.isRendering = false;
      }, 50);
    }
  }

  public refreshContent(): void {
    this.shadowHost?.dispatchEvent(new CustomEvent('mcpSidebarRefresh', { detail: { timestamp: Date.now() } }));
  }

  protected handleToolsUpdated = (): void => {
    // React components observe store updates directly.
  };

  private syncZustandVisibilityState(isVisible: boolean): void {
    try {
      useUIStore.getState().setSidebarVisibility(isVisible, 'sidebar-manager-sync');
    } catch {
      try {
        const zustandState = readPersistedUIState();
        if (zustandState.state?.sidebar) {
          zustandState.state.sidebar.isVisible = isVisible;
          void chromeStateStorage.setItem(UI_STORE_KEY, JSON.stringify(zustandState));
        }
      } catch (err) {
        logMessage(`[SidebarManager] Fallback visibility sync failed: ${err}`);
      }
    }
  }

  public destroy(): void {
    if (this.initializationTimeout) {
      clearTimeout(this.initializationTimeout);
      this.initializationTimeout = null;
    }
    this.isInitializing = false;
    if (window.activeSidebarManager === this) window.activeSidebarManager = undefined;
    if (SidebarManager.instances.get(this.siteType) === this) SidebarManager.instances.delete(this.siteType);
    window.removeEventListener('mcpToolsUpdated', this.handleToolsUpdated);
    this.removePushModeStyles();
    this.clearVisibilityTimers();
    if (this.refreshInterval) {
      clearInterval(this.refreshInterval);
      this.refreshInterval = null;
    }
    this.unmountReactRoot();
    if (this.shadowHost?.parentNode) {
      try {
        this.shadowHost.parentNode.removeChild(this.shadowHost);
      } catch (error) {
        console.error('Error removing shadow host from DOM:', error);
      }
    }
    this.shadowHost = null;
    this.shadowRoot = null;
    this.container = null;
    this._isVisible = false;
    this._isInitialized = false;
    this._isMounted = false;
    this._mountPromise = null;
  }

  public safeDestroy(): void {
    if (window.location.hostname === 'gemini.google.com' && window.location.href.includes('/app')) return;
    this.destroy();
  }
}
