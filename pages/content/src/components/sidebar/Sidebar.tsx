import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  useCurrentAdapter,
  useTheme,
  useSidebarState,
  useUserPreferences,
  useConnectionStatus,
  useAppState,
} from '@src/stores/appState';
import { runtimeBridge } from '@src/core/runtime-bridge';
import ServerStatus from './ServerStatus/ServerStatus';
import ConsentBanner from './ConsentBanner';
import AvailableTools from './AvailableTools/AvailableTools';
import InstructionManager from './Instructions/InstructionManager';
import Settings from './Settings/Settings';
import { logMessage } from '@src/utils/helpers';
import { Typography, ResizeHandle, Icon, Button } from './ui';
import { GlassTabs } from '@/components/liquid-glass/glass-tabs';
import { cn } from '@src/lib/utils';
import type { UserPreferences } from '@src/types/stores';
import { addThemeChangeListener, removeThemeChangeListener } from '../../render_prescript/src/utils/themeDetector';

type Theme = 'host' | 'light' | 'dark' | 'system';
const THEME_CYCLE: Theme[] = ['host', 'light', 'dark', 'system'];
const THEME_LABELS: Record<Theme, string> = { host: 'Match chat site', light: 'Light', dark: 'Dark', system: 'System' };
const SIDEBAR_MINIMIZED_WIDTH = 56;
const SIDEBAR_DEFAULT_WIDTH = 320;
const HEADER_BTN = 'h-7 w-7 rounded-md text-muted-foreground hover:text-foreground hover:bg-accent';
const PANEL_CLS =
  'h-full overflow-y-auto overscroll-contain scrollbar-thin scrollbar-thumb-border scrollbar-track-transparent';

interface SidebarProps {
  initialPreferences?: UserPreferences | null;
}

