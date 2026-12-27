import { assertTransportUrl } from '../../../packages/core-protocol/src/streamable-http';
import { McpCallError, getCallErrorCode } from '../../../packages/core-protocol/src/call-error';
import { ProtocolError } from '../../../packages/core-protocol/src/client';
import { isLocalBrowserTool, needsCommandGuard } from '../../../packages/core-protocol/src/tool-identity';
import { diagnostic, validate, type Reason } from '../../../packages/core-automation/src/diagnostics';
import { installTraceInspector, traces } from '../../../apps/extension/src/background/trace-store';
import { bridgeRequest } from '../../../apps/extension/src/background/protocol-service';
import { exampleThemeStorage } from '@extension/storage';
import {
  isMcpServerConnected,
  forceReconnectToMcpServer,
  checkMcpServerConnection,
  onMcpConnectionStatusChange,
  getMcpDiagnostics,
  getActiveServerInfo,
  getLastDiscoveryStatus,
  callToolWithBackwardsCompatibility,
  getPrimitivesWithBackwardsCompatibility,
  resetMcpConnectionState,
  resetMcpConnectionStateForRecovery,
  normalizeToolsFromPrimitives as normalizeTools,
  createMcpClient,
  type TransportType,
  type ConnectionRequest,
} from '../mcpclient/index';
import { telemetry, TELEMETRY_ALARM, HEARTBEAT_EVERY_MINUTES } from '../../utils/telemetry';
import { failReason, msBucket, proxyVersion, serverCount } from '../../utils/telemetry-core';
import type { DropCause } from '../../utils/telemetry-core';
import { telemetryStorage } from '@extension/storage';
import {
  getBrowserTools,
  getBrowserToolAnnotations,
  executeBrowserTool,
  listTabsRaw,
  readTabRaw,
} from './browser-tools';
import { browserBridgeStorage, platformForUrl } from '@extension/storage';
import { initCaptureFlow, handleContentReady } from './browser-tools/capture';

void chrome.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true })?.catch(() => {});
import { updateToolEnablement } from './tool-enablement';
import { evaluateCallGate } from './callGate';
import { callEffect, toolHints, type ToolHints } from './processCommand';
import {
  executionLedger,
  canonicalJson,
  checkExecutionDuplicate,
  computeExecutionKeys,
  normalizeExecutionScope,
  type ExecutionMode,
  type ExecutionStatusEntry,
  type UnknownReason,
} from './executionLedger';
import {
  ConnectionAttemptController,
  DEFAULT_CONNECTION_TYPE,
  DEFAULT_SSE_URL,
  defaultServerUrlFor,
  isAllowedSidebarHostUrl,
  resolveServerConfig,
  validateProxyTokenUpdate,
} from './connectionLifecycle';

// Import message types for type safety
import type {
  BaseMessage,
  RequestMessage,
  ResponseMessage,
  McpMessageType,
  CallToolRequest,
  GetConnectionStatusRequest,
  GetToolsRequest,
  ForceReconnectRequest,
  GetServerConfigRequest,
  UpdateServerConfigRequest,
  HeartbeatRequest,
  ConnectionStatusChangedBroadcast,
  ToolUpdateBroadcast,
  ServerConfigUpdatedBroadcast,
  HeartbeatResponseBroadcast,
} from '../../../pages/content/src/types/messages';
import { createLogger } from '@extension/shared/lib/logger';

// Default MCP server URLs

const logger = createLogger('BACKGROUND');

// Connection type management
type ConnectionType = TransportType;

// Background script state management with connection type support
let serverUrl: string = DEFAULT_SSE_URL;
let connectionType: ConnectionType = DEFAULT_CONNECTION_TYPE;
let isConnected: boolean = false;
let connectionCount: number = 0;
let configReadyPromise: Promise<void> | null = null;
let mcpToolCount = 0;
let connectionRevision = 0;
let statusRevision = 0;
const cachedToolAnnotations = new Map<string, ToolHints>();
const manualApprovalTokens = new Map<
  string,
  {
    tabId: number;
    toolName: string;
    args: string;
    mode: 'manual' | 'rerun';
    confirmUnknown: boolean;
    expiresAt: number;
  }
>();
const MANUAL_TOKEN_TTL_MS = 10_000;

function recordToolAnnotations(mcpTools: any[]): void {
  cachedToolAnnotations.clear();
  for (const t of mcpTools) {
    if (typeof t?.name === 'string') cachedToolAnnotations.set(t.name, toolHints(t));
  }
}

function invalidateToolContext() {
  connectionRevision++;
  cachedToolAnnotations.clear();
  manualApprovalTokens.clear();
}

function hintsFor(name: string): ToolHints {
  const hints = isLocalBrowserTool(name) ? getBrowserToolAnnotations(name) : cachedToolAnnotations.get(name);
  return hints ?? { readOnly: false, destructive: true, commandCompatible: false };
}

async function currentPrimitives(forceRefresh: boolean) {
  const revision = connectionRevision;
  const result = await getPrimitivesWithBackwardsCompatibility(getServerUrl(), forceRefresh, connectionType);
  if (revision !== connectionRevision) throw new Error('Connection changed during tool discovery');
  return result;
}

function consumeManualApprovalToken(
  token: unknown,
  tabId: number | undefined,
  toolName: string,
  args: unknown,
): { valid: boolean; mode: 'manual' | 'rerun'; confirmUnknown: boolean } {
  const invalid = { valid: false, mode: 'manual' as const, confirmUnknown: false };
  if (typeof token !== 'string' || !token || tabId == null) return invalid;
  const now = Date.now();
  for (const [k, v] of manualApprovalTokens) {
    if (v.expiresAt <= now) manualApprovalTokens.delete(k);
  }
  const entry = manualApprovalTokens.get(token);
  if (!entry) return invalid;
  manualApprovalTokens.delete(token); // Even a rejected attempt consumes the token.
  if (entry.tabId !== tabId || entry.toolName !== toolName || entry.args !== canonicalJson(args ?? {})) return invalid;
  return { valid: true, mode: entry.mode, confirmUnknown: entry.confirmUnknown };
}
let markConnectionChecked!: () => void;
const connectionChecked = new Promise<void>(resolve => (markConnectionChecked = resolve));

/**
 * Initialize server URL from Chrome storage
 * Replaces mcpInterface initialization functionality
 */
function initializeServerConfig(force = false): Promise<void> {
  if (!force && configReadyPromise) return configReadyPromise;
  configReadyPromise = (async () => {
    try {
      const result = await chrome.storage.local.get<{ mcpServerUrl?: string; mcpConnectionType?: ConnectionType }>([
        'mcpServerUrl',
        'mcpConnectionType',
      ]);
      const resolved = resolveServerConfig(result, DEFAULT_CONNECTION_TYPE);
      connectionType = resolved.connectionType;
      serverUrl = resolved.uri;

      logger.debug('[Background] Server config loaded from storage:', {
        url: serverUrl,
        type: connectionType,
      });
    } catch (error) {
      logger.warn('[Background] Failed to load server config from storage, using defaults:', error);
      connectionType = DEFAULT_CONNECTION_TYPE;
      serverUrl = defaultServerUrlFor(DEFAULT_CONNECTION_TYPE);
    }
  })();
  return configReadyPromise;
}

/**
 * Wait for saved server config to finish loading before handling messages or alarms.
 */
function waitForInitialization(): Promise<void> {
  return initializeServerConfig();
}

/**
 * Get the current server URL
 * Replaces mcpInterface.getServerUrl()
 */
function activeRemoteScopeKey(): string {
  return `${connectionType}:${normalizeExecutionScope(getServerUrl())}`;
}

function getServerUrl(): string {
  return serverUrl;
}

/**
 * Update the server configuration
 * Replaces mcpInterface.updateServerUrl()
 */
function updateServerConfig(url: string, type?: ConnectionType): void {
  invalidateToolContext();
  serverUrl = url;
  if (type) {
    connectionType = type;
  }
  logger.debug('[Background] Server config updated to:', { url, type: connectionType });
}

/**
 * Get connection status
 * Replaces mcpInterface.getConnectionStatus()
 */
function getConnectionStatus(): boolean {
  return isConnected;
}

/**
 * Update connection status
 * Replaces mcpInterface.updateConnectionStatus()
 */
// Connection-health telemetry (in memory; a restarted worker simply records a fresh connect).
let connectedAt = 0;
let pendingConnectReport = false; // sent with the tool list, once it is known
let nextDropCause: DropCause | undefined;
let lastProxyVersion = 'unknown';
// In-flight tool executions by idempotency key: a retry/duplicate dispatch
// of the same logical call awaits the same promise instead of re-executing.
const inFlightToolCalls = new Map<string, Promise<any>>();

function updateConnectionStatus(status: boolean): void {
  if (status && !isConnected) {
    void telemetry.connected(connectionType);
    connectedAt = Date.now();
    pendingConnectReport = true;
  }
  if (!status && isConnected) {
    invalidateToolContext();
    void telemetry.conn.dropped({
      transport: connectionType,
      proxyVersion: lastProxyVersion,
      cause: nextDropCause ?? 'other',
      connectedMs: Date.now() - connectedAt,
      inFlight: getMcpDiagnostics().inFlight,
    });
  }
  nextDropCause = undefined;
  isConnected = status;
  logger.debug('[Background] Connection status updated to:', status);
}

