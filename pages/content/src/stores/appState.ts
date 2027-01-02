import { create } from 'zustand';
import { createJSONStorage, persist, subscribeWithSelector, type StateStorage } from 'zustand/middleware';
import { useShallow } from 'zustand/shallow';
import { chromeStateStorage, subscribeChromeStorageKey } from './chromeStateStorage';
import { withDevtools } from './withDevtools';
import { toolDefinitionHash } from '../../../../packages/core-protocol/src/schema-sanitizer';
import {
  probeAdapterHealth as probeHealthEngine,
  type AdapterHealthReport,
} from '../../../../packages/host-adapters/src/health';
import type {
  ConnectionStatus,
  DetectedTool,
  GlobalSettings,
  Notification,
  ServerConfig,
  SidebarState,
  Tool,
  ToolExecution,
  UserPreferences,
} from '../types/stores';
import type { AdapterCapability, AdapterPlugin, PluginRegistration } from '../types/plugins';
import { createLogger } from '@extension/shared/lib/logger';
import { telemetry } from '../utils/telemetry';

const logger = createLogger('AppState');

export interface ConnectionServerInfo {
  name?: string;
  version?: string;
  hostOs?: 'unix' | 'windows';
  rtkAvailable?: boolean;
  metricsSupported?: boolean;
}

export interface ConnectionDiscoveryStatus {
  tools: 'ok' | 'unsupported' | 'failed';
  resources: 'ok' | 'unsupported' | 'failed';
  prompts: 'ok' | 'unsupported' | 'failed';
  warnings?: string[];
}

export interface ConnectionSnapshot {
  status: ConnectionStatus;
  isConnected: boolean;
  revision?: number;
  uri?: string;
  transport?: string;
  error?: string;
  serverInfo?: ConnectionServerInfo | null;
  discoveryStatus?: ConnectionDiscoveryStatus | null;
  timestamp: number;
}

export interface ConnectionSlice {
  status: ConnectionStatus;
  serverConfig: ServerConfig;
  lastConnectedAt: number | null;
  connectionAttempts: number;
  error: string | null;
  isReconnecting: boolean;
  revision: number;
  serverInfo: ConnectionServerInfo | null;
  discoveryStatus: ConnectionDiscoveryStatus | null;
  lastHeartbeatAt: number | null;
  bridgeValid: boolean;
  bridgeError: string | null;
}

export interface ToolSlice {
  availableTools: Tool[];
  detectedTools: DetectedTool[];
  toolExecutions: Record<string, ToolExecution>;
  isExecuting: boolean;
  lastExecutionId: string | null;
  lastCompletedExecution: ToolExecution | null;
  lastFailedExecution: { toolName: string; error: string; callId: string; timestamp: number } | null;
  enabledTools: Set<string>;
  enablementError: string | null;
  isLoadingEnablement: boolean;
}

export interface UiSlice {
  sidebar: SidebarState;
  preferences: UserPreferences;
  notifications: Notification[];
  activeModal: string | null;
  isLoading: boolean;
  theme: GlobalSettings['theme'];
  mcpEnabled: boolean;
}

export interface AdapterSlice {
  registeredPlugins: Record<string, PluginRegistration>;
  activeAdapterName: string | null;
  currentCapabilities: AdapterCapability[];
  lastAdapterError: { name: string; error: string | Error } | null;
  adapterHealth: AdapterHealthReport | null;
}

export interface ContentState {
  connection: ConnectionSlice;
  tools: ToolSlice;
  ui: UiSlice;
  adapter: AdapterSlice;
}

