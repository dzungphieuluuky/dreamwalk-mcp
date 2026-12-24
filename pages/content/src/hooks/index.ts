// hooks/index.ts

// Store hooks
export {
  useStores,
  useAppInitialization,
  useGlobalSettings,
  useCurrentSite,
  useConnectionStatus,
  useServerConfig,
  useAvailableTools,
  useDetectedTools,
  useToolExecution,
  useToolEnablement,
  useToolActions,
  useSidebar,
  useSidebarState,
  useUserPreferences,
  useMCPState,
  useTheme,
  useNotifications,
  usePreferences,
  useModal,
  useActiveAdapter,
  useRegisteredAdapters,
  useAdapterStatus,
  useConnectionHealth,
  useAppError,
  useUILoading,
  useUIError,
  useAllStoreStates,
} from './useStores';

// Event hooks
export {
  useEventListener,
  useEventEmitter,
  useEventOnce,
  useEventSync,
  useConditionalEventListener,
  useMultipleEventListeners,
} from './useEventBus';

// Adapter hooks
export {
  useCurrentAdapter,
  useAdapterManagement,
  useAdapterCapabilities,
  useAdapterStatus as useAdapterStatusMonitoring,
  useAutoAdapterSwitching,
} from './useAdapter';
