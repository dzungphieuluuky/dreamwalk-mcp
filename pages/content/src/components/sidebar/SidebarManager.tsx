import { logMessage } from '@src/utils/helpers';
import { applyDarkMode, applyLightMode, injectTailwindToShadowDom } from '@src/utils/shadowDom';
import { isDarkTheme } from '../../render_prescript/src/utils/themeDetector';
import type { UserPreferences } from '@src/types/stores';
import { ensureUiDeps } from '../ui-deps';
import { chromeStateStorage, peekPersistedState } from '@src/stores/chromeStateStorage';

export type SiteType =
  | 'perplexity'
  | 'chatgpt'
  | 'claude'
  | 'copilot'
  | 'grok'
  | 'zai'
  | 'google-ai-mode'
  | 'gemini'
  | 'aistudio'
  | 'openrouter'
  | 'deepseek'
  | 'mistral'
  | 'kimi'
  | 'qwen'
  | 't3chat';
interface SidebarChunk {
  mountSidebar: (container: HTMLElement, deps: Record<string, unknown>, existingRoot?: any) => any;
  unmountSidebar: (root: any) => void;
}
declare global {
  interface Window {
    activeSidebarManager?: SidebarManager;
  }
}

const UI_STORE_KEY = 'dreamwalk-ui-store';
const PUSH_STYLE_ID = 'mcp-sidebar-push-styles';
const PUSH_MODE_CSS =
  'html.push-mode-enabled{overflow-x:hidden!important;position:relative!important;box-sizing:border-box!important;transition:margin-right .4s cubic-bezier(.25,.8,.25,1)!important,width .4s cubic-bezier(.25,.8,.25,1)!important,transform .4s cubic-bezier(.25,.8,.25,1)!important}html.push-mode-enabled.push-mode-transform{transform:translateX(calc(var(--sidebar-width-mcp,320px)*-1))!important;width:100vw!important;margin-right:0!important}html.push-mode-enabled body{margin-right:0!important;padding-right:0!important;overflow-x:hidden!important;box-sizing:border-box!important}html.push-mode-enabled .sidebar{right:0}.sidebar{transition:width .4s cubic-bezier(.25,.8,.25,1)}.sidebar.resizing{transition:none!important}body{transition:transform .4s cubic-bezier(.25,.8,.25,1)}body:has(#mcp-sidebar-shadow-host.initialized){transition:filter .3s ease}#mcp-sidebar-shadow-host{opacity:0;transform:translateX(8px);transition:opacity .2s ease-out,transform .2s ease-out}#mcp-sidebar-shadow-host.initialized{opacity:1;transform:translateX(0)}#mcp-sidebar-shadow-host.showing{transition-duration:0s}#mcp-sidebar-shadow-host.hiding{opacity:0;transform:translateX(8px);transition:opacity .2s ease-out,transform .2s ease-out}';