export interface AppState extends ConnectionSlice, ToolSlice, UiSlice, AdapterSlice {
  setStatus: (status: ConnectionStatus) => void;
  setServerConfig: (config: Partial<ServerConfig>) => void;
  setLastError: (error: string | null) => void;
  incrementAttempts: () => void;
  resetAttempts: () => void;
  setConnected: (timestamp: number) => void;
  setDisconnected: (error?: string) => void;
  startReconnecting: () => void;
  stopReconnecting: () => void;
  applyConnectionSnapshot: (snapshot: ConnectionSnapshot) => boolean;
  setHeartbeat: (timestamp: number) => void;
  setBridgeValid: (valid: boolean, error?: string | null) => void;
  setAvailableTools: (tools: Tool[]) => void;
  addDetectedTool: (tool: DetectedTool) => void;
  clearDetectedTools: () => void;
  startToolExecution: (toolName: string, parameters: Record<string, any>) => string;
  updateToolExecution: (execution: Partial<ToolExecution> & { id: string }) => void;
  completeToolExecution: (id: string, result: any, status: 'success' | 'error', error?: string) => void;
  getToolExecution: (id: string) => ToolExecution | undefined;
  recordExecutionCompleted: (execution: ToolExecution) => void;
  recordExecutionFailed: (toolName: string, error: string, callId?: string) => void;
  setToolsEnabled: (names: string[], enabled: boolean) => Promise<void>;
  isToolEnabled: (toolName: string) => boolean;
  loadToolEnablementState: () => Promise<void>;
  toggleSidebar: (reason?: string) => void;
  toggleMinimize: (reason?: string) => void;
  resizeSidebar: (width: number) => void;
  setSidebarVisibility: (visible: boolean, reason?: string) => void;
  updatePreferences: (prefs: Partial<UserPreferences>) => void;
  addNotification: (notification: Omit<Notification, 'id' | 'timestamp'>) => string;
  removeNotification: (id: string) => void;
  dismissNotification: (id: string, reason?: string) => void;
  clearNotifications: () => void;
  openModal: (modalName: string) => void;
  closeModal: () => void;
  setGlobalLoading: (loading: boolean) => void;
  setTheme: (theme: GlobalSettings['theme']) => void;
  setMCPEnabled: (enabled: boolean, reason?: string) => void;
  registerPlugin: (plugin: AdapterPlugin, config: PluginRegistration['config']) => Promise<boolean>;
  unregisterPlugin: (name: string) => Promise<void>;
  activateAdapter: (name: string) => Promise<boolean>;
  deactivateAdapter: (name: string, reason?: string) => Promise<void>;
  getPlugin: (name: string) => PluginRegistration | undefined;
  getActiveAdapter: () => PluginRegistration | undefined;
  updatePluginConfig: (name: string, config: Partial<PluginRegistration['config']>) => void;
  setPluginError: (name: string, error: string | Error) => void;
  setAdapterHealth: (report: AdapterHealthReport | null) => void;
  recheckAdapterHealth: () => AdapterHealthReport | null;
}

const DEFAULT_SERVER_CONFIG: ServerConfig = {
  uri: ['http:', '', 'localhost:3006', 'mcp'].join('/'),
  connectionType: 'streamable-http',
  timeout: 5000,
  retryAttempts: 3,
  retryDelay: 2000,
};

export const initialUserPreferences: UserPreferences = {
  studioLimits: { trigger: 0, target: 0, recent: 5 },
  autoSubmit: false,
  autoInsert: false,
  resultDelivery: 'adaptive',
  autoExecute: false,
  notifications: true,
  theme: 'host',
  language: typeof navigator !== 'undefined' ? navigator.language || 'en-US' : 'en-US',
  isPushMode: false,
  sidebarWidth: 320,
  isMinimized: false,
  customInstructions: '',
  customInstructionsEnabled: false,
  disabledPromptPlugins: [],
  promptMode: 'compact',
  autoDiscovery: false,
  autoInsertDelay: 2,
  autoExecuteDelay: 2,
  autoSubmitDelay: 2,
};

const initialSidebarState: SidebarState = { isVisible: false, isMinimized: false, position: 'left', width: 320 };

function serializeUiSlice(s: Pick<AppState, 'sidebar' | 'preferences' | 'theme' | 'mcpEnabled'>): string {
  return JSON.stringify({
    state: {
      sidebar: {
        width: s.sidebar.width,
        position: s.sidebar.position,
        isVisible: s.sidebar.isVisible,
        isMinimized: s.sidebar.isMinimized,
      },
      preferences: s.preferences,
      theme: s.theme,
      mcpEnabled: s.mcpEnabled,
    },
    version: 0,
  });
}