const Sidebar: React.FC<SidebarProps> = ({ initialPreferences }) => {
  const currentAdapter = useCurrentAdapter();
  const adapter = useMemo(
    () => ({
      insertTextIntoInput: (text: string) => currentAdapter.insertText(text),
      triggerSubmission: () => currentAdapter.submitForm(),
      supportsFileUpload: () => currentAdapter.hasCapability('file-attachment'),
      attachFile: (file: File) => currentAdapter.attachFile(file),
      name: currentAdapter.activeAdapterName || 'Unknown',
      isReady: currentAdapter.isReady,
      status: currentAdapter.status,
      capabilities: currentAdapter.capabilities,
    }),
    [currentAdapter],
  );

  const { theme, setTheme } = useTheme();
  const {
    isVisible: sidebarVisible,
    isMinimized: storeMinimized,
    width: storeWidth,
    toggleMinimize,
    resizeSidebar,
  } = useSidebarState();
  const { preferences } = useUserPreferences();
  const { status: connectionStatus } = useConnectionStatus();
  const availableTools = useAppState(s => s.availableTools);
  const enabledToolsCount = useAppState(s => s.availableTools.filter(t => s.enabledTools.has(t.name)).length);
  const totalToolsCount = availableTools.length;
  const serverStatus = connectionStatus || 'disconnected';

  const [initializationError, setInitializationError] = useState<string | null>(null);
  const [extensionContextInvalid, setExtensionContextInvalid] = useState(false);
  const [activeTab, setActiveTab] = useState<'availableTools' | 'instructions' | 'settings'>('availableTools');
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isTransitioning, setIsTransitioning] = useState(false);

  const sidebarRef = useRef<HTMLDivElement>(null);
  const isResizingRef = useRef(false);
  const transitionTimerRef = useRef<number | null>(null);
  const resizeTimerRef = useRef<number | null>(null);
  const lastThemeChangeRef = useRef(0);

  const isMinimized = storeMinimized ?? initialPreferences?.isMinimized ?? false;
  const sidebarWidth = storeWidth || initialPreferences?.sidebarWidth || SIDEBAR_DEFAULT_WIDTH;
  const isPushMode = preferences.isPushMode ?? initialPreferences?.isPushMode ?? false;

  const sendMessage = useCallback(async (tool: { name: string; args?: Record<string, unknown> }) => {
    const res = await runtimeBridge.callTool(tool.name, tool.args ?? {});
    return typeof res === 'string' ? res : JSON.stringify(res);
  }, []);
  const refreshTools = useCallback((forceRefresh = false) => runtimeBridge.getAvailableTools(forceRefresh), []);
  const forceReconnect = useCallback(() => runtimeBridge.forceReconnect(), []);

  useEffect(
    () => () => {
      if (transitionTimerRef.current !== null) clearTimeout(transitionTimerRef.current);
      if (resizeTimerRef.current !== null) clearTimeout(resizeTimerRef.current);
    },
    [],
  );

  useEffect(() => {
    const u1 = useAppState.subscribe(
      s => s.status,
      status => {
        if (status === 'connected')
          refreshTools(true).catch(e => logMessage(`[Sidebar] Refresh after connect failed: ${e}`));
      },
    );
    const u2 = useAppState.subscribe(
      s => s.bridgeValid,
      valid => {
        setExtensionContextInvalid(!valid);
        if (!valid) setInitializationError('Extension was reloaded. Please refresh the page to restore functionality.');
        else {
          setInitializationError(prev => (prev?.includes('Extension was reloaded') ? null : prev));
          forceReconnect().catch(e => logMessage(`[Sidebar] Reconnect after restore failed: ${e}`));
        }
      },
    );
    return () => {
      u1();
      u2();
    };
  }, [refreshTools, forceReconnect]);

  useEffect(() => {
    if (serverStatus !== 'connected' || availableTools.length > 0) return;
    const id = setTimeout(() => {
      refreshTools(true).catch(e => logMessage(`[Sidebar] Initial tools load failed: ${e}`));
    }, 1000);
    return () => clearTimeout(id);
  }, [serverStatus, availableTools.length, refreshTools]);

  const waitForSidebarManager = useCallback(async (maxRetries = 10, baseDelay = 50): Promise<any> => {
    for (let i = 0; i < maxRetries; i++) {
      const mgr = (window as any).activeSidebarManager;
      if (mgr) return mgr;
      await new Promise(r => setTimeout(r, baseDelay * Math.pow(2, i)));
    }
    return null;
  }, []);

  const applyTheme = useCallback(
    async (selected: Theme) => {
      try {
        (await waitForSidebarManager(5, 50))?.applyThemeClass(selected);
      } catch (e) {
        logMessage(`[Sidebar] Theme application error: ${e}`);
      }
    },
    [waitForSidebarManager],
  );

  useEffect(() => {
    const maybeApply = (t: Theme) => {
      if (Date.now() - lastThemeChangeRef.current < 100) return;
      lastThemeChangeRef.current = Date.now();
      void applyTheme(t);
    };
    maybeApply(theme);
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onSys = () => {
      if (theme === 'system') maybeApply('system');
    };
    const onHost = () => {
      if (theme === 'host') void applyTheme('host');
    };
    mq.addEventListener('change', onSys);
    addThemeChangeListener(onHost);
    return () => {
      mq.removeEventListener('change', onSys);
      removeThemeChangeListener(onHost);
    };
  }, [theme, applyTheme]);

  useEffect(() => {
    void waitForSidebarManager().then(mgr => {
      if (!mgr) return;
      try {
        sidebarVisible
          ? mgr.setPushContentMode(isPushMode, isMinimized ? SIDEBAR_MINIMIZED_WIDTH : sidebarWidth, isMinimized)
          : mgr.setPushContentMode(false);
      } catch (e) {
        logMessage(`[Sidebar] Push mode error: ${e}`);
      }
    });
  }, [isPushMode, sidebarWidth, isMinimized, sidebarVisible, waitForSidebarManager]);

  useEffect(
    () => () => {
      void waitForSidebarManager(5, 50)
        .then(mgr => mgr?.setPushContentMode(false))
        .catch(() => {});
    },
    [waitForSidebarManager],
  );

  const handleToggleMinimize = () => {
    if (transitionTimerRef.current !== null) clearTimeout(transitionTimerRef.current);
    setIsTransitioning(true);
    sidebarRef.current?.classList.add('sidebar-transitioning');
    transitionTimerRef.current = window.setTimeout(() => {
      setIsTransitioning(false);
      sidebarRef.current?.classList.remove('sidebar-transitioning');
      transitionTimerRef.current = null;
    }, 500);
    if (sidebarRef.current) {
      sidebarRef.current.style.transform = 'scale(0.98)';
      setTimeout(() => {
        if (sidebarRef.current) sidebarRef.current.style.transform = '';
      }, 100);
    }
    toggleMinimize('user action');
  };

  const handleResize = useCallback(
    (width: number) => {
      if (!isResizingRef.current) {
        isResizingRef.current = true;
        sidebarRef.current?.classList.add('resizing');
      }
      const w = Math.max(SIDEBAR_DEFAULT_WIDTH, width);
      if (isPushMode) {
        try {
          (window as any).activeSidebarManager?.updatePushModeStyles?.(w);
        } catch (e) {
          logMessage(`[Sidebar] Resize push error: ${e}`);
        }
      }
      const finish = () => {
        sidebarRef.current?.classList.remove('resizing');
        isResizingRef.current = false;
        resizeTimerRef.current = null;
      };
      if (window.requestAnimationFrame) {
        window.requestAnimationFrame(() => {
          resizeSidebar(w);
          if (resizeTimerRef.current !== null) clearTimeout(resizeTimerRef.current);
          resizeTimerRef.current = window.setTimeout(finish, 200);
        });
      } else resizeSidebar(w);
    },
    [isPushMode, resizeSidebar],
  );

  const handleRefreshTools = async () => {
    setIsRefreshing(true);
    try {
      await refreshTools(true);
    } catch (e) {
      logMessage(`[Sidebar] Error refreshing tools: ${e}`);
    } finally {
      setIsRefreshing(false);
    }
  };

  const handleThemeToggle = () => setTheme(THEME_CYCLE[(THEME_CYCLE.indexOf(theme) + 1) % THEME_CYCLE.length]);
  const formattedTools = availableTools.map(t => ({
    name: t.name,
    providerId: t.providerId,
    promptEager: t.promptEager,
    schema: t.schema,
    description: t.description || '',
  }));
  if (typeof window !== 'undefined') (window as any).availableTools = availableTools;
  const themeIcon: 'sun' | 'moon' | 'laptop' = theme === 'light' ? 'sun' : theme === 'dark' ? 'moon' : 'laptop';
  const dotColor =
    serverStatus === 'connected'
      ? 'bg-emerald-500'
      : serverStatus === 'disconnected' || serverStatus === 'error'
        ? 'bg-rose-500'
        : 'bg-amber-500';

  return (
    <div
      ref={sidebarRef}
      className={cn(
        'fixed top-0 right-0 h-screen bg-background text-foreground shadow-lg z-50 flex flex-col border-l border-border sidebar',
        isPushMode && 'push-mode',
        isResizingRef.current && 'resizing',
        isMinimized && 'collapsed',
        isTransitioning && 'sidebar-transitioning',
      )}
      style={{ width: `${isMinimized ? SIDEBAR_MINIMIZED_WIDTH : sidebarWidth}px` }}>
      {!isMinimized && (
        <ResizeHandle onResize={handleResize} minWidth={SIDEBAR_DEFAULT_WIDTH} maxWidth={500} className="z-[60]" />
      )}

      <div className="bg-card border-b border-border flex items-center justify-between flex-shrink-0 sidebar-header">
        {!isMinimized ? (
          <>
            <a
              href="https://github.com/dzungphieuluuky/dreamwalk-mcp"
              target="_blank"
              rel="noopener noreferrer"
              aria-label="Visit Dreamwalk MCP on GitHub"
              className="flex items-center gap-2 no-underline">
              <img src={chrome.runtime.getURL('icon-34.png')} alt="MCP Logo" className="w-5 h-5 rounded" />
              <span className="text-sm font-semibold tracking-tight text-foreground">Dreamwalk MCP</span>
            </a>
            <div className="flex items-center gap-1">
              <Button
                variant="ghost"
                size="icon"
                onClick={handleThemeToggle}
                aria-label={`Toggle theme (current: ${THEME_LABELS[theme] ?? theme})`}
                title={`Theme: ${THEME_LABELS[theme] ?? theme}`}
                className={HEADER_BTN}>
                <Icon name={themeIcon} size="sm" />
                <span className="sr-only">Toggle theme</span>
              </Button>
              <Button
                variant="ghost"
                size="icon"
                onClick={handleToggleMinimize}
                aria-label="Minimize sidebar"
                title="Minimize sidebar"
                className={HEADER_BTN}>
                <Icon name="chevron-right" className="h-4 w-4" />
              </Button>
            </div>
          </>
        ) : (
          <div className="flex flex-col items-center gap-2 w-full">
            <Button
              variant="ghost"
              size="icon"
              onClick={handleToggleMinimize}
              aria-label={`Expand sidebar — server ${serverStatus}`}
              title="Expand sidebar"
              className={HEADER_BTN}>
              <Icon name="chevron-left" className="h-4 w-4" />
            </Button>
            <img src={chrome.runtime.getURL('icon-34.png')} alt="MCP Logo" className="w-5 h-5 rounded" />
            <span aria-hidden="true" className={cn('w-2 h-2 rounded-full', dotColor)} />
          </div>
        )}
      </div>

      <div className="sidebar-inner-content flex-1 relative overflow-hidden bg-background">
        <div
          inert={isMinimized}
          className={cn(
            'absolute top-0 bottom-0 right-0 transition-transform duration-200 ease-in-out',
            isMinimized ? 'translate-x-full' : 'translate-x-0',
            isTransitioning && 'will-change-transform',
          )}
          style={{ width: `${sidebarWidth}px` }}>
          <div className="flex flex-col h-full">
            {initializationError && (
              <div className="bg-red-50 dark:bg-red-900/20 border-b border-red-200 dark:border-red-800 p-3 flex-shrink-0 flex items-center justify-between">
                <div className="flex items-start space-x-2">
                  <Icon name="alert-triangle" size="sm" className="text-red-600 dark:text-red-400 mt-0.5" />
                  <div className="flex-1">
                    <Typography variant="subtitle" className="text-red-800 dark:text-red-200 font-medium">
                      {extensionContextInvalid ? 'Extension Reloaded' : 'Warning'}
                    </Typography>
                    <Typography variant="caption" className="text-red-700 dark:text-red-300">
                      {extensionContextInvalid
                        ? 'The extension was reloaded. Please refresh this page to restore full functionality.'
                        : `Some features may be limited: ${initializationError}`}
                    </Typography>
                    {extensionContextInvalid && (
                      <div className="mt-2">
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => window.location.reload()}
                          className="border-red-300 dark:border-red-600 text-red-700 dark:text-red-300 hover:bg-red-100 dark:hover:bg-red-800 mr-2">
                          Refresh Page
                        </Button>
                      </div>
                    )}
                  </div>
                </div>
                {!extensionContextInvalid && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => setInitializationError(null)}
                    className="border-red-300 dark:border-red-600 text-red-700 dark:text-red-300 hover:bg-red-100 dark:hover:bg-red-800">
                    Dismiss
                  </Button>
                )}
              </div>
            )}

            <div className="py-3 px-3 space-y-3 overflow-y-auto flex-shrink-0">
              <ServerStatus status={serverStatus} />
              <ConsentBanner />
              <div className="mb-2 py-0.5 overflow-visible">
                <GlassTabs
                  aria-label="Sidebar sections"
                  surface="liquid"
                  size="sm"
                  className="w-full bg-neutral-200/80 dark:bg-neutral-800"
                  highlightClassName="bg-white shadow-sm dark:bg-neutral-600"
                  value={activeTab}
                  onValueChange={v => setActiveTab(v as 'availableTools' | 'instructions' | 'settings')}
                  options={[
                    {
                      value: 'availableTools',
                      label: totalToolsCount > 0 ? `Tools (${enabledToolsCount}/${totalToolsCount})` : 'Tools',
                    },
                    { value: 'instructions', label: 'Instructions' },
                    { value: 'settings', label: 'Settings' },
                  ]}
                />
              </div>
            </div>

            <div className="flex-1 min-h-0 px-3 pb-3 overflow-hidden">
              <div
                id="sidebar-panel-availableTools"
                role="tabpanel"
                aria-label="Tools"
                className={cn(PANEL_CLS, activeTab !== 'availableTools' && 'hidden')}>
                <AvailableTools
                  tools={availableTools as any}
                  onExecute={sendMessage}
                  onRefresh={handleRefreshTools}
                  isRefreshing={isRefreshing}
                />
              </div>
              <div
                id="sidebar-panel-instructions"
                role="tabpanel"
                aria-label="Instructions"
                className={cn(PANEL_CLS, activeTab !== 'instructions' && 'hidden')}>
                <InstructionManager adapter={adapter} tools={formattedTools} />
              </div>
              <div
                id="sidebar-panel-settings"
                role="tabpanel"
                aria-label="Settings"
                className={cn(PANEL_CLS, activeTab !== 'settings' && 'hidden')}>
                <Settings />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default Sidebar;