/**
 * Get connection count
 * Replaces mcpInterface.getConnectionCount()
 */
function getConnectionCount(): number {
  return connectionCount;
}

/**
 * Increment connection count
 */
function incrementConnectionCount(): void {
  connectionCount++;
}

/**
 * Decrement connection count
 */
function decrementConnectionCount(): void {
  connectionCount = Math.max(0, connectionCount - 1);
}

// Define server connection state
const connectionAttempts = new ConnectionAttemptController();
const MAX_CONNECTION_ATTEMPTS = 3;

/**
 * Enhanced error categorization for better tool vs connection error distinction
 *
 * This function analyzes error messages to determine whether an error indicates
 * a connection problem (server unavailable) or a tool-specific issue (tool not found, invalid args, etc.)
 * This helps prevent unnecessary disconnection states when only tool execution fails.
 *
 * @param error - The error to categorize
 * @returns Object containing categorization flags and category string
 */
function categorizeToolError(error: Error): { isConnectionError: boolean; isToolError: boolean; category: string } {
  const errorMessage = error.message.toLowerCase();

  // Tool-specific errors that definitely don't indicate connection issues
  const toolErrorPatterns = [
    /tool .* not found/i,
    /tool not found/i,
    /method not found/i,
    /invalid arguments/i,
    /invalid parameters/i,
    /mcp error -32602/i, // Invalid params
    /mcp error -32601/i, // Method not found
    /mcp error -32600/i, // Invalid request
    /tool '[^']+' is not available/i,
    /tool '[^']+' not found on server/i,
  ];

  // Connection-related errors that indicate server is unavailable
  const connectionErrorPatterns = [
    /connection refused/i,
    /econnrefused/i,
    /timeout/i,
    /etimedout/i,
    /enotfound/i,
    /network error/i,
    /server unavailable/i,
    /could not connect/i,
    /connection failed/i,
    /transport error/i,
    /fetch failed/i,
  ];

  // Check tool errors first (highest priority)
  if (toolErrorPatterns.some(pattern => pattern.test(errorMessage))) {
    return { isConnectionError: false, isToolError: true, category: 'tool_error' };
  }

  // Check connection errors
  if (connectionErrorPatterns.some(pattern => pattern.test(errorMessage))) {
    return { isConnectionError: true, isToolError: false, category: 'connection_error' };
  }

  // Default to tool error for ambiguous cases to prevent unnecessary disconnections
  return { isConnectionError: false, isToolError: true, category: 'unknown_tool_error' };
}

/**
 * Initialize the extension
 *
 * This function is called once when the extension starts and handles:
 * - Theme initialization
 * - Server URL loading from storage
 * - Initial connection status check and broadcast
 * - Asynchronous server connection attempt if needed
 * - Initial tools fetching and broadcast if connected
 *
 * The initialization is designed to be non-blocking and resilient to failures.
 */
async function initializeExtension() {
  logger.debug('Extension initializing...');

  // Initialize theme
  try {
    const theme = await exampleThemeStorage.get();
    logger.debug('Theme initialized:', theme);
  } catch (error) {
    logger.warn('Error initializing theme, continuing with defaults:', error);
  }

  // Initialize server configuration from storage
  await initializeServerConfig();

  // Wait for initialization to complete
  await waitForInitialization();

  // Get the loaded server URL
  const serverUrl = getServerUrl();
  logger.debug('Background script initialized with server URL:', serverUrl);

  // Set initial connection status
  updateConnectionStatus(false);

  logger.debug('Extension initialized successfully');

  // After initialization is complete, attempt connection and broadcast initial status immediately
  const checkInitialConnectionStatus = async () => {
    const serverUrl = getServerUrl();

    logger.debug(`Attempting initial connection to ${serverUrl} with transport: ${connectionType}`);

    // Try to connect to the server immediately
    let isConnected = false;
    try {
      await tryConnectToServer(serverUrl, connectionType);
      if (connectionAttempts.isConnecting) return;
      // After connection attempt, check if we're actually connected
      isConnected = await checkMcpServerConnection();
      logger.debug(`Initial connection attempt result: ${isConnected ? 'connected' : 'failed'}`);
    } catch (error) {
      logger.debug(`Initial connection attempt failed: ${error instanceof Error ? error.message : String(error)}`);
      isConnected = false;
    }

    // Update and broadcast the actual connection status
    updateConnectionStatus(isConnected);
    broadcastConnectionStatusToContentScripts(isConnected);

    logger.debug(`Initial connection status broadcast: ${isConnected ? 'connected' : 'disconnected'}`);

    // If connected, also broadcast tools
    if (isConnected) {
      try {
        logger.debug('[Background] Server connected, fetching and broadcasting initial tools...');
        const primitives = await currentPrimitives(false);
        logger.debug(`Retrieved ${primitives.length} primitives for initial broadcast`);

        const tools = normalizeTools(primitives);
        logger.debug(`Broadcasting ${tools.length} normalized initial tools`);

        broadcastToolsUpdateToContentScripts(tools);
      } catch (error) {
        logger.warn('[Background] Error broadcasting initial tools:', error);
      }
    }
  };

  // Run the initial connection attempt immediately; the telemetry heartbeat waits for it
  checkInitialConnectionStatus().finally(markConnectionChecked);
}

/**
 * Try to connect to the MCP server with retry logic
 *
 * This function is separated from extension initialization to prevent blocking
 * and includes comprehensive error handling and retry logic with exponential backoff.
 *
 * @param uri - The MCP server URI to connect to
 * @returns Promise that resolves when connection attempt is complete (success or failure)
 */
async function tryConnectToServer(
  uri: string,
  type: ConnectionType = connectionType,
  resetCounter = false,
): Promise<void> {
  const attemptId = connectionAttempts.beginAuto(resetCounter);
  if (attemptId === null) {
    logger.debug('Connection attempt already in progress, skipping');
    return;
  }

  logger.debug(
    `Attempting to connect to MCP server via ${type} (attempt ${connectionAttempts.attempts}/${MAX_CONNECTION_ATTEMPTS}): ${uri}`,
  );

  try {
    const primitives = await getPrimitivesWithBackwardsCompatibility(uri, false, type);
    if (!connectionAttempts.isCurrent(attemptId)) return;

    if (!isMcpServerConnected()) {
      logger.debug('MCP socket dropped before connection attempt finalized; scheduling backoff reconnect');
      updateConnectionStatus(false);
      broadcastConnectionStatusToContentScripts(false);
      connectionAttempts.finish(attemptId);
      scheduleReconnectAfterDisconnect(uri, type);
      return;
    }

    logger.debug('MCP client connected successfully');
    updateConnectionStatus(true);
    broadcastConnectionStatusToContentScripts(true);

    // Also broadcast available tools after successful connection
    try {
      const tools = normalizeTools(primitives);
      logger.debug(`Broadcasting ${tools.length} normalized tools after successful connection`);
      broadcastToolsUpdateToContentScripts(tools);
    } catch (toolsError) {
      logger.warn('[Background] Error broadcasting tools after connection:', toolsError);
    }

    connectionAttempts.markConnected(attemptId);
  } catch (error: any) {
    if (!connectionAttempts.isCurrent(attemptId)) return;
    const errorCategory = categorizeToolError(error instanceof Error ? error : new Error(String(error)));

    logger.warn(`MCP server connection failed (${errorCategory.category}): ${error.message || String(error)}`);
    void telemetry.conn.connectFailed({
      transport: type,
      message: error?.message,
      attempt: connectionAttempts.attempts,
    });
    logger.debug('Extension will continue to function with limited capabilities');

    // Only update connection status for actual connection errors
    if (errorCategory.isConnectionError) {
      // An unreachable server is "disconnected", not an error (WebSocket said "Error" while SSE said "Disconnected").
      updateConnectionStatus(false);
      broadcastConnectionStatusToContentScripts(false);
    } else {
      logger.debug('Error categorized as tool-related, not updating connection status');
    }

    // Schedule another attempt if we haven't reached the limit
    if (connectionAttempts.attempts < MAX_CONNECTION_ATTEMPTS) {
      const delayMs = Math.min(5000 * connectionAttempts.attempts, 15000); // Exponential backoff with cap
      logger.debug(`Scheduling next connection attempt in ${delayMs / 1000} seconds...`);

      connectionAttempts.scheduleRetry(attemptId, delayMs, () => {
        if (getConnectionStatus() || uri !== getServerUrl() || type !== connectionType) return;
        tryConnectToServer(uri, type).catch(() => {});
      });
    } else {
      logger.debug('Maximum connection attempts reached. Will try again during periodic check.');
      // ENHANCED: Don't give up permanently - periodic checks will retry with reset state
      connectionAttempts.finish(attemptId);
    }
  }
}