const HTML_PUSH_PROPS = ['position', 'margin-right', 'width', 'min-height', 'box-sizing', 'transform'];
const BODY_PUSH_PROPS = ['margin-right', 'padding-right', 'box-sizing', 'max-width'];
const FADE_STYLE = { transition: 'opacity 0.2s ease-out, transform 0.2s ease-out' };
const readPersistedUI = (): Record<string, any> => {
  try {
    return JSON.parse(peekPersistedState(UI_STORE_KEY) || '{}');
  } catch (e) {
    logMessage(`[SidebarManager] Error reading store: ${e}`);
    return {};
  }
};
const getPrefs = (): UserPreferences => ({
  ...(ensureUiDeps().appState as { initialUserPreferences: UserPreferences }).initialUserPreferences,
  ...readPersistedUI().state?.preferences,
});
const setImp = (el: HTMLElement, s: Record<string, string>) =>
  Object.entries(s).forEach(([k, v]) => el.style.setProperty(k, v, 'important'));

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
    if (!inst) SidebarManager.instances.set(siteType, (inst = new SidebarManager(siteType)));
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

  private loadChunk(): Promise<SidebarChunk> {
    if (this._chunk) return Promise.resolve(this._chunk);
    if (!this._chunkPromise) {
      const url = chrome.runtime.getURL('content/sidebar.js');
      this._chunkPromise = (import(/* @vite-ignore */ url) as Promise<SidebarChunk>)
        .then(mod => (this._chunk = mod))
        .catch(err => {
          this._chunkPromise = null;
          throw err;
        });
    }
    return this._chunkPromise;
  }

  protected unmountReactRoot(): void {
    if (!this.root) return;
    if (this._chunk?.unmountSidebar) this._chunk.unmountSidebar(this.root);
    else
      try {
        this.root.unmount?.();
      } catch (e) {
        console.error('Error unmounting root:', e);
      }
    this.root = null;
  }

  public applyThemeClass(theme: 'host' | 'light' | 'dark' | 'system'): boolean {
    if (!this.shadowHost || !this.shadowRoot) return false;
    const isDark =
      theme === 'dark' ||
      (theme === 'host' && isDarkTheme()) ||
      (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    this.shadowHost.classList.remove('light', 'dark');
    this.shadowHost.classList.add(isDark ? 'dark' : 'light');
    isDark ? applyDarkMode(this.shadowRoot) : applyLightMode(this.shadowRoot);
    return true;
  }

  public setPushContentMode(enabled: boolean, width?: number, collapsed?: boolean): void {
    this._isPushContentMode = enabled;
    const { documentElement: html, body } = document;
    if (enabled) {
      const w = collapsed ? 56 : width || 320;
      html.style.setProperty('--sidebar-width-mcp', `${w}px`);
      setImp(html, {
        position: 'relative',
        'margin-right': `${w}px`,
        width: `calc(100% - ${w}px)`,
        'min-height': '100vh',
        'box-sizing': 'border-box',
      });
      setImp(body, { 'margin-right': '0', 'padding-right': '0', 'box-sizing': 'border-box', 'max-width': 'none' });
      html.classList.add('push-mode-enabled');
      html.classList.toggle('sidebar-collapsed', Boolean(collapsed));
    } else {
      HTML_PUSH_PROPS.forEach(p => html.style.removeProperty(p));
      BODY_PUSH_PROPS.forEach(p => body.style.removeProperty(p));
      html.classList.remove('push-mode-enabled', 'sidebar-collapsed', 'push-mode-transform');
    }
    if (!document.getElementById(PUSH_STYLE_ID))
      document.head.appendChild(
        Object.assign(document.createElement('style'), { id: PUSH_STYLE_ID, textContent: PUSH_MODE_CSS }),
      );
  }
  public updatePushModeStyles(width: number): void {
    if (!this._isPushContentMode) return;
    document.documentElement.style.setProperty('--sidebar-width-mcp', `${width}px`);
    setImp(document.documentElement, { 'margin-right': `${width}px`, width: `calc(100% - ${width}px)` });
  }
  public removePushModeStyles(): void {
    HTML_PUSH_PROPS.slice(0, 4).forEach(p => document.documentElement.style.removeProperty(p));
    document.documentElement.classList.remove('push-mode-enabled', 'sidebar-collapsed');
  }
  public async initialize(): Promise<void> {
    if (!this._isInitialized) {
      this._isInitialized = true;
      if (this._isVisible) await this.ensureMounted();
    }
  }

  private async ensureMounted(): Promise<void> {
    if ((this._isMounted && this.shadowHost?.isConnected) || this._mountPromise) return this._mountPromise ?? undefined;
    return (this._mountPromise = (async () => {
      try {
        while (!document.body) await new Promise(r => setTimeout(r, 10));
        const host = Object.assign(document.createElement('div'), { id: 'mcp-sidebar-shadow-host' });
        host.setAttribute('data-shadow-host', 'true');
        Object.assign(host.style, {
          position: 'fixed',
          top: '0',
          right: '0',
          zIndex: '9999',
          height: '100vh',
          pointerEvents: 'none',
          display: 'none',
        });
        document.body.appendChild(host);
        this.shadowHost = host;
        this.shadowRoot = host.attachShadow({ mode: 'open' });
        this.container = Object.assign(document.createElement('div'), { id: 'sidebar-container' });
        Object.assign(this.container.style, { pointerEvents: 'auto', height: '100%', width: '100%' });
        this.shadowRoot.appendChild(this.container);
        await injectTailwindToShadowDom(this.shadowRoot).catch(e => logMessage(`[SidebarManager] CSS failed: ${e}`));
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
    })());
  }

  protected async render(): Promise<void> {
    if (!this.container || !this._isVisible) return;
    try {
      const mod = await this.loadChunk();
      if (this.container && this._isVisible)
        this.root = mod.mountSidebar(this.container, ensureUiDeps({ initialPreferences: getPrefs() }), this.root);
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
    const host = this.shadowHost;
    host.setAttribute('data-initial-minimized', getPrefs().isMinimized ? 'true' : 'false');
    if (syncState) this.syncVisibility(true);
    host.classList.remove('hiding');
    host.classList.add('showing');
    Object.assign(host.style, { display: 'block', opacity: '0', transform: 'translateX(8px)' });
    void host.offsetHeight;
    requestAnimationFrame(() => {
      if (!this.shadowHost || !this._isVisible) return;
      Object.assign(this.shadowHost.style, { ...FADE_STYLE, opacity: '1', transform: 'translateX(0)' });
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
    this.shadowHost.classList.add('hiding');
    this.shadowHost.classList.remove('initialized', 'showing');
    Object.assign(this.shadowHost.style, { ...FADE_STYLE, opacity: '0', transform: 'translateX(8px)' });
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
      (
        ensureUiDeps().appState as {
          useAppState: { getState: () => { setSidebarVisibility: (v: boolean, s: string) => void } };
        }
      ).useAppState
        .getState()
        .setSidebarVisibility(isVisible, 'sidebar-manager-sync');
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
    this.shadowHost = this.shadowRoot = this.container = this._mountPromise = null;
    this._isVisible = this._isInitialized = this._isMounted = false;
  }
  public safeDestroy(): void {
    if (!(window.location.hostname === 'gemini.google.com' && window.location.href.includes('/app'))) this.destroy();
  }
}
