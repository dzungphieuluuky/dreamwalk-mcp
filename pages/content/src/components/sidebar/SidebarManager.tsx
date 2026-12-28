import { logMessage } from '@src/utils/helpers';
import { applyDarkMode, applyLightMode, injectTailwindToShadowDom } from '@src/utils/shadowDom';
import { isDarkTheme } from '../../render_prescript/src/utils/themeDetector';
import type { UserPreferences } from '@src/types/stores';
import * as appState from '@src/stores/appState';
import { runtimeBridge } from '@src/core/runtime-bridge';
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

interface SidebarChunk {
  mountSidebar: (container: HTMLElement, deps: Record<string, unknown>, existingRoot?: any) => any;
  unmountSidebar: (root: any) => void;
}

const UI_STORE_KEY = 'dreamwalk-ui-store';
const PUSH_STYLE_ID = 'mcp-sidebar-push-styles';
const PUSH_MODE_CSS = `
  html.push-mode-enabled { overflow-x: hidden !important; position: relative !important; box-sizing: border-box !important; transition: margin-right 0.4s cubic-bezier(0.25,0.8,0.25,1) !important, width 0.4s cubic-bezier(0.25,0.8,0.25,1) !important, transform 0.4s cubic-bezier(0.25,0.8,0.25,1) !important; }
  html.push-mode-enabled.push-mode-transform { transform: translateX(calc(var(--sidebar-width-mcp,320px)*-1)) !important; width: 100vw !important; margin-right: 0 !important; }
  html.push-mode-enabled body { margin-right: 0 !important; padding-right: 0 !important; overflow-x: hidden !important; box-sizing: border-box !important; }
  html.push-mode-enabled .sidebar { right: 0; }
  .sidebar { transition: width 0.4s cubic-bezier(0.25,0.8,0.25,1); }
  .sidebar.resizing { transition: none !important; }
  #mcp-sidebar-shadow-host { opacity: 0; transform: translateX(8px); transition: opacity 0.2s ease-out, transform 0.2s ease-out; }
  #mcp-sidebar-shadow-host.initialized { opacity: 1; transform: translateX(0); }
  #mcp-sidebar-shadow-host.showing { transition-duration: 0s; }
  #mcp-sidebar-shadow-host.hiding { opacity: 0; transform: translateX(8px); transition: opacity 0.2s ease-out, transform 0.2s ease-out; }
  body:has(#mcp-sidebar-shadow-host.initialized) { transition: filter 0.3s ease; }
  body { transition: transform 0.4s cubic-bezier(0.25,0.8,0.25,1); }
`;

const readPersistedUI = (): Record<string, any> => {
  try {
    return JSON.parse(peekPersistedState(UI_STORE_KEY) || '{}');
  } catch (error) {
    logMessage(`[SidebarManager] Error reading store: ${error}`);
    return {};
  }
};

const getPrefs = (): UserPreferences => ({
  ...appState.initialUserPreferences,
  ...readPersistedUI().state?.preferences,
});

declare global {
  interface Window {
    activeSidebarManager?: SidebarManager;
  }
}

export class SidebarManager {
  private static instances = new Map<SiteType, SidebarManager>();
  protected container: HTMLDivElement | null = null;
  protected root: any = null;
  protected _isVisible = false;
  protected siteType: SiteType;
  protected shadowHost: HTMLDivElement | null = null;
  protected shadowRoot: ShadowRoot | null = null;
  protected _isPushContentMode = false;
  protected hideTimer: ReturnType<typeof setTimeout> | null = null;
  protected showRenderTimer: ReturnType<typeof setTimeout> | null = null;
  private _mountPromise: Promise<void> | null = null;
  private _chunkPromise: Promise<SidebarChunk> | null = null;
  private _chunk: SidebarChunk | null = null;
  private _isMounted = false;
  private _isInitialized = false;
  private isFirstLoad = true;
  private isInitializing = false;
  private initTimer: ReturnType<typeof setTimeout> | null = null;

  private constructor(siteType: SiteType) {
    this.siteType = siteType;
    window.activeSidebarManager = this;
  }