function scheduleReconnectAfterDisconnect(uri = getServerUrl(), type: ConnectionType = connectionType): void {
  const { wasStable, nextDelayMs } = connectionAttempts.recordDisconnect();
  if (connectionAttempts.isConnecting) return;
  if (wasStable || nextDelayMs <= 0) {
    tryConnectToServer(uri, type, true).catch(() => {});
  } else {
    connectionAttempts.scheduleDelayedReconnect(nextDelayMs, () => {
      if (getConnectionStatus() || uri !== getServerUrl() || type !== connectionType) return;
      tryConnectToServer(uri, type, false).catch(() => {});
    });
  }
}

/** Applies a health result: on a change, store it, tell the pages, and on a drop start reconnecting. */
function applyStatus(ok: boolean, cause?: DropCause): void {
  if (ok === getConnectionStatus()) return;
  if (!ok) nextDropCause = cause;
  logger.debug(`Connection status changed: ${!ok} -> ${ok}`);
  updateConnectionStatus(ok);
  broadcastConnectionStatusToContentScripts(ok);
  if (!ok) {
    scheduleReconnectAfterDisconnect();
  }
}

// The client reports drops it noticed itself (WebSocket close, failed call): show them now, not at the next check.
// Connects and deliberate disconnects are handled by their callers, so only drops are acted on.
onMcpConnectionStatusChange(event => {
  if (!event.dropped) return;
  logger.debug('[Background] Connection dropped:', event.detail);
  applyStatus(false, /websocket/i.test(event.detail ?? '') ? 'socket_closed' : 'call_lost');
});

// One health check at a time; everyone asking while it runs shares it.
let lastHealthCheckAt = 0;
let healthCheckInFlight: Promise<boolean> | null = null;
function checkHealth(): Promise<boolean> {
  healthCheckInFlight ??= checkMcpServerConnection()
    .then(ok => {
      lastHealthCheckAt = Date.now();
      // also covers a check that finishes after the caller stopped waiting
      applyStatus(ok, getMcpDiagnostics().lastHealthFailure === 'timeout' ? 'health_timeout' : 'health_unreachable');
      return ok;
    })
    .finally(() => {
      healthCheckInFlight = null;
    });
  return healthCheckInFlight;
}

/**
 * Status for content scripts. Timers do not run while the worker is asleep, so the cached flag can lag:
 * if the last real check is old, run one now (bounded, so heartbeats stay inside their 5s timeout).
 */
const STATUS_MAX_AGE = 10000;
const STATUS_WAIT = 4000;
async function getFreshConnectionStatus(): Promise<boolean> {
  await waitForInitialization();
  if (connectionAttempts.isConnecting || Date.now() - lastHealthCheckAt < STATUS_MAX_AGE) return getConnectionStatus();
  const wait = new Promise<boolean>(resolve => setTimeout(() => resolve(getConnectionStatus()), STATUS_WAIT));
  return Promise.race([checkHealth(), wait]);
}

// Periodic connection check with enhanced recovery logic. Runs from an
// alarm, not setInterval — timers die with the ephemeral worker.
const HEALTH_ALARM = 'mcp-health-check';
const runPeriodicHealthCheck = async (): Promise<void> => {
  await waitForInitialization();
  if (connectionAttempts.isConnecting) {
    return; // Skip if already connecting
  }

  // checkHealth applies a change (store, broadcast, start reconnect) itself.
  const wasConnected = getConnectionStatus();
  const isConnected = await checkHealth();

  if (isConnected && !wasConnected) {
    // Came back without tryConnectToServer: also hand the pages the tools.
    try {
      const primitives = await currentPrimitives(true);
      broadcastToolsUpdateToContentScripts(normalizeTools(primitives));
    } catch (error) {
      logger.warn('[Background] Error broadcasting tools after status change:', error);
    }
  }

  // ENHANCED: If not connected and we're not in the middle of connecting, try to connect
  // Reset connection attempt count periodically to allow recovery from permanent failure state
  if (!isConnected && !connectionAttempts.isConnecting) {
    logger.debug('Periodic check: MCP server not connected, attempting to connect');
    const serverUrl = getServerUrl();

    // Reset the client's failure state periodically to prevent permanent disconnection
    // This is critical to fix the issue where only browser restart would work
    try {
      logger.debug('[Background] Resetting MCP client connection state for periodic recovery attempt');
      resetMcpConnectionStateForRecovery(); // Use recovery reset instead of full reset
    } catch (error) {
      logger.warn('[Background] Error resetting MCP connection state:', error);
    }

    tryConnectToServer(serverUrl, connectionType, true).catch(() => {});
  }

  const connectionCount = getConnectionCount();
  if (connectionCount > 0) {
    logger.debug(`Active MCP content script connections: ${connectionCount}`);
  }
};

chrome.alarms.get(HEALTH_ALARM).then(a => {
  // Re-creating on every worker start would reset the period, so only create it once.
  if (!a) void chrome.alarms.create(HEALTH_ALARM, { periodInMinutes: 0.5 });
});
chrome.alarms.onAlarm.addListener(a => {
  if (a.name === HEALTH_ALARM) void runPeriodicHealthCheck();
});

// --- Error Handling ---
// Listen for unhandled errors in the service worker
// Note: This may not catch all async errors perfectly depending on how they propagate
// Telemetry gets a code only, never the message or stack.
self.addEventListener('unhandledrejection', event => {
  logger.error('Unhandled rejection in service worker:', event.reason);
  void telemetry.error('sw_unhandled');
});

self.addEventListener('error', event => {
  logger.error('Uncaught error in service worker:', event.error);
  void telemetry.error('sw_unhandled');
});

// --- Lifecycle Events ---

chrome.runtime.onInstalled.addListener(async details => {
  logger.debug('Extension installed or updated:', details.reason);
  void telemetry.installed(details.reason, details.previousVersion);

  const currentVersion = chrome.runtime.getManifest().version;
  const installDate = new Date().toISOString();

  // Perform initial setup on first install
  if (details.reason === 'install') {
    logger.debug('Performing first-time installation setup.');

    await chrome.storage.local.set({ installDate, version: currentVersion });
  } else if (details.reason === 'update') {
    const previousVersion = details.previousVersion || 'unknown';
    logger.debug(`Extension updated from ${previousVersion} to ${currentVersion}`);

    // Store version information
    await chrome.storage.local.set({
      version: currentVersion,
      previousVersion: previousVersion,
      lastUpdateDate: new Date().toISOString(),
    });

    // Broadcast version update to content scripts
    setTimeout(() => {
      chrome.tabs.query({}, tabs => {
        tabs.forEach(tab => {
          if (tab.id) {
            chrome.tabs
              .sendMessage(tab.id, {
                type: 'app:version-updated',
                data: {
                  oldVersion: previousVersion,
                  newVersion: currentVersion,
                  timestamp: Date.now(),
                },
              })
              .catch(() => {
                // Ignore errors for tabs that can't receive messages
              });
          }
        });
      });
    }, 1000); // Delay to ensure content scripts are ready
  }

  // Re-initialize after install/update (optional, depending on setup)
  // initializeExtension().catch(err => logger.error("Error re-initializing after install:", err));
});

chrome.runtime.onStartup.addListener(() => {
  logger.debug('Browser startup detected.');
  // Re-check connection on startup
  initializeExtension().catch(err => logger.error('Error initializing on startup:', err));
});

// Start extension initialization
initializeExtension()
  .then(() => {
    logger.debug('Extension startup complete');
  })
  .catch(error => {
    logger.error('Error during extension initialization:', error);
    logger.debug('Extension will continue running with limited functionality');
    markConnectionChecked();
  });

// --- Telemetry: daily heartbeat + rollup, once the initial connection check has settled ---
const telemetryTick = () =>
  connectionChecked.then(() =>
    telemetry.tick({ connected: isConnected, transport: connectionType, tools: mcpToolCount }),
  );
void telemetryTick();
void telemetry.setUninstallUrl();
telemetryStorage.subscribe(() => void telemetry.setUninstallUrl());
chrome.alarms.get(TELEMETRY_ALARM).then(a => {
  // Re-creating on every worker start would reset the period, so only create it once.
  if (!a) void chrome.alarms.create(TELEMETRY_ALARM, { periodInMinutes: HEARTBEAT_EVERY_MINUTES });
});
chrome.alarms.onAlarm.addListener(a => {
  if (a.name === TELEMETRY_ALARM) void telemetryTick();
});

logger.debug('Background script loaded');
logger.debug("Edit 'chrome-extension/src/background/index.ts' and save to reload.");

// --- Browser Bridge wiring ---
initCaptureFlow();

// When browser-bridge settings change (e.g. tools toggled on/off), re-broadcast the
// merged tool list so the sidebar reflects the new toggle immediately.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes['browser-bridge-settings']) return;
  (async () => {
    await waitForInitialization();
    let mcpTools: any[] = [];
    if (isMcpServerConnected()) {
      try {
        const primitives = await currentPrimitives(false);
        mcpTools = normalizeTools(primitives);
      } catch (error) {
        logger.warn('[Background] Could not refresh MCP tools on settings change:', error);
      }
    }
    broadcastToolsUpdateToContentScripts(mcpTools);
  })().catch(err => logger.error('[Background] Error broadcasting tools on settings change:', err));
});