let lastPersistedUiJson: string | null = serializeUiSlice({
  sidebar: initialSidebarState,
  preferences: initialUserPreferences,
  theme: initialUserPreferences.theme,
  mcpEnabled: true,
});

const guardedUiStorage: StateStorage = {
  getItem: async name => chromeStateStorage.getItem(name),
  setItem: async (name, value) => {
    if (value === lastPersistedUiJson) return;
    lastPersistedUiJson = value;
    await chromeStateStorage.setItem(name, value);
  },
  removeItem: async name => {
    lastPersistedUiJson = null;
    await chromeStateStorage.removeItem(name);
  },
};

function publishAdapterHealth(report: AdapterHealthReport | null): void {
  if (typeof window !== 'undefined')
    (window as { __mcpAdapterHealth?: AdapterHealthReport | null }).__mcpAdapterHealth = report;
}

let enablementRevision = 0;
let enablementLoadSeq = 0;

async function saveEnablement(change: { names: string[]; enabled: boolean } | { hashes: Record<string, string> }) {
  const before = enablementRevision;
  const reply = await chrome.runtime.sendMessage({ type: 'mcp:tool-enablement', change });
  if (!Array.isArray(reply?.enabled)) throw new Error(reply?.error || 'Missing tool preferences');
  if (before === enablementRevision) useAppState.setState({ enabledTools: new Set<string>(reply.enabled) });
}

