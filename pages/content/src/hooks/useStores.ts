import { useShallow } from 'zustand/shallow';
import { useAppStore } from '../stores/app.store';
import type { AppState } from '../stores/app.store';
import { useConnectionStore } from '../stores/connection.store';
import { useToolStore } from '../stores/tool.store';
import { useUIStore } from '../stores/ui.store';
import { useAdapterStore } from '../stores/adapter.store';

export const useStores = () => ({
  app: useAppStore(),
  connection: useConnectionStore(),
  tools: useToolStore(),
  ui: useUIStore(),
  adapters: useAdapterStore(),
});

export const useAppInitialization = () =>
  useAppStore(
    useShallow((s: AppState) => ({
      isInitialized: s.isInitialized,
      initialize: s.initialize,
      initializationError: s.initializationError,
    })),
  );
export const useGlobalSettings = () =>
  useAppStore(
    useShallow(s => ({
      settings: s.globalSettings,
      updateSettings: s.updateSettings,
    })),
  );
export const useCurrentSite = () =>
  useAppStore(
    useShallow(s => ({
      site: s.currentSite,
      host: s.currentHost,
      setSite: s.setCurrentSite,
    })),
  );
export const useAppError = () =>
  useAppStore(
    useShallow(s => ({
      error: s.initializationError,
      resetState: s.resetState,
    })),
  );

export const useConnectionStatus = () =>
  useConnectionStore(
    useShallow(s => ({
      status: s.status,
      isConnected: s.status === 'connected',
      isConnecting: s.status === 'connecting',
      isReconnecting: s.isReconnecting,
      error: s.error,
      revision: s.revision,
      serverInfo: s.serverInfo,
      discoveryStatus: s.discoveryStatus,
      serverConfig: s.serverConfig,
      lastConnectedAt: s.lastConnectedAt,
      connectionAttempts: s.connectionAttempts,
      maxRetryAttempts: s.serverConfig.retryAttempts,
    })),
  );
export const useServerConfig = () =>
  useConnectionStore(
    useShallow(s => ({
      config: s.serverConfig,
      setConfig: s.setServerConfig,
    })),
  );
export const useConnectionHealth = () => useConnectionStore(useShallow(s => ({ lastConnectedAt: s.lastConnectedAt })));

export const useAvailableTools = () =>
  useToolStore(
    useShallow(s => ({
      tools: s.availableTools,
      setAvailableTools: s.setAvailableTools,
    })),
  );
export const useDetectedTools = () =>
  useToolStore(
    useShallow(s => ({
      tools: s.detectedTools,
      addTool: s.addDetectedTool,
      clearTools: s.clearDetectedTools,
    })),
  );
export const useToolExecution = () =>
  useToolStore(
    useShallow(s => ({
      executions: s.toolExecutions,
      isExecuting: s.isExecuting,
      lastExecutionId: s.lastExecutionId,
      startExecution: s.startToolExecution,
      updateExecution: s.updateToolExecution,
      completeExecution: s.completeToolExecution,
      getExecution: s.getToolExecution,
    })),
  );
export const useToolEnablement = () =>
  useToolStore(
    useShallow(s => ({
      enabledTools: s.enabledTools,
      isLoadingEnablement: s.isLoadingEnablement,
      setToolsEnabled: s.setToolsEnabled,
      enablementError: s.enablementError,
      isToolEnabled: s.isToolEnabled,
      loadToolEnablementState: s.loadToolEnablementState,
    })),
  );
export const useToolActions = () => useToolStore(useShallow(s => ({ getExecution: s.getToolExecution })));

export const useSidebar = () =>
  useUIStore(
    useShallow(s => ({
      isVisible: s.sidebar.isVisible,
      width: s.sidebar.width,
      isMinimized: s.sidebar.isMinimized,
      position: s.sidebar.position,
      toggle: s.toggleSidebar,
      toggleMinimize: s.toggleMinimize,
      resize: s.resizeSidebar,
      setVisibility: s.setSidebarVisibility,
    })),
  );
export const useSidebarState = () =>
  useUIStore(
    useShallow(s => ({
      isVisible: s.sidebar.isVisible,
      isMinimized: s.sidebar.isMinimized,
      position: s.sidebar.position,
      width: s.sidebar.width,
      toggleSidebar: s.toggleSidebar,
      toggleMinimize: s.toggleMinimize,
      resizeSidebar: s.resizeSidebar,
      setSidebarVisibility: s.setSidebarVisibility,
    })),
  );
export const useTheme = () => useUIStore(useShallow(s => ({ theme: s.theme, setTheme: s.setTheme })));
export const useNotifications = () =>
  useUIStore(
    useShallow(s => ({
      notifications: s.notifications,
      addNotification: s.addNotification,
      removeNotification: s.removeNotification,
      clearNotifications: s.clearNotifications,
    })),
  );
export const usePreferences = () =>
  useUIStore(
    useShallow(s => ({
      preferences: s.preferences,
      updatePreferences: s.updatePreferences,
    })),
  );
export const useUserPreferences = usePreferences;
export const useUILoading = () =>
  useUIStore(useShallow(s => ({ isLoading: s.isLoading, setLoading: s.setGlobalLoading })));
export const useModal = () =>
  useUIStore(
    useShallow(s => ({
      activeModal: s.activeModal,
      openModal: s.openModal,
      closeModal: s.closeModal,
    })),
  );
export const useUIError = useModal;
export const useMCPState = () =>
  useUIStore(useShallow(s => ({ mcpEnabled: s.mcpEnabled, setMCPEnabled: s.setMCPEnabled })));

export const useAdapterStatus = () =>
  useAdapterStore(
    useShallow(s => ({
      activeAdapterName: s.activeAdapterName,
      currentCapabilities: s.currentCapabilities,
      lastError: s.lastAdapterError,
      getActiveAdapter: s.getActiveAdapter,
    })),
  );
export const useActiveAdapter = () =>
  useAdapterStore(
    useShallow(s => {
      const reg = s.getActiveAdapter();
      return {
        activeAdapterName: s.activeAdapterName,
        activeAdapterRegistration: reg,
        plugin: reg?.plugin,
        status: reg?.status,
        currentCapabilities: s.currentCapabilities,
        error: s.lastAdapterError,
      };
    }),
  );
export const useRegisteredAdapters = () =>
  useAdapterStore(
    useShallow(s => ({
      registeredPlugins: s.registeredPlugins,
      adapters: Object.values(s.registeredPlugins).map(r => ({
        name: r.plugin.name,
        plugin: r.plugin,
        config: r.config,
        status: r.status,
        error: r.error,
        registeredAt: r.registeredAt,
        lastUsedAt: r.lastUsedAt,
      })),
      registerPlugin: s.registerPlugin,
      unregisterPlugin: s.unregisterPlugin,
    })),
  );

export const useAllStoreStates = () => ({
  app: useAppStore.getState(),
  connection: useConnectionStore.getState(),
  tools: useToolStore.getState(),
  ui: useUIStore.getState(),
  adapters: useAdapterStore.getState(),
});