// Granting browser access (from Settings or the access window) turns the AI browser tools on;
// the user can still switch either toggle off afterwards.
chrome.permissions.onAdded.addListener(p => {
  if (!p.origins?.includes('<all_urls>')) return;
  void browserBridgeStorage.set(s => ({ ...s, browserToolsEnabled: true, browserControlEnabled: true }));
});

let grantWindowId: number | undefined;

// --- Enhanced Message Handling ---

installTraceInspector();
const guardrailKey = (tabId: number) => `commandGuardrailOn:${tabId}`;
chrome.tabs.onRemoved.addListener(tabId => void chrome.storage.session.remove(guardrailKey(tabId)));

async function commandGuardrail(sender: chrome.runtime.MessageSender, enabled?: boolean) {
  const tabId = sender.tab?.id;
  const origin = sender.origin;
  if (sender.id !== chrome.runtime.id || tabId == null || sender.frameId !== 0 || !origin || origin === 'null')
    return false;

  const key = guardrailKey(tabId);
  if (enabled === true) await chrome.storage.session.set({ [key]: origin });
  if (enabled === false) await chrome.storage.session.remove(key);
  return (await chrome.storage.session.get(key))[key] === origin;
}

const SPA_SCOPED_CHAT_URL_RE =
  /^https:\/\/(?:[^/]+\.)?(?:github\.com\/copilot(?:$|[/?#])|(?:x|twitter)\.com\/i\/grok(?:$|[/?#]))/i;

function isGoogleAIModeUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.origin === 'https://www.google.com' && (parsed.pathname === '/search' || parsed.pathname === '/webhp')
    );
  } catch {
    return false;
  }
}

if (chrome.tabs?.onUpdated?.addListener) {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (changeInfo.url && SPA_SCOPED_CHAT_URL_RE.test(changeInfo.url)) {
      void chrome.scripting?.executeScript?.({ target: { tabId }, files: ['content/index.iife.js'] }).catch(() => {});
    }
  });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'mcp:load-google-ai-mode') {
    if (sender.id !== chrome.runtime.id) return false;
    const tabId = sender.tab?.id;
    const senderUrl = sender.url ?? sender.tab?.url ?? '';
    if (typeof tabId !== 'number' || !isGoogleAIModeUrl(senderUrl)) {
      sendResponse({ ok: false, error: 'Unsupported tab for Google AI Mode loader' });
      return false;
    }
    void (async () => {
      try {
        await chrome.scripting.executeScript({
          target: { tabId, ...(typeof sender.frameId === 'number' ? { frameIds: [sender.frameId] } : {}) },
          files: ['content/index.iife.js'],
        });
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    })();
    return true;
  }
  if (message.type === 'mcp:open-trace') {
    if (sender.id !== chrome.runtime.id) return false;
    void (async () => {
      const windowId = sender.tab?.windowId;
      try {
        if (windowId !== undefined && typeof chrome.sidePanel?.open === 'function') {
          await chrome.sidePanel.open({ windowId });
        } else {
          await chrome.tabs.create({ url: chrome.runtime.getURL('options/trace.html') });
        }
        sendResponse({ ok: true });
      } catch {
        try {
          await chrome.tabs.create({ url: chrome.runtime.getURL('options/trace.html') });
          sendResponse({ ok: true });
        } catch {
          sendResponse({ ok: false });
        }
      }
    })();
    return true;
  }
  if (message.type === 'mcp:command-guardrail') {
    void commandGuardrail(sender, message.enabled).then(
      enabled => sendResponse({ enabled }),
      error => sendResponse({ error: String(error) }),
    );
    return true;
  }
  if (message.type === 'mcp:tool-enablement') {
    if (sender.id !== chrome.runtime.id) return false;
    void waitForInitialization()
      .then(() => updateToolEnablement(message.change, activeRemoteScopeKey()))
      .then(
        enabled => sendResponse({ enabled }),
        error => sendResponse({ error: String(error) }),
      );
    return true;
  }
  if (message.type === 'mcp:trace') {
    if (sender.id === chrome.runtime.id && sender.tab?.id !== undefined && typeof message.event?.turnId === 'string')
      traces.append(sender.tab.id, message.event);
    sendResponse({ ok: true });
    return false;
  }
  if (message.type === 'mcp:protocol') {
    void bridgeRequest(message, sender).then(
      value => sendResponse({ ok: true, value }),
      error => sendResponse({ ok: false, error: String(error) }),
    );
    return true;
  }
  // Enhanced logging for debugging
  logger.debug('[Background] Received message:', {
    type: message.type || message.command,
    origin: message.origin || 'unknown',
    id: message.id,
    hasPayload: !!message.payload,
    from: sender.tab ? `tab-${sender.tab.id}` : 'extension',
  });

  // Browser Bridge: content script announcing it's ready to receive a queued capture
  if (message.type === 'browser-bridge:content-ready') {
    handleContentReady(sender, sendResponse);
    return true; // Async response
  }

  // Browser Bridge: gated on browserToolsEnabled master switch, plus denylist / excluded hosts / <all_urls>.
  if (message.type === 'browser-bridge:list-tabs') {
    if (sender.id !== chrome.runtime.id || (sender.frameId !== undefined && sender.frameId !== 0)) return false;
    (async () => {
      const { browserToolsEnabled, domainDenylist } = await browserBridgeStorage.get();
      if (!browserToolsEnabled) {
        sendResponse({ success: false, error: 'Browser tools are disabled in Dreamwalk settings.' });
        return;
      }
      const [tabs, hasAllUrls] = await Promise.all([
        listTabsRaw(domainDenylist),
        chrome.permissions.contains({ origins: ['<all_urls>'] }),
      ]);
      sendResponse({ success: true, tabs, senderTabId: sender.tab?.id, hasAllUrls });
    })().catch(e => sendResponse({ success: false, error: String(e) }));
    return true; // Async response
  }

  if (message.type === 'browser-bridge:get-tab-content') {
    if (sender.id !== chrome.runtime.id || (sender.frameId !== undefined && sender.frameId !== 0)) return false;
    const { tabId, maxChars } = message.payload ?? {};
    readTabRaw(Number(tabId), { maxChars })
      .then(r => {
        if (r.ok) void telemetry.record('tab_attach', sender.url ?? sender.tab?.url);
        sendResponse(
          r.ok
            ? { success: true, title: r.title, url: r.url, content: r.content, truncated: r.truncated }
            : { success: false, error: r.error, needsPermission: r.needsPermission },
        );
      })
      .catch(e => sendResponse({ success: false, error: String(e) }));
    return true; // Async response
  }

  // Content scripts can't call chrome.permissions.request, so open a small extension window
  // centered over the sender's window; one click there brings up Chrome's own prompt.
  // Firefox only: usage statistics need the browser's data consent, which updaters were never asked for.
  if (message.type === 'telemetry:consent-needed') {
    (async () => {
      const perms = (await chrome.permissions.getAll()) as { data_collection?: string[] };
      const { consentPromptDismissed } = await chrome.storage.local.get('consentPromptDismissed');
      const needed =
        !!perms.data_collection &&
        !perms.data_collection.includes('technicalAndInteraction') &&
        (await telemetryStorage.get()).enabled &&
        !consentPromptDismissed;
      sendResponse({ needed });
    })().catch(() => sendResponse({ needed: false }));
    return true;
  }
  if (message.type === 'telemetry:consent-dismiss') {
    void chrome.storage.local.set({ consentPromptDismissed: true });
    return false;
  }

  if (message.type === 'browser-bridge:request-access' || message.type === 'telemetry:request-consent') {
    const page = message.type === 'telemetry:request-consent' ? '#consent' : '#grant';
    (async () => {
      // Re-clicking "Allow access" focuses the open window instead of stacking another.
      if (grantWindowId !== undefined) {
        try {
          await chrome.windows.update(grantWindowId, { focused: true });
          return;
        } catch {
          grantWindowId = undefined; // closed since
        }
      }
      const width = 420;
      const height = 280;
      const parent = sender.tab ? await chrome.windows.get(sender.tab.windowId) : undefined;
      const left =
        parent?.left !== undefined ? Math.round(parent.left + ((parent.width ?? width) - width) / 2) : undefined;
      const top =
        parent?.top !== undefined ? Math.round(parent.top + ((parent.height ?? height) - height) / 3) : undefined;
      const win = await chrome.windows.create({
        url: chrome.runtime.getURL(`options/index.html${page}`),
        type: 'popup',
        width,
        height,
        left,
        top,
        focused: true,
      });
      grantWindowId = win?.id;
    })().catch(e => logger.warn('[Background] Could not open access window:', e));
    return false;
  }

  // Usage statistics from content scripts: only these features; the site comes from the sender URL.
  if (message.type === 'telemetry') {
    const where = sender.url ?? sender.tab?.url;
    if (sender.tab && ['auto_execute', 'chip', 'sidebar'].includes(message.feature)) {
      void telemetry.record(message.feature, where);
    } else if (sender.tab && message.feature === 'instructions') {
      void telemetry.instructions(where);
    } else if (sender.tab && message.feature === 'card') {
      void telemetry.card(where);
    } else if (sender.tab && message.feature === 'setup_copy') {
      void telemetry.setupCopied(where);
    }
    return false;
  }

  if (message.type === 'mcp:mint-manual-approval') {
    if (sender.id !== chrome.runtime.id || sender.tab?.id == null) {
      sendResponse({ ok: false, error: 'Unauthorized manual approval request' });
      return false;
    }
    const toolName = typeof message.payload?.toolName === 'string' ? message.payload.toolName : '';
    if (!toolName) {
      sendResponse({ ok: false, error: 'Tool name is required' });
      return false;
    }
    const now = Date.now();
    for (const [k, v] of manualApprovalTokens) {
      if (v.expiresAt <= now) manualApprovalTokens.delete(k);
    }
    const mode: 'manual' | 'rerun' = message.payload?.mode === 'rerun' ? 'rerun' : 'manual';
    const confirmUnknown = message.payload?.confirmUnknown === true;
    const token = crypto.randomUUID();
    manualApprovalTokens.set(token, {
      tabId: sender.tab.id,
      toolName,
      args: canonicalJson(message.payload?.args ?? {}),
      mode,
      confirmUnknown,
      expiresAt: now + MANUAL_TOKEN_TTL_MS,
    });
    sendResponse({ ok: true, token });
    return false;
  }

  /* ------------------------------------------------------------------ */
  /* MCP ContextBridge integration                                       */
  /* ------------------------------------------------------------------ */
  if (typeof message.type === 'string' && message.type.startsWith('mcp:')) {
    // Handle MCP messages asynchronously
    handleMcpMessage(message, sender, sendResponse);
    return true; // Keep channel open for async response
  }

  // Fallback – message not handled here
  logger.debug('[Background] Message not handled, ignoring:', message.type || message.command);
  return false;
});

