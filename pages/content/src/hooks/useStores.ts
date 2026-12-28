import { useShallow } from 'zustand/shallow';
import { useConnectionStore } from '../stores/connection.store';
import { useToolStore } from '../stores/tool.store';
import { useUIStore } from '../stores/ui.store';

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

export const useAvailableTools = () =>
  useToolStore(
    useShallow(s => ({
      tools: s.availableTools,
      setAvailableTools: s.setAvailableTools,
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

export const useUserPreferences = () =>
  useUIStore(
    useShallow(s => ({
      preferences: s.preferences,
      updatePreferences: s.updatePreferences,
    })),
  );

export const useMCPState = () =>
  useUIStore(useShallow(s => ({ mcpEnabled: s.mcpEnabled, setMCPEnabled: s.setMCPEnabled })));