  public static getInstance(siteType: SiteType): SidebarManager {
    let inst = SidebarManager.instances.get(siteType);
    if (!inst) {
      inst = new SidebarManager(siteType);
      SidebarManager.instances.set(siteType, inst);
    }
    return inst;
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

  private ensureActiveRef(): void {
    if (window.activeSidebarManager !== this) window.activeSidebarManager = this;
  }

  private loadChunk(): Promise<SidebarChunk> {
    if (this._chunk) return Promise.resolve(this._chunk);
    if (!this._chunkPromise) {
      const url = chrome.runtime.getURL('content/sidebar.js');
      this._chunkPromise = (import(/* @vite-ignore */ url) as Promise<SidebarChunk>)
        .then(mod => {
          this._chunk = mod;
          return mod;
        })
        .catch(err => {
          this._chunkPromise = null;
          throw err;
        });
    }
    return this._chunkPromise;
  }

  protected unmountReactRoot(): void {
    if (this.root) {
      if (this._chunk?.unmountSidebar) this._chunk.unmountSidebar(this.root);
      else
        try {
          this.root.unmount?.();
        } catch (e) {
          console.error('Error unmounting root:', e);
        }
      this.root = null;
    }
  }

  public applyThemeClass(theme: 'host' | 'light' | 'dark' | 'system'): boolean {
    if (!this.shadowHost || !this.shadowRoot) return false;
    const isDark =
      theme === 'dark' ||
      (theme === 'host' && isDarkTheme()) ||
      (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    this.shadowHost.classList.remove('light', 'dark');
    this.shadowHost.classList.add(isDark ? 'dark' : 'light');
    if (isDark) applyDarkMode(this.shadowRoot);
    else applyLightMode(this.shadowRoot);
    return true;
  }

  public setPushContentMode(enabled: boolean, width?: number, collapsed?: boolean): void {
    this._isPushContentMode = enabled;
    const { documentElement: html, body } = document;
    if (enabled) {
      const w = collapsed ? 56 : width || 320;
      html.style.setProperty('--sidebar-width-mcp', `${w}px`);
      html.style.setProperty('position', 'relative', 'important');
      html.style.setProperty('margin-right', `${w}px`, 'important');
      html.style.setProperty('width', `calc(100% - ${w}px)`, 'important');
      html.style.setProperty('min-height', '100vh', 'important');
      html.style.setProperty('box-sizing', 'border-box', 'important');
      body.style.setProperty('margin-right', '0', 'important');
      body.style.setProperty('padding-right', '0', 'important');
      body.style.setProperty('box-sizing', 'border-box', 'important');
      body.style.setProperty('max-width', 'none', 'important');
      html.classList.add('push-mode-enabled');
      html.classList.toggle('sidebar-collapsed', Boolean(collapsed));
    } else {
      ['position', 'margin-right', 'width', 'min-height', 'box-sizing', 'transform'].forEach(p =>
        html.style.removeProperty(p),
      );
      ['margin-right', 'padding-right', 'box-sizing', 'max-width'].forEach(p => body.style.removeProperty(p));
      html.classList.remove('push-mode-enabled', 'sidebar-collapsed', 'push-mode-transform');
    }
    if (!document.getElementById(PUSH_STYLE_ID)) {
      const s = document.createElement('style');
      s.id = PUSH_STYLE_ID;
      s.textContent = PUSH_MODE_CSS;
      document.head.appendChild(s);
    }
  }

  public updatePushModeStyles(width: number): void {
    if (!this._isPushContentMode) return;
    const html = document.documentElement;
    html.style.setProperty('--sidebar-width-mcp', `${width}px`);
    html.style.setProperty('margin-right', `${width}px`, 'important');
    html.style.setProperty('width', `calc(100% - ${width}px)`, 'important');
  }

  public removePushModeStyles(): void {
    ['position', 'margin-right', 'width', 'min-height'].forEach(p => document.documentElement.style.removeProperty(p));
    document.documentElement.classList.remove('push-mode-enabled', 'sidebar-collapsed');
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
    if (this._isVisible) await this.ensureMounted();
  }

  private async ensureMounted(): Promise<void> {
    if (this._isMounted && this.shadowHost?.isConnected) return;
    if (this._mountPromise) return this._mountPromise;
    this._mountPromise = (async () => {
      try {
        while (!document.body) await new Promise(r => setTimeout(r, 10));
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
        } catch (e) {
          logMessage(`[SidebarManager] CSS failed: ${e}`);
        }
        try {
          this.applyThemeClass('host');
        } catch (e) {
          logMessage(`[SidebarManager] Theme failed: ${e}`);
        }
        this._isMounted = true;
      } catch (e) {
        this._isMounted = false;
        this.destroy();
        throw e;
      } finally {
        this._mountPromise = null;
      }
    })();
    return this._mountPromise;
  }

  protected async render(): Promise<void> {
    if (!this.container || !this._isVisible) return;
    try {
      const mod = await this.loadChunk();
      if (!this.container || !this._isVisible) return;
      this.root = mod.mountSidebar(
        this.container,
        { appState, runtimeBridge, initialPreferences: getPrefs() },
        this.root,
      );
    } catch (error) {
      logMessage(`[SidebarManager] Render error: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  public async show(syncState = true): Promise<void> {
    this.ensureActiveRef();
    this.clearVisibilityTimers();
    this._isVisible = true;
    await this.initialize();
    await this.ensureMounted();
    if (!this._isVisible || !this.shadowHost) return;
    this.shadowHost.setAttribute('data-initial-minimized', getPrefs().isMinimized ? 'true' : 'false');
    if (syncState) this.syncVisibility(true);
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
      if (this._isVisible) void this.render();
    }, 50);
  }

  public async hide(): Promise<void> {
    this.syncVisibility(false);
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
    this.ensureActiveRef();
    if (this.isInitializing) return;
    if (this.initTimer) clearTimeout(this.initTimer);
    this.isInitializing = true;
    this.initTimer = setTimeout(async () => {
      try {
        const persisted = readPersistedUI();
        if (!(persisted.state?.mcpEnabled ?? true) || persisted.state?.sidebar?.isVisible !== true) {
          this._isVisible = false;
          return;
        }
        this._isVisible = true;
        await this.initialize();
        await this.ensureMounted();
        const prefs = getPrefs();
        if (this.shadowHost) {
          this.shadowHost.setAttribute('data-initial-minimized', prefs.isMinimized ? 'true' : 'false');
          if (prefs.isMinimized) this.shadowHost.style.width = '56px';
          Object.assign(this.shadowHost.style, { display: 'block', opacity: '1' });
          this.shadowHost.classList.add('initialized');
        }
        if (prefs.isPushMode)
          this.setPushContentMode(true, prefs.isMinimized ? 56 : prefs.sidebarWidth || 320, prefs.isMinimized);
        await this.render();
      } catch (e) {
        logMessage(`[SidebarManager] Init error: ${e}`);
      } finally {
        this.isInitializing = false;
        this.isFirstLoad = false;
        this.initTimer = null;
      }
    }, 500);
  }

  public refreshContent(): void {
    this.shadowHost?.dispatchEvent(new CustomEvent('mcpSidebarRefresh', { detail: { timestamp: Date.now() } }));
  }

  private syncVisibility(isVisible: boolean): void {
    try {
      appState.useAppState.getState().setSidebarVisibility(isVisible, 'sidebar-manager-sync');
    } catch {
      const z = readPersistedUI();
      if (z.state?.sidebar) {
        z.state.sidebar.isVisible = isVisible;
        void chromeStateStorage.setItem(UI_STORE_KEY, JSON.stringify(z));
      }
    }
  }

  public destroy(): void {
    if (this.initTimer) {
      clearTimeout(this.initTimer);
      this.initTimer = null;
    }
    this.isInitializing = false;
    if (window.activeSidebarManager === this) window.activeSidebarManager = undefined;
    if (SidebarManager.instances.get(this.siteType) === this) SidebarManager.instances.delete(this.siteType);
    this.removePushModeStyles();
    this.clearVisibilityTimers();
    this.unmountReactRoot();
    this.shadowHost?.remove();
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