/**
 * Enhanced MCP message handler with proper error handling, type safety, and response formatting
 *
 * @param message - The message received from the content script
 * @param sender - Chrome runtime message sender information
 * @param sendResponse - Callback function to send response back to sender
 */
async function handleMcpMessage(
  message: RequestMessage,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response: ResponseMessage) => void,
) {
  const startTime = Date.now();
  const messageType = message.type as McpMessageType;

  try {
    await waitForInitialization();
    let result: any = null;
    const payload = message.payload || {};

    logger.debug(`Processing MCP message: ${messageType}`);

    switch (messageType) {
      case 'mcp:call-tool': {
        const { toolName, args, adapterName, idempotencyKey, manualApprovalToken, scopeUrl } =
          payload as CallToolRequest & {
            adapterName?: string;
            idempotencyKey?: string;
            manualApprovalToken?: string;
            scopeUrl?: string;
            executionMode?: ExecutionMode;
            confirmUnknown?: boolean;
          };
        if (!toolName) {
          throw new Error('Tool name is required');
        }

        const effectiveScopeUrl =
          typeof scopeUrl === 'string' && scopeUrl
            ? scopeUrl
            : (sender.url ?? sender.tab?.url ?? 'extension://internal');
        const normalizedScope = normalizeExecutionScope(effectiveScopeUrl);
        const senderKey = sender.tab?.id != null ? `tab:${sender.tab.id}` : (sender.url ?? 'ext');
        // Virtual browser tools execute locally in the background, not over MCP.
        const isBrowserTool = isLocalBrowserTool(toolName);
        const providerKey = isBrowserTool
          ? 'local:browser'
          : `${connectionType}:${normalizeExecutionScope(getServerUrl())}`;
        // Compute sync dedupe key and check/claim in-flight slot synchronously BEFORE the first await
        // so concurrent identical calls / double-clicks collapse to one execution.
        const syncKey = idempotencyKey
          ? `${senderKey}:${providerKey}:${normalizedScope}:${toolName}:${idempotencyKey}:${canonicalJson(args || {})}`
          : null;
        const context = validate((payload as { diagnostic?: unknown }).diagnostic);
        const observe = (reason: Reason, start?: number) => {
          if (!context || sender.tab?.id === undefined) return;
          const elapsed = start === undefined ? undefined : Math.round(performance.now() - start);
          traces.append(sender.tab.id, diagnostic(context, reason, elapsed));
        };
        const revision = connectionRevision;
        const tokenInfo = consumeManualApprovalToken(manualApprovalToken, sender.tab?.id, toolName, args);
        if (manualApprovalToken !== undefined && !tokenInfo.valid) {
          observe('denied');
          throw new McpCallError(
            'invalid_manual_approval',
            'Invalid or expired manual approval. Review the call and click Run again.',
          );
        }
        const inFlight = syncKey ? inFlightToolCalls.get(syncKey) : undefined;
        if (inFlight) {
          observe('duplicate');
          result = await inFlight;
          break;
        }

        // Only an extension page or a validated manual click can authorize manual execution.
        const isOptionsSender = Boolean(sender.url?.startsWith(chrome.runtime.getURL('options/')));
        const derivedAutomated = !(isOptionsSender || tokenInfo.valid);
        const effectiveMode: ExecutionMode = isOptionsSender
          ? 'manual'
          : tokenInfo.valid
            ? tokenInfo.mode
            : 'automatic';
        const effectiveCallId = idempotencyKey || crypto.randomUUID();
        const where = sender.url ?? sender.tab?.url;
        const callStart = Date.now();
        const callCtx = () => ({
          transport: connectionType,
          proxy_version: lastProxyVersion,
          duration: msBucket(Date.now() - callStart),
        });
        const execution = (async (): Promise<any> => {
          const keys = await computeExecutionKeys({
            scopeUrl: effectiveScopeUrl,
            callId: effectiveCallId,
            toolName,
            args: args || {},
            providerKey,
          });
          await executionLedger.ready;

          // Ensure annotation cache is populated even if no broadcast has happened since worker wake.
          if (!isBrowserTool && !cachedToolAnnotations.has(toolName)) {
            try {
              const primitives = await currentPrimitives(false);
              recordToolAnnotations(normalizeTools(primitives));
            } catch {
              // Fail closed below if tool metadata cannot be fetched
            }
          }
          const derivedHints = hintsFor(toolName);
          const mutating = callEffect(toolName, args, derivedHints) !== 'readonly';

          // Step 3: Exact callKey persistent dedupe for automated calls.
          const priorExact = idempotencyKey ? executionLedger.findLatestByCallKey(keys.callKey) : undefined;
          const priorSemantic = mutating ? executionLedger.findRecentBySemanticKey(keys.semanticKey) : undefined;
          const exactVerdict = checkExecutionDuplicate(executionLedger, keys, {
            mutating,
            mode: effectiveMode,
            hasExact: Boolean(idempotencyKey),
            confirmUnknown: tokenInfo.confirmUnknown,
            includeSemantic: false,
          });
          if (derivedAutomated && exactVerdict === 'duplicate_completed') {
            observe('duplicateCompleted');
            throw new McpCallError(
              'duplicate_completed',
              'Already executed: this call already completed. Use Run again to execute intentionally.',
            );
          }
          if (derivedAutomated && exactVerdict === 'duplicate_unknown') {
            observe('duplicateUnknown');
            throw new McpCallError(
              'duplicate_unknown',
              'Execution outcome unknown: this call may already have run. Check side effects before rerunning manually.',
            );
          }

          // Step 4: Unknown-outcome guard on manual click without explicit confirmation.
          if (!derivedAutomated && !isOptionsSender) {
            const manualVerdict = checkExecutionDuplicate(executionLedger, keys, {
              mutating,
              mode: effectiveMode,
              hasExact: Boolean(idempotencyKey),
              confirmUnknown: tokenInfo.confirmUnknown,
              includeSemantic: true,
            });
            if (manualVerdict === 'duplicate_unknown') {
              observe('duplicateUnknown');
              throw new McpCallError(
                'duplicate_unknown',
                'Previous execution outcome is unknown. Check side effects and confirm rerun.',
              );
            }
          }

          // Step 5: Fail-closed background gate: enforce enablement, guardrail, and bridge policy.
          const gateStorage = await chrome.storage.local.get([
            'mcp_tool_enablement',
            'mcp_tool_preferences_by_scope',
            'mcpBridgePolicies',
            'mcpTrustedBridges',
            'mcpAllowedTools',
          ]);
          const preferencesByScope =
            gateStorage.mcp_tool_preferences_by_scope &&
            typeof gateStorage.mcp_tool_preferences_by_scope === 'object' &&
            !Array.isArray(gateStorage.mcp_tool_preferences_by_scope)
              ? (gateStorage.mcp_tool_preferences_by_scope as Record<string, { enabled?: unknown }>)
              : undefined;
          const scopedBucket = preferencesByScope?.[isBrowserTool ? 'local:browser' : providerKey];
          const storedEnablement =
            scopedBucket && Array.isArray(scopedBucket.enabled)
              ? scopedBucket.enabled
              : gateStorage.mcp_tool_enablement;
          const gateDecision = evaluateCallGate({
            toolName,
            args: cachedToolAnnotations.has(toolName) ? args : undefined,
            automated: derivedAutomated,
            commandGuardrail: derivedAutomated && needsCommandGuard(toolName) ? await commandGuardrail(sender) : true,
            bridgeMode: connectionType,
            ...derivedHints,
            storedEnablement,
            bridgePolicies: gateStorage.mcpBridgePolicies,
            trustedBridges: gateStorage.mcpTrustedBridges,
            allowedTools: gateStorage.mcpAllowedTools,
          });
          if (!gateDecision.ok) {
            observe(
              gateDecision.code === 'approval_required'
                ? 'approval'
                : gateDecision.code === 'tool_disabled'
                  ? 'disabled'
                  : 'denied',
            );
            throw new McpCallError(
              gateDecision.code ?? 'policy_denied',
              gateDecision.reason || `Tool "${toolName}" is not permitted`,
            );
          }

          // Step 6: Repeated model-generated mutating command protection (cross-turn semanticKey).
          if (derivedAutomated && mutating) {
            const repeatVerdict = checkExecutionDuplicate(executionLedger, keys, {
              mutating,
              mode: effectiveMode,
              hasExact: false,
              includeSemantic: true,
            });
            if (repeatVerdict !== 'allow') {
              observe(repeatVerdict === 'duplicate_unknown' ? 'duplicateUnknown' : 'duplicateRepeat');
              throw new McpCallError(
                repeatVerdict === 'duplicate_unknown' ? 'duplicate_unknown' : 'duplicate_repeat',
                `Repeated model command blocked — identical command already ran (${priorSemantic?.status ?? 'unknown'}). This call requires manual approval.`,
              );
            }
          }

          // Step 7: WAL claim & persist dispatched BEFORE calling proxy.
          const rerunOf = !derivedAutomated
            ? (priorExact?.recordId ?? (mutating ? priorSemantic?.recordId : undefined))
            : undefined;
          const ledgerRecord = executionLedger.claim({
            ...keys,
            mutating,
            mode: effectiveMode,
            rerunOf,
            tabId: sender.tab?.id,
            callId: idempotencyKey || undefined,
          });
          const { persisted } = await executionLedger.markDispatched(ledgerRecord.recordId);
          if (!isBrowserTool && revision !== connectionRevision) {
            await executionLedger.markFailedBeforeDispatch(ledgerRecord.recordId);
            observe('denied');
            throw new Error('Connection changed. Review the call and click Run again.');
          }
          if (!persisted && mutating && derivedAutomated) {
            await executionLedger.markFailedBeforeDispatch(ledgerRecord.recordId);
            observe('denied');
            throw new Error('Execution ledger storage unavailable; refusing automatic mutating dispatch.');
          }

          observe('allowed');
          let callResult: any;
          const dispatchStart = performance.now();
          observe(isBrowserTool ? 'local' : 'dispatch');
          try {
            if (isBrowserTool) {
              logger.debug(`Executing local browser tool: ${toolName}`);
              callResult = await executeBrowserTool(toolName, args || {}, sender);
            } else {
              logger.debug(`Calling tool: ${toolName} from adapter: ${adapterName || 'unknown'}`);
              callResult = await callToolWithBackwardsCompatibility(
                getServerUrl(),
                toolName,
                args || {},
                adapterName,
                connectionType,
                () => {
                  observe('lost', dispatchStart);
                  void executionLedger.markUnknown(ledgerRecord.recordId, 'transport_lost');
                },
              );
            }
            logger.debug(`Tool call completed: ${toolName}`);
          } catch (error) {
            const reason = failReason(error instanceof Error ? error.message : String(error));
            const errMessage = error instanceof Error ? error.message : '';
            const unknownReason: UnknownReason = /timed? ?out/i.test(errMessage)
              ? 'timeout'
              : /connect|closed|network|fetch failed|transport|unavailable|lost/i.test(errMessage)
                ? 'transport_lost'
                : 'other';
            await executionLedger.markUnknown(ledgerRecord.recordId, unknownReason);
            const failure =
              unknownReason === 'timeout' ? 'timeout' : unknownReason === 'transport_lost' ? 'lost' : 'unknown';
            observe(isBrowserTool ? 'localError' : failure, dispatchStart);
            if (!isBrowserTool) void telemetry.conn.toolCall({ ok: false, reason, ms: Date.now() - callStart });
            void telemetry
              .toolRun(isBrowserTool, false, where)
              .then(() => telemetry.error('tool_failed', where, reason, isBrowserTool ? {} : callCtx()));
            throw error;
          }
          const toolOk = callResult?.isError !== true;
          await executionLedger.markSettled(ledgerRecord.recordId, toolOk ? 'succeeded' : 'tool_error');
          observe(
            isBrowserTool ? (toolOk ? 'localOk' : 'localError') : toolOk ? 'response' : 'toolError',
            dispatchStart,
          );
          if (!isBrowserTool)
            void telemetry.conn.toolCall({
              ok: toolOk,
              reason: toolOk ? undefined : 'tool_error',
              ms: Date.now() - callStart,
            });
          void telemetry
            .toolRun(isBrowserTool, toolOk, where)
            .then(() =>
              toolOk ? undefined : telemetry.error('tool_failed', where, 'tool_error', isBrowserTool ? {} : callCtx()),
            );
          return callResult;
        })();
        if (syncKey) {
          inFlightToolCalls.set(syncKey, execution);
          try {
            result = await execution;
          } finally {
            inFlightToolCalls.delete(syncKey);
          }
        } else {
          result = await execution;
        }
        break;
      }

      case 'mcp:get-execution-status': {
        const { scopeUrl, calls } = payload as {
          scopeUrl?: string;
          calls?: Array<{ callId: string; toolName: string; args?: Record<string, unknown> }>;
        };
        const effectiveScopeUrl =
          typeof scopeUrl === 'string' && scopeUrl
            ? scopeUrl
            : (sender.url ?? sender.tab?.url ?? 'extension://internal');
        await executionLedger.ready;
        const list = Array.isArray(calls) ? calls.slice(0, 50) : [];
        const entries: ExecutionStatusEntry[] = [];
        for (const item of list) {
          if (!item || typeof item.callId !== 'string' || typeof item.toolName !== 'string') continue;
          const itemProviderKey = isLocalBrowserTool(item.toolName)
            ? 'local:browser'
            : `${connectionType}:${normalizeExecutionScope(getServerUrl())}`;
          const keys = await computeExecutionKeys({
            scopeUrl: effectiveScopeUrl,
            callId: item.callId,
            toolName: item.toolName,
            args: item.args || {},
            providerKey: itemProviderKey,
          });
          const priorExact = executionLedger.findLatestByCallKey(keys.callKey);
          const mutating = callEffect(item.toolName, item.args, hintsFor(item.toolName)) !== 'readonly';
          const priorSemantic = mutating ? executionLedger.findRecentBySemanticKey(keys.semanticKey) : undefined;
          const status =
            priorExact && priorExact.status !== 'claimed' && priorExact.status !== 'failed_before_dispatch'
              ? priorExact.status
              : 'none';
          entries.push({
            callId: item.callId,
            status,
            ...(priorExact?.unknownReason ? { unknownReason: priorExact.unknownReason } : {}),
            mutatingRepeat: Boolean(priorSemantic),
            mutatingUnknown: priorSemantic?.status === 'unknown',
          });
        }
        result = { statuses: entries };
        break;
      }

      case 'mcp:promote-execution-scope': {
        if (sender.id !== chrome.runtime.id || sender.tab?.id == null) {
          throw new Error('Unauthorized execution scope promotion');
        }
        const { oldUrl, newUrl } = payload as { oldUrl?: string; newUrl?: string };
        if (typeof oldUrl !== 'string' || typeof newUrl !== 'string') {
          throw new Error('oldUrl and newUrl are required');
        }
        const promoted = await executionLedger.promoteScope(oldUrl, newUrl, sender.tab.id);
        result = { promoted };
        break;
      }

      case 'mcp:clear-execution-ledger': {
        const senderUrl = sender.url ?? '';
        const isExtensionPage =
          sender.id === chrome.runtime.id && sender.tab == null && senderUrl.startsWith(chrome.runtime.getURL(''));
        if (!isExtensionPage) {
          throw new Error('Unauthorized execution ledger clear request');
        }
        await executionLedger.clear();
        result = { ok: true };
        break;
      }

      case 'mcp:get-connection-status': {
        logger.debug('[Background] Getting current connection status');

        // Double-check the connection status to ensure accuracy
        const actualStatus = await getFreshConnectionStatus(); // applies and broadcasts a change itself

        result = buildConnectionSnapshot(actualStatus, undefined, false);
        break;
      }

      case 'mcp:get-tools': {
        const { forceRefresh = false } = payload as GetToolsRequest;
        logger.debug(`Getting tools (forceRefresh: ${forceRefresh})`);

        let mcpTools: any[] = [];
        try {
          if (!isMcpServerConnected() && (connectionAttempts.isWaitingRetry || getConnectionStatus())) {
            logger.debug('Skipping MCP tool fetch while disconnected / waiting for reconnect backoff');
          } else {
            const primitives = await currentPrimitives(forceRefresh);
            logger.debug(`Retrieved ${primitives.length} primitives from server`);

            // Use the helper function to normalize tools with proper schema handling
            mcpTools = normalizeTools(primitives);
            recordToolAnnotations(mcpTools);
            if (
              !getConnectionStatus() &&
              isMcpServerConnected() &&
              (!connectionAttempts.isConnecting || connectionAttempts.isWaitingRetry)
            ) {
              if (connectionAttempts.isWaitingRetry) {
                const syncedId = connectionAttempts.supersede();
                connectionAttempts.finish(syncedId, true);
              }
              lastHealthCheckAt = Date.now();
              applyStatus(true);
            }
            logger.debug(`Returning ${mcpTools.length} normalized tools to content script`);
          }
        } catch (error) {
          logger.error('[Background] Error getting tools:', error);
          // Keep going with an empty MCP list so virtual browser tools still surface.
          mcpTools = [];
        }

        // Merge virtual browser tools (gated on browserToolsEnabled) even when MCP is down.
        const browserTools = await getBrowserTools();
        result = [...mcpTools, ...browserTools];
        break;
      }

      case 'mcp:force-reconnect': {
        logger.debug('[Background] Force reconnect requested via context bridge');
        invalidateToolContext();
        void telemetry.conn.manualReconnect();
        const attemptId = connectionAttempts.supersede();
        const targetUri = getServerUrl();
        const targetType = connectionType;
        let markedConnected = false;

        try {
          // Broadcast reconnection started status
          broadcastConnectionStatusToContentScripts(false, 'Reconnecting...');

          logger.debug('[Background] Starting force reconnection process...');

          // ENHANCED: Reset connection state before attempting reconnection
          // This ensures we don't get blocked by consecutive failure limits
          resetMcpConnectionState();

          // Set a reasonable timeout for the reconnection process
          const reconnectionPromise = forceReconnectToMcpServer(targetUri, targetType);
          const timeoutPromise = new Promise<void>((_, reject) =>
            setTimeout(() => reject(new Error('Reconnection timeout after 20 seconds')), 20000),
          );

          await Promise.race([reconnectionPromise, timeoutPromise]);
          if (!connectionAttempts.isCurrent(attemptId)) {
            result = { isConnected: getConnectionStatus(), message: 'Reconnection superseded' };
            break;
          }
          logger.debug('[Background] Force reconnect completed successfully');

          // Update connection status
          const isConnected = await checkMcpServerConnection();
          if (!connectionAttempts.isCurrent(attemptId)) {
            result = { isConnected: getConnectionStatus(), message: 'Reconnection superseded' };
            break;
          }
          updateConnectionStatus(isConnected);
          pendingConnectReport ||= isConnected; // report the (possibly new) proxy version and tool count

          // Broadcast the new status to all content scripts
          broadcastConnectionStatusToContentScripts(isConnected);

          // If connected, also refresh and broadcast tools
          if (isConnected) {
            try {
              logger.debug('[Background] Fetching tools after successful reconnection...');
              const primitives = await getPrimitivesWithBackwardsCompatibility(targetUri, true, targetType);
              if (!connectionAttempts.isCurrent(attemptId)) {
                result = { isConnected: getConnectionStatus(), message: 'Reconnection superseded' };
                break;
              }
              logger.debug(`Retrieved ${primitives.length} primitives after reconnection`);

              const tools = normalizeTools(primitives);
              logger.debug(`Broadcasting ${tools.length} normalized tools after reconnection`);

              broadcastToolsUpdateToContentScripts(tools);
            } catch (toolsError) {
              logger.error('[Background] Error fetching tools after reconnect:', toolsError);
            }
          }

          if (isConnected && connectionAttempts.isCurrent(attemptId)) {
            connectionAttempts.markConnected(attemptId);
            markedConnected = true;
            if (!getConnectionStatus() || !isMcpServerConnected()) {
              updateConnectionStatus(false);
              broadcastConnectionStatusToContentScripts(false);
              scheduleReconnectAfterDisconnect(targetUri, targetType);
            }
          }

          result = { isConnected, message: 'Reconnection completed' };
        } catch (error) {
          if (!connectionAttempts.isCurrent(attemptId)) {
            result = { isConnected: getConnectionStatus(), message: 'Reconnection superseded' };
            break;
          }
          logger.error('[Background] Force reconnect failed:', error);
          void telemetry.conn.connectFailed({
            transport: targetType,
            message: error instanceof Error ? error.message : String(error),
            attempt: 1,
          });

          // Update connection status
          const isConnected = await checkMcpServerConnection();
          if (!connectionAttempts.isCurrent(attemptId)) {
            result = { isConnected: getConnectionStatus(), message: 'Reconnection superseded' };
            break;
          }
          updateConnectionStatus(isConnected);

          // Broadcast the failure status
          const errorMessage = error instanceof Error ? error.message : String(error);
          broadcastConnectionStatusToContentScripts(isConnected, errorMessage);

          result = { isConnected, error: errorMessage };
        } finally {
          if (!markedConnected) {
            connectionAttempts.finish(attemptId, true);
          }
        }
        break;
      }

      case 'mcp:get-server-config': {
        const stored = await chrome.storage.local.get<{ mcpServerUrl?: string; mcpConnectionType?: ConnectionType }>([
          'mcpServerUrl',
          'mcpConnectionType',
        ]);
        result = resolveServerConfig(stored, connectionType);
        break;
      }

      case 'mcp:update-server-config': {
        if (sender.id !== chrome.runtime.id) {
          throw new Error('Unauthorized sender for server config update');
        }
        const senderUrl = sender.url ?? sender.tab?.url ?? '';
        const isOptionsPage = senderUrl.startsWith(chrome.runtime.getURL('options/'));
        const isAllowedSidebarHost = isAllowedSidebarHostUrl(
          senderUrl,
          chrome.runtime.getManifest?.()?.content_scripts,
          url => Boolean(platformForUrl(url)),
        );
        if (!isOptionsPage && !isAllowedSidebarHost) {
          throw new Error('Server config can only be updated from extension settings or a supported sidebar');
        }

        const { config } = payload;
        if (!config || typeof config.uri !== 'string') {
          throw new Error('Invalid server config: uri is required');
        }

        let parsedUrl: URL;
        try {
          parsedUrl = new URL(config.uri.trim());
        } catch {
          throw new Error('Invalid server config: uri must be a valid URL');
        }
        const normalizedUri = parsedUrl.toString();

        // Validate connectionType enum when explicitly provided, or auto-detect from URL protocol.
        const allowedConnectionTypes = new Set<ConnectionType>(['sse', 'websocket', 'streamable-http']);
        let newType: ConnectionType;
        if (config.connectionType !== undefined && config.connectionType !== null && config.connectionType !== '') {
          if (
            typeof config.connectionType !== 'string' ||
            !allowedConnectionTypes.has(config.connectionType as ConnectionType)
          ) {
            throw new Error(`Invalid server connectionType: ${String(config.connectionType)}`);
          }
          newType = config.connectionType as ConnectionType;
        } else {
          newType = parsedUrl.protocol === 'ws:' || parsedUrl.protocol === 'wss:' ? 'websocket' : 'sse';
        }
        assertTransportUrl(parsedUrl, newType === 'websocket');
        const tokenAction = validateProxyTokenUpdate({
          isOptionsPage,
          parsedUrl,
          proxyToken: config.proxyToken,
        });
        if (tokenAction === 'set') {
          await chrome.storage.session.set({
            mcpProxyAuth: { uri: normalizedUri, token: config.proxyToken as string },
          });
        } else if (tokenAction === 'clear') {
          await chrome.storage.session.remove('mcpProxyAuth');
        }
        logger.debug(`Updating server config to: ${normalizedUri} (${newType})`);

        // Update storage and background script state
        await chrome.storage.local.set({
          mcpServerUrl: normalizedUri,
          mcpConnectionType: newType,
        });
        updateServerConfig(normalizedUri, newType);

        // Broadcast config update immediately
        broadcastConfigUpdateToContentScripts({ uri: normalizedUri, connectionType: newType });

        // Start async reconnection but don't block the response
        const attemptId = connectionAttempts.supersede();
        const reconnectPromise = (async () => {
          let markedConnected = false;
          try {
            logger.debug('[Background] Starting async reconnection after config update...');
            void telemetry.conn.manualReconnect();
            await forceReconnectToMcpServer(normalizedUri, newType);
            if (!connectionAttempts.isCurrent(attemptId)) return;
            const isConnected = await checkMcpServerConnection();
            if (!connectionAttempts.isCurrent(attemptId)) return;
            updateConnectionStatus(isConnected);
            pendingConnectReport ||= isConnected;
            broadcastConnectionStatusToContentScripts(isConnected);
            logger.debug(`Async reconnection completed, connected: ${isConnected}`);

            // If connected, fetch and broadcast tools
            if (isConnected) {
              try {
                const primitives = await getPrimitivesWithBackwardsCompatibility(normalizedUri, true, newType);
                if (!connectionAttempts.isCurrent(attemptId)) return;
                const tools = normalizeTools(primitives);
                broadcastToolsUpdateToContentScripts(tools);
                logger.debug(`Broadcasted ${tools.length} normalized tools after config update`);
              } catch (toolError) {
                logger.warn('[Background] Failed to fetch tools after config update:', toolError);
              }
            }
            if (isConnected && connectionAttempts.isCurrent(attemptId)) {
              connectionAttempts.markConnected(attemptId);
              markedConnected = true;
              if (!getConnectionStatus() || !isMcpServerConnected()) {
                updateConnectionStatus(false);
                broadcastConnectionStatusToContentScripts(false);
                scheduleReconnectAfterDisconnect(normalizedUri, newType);
              }
            }
          } catch (error) {
            if (!connectionAttempts.isCurrent(attemptId)) return;
            logger.warn('[Background] Async reconnect after config update failed:', error);
            void telemetry.conn.connectFailed({
              transport: newType,
              message: error instanceof Error ? error.message : String(error),
              attempt: 1,
            });
            const isConnected = await checkMcpServerConnection();
            if (!connectionAttempts.isCurrent(attemptId)) return;
            updateConnectionStatus(isConnected);
            const errorMessage = error instanceof Error ? error.message : String(error);
            broadcastConnectionStatusToContentScripts(isConnected, errorMessage);
          } finally {
            if (!markedConnected) {
              connectionAttempts.finish(attemptId, true);
            }
          }
        })();

        // Don't await the reconnection, just start it
        reconnectPromise.catch(error => {
          logger.error('[Background] Unhandled error in async reconnection:', error);
        });

        result = { success: true };
        break;
      }

      case 'mcp:heartbeat': {
        // Handle heartbeat from content script
        const { timestamp } = payload;
        const isConnected = await getFreshConnectionStatus();

        result = {
          timestamp: Date.now(),
          isConnected,
          receivedTimestamp: timestamp,
        };

        // Also broadcast heartbeat response via context bridge
        if (message.id) {
          // Send heartbeat response event to all tabs
          setTimeout(() => {
            chrome.tabs.query({}, tabs => {
              tabs.forEach(tab => {
                if (tab.id) {
                  chrome.tabs
                    .sendMessage(tab.id, {
                      type: 'mcp:heartbeat-response',
                      payload: { timestamp: Date.now(), isConnected },
                      origin: 'background',
                      timestamp: Date.now(),
                    })
                    .catch(() => {
                      // Ignore errors for tabs that can't receive messages
                    });
                }
              });
            });
          }, 0);
        }
        break;
      }

      default:
        throw new Error(`Unhandled MCP message type: ${messageType}`);
    }

    // Calculate processing time
    const processingTime = Date.now() - startTime;
    logger.debug(`MCP message ${messageType} processed in ${processingTime}ms`);

    // Send successful response with proper structure
    sendResponse({
      type: `${messageType}:response`,
      payload: result,
      success: true,
      timestamp: Date.now(),
      processingTime,
      origin: 'background',
      id: message.id,
    });
  } catch (error) {
    const processingTime = Date.now() - startTime;
    const errorMessage = error instanceof Error ? error.message : String(error);
    const errObj = error instanceof Error ? error : new Error(errorMessage);
    let errorCode = getCallErrorCode(error);
    if (!errorCode && error instanceof ProtocolError) {
      if (error.code === -32001) errorCode = 'timeout';
      else if (error.code === -32602) errorCode = 'validation_error';
    }
    if (!errorCode && /timed? ?out/i.test(errorMessage)) {
      errorCode = 'timeout';
    } else if (!errorCode && categorizeToolError(errObj).isConnectionError) {
      errorCode = 'connection_error';
    }

    logger.error(`MCP message handling error (${processingTime}ms):`, error);

    // Send error response with proper structure
    sendResponse({
      type: `${messageType}:response`,
      error: errorMessage,
      ...(errorCode ? { errorCode } : {}),
      success: false,
      timestamp: Date.now(),
      processingTime,
      origin: 'background',
      id: message.id,
    });
  }
}