export const useAppState = create<AppState>()(
  withDevtools(
    subscribeWithSelector(
      persist(
        (set, get) => ({
          status: 'disconnected',
          serverConfig: DEFAULT_SERVER_CONFIG,
          lastConnectedAt: null,
          connectionAttempts: 0,
          error: null,
          isReconnecting: false,
          revision: 0,
          serverInfo: null,
          discoveryStatus: null,
          lastHeartbeatAt: null,
          bridgeValid: true,
          bridgeError: null,
          availableTools: [],
          detectedTools: [],
          toolExecutions: {},
          isExecuting: false,
          lastExecutionId: null,
          lastCompletedExecution: null,
          lastFailedExecution: null,
          enabledTools: new Set<string>(),
          enablementError: null,
          isLoadingEnablement: false,
          sidebar: initialSidebarState,
          preferences: initialUserPreferences,
          notifications: [],
          activeModal: null,
          isLoading: false,
          theme: initialUserPreferences.theme,
          mcpEnabled: true,
          registeredPlugins: {},
          activeAdapterName: null,
          currentCapabilities: [],
          lastAdapterError: null,
          adapterHealth: null,

          setStatus: status => set({ status }),
          setServerConfig: config =>
            set(s => {
              const nextUri = config.uri
                ? config.uri.replace(/^(https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d+)\/sse\/?$/i, '$1/mcp')
                : s.serverConfig.uri;
              return {
                serverConfig: {
                  ...s.serverConfig,
                  ...config,
                  uri: nextUri,
                  connectionType: 'streamable-http',
                },
              };
            }),
          setLastError: error => set({ error }),
          incrementAttempts: () => set(s => ({ connectionAttempts: s.connectionAttempts + 1 })),
          resetAttempts: () => set({ connectionAttempts: 0 }),
          setConnected: timestamp =>
            set({
              status: 'connected',
              lastConnectedAt: timestamp,
              connectionAttempts: 0,
              error: null,
              isReconnecting: false,
            }),
          setDisconnected: error =>
            set(s => ({ status: error ? 'error' : 'disconnected', error: error || s.error, isReconnecting: false })),
          startReconnecting: () => {
            if (get().status !== 'connected') set({ isReconnecting: true, status: 'reconnecting' });
          },
          stopReconnecting: () => {
            if (get().isReconnecting) set(s => ({ isReconnecting: false, status: s.error ? 'error' : 'disconnected' }));
          },
          applyConnectionSnapshot: snapshot => {
            const cur = get();
            if (typeof snapshot.revision === 'number' && snapshot.revision < cur.revision) return false;
            set({
              status: snapshot.status,
              error: snapshot.error ?? null,
              isReconnecting: snapshot.status === 'reconnecting',
              lastConnectedAt: snapshot.isConnected ? snapshot.timestamp : cur.lastConnectedAt,
              connectionAttempts: snapshot.isConnected ? 0 : cur.connectionAttempts,
              revision: typeof snapshot.revision === 'number' ? snapshot.revision : cur.revision,
              serverInfo:
                'serverInfo' in snapshot ? (snapshot.serverInfo ?? null) : snapshot.isConnected ? cur.serverInfo : null,
              discoveryStatus:
                'discoveryStatus' in snapshot
                  ? (snapshot.discoveryStatus ?? null)
                  : snapshot.isConnected
                    ? cur.discoveryStatus
                    : null,
            });
            return true;
          },
          setHeartbeat: timestamp => set({ lastHeartbeatAt: timestamp }),
          setBridgeValid: (valid, error = null) => set({ bridgeValid: valid, bridgeError: error }),

          setAvailableTools: tools => {
            set({ availableTools: tools });
            void get().loadToolEnablementState();
          },
          addDetectedTool: tool => set(s => ({ detectedTools: [...s.detectedTools, tool] })),
          clearDetectedTools: () => set({ detectedTools: [] }),
          startToolExecution: (toolName, parameters) => {
            const id = `exec_${toolName}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
            const entry: ToolExecution = {
              id,
              toolName,
              parameters,
              status: 'pending',
              timestamp: Date.now(),
              result: null,
            };
            set(s => ({
              toolExecutions: { ...s.toolExecutions, [id]: entry },
              isExecuting: true,
              lastExecutionId: id,
            }));
            return id;
          },
          updateToolExecution: ({ id, ...rest }) => {
            const existing = get().toolExecutions[id];
            if (!existing) return;
            const updated: ToolExecution = { ...existing, ...rest, timestamp: Date.now() };
            set(s => {
              const next = { ...s.toolExecutions, [id]: updated };
              return {
                toolExecutions: next,
                isExecuting: Object.values(next).some(ex => ex.status === 'pending'),
                ...(updated.status === 'success' || updated.status === 'error'
                  ? { lastCompletedExecution: updated }
                  : {}),
              };
            });
          },
          completeToolExecution: (id, result, status, error) => {
            const ex = get().toolExecutions[id];
            if (!ex) return;
            const completed: ToolExecution = { ...ex, result, status, error, timestamp: Date.now() };
            set(s => ({
              toolExecutions: { ...s.toolExecutions, [id]: completed },
              isExecuting: Object.values(s.toolExecutions).some(e => e.id !== id && e.status === 'pending'),
              lastCompletedExecution: completed,
              ...(status === 'error'
                ? {
                    lastFailedExecution: {
                      toolName: ex.toolName,
                      error: error || 'Unknown execution error',
                      callId: id,
                      timestamp: completed.timestamp,
                    },
                  }
                : {}),
            }));
          },
          getToolExecution: id => get().toolExecutions[id],
          recordExecutionCompleted: execution => set({ lastCompletedExecution: execution }),
          recordExecutionFailed: (toolName, error, callId) =>
            set({
              lastFailedExecution: {
                toolName,
                error,
                callId: callId ?? `err-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
                timestamp: Date.now(),
              },
            }),
          setToolsEnabled: async (names, enabled) => {
            try {
              await saveEnablement({ names, enabled });
              set({ enablementError: null });
            } catch (error) {
              logger.error('Failed to save tool preferences', error);
              set({ enablementError: 'Could not save tool settings. Check the selected tools and try again.' });
            }
          },
          isToolEnabled: name => get().enabledTools.has(name),
          loadToolEnablementState: async () => {
            const seq = ++enablementLoadSeq;
            set({ isLoadingEnablement: true });
            try {
              const hashes = Object.fromEntries(get().availableTools.map(t => [t.name, toolDefinitionHash(t)]));
              await saveEnablement({ hashes });
              if (seq === enablementLoadSeq) set({ enablementError: null });
            } catch (error) {
              if (seq === enablementLoadSeq)
                set({ enablementError: 'Could not load tool settings. Refresh the tool list to try again.' });
              logger.error('[AppState] Failed to load tool enablement state:', error);
            } finally {
              if (seq === enablementLoadSeq) set({ isLoadingEnablement: false });
            }
          },

          toggleSidebar: () => set(s => ({ sidebar: { ...s.sidebar, isVisible: !s.sidebar.isVisible } })),
          toggleMinimize: () =>
            set(s => {
              const next = !s.sidebar.isMinimized;
              return {
                sidebar: { ...s.sidebar, isMinimized: next },
                preferences: { ...s.preferences, isMinimized: next },
              };
            }),
          resizeSidebar: width => set(s => ({ sidebar: { ...s.sidebar, width } })),
          setSidebarVisibility: (visible, reason) => {
            set(s => ({ sidebar: { ...s.sidebar, isVisible: visible } }));
            if (visible && reason?.startsWith('mcp-popover-toggle')) telemetry('sidebar');
          },
          updatePreferences: prefs => {
            const old = get().preferences;
            set({ preferences: { ...old, ...prefs } });
            if (prefs.theme && prefs.theme !== old.theme) get().setTheme(prefs.theme);
          },
          addNotification: data => {
            const n: Notification = {
              ...data,
              id: `notif_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
              timestamp: Date.now(),
            };
            set(s => ({ notifications: [...s.notifications, n] }));
            return n.id;
          },
          removeNotification: id => set(s => ({ notifications: s.notifications.filter(n => n.id !== id) })),
          dismissNotification: id => get().removeNotification(id),
          clearNotifications: () => set({ notifications: [] }),
          openModal: activeModal => set({ activeModal }),
          closeModal: () => set({ activeModal: null }),
          setGlobalLoading: isLoading => set({ isLoading }),
          setTheme: theme =>
            set(s => ({
              theme,
              preferences: s.preferences.theme !== theme ? { ...s.preferences, theme } : s.preferences,
            })),
          setMCPEnabled: (enabled, reason) => {
            const prev = get().mcpEnabled;
            set({ mcpEnabled: enabled });
            if (enabled !== prev && !enabled) get().setSidebarVisibility(false, reason || 'mcp-toggle');
          },

          registerPlugin: async (plugin, config) => {
            if (get().registeredPlugins[plugin.name]) return false;
            set(s => ({
              registeredPlugins: {
                ...s.registeredPlugins,
                [plugin.name]: { plugin, config, registeredAt: Date.now(), status: 'registered' },
              },
            }));
            return true;
          },
          unregisterPlugin: async name => {
            const reg = get().registeredPlugins[name];
            if (!reg) return;
            if (get().activeAdapterName === name && reg.instance) {
              try {
                await reg.instance.deactivate();
                await reg.instance.cleanup();
              } catch (e) {
                logger.error(`Error cleaning up "${name}":`, e);
              }
            }
            const { [name]: _, ...rest } = get().registeredPlugins;
            const wasActive = get().activeAdapterName === name;
            set({
              registeredPlugins: rest,
              activeAdapterName: wasActive ? null : get().activeAdapterName,
              currentCapabilities: wasActive ? [] : get().currentCapabilities,
              adapterHealth: wasActive ? null : get().adapterHealth,
            });
            if (wasActive) publishAdapterHealth(null);
          },
          activateAdapter: async name => {
            const reg = get().registeredPlugins[name];
            if (!reg) {
              get().setPluginError(name, `Plugin "${name}" not registered.`);
              return false;
            }
            if (!reg.config.enabled) {
              get().setPluginError(name, `Plugin "${name}" is disabled.`);
              return false;
            }
            const cur = get().getActiveAdapter();
            if (cur && cur.plugin.name !== name) {
              try {
                await cur.instance?.deactivate();
              } catch (e) {
                logger.error(`Error deactivating "${cur.plugin.name}":`, e);
              }
            }
            try {
              let nextReg = reg;
              if (!nextReg.instance) {
                await nextReg.plugin.initialize({
                  stores: { connection: get, tool: get, ui: get, adapter: get },
                  chrome: typeof chrome !== 'undefined' ? chrome : undefined,
                  logger,
                } as any);
                nextReg = { ...nextReg, instance: nextReg.plugin, status: 'initialized' };
              }
              await nextReg.instance!.activate();
              const activeReg = { ...nextReg, status: 'active' as const, lastUsedAt: Date.now() };
              set({
                activeAdapterName: name,
                currentCapabilities: activeReg.plugin.capabilities,
                lastAdapterError: null,
                registeredPlugins: { ...get().registeredPlugins, [name]: activeReg },
              });
              get().recheckAdapterHealth();
              return true;
            } catch (error: any) {
              const failedReg = { ...reg, status: 'error' as const, error };
              set({
                lastAdapterError: { name, error },
                registeredPlugins: { ...get().registeredPlugins, [name]: failedReg },
              });
              return false;
            }
          },
          deactivateAdapter: async name => {
            const reg = get().registeredPlugins[name];
            if (!reg || get().activeAdapterName !== name) return;
            try {
              await reg.instance?.deactivate();
              const inactiveReg = { ...reg, status: 'inactive' as const };
              set({
                activeAdapterName: null,
                currentCapabilities: [],
                adapterHealth: null,
                registeredPlugins: { ...get().registeredPlugins, [name]: inactiveReg },
              });
              publishAdapterHealth(null);
            } catch (error: any) {
              const failedReg = { ...reg, status: 'error' as const, error };
              set({
                lastAdapterError: { name, error },
                registeredPlugins: { ...get().registeredPlugins, [name]: failedReg },
              });
            }
          },
          getPlugin: name => get().registeredPlugins[name],
          getActiveAdapter: () => {
            const n = get().activeAdapterName;
            return n ? get().registeredPlugins[n] : undefined;
          },
          updatePluginConfig: (name, cfg) => {
            const reg = get().registeredPlugins[name];
            if (!reg) return;
            reg.config = { ...reg.config, ...cfg };
            set(s => ({ registeredPlugins: { ...s.registeredPlugins, [name]: reg } }));
            if (name === get().activeAdapterName && reg.config.enabled === false)
              void get().deactivateAdapter(name, 'disabled by config update');
          },
          setPluginError: (name, error) => {
            const reg = get().registeredPlugins[name];
            if (reg) {
              reg.status = 'error';
              reg.error = error;
              set(s => ({
                registeredPlugins: { ...s.registeredPlugins, [name]: reg },
                lastAdapterError: { name, error },
              }));
            } else {
              set({ lastAdapterError: { name, error } });
            }
          },
          setAdapterHealth: report => {
            set({ adapterHealth: report });
            publishAdapterHealth(report);
          },
          recheckAdapterHealth: () => {
            const active = get().getActiveAdapter();
            const plugin = active?.instance ?? active?.plugin;
            if (!plugin || (typeof plugin.probeHealth !== 'function' && typeof plugin.getHealthSpec !== 'function')) {
              get().setAdapterHealth(null);
              return null;
            }
            try {
              const report =
                typeof plugin.probeHealth === 'function'
                  ? plugin.probeHealth()
                  : probeHealthEngine(plugin.getHealthSpec!());
              get().setAdapterHealth(report);
              return report;
            } catch (error) {
              logger.error('Failed to probe adapter health:', error);
              get().setAdapterHealth(null);
              return null;
            }
          },
        }),
        {
          name: 'dreamwalk-ui-store',
          storage: createJSONStorage(() => guardedUiStorage),
          partialize: s => ({
            sidebar: {
              width: s.sidebar.width,
              position: s.sidebar.position,
              isVisible: s.sidebar.isVisible,
              isMinimized: s.sidebar.isMinimized,
            },
            preferences: s.preferences,
            theme: s.theme,
            mcpEnabled: s.mcpEnabled,
          }),
          merge: (persisted, current) => {
            const p = (persisted ?? {}) as Partial<UiSlice>;
            const preferences = { ...current.preferences, ...p.preferences };
            if (!['adaptive', 'attachment', 'inline'].includes(preferences.resultDelivery)) {
              preferences.resultDelivery = initialUserPreferences.resultDelivery;
            }
            return { ...current, ...p, preferences };
          },
          onRehydrateStorage: () => state => {
            if (state) lastPersistedUiJson = serializeUiSlice(state);
          },
        },
      ),
    ),
    { name: 'AppState', store: 'app' },
  ),
);

subscribeChromeStorageKey('dreamwalk-ui-store', () => {
  void useAppState.persist.rehydrate();
});

if (typeof chrome !== 'undefined') {
  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area !== 'local' || !changes.mcp_tool_enablement) return;
    enablementRevision++;
    const names = changes.mcp_tool_enablement.newValue;
    useAppState.setState({ enabledTools: new Set<string>(Array.isArray(names) ? names : []) });
  });
}

export const useConnectionStatus = () =>
  useAppState(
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
  useAppState(useShallow(s => ({ config: s.serverConfig, setConfig: s.setServerConfig })));
export const useAvailableTools = () =>
  useAppState(useShallow(s => ({ tools: s.availableTools, setAvailableTools: s.setAvailableTools })));
export const useToolExecution = () =>
  useAppState(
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
  useAppState(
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
  useAppState(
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
export const useTheme = () => useAppState(useShallow(s => ({ theme: s.theme, setTheme: s.setTheme })));
export const useUserPreferences = () =>
  useAppState(useShallow(s => ({ preferences: s.preferences, updatePreferences: s.updatePreferences })));
export const useMCPState = () =>
  useAppState(useShallow(s => ({ mcpEnabled: s.mcpEnabled, setMCPEnabled: s.setMCPEnabled })));
export const useCurrentAdapter = () => {
  const slice = useAppState(
    useShallow(s => {
      const reg = s.activeAdapterName ? s.registeredPlugins[s.activeAdapterName] : undefined;
      return {
        activeAdapterName: s.activeAdapterName,
        plugin: reg?.plugin,
        status: reg?.status ?? 'inactive',
        isReady: Boolean(reg?.plugin && reg?.status === 'active'),
        capabilities: s.currentCapabilities,
        error: s.lastAdapterError,
        health: s.adapterHealth,
        recheckHealth: s.recheckAdapterHealth,
      };
    }),
  );
  return {
    ...slice,
    hasCapability: (cap: AdapterCapability) => slice.capabilities.includes(cap),
    insertText: async (
      text: string,
      options?: {
        targetElement?: HTMLElement;
        source?: 'unknown' | 'capture' | 'instructions' | 'tool-result' | 'tab-content';
      },
    ) => (slice.plugin?.insertText ? slice.plugin.insertText(text, options) : false),
    attachFile: async (file: File, options?: { inputElement?: HTMLInputElement; [key: string]: unknown }) =>
      slice.plugin?.attachFile ? slice.plugin.attachFile(file, options) : false,
    submitForm: async (options?: { formElement?: HTMLFormElement; [key: string]: unknown }) =>
      slice.plugin?.submitForm ? slice.plugin.submitForm(options) : false,
  };
};

export async function initializeAllStores(): Promise<void> {
  useAppState.getState();
  const persistApi = useAppState.persist;
  if (!persistApi?.hasHydrated || persistApi.hasHydrated() || !persistApi.onFinishHydration) {
    return;
  }

  await new Promise<void>(resolve => {
    let settled = false;
    let unsubscribe: (() => void) | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe?.();
      unsubscribe = undefined;
      resolve();
    };

    const timer = setTimeout(finish, 1500);
    unsubscribe = persistApi.onFinishHydration(finish);
    if (settled) {
      unsubscribe?.();
      unsubscribe = undefined;
    } else if (persistApi.hasHydrated()) {
      finish();
    }
  });
}