function buildConnectionSnapshot(
  isConnected: boolean,
  error?: string,
  advance = false,
): ConnectionStatusChangedBroadcast {
  if (advance) statusRevision += 1;
  const status = error ? 'error' : isConnected ? 'connected' : 'disconnected';
  const serverInfo = getActiveServerInfo();
  const discoveryStatus = getLastDiscoveryStatus();
  return {
    status: status as any,
    isConnected,
    revision: statusRevision,
    uri: getServerUrl(),
    transport: connectionType,
    error: error || undefined,
    serverInfo: serverInfo ? { ...serverInfo } : undefined,
    discoveryStatus: discoveryStatus ? { ...discoveryStatus } : undefined,
    timestamp: Date.now(),
  };
}

/**
 * Broadcast connection status to all content scripts via context bridge
 *
 * @param isConnected - Whether the MCP server is connected
 * @param error - Optional error message if connection failed
 */
function broadcastConnectionStatusToContentScripts(isConnected: boolean, error?: string) {
  const snapshot = buildConnectionSnapshot(isConnected, error, true);

  logger.debug(
    `Broadcasting connection status: ${snapshot.status} (connected: ${isConnected}, rev: ${snapshot.revision})`,
  );

  const broadcastMessage: BaseMessage & { payload: ConnectionStatusChangedBroadcast } = {
    type: 'connection:status-changed',
    payload: snapshot,
    origin: 'background',
    timestamp: snapshot.timestamp,
  };

  chrome.tabs.query({}, tabs => {
    tabs.forEach(tab => {
      if (tab.id) {
        chrome.tabs.sendMessage(tab.id, broadcastMessage).catch(() => {
          // Ignore errors for tabs that can't receive messages
        });
      }
    });
  });
  // Extension pages (options) listen on runtime messages instead of polling.
  chrome.runtime.sendMessage(broadcastMessage).catch(() => {});
}

/**
 * Broadcast tools update to all content scripts via context bridge
 *
 * @param tools - Array of available MCP tools
 */
async function broadcastToolsUpdateToContentScripts(mcpTools: any[]) {
  mcpToolCount = mcpTools.length;
  recordToolAnnotations(mcpTools);
  if (isConnected) void telemetry.toolsListed(connectionType, mcpTools.length);
  if (isConnected && pendingConnectReport) {
    pendingConnectReport = false;
    const d = getMcpDiagnostics();
    lastProxyVersion = proxyVersion(d.serverName, d.serverVersion);
    void telemetry.conn.connected({
      transport: connectionType,
      proxyVersion: lastProxyVersion,
      tools: mcpTools.length,
      servers: serverCount(mcpTools),
    });
  }
  // Always fold in the virtual browser tools (gated internally on settings).
  const browserTools = await getBrowserTools();
  const tools = [...mcpTools, ...browserTools];
  logger.debug(`Broadcasting tools update to content scripts: ${tools.length} tools`);

  const broadcastMessage: BaseMessage & { payload: ToolUpdateBroadcast } = {
    type: 'mcp:tool-update',
    payload: {
      tools,
    },
    origin: 'background',
    timestamp: Date.now(),
  };

  chrome.tabs.query({}, tabs => {
    tabs.forEach(tab => {
      if (tab.id) {
        chrome.tabs.sendMessage(tab.id, broadcastMessage).catch(() => {
          // Ignore errors for tabs that can't receive messages
        });
      }
    });
  });
  // Extension pages (options) listen on runtime messages instead of polling.
  chrome.runtime.sendMessage(broadcastMessage).catch(() => {});
}

/**
 * Broadcast server config update to all content scripts via context bridge
 *
 * @param config - The updated server configuration
 */
function broadcastConfigUpdateToContentScripts(config: { uri: string; connectionType?: string }) {
  logger.debug(`Broadcasting config update to content scripts: ${config.uri}`);

  const broadcastMessage: BaseMessage & { payload: ServerConfigUpdatedBroadcast } = {
    type: 'mcp:server-config-updated',
    payload: {
      config: config as any, // Type assertion due to partial config structure
    },
    origin: 'background',
    timestamp: Date.now(),
  };

  chrome.tabs.query({}, tabs => {
    tabs.forEach(tab => {
      if (tab.id) {
        chrome.tabs.sendMessage(tab.id, broadcastMessage).catch(() => {
          // Ignore errors for tabs that can't receive messages
        });
      }
    });
  });
  // Extension pages (options) listen on runtime messages instead of polling.
  chrome.runtime.sendMessage(broadcastMessage).catch(() => {});
}

/**
 * Enhanced Remote Config message handler
 *
 * @param message - The message received from the content script
 * @param sender - Chrome runtime message sender information
 * @param sendResponse - Callback function to send response back to sender
 */
