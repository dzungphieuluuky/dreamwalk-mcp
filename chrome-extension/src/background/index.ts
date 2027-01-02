import { assertTransportUrl, isLoopback } from '../../../packages/core-protocol/src/streamable-http';
import { McpCallError, getCallErrorCode } from '../../../packages/core-protocol/src/call-error';
import { ProtocolError } from '../../../packages/core-protocol/src/client';
import { isLocalBrowserTool } from '../../../packages/core-protocol/src/tool-identity';
import { diagnostic, validate, type Reason } from '../../../packages/core-automation/src/diagnostics';
import { installTraceInspector, traces } from '../../../apps/extension/src/background/trace-store';
import { bridgeRequest } from './protocol-service';
import {
  checkMcpServerConnection,
  getActiveServerInfo,
  getLastDiscoveryStatus,
  getMcpDiagnostics,
  getMcpSession,
  isMcpServerConnected,
  normalizeToolsFromPrimitives as normalizeTools,
  onMcpConnectionStatusChange,
  resetMcpConnectionState,
  resolveTransportType,
} from '../mcpclient/index';
import { telemetry, TELEMETRY_ALARM, HEARTBEAT_EVERY_MINUTES } from '../../utils/telemetry';
import { failReason, msBucket, proxyVersion, serverCount, type DropCause } from '../../utils/telemetry-core';
import { browserBridgeStorage, platformForUrl, telemetryStorage } from '@extension/storage';
import { createLogger } from '@extension/shared/lib/logger';
import { executeBrowserTool, getBrowserTools, listTabsRaw, readTabRaw } from './browser-tools';
import { handleContentReady, initCaptureFlow } from './browser-tools/capture';
import { createDaemonEventsClient } from './daemon-events';
import { updateToolEnablement } from './tool-enablement';
import { callEffect } from './processCommand';
import {
  canonicalJson,
  executeGatedToolCall,
  getJobOwner,
  normalizeExecutionScope,
  resolveScopedEnablement,
  sha256Hex,
  type ExecutionMode,
  type ExecutionStatusEntry,
} from './daemon-ledger';
import { isAllowedSidebarHostUrl, resolveServerConfig, validateProxyTokenUpdate } from './connectionLifecycle';
import {
  MAX_CONNECTION_ATTEMPTS,
  activeRemoteScopeKey,
  connectionAttempts,
  getConnectionStatus,
  getConnectionType,
  getLastProxyVersion,
  getPendingConnectReport,
  getServerUrl,
  initializeServerConfig,
  setLastProxyVersion,
  setNextDropCause,
  setPendingConnectReport,
  updateConnectionStatus,
  updateServerConfig,
  waitForInitialization,
  type ConnectionType,
} from './connection-state';
import {
  MANUAL_TOKEN_TTL_MS,
  cachedToolAnnotations,
  consumeManualApprovalToken,
  currentPrimitives as fetchCurrentPrimitives,
  getConnectionRevision,
  hintsFor,
  invalidateToolContext,
  manualApprovalTokens,
  recordToolAnnotations,
} from './tool-registry';
import { categorizeToolError, inFlightToolCalls } from './tool-errors';

chrome.action?.onClicked?.addListener(() => {
  void chrome.runtime.openOptionsPage?.();
});

interface BaseMessage {
  type: string;
  payload?: any;
  origin: 'content' | 'background' | 'popup' | 'options';
  timestamp: number;
  id?: string;
}
type RequestMessage = BaseMessage & { expectResponse?: boolean; target?: string };
type ResponseMessage = Partial<BaseMessage> & {
  success?: boolean;
  error?: string;
  errorCode?: string;
  processingTime?: number;
};
type DiagMeta = NonNullable<Parameters<typeof diagnostic>[3]>;
type McpRouteHandler = (payload: any, sender: chrome.runtime.MessageSender, message: RequestMessage) => Promise<any>;

const logger = createLogger('BACKGROUND');
const HEALTH_ALARM = 'mcp-health-check';
const STATUS_MAX_AGE = 10_000;
const STATUS_WAIT = 4_000;
const SPA_SCOPED_CHAT_URL_RE =
  /^https:\/\/(?:[^/]+\.)?(?:github\.com\/copilot(?:$|[/?#])|(?:x|twitter)\.com\/i\/grok(?:$|[/?#]))/i;
const ALLOWED_TYPES = new Set<ConnectionType>(['streamable-http']);
const BUILTIN_KINDS: Record<string, DiagMeta['toolKind']> = {
  'dreamwalk.read': 'builtin_read',
  'dreamwalk.edit': 'builtin_edit',
  'dreamwalk.sh': 'builtin_sh',
  'dreamwalk.job': 'builtin_job',
};

let mcpToolCount = 0;
let statusRevision = 0;
let lastHealthCheckAt = 0;
let healthCheckInFlight: Promise<boolean> | null = null;
let grantWindowId: number | undefined;
let markConnectionChecked!: () => void;
const connectionChecked = new Promise<void>(resolve => (markConnectionChecked = resolve));

const currentPrimitives = (forceRefresh: boolean) =>
  fetchCurrentPrimitives(forceRefresh, getServerUrl(), getConnectionType());
const superseded = () => ({ isConnected: getConnectionStatus(), message: 'Reconnection superseded' });
const isTopLevelExt = (s: chrome.runtime.MessageSender) =>
  s.id === chrome.runtime.id && (s.frameId === undefined || s.frameId === 0);

async function reconnectSession(uri: string, type: ConnectionType): Promise<void> {
  const session = getMcpSession();
  const resolved = resolveTransportType(uri, type);
  if (session.isConnected()) await session.disconnect();
  await session.connect({ uri, type: resolved });
}

function broadcast(type: string, payload: unknown, includeRuntime = true) {
  const msg: BaseMessage = { type, payload, origin: 'background', timestamp: Date.now() };
  chrome.tabs.query({}, tabs => {
    for (const tab of tabs) {
      if (!tab.id || tab.discarded) continue;
      if (tab.url && !/^https?:\/\//i.test(tab.url)) continue;
      chrome.tabs.sendMessage(tab.id, msg).catch(() => {});
    }
  });
  if (includeRuntime) chrome.runtime.sendMessage(msg).catch(() => {});
}

function buildConnectionSnapshot(isConnected: boolean, error?: string, advance = false) {
  if (advance) statusRevision += 1;
  const serverInfo = getActiveServerInfo();
  const discoveryStatus = getLastDiscoveryStatus();
  return {
    status: (error ? 'error' : isConnected ? 'connected' : 'disconnected') as 'connected' | 'disconnected' | 'error',
    isConnected,
    revision: statusRevision,
    uri: getServerUrl(),
    transport: getConnectionType(),
    error: error || undefined,
    serverInfo: serverInfo ? { ...serverInfo } : undefined,
    discoveryStatus: discoveryStatus ? { ...discoveryStatus } : undefined,
    timestamp: Date.now(),
  };
}

const daemonEvents = createDaemonEventsClient({
  getServerUrl,
  getAuthToken: async () => {
    try {
      const stored = (await chrome.storage.session.get('mcpProxyAuth'))?.mcpProxyAuth as
        { uri?: string; token?: string } | undefined;
      return stored?.uri === getServerUrl() ? stored.token : undefined;
    } catch {
      return undefined;
    }
  },
  checkToolAllowed: async toolName => {
    try {
      const data = await chrome.storage.local.get(['mcp_tool_enablement', 'mcp_tool_preferences_by_scope']);
      const scoped = resolveScopedEnablement(data, 'local:browser');
      if (Array.isArray(scoped)) {
        const byScope = data.mcp_tool_preferences_by_scope as Record<string, unknown> | undefined;
        const initialized = Boolean(byScope && Object.prototype.hasOwnProperty.call(byScope, 'local:browser'));
        if (scoped.length > 0 || initialized) {
          return scoped.includes(toolName);
        }
      }
      return true;
    } catch {
      return false;
    }
  },
  resolveSender: async conversationId => {
    const base = { id: chrome.runtime.id } as chrome.runtime.MessageSender;
    try {
      const tabs = await chrome.tabs.query({});
      const normalizedTarget = conversationId ? normalizeExecutionScope(conversationId) : '';
      let matched = normalizedTarget
        ? tabs.find(t => t.url && normalizeExecutionScope(t.url) === normalizedTarget)
        : undefined;
      if (!matched) {
        matched = tabs.find(t => t.active && t.url && Boolean(platformForUrl(t.url)));
      }
      if (matched) return { ...base, tab: matched };
    } catch {
      // Fallback to extension-only sender if tabs.query fails.
    }
    return base;
  },
  executeBrowserTool,
  onApprovalNeeded: event => {
    broadcast('daemon:approval-needed', event);
  },
});

const broadcastConnectionStatus = (isConnected: boolean, error?: string) => {
  daemonEvents.sync(isConnected);
  broadcast('connection:status-changed', buildConnectionSnapshot(isConnected, error, true));
};

async function syncEnabledToolsToDaemon(enabledTools: string[]) {
  if (!isMcpServerConnected() || !Array.isArray(enabledTools)) return;
  try {
    await getMcpSession().daemon('policy.set', {
      scopeKey: 'global',
      patch: { enabledTools },
    });
  } catch {
    // Best-effort: non-Dreamwalk servers do not expose dreamwalk/daemon.
  }
}

async function broadcastToolsUpdate(mcpTools: any[]) {
  mcpToolCount = mcpTools.length;
  recordToolAnnotations(mcpTools);
  if (getConnectionStatus()) {
    void telemetry.toolsListed(getConnectionType(), mcpTools.length);
    void chrome.storage.local
      .get(['mcp_tool_enablement', 'mcp_tool_preferences_by_scope'])
      .then(data => {
        const scopeKey = activeRemoteScopeKey();
        const scoped = resolveScopedEnablement(data, scopeKey);
        const byScope = data.mcp_tool_preferences_by_scope as Record<string, unknown> | undefined;
        const initialized = Boolean(byScope && scopeKey && Object.prototype.hasOwnProperty.call(byScope, scopeKey));
        if (Array.isArray(scoped) && (scoped.length > 0 || initialized)) {
          const local = resolveScopedEnablement(data, 'local:browser');
          const merged = Array.isArray(local) ? [...new Set([...scoped, ...local])] : scoped;
          return syncEnabledToolsToDaemon(merged);
        }
        return undefined;
      })
      .catch(() => {});
  }
  if (getConnectionStatus() && getPendingConnectReport()) {
    setPendingConnectReport(false);
    const d = getMcpDiagnostics();
    setLastProxyVersion(proxyVersion(d.serverName, d.serverVersion));
    void telemetry.conn.connected({
      transport: getConnectionType(),
      proxyVersion: getLastProxyVersion(),
      tools: mcpTools.length,
      servers: serverCount(mcpTools),
    });
  }
  broadcast('mcp:tool-update', { tools: [...mcpTools, ...(await getBrowserTools())] });
}

function applyStatus(ok: boolean, cause?: DropCause): void {
  if (ok === getConnectionStatus()) return;
  if (!ok) setNextDropCause(cause);
  updateConnectionStatus(ok);
  broadcastConnectionStatus(ok);
  if (!ok) scheduleReconnectAfterDisconnect();
}

function scheduleReconnectAfterDisconnect(uri = getServerUrl(), type: ConnectionType = getConnectionType()): void {
  const { wasStable, nextDelayMs } = connectionAttempts.recordDisconnect();
  if (connectionAttempts.isConnecting) return;
  if (wasStable || nextDelayMs <= 0) {
    tryConnectToServer(uri, type, true).catch(() => {});
  } else {
    connectionAttempts.scheduleDelayedReconnect(nextDelayMs, () => {
      if (!getConnectionStatus() && uri === getServerUrl() && type === getConnectionType()) {
        tryConnectToServer(uri, type, false).catch(() => {});
      }
    });
  }
}

async function initializeExtension() {
  await initializeServerConfig();
  await waitForInitialization();
  updateConnectionStatus(false);
  (async () => {
    try {
      const connected = await tryConnectToServer(getServerUrl(), getConnectionType());
      if (connected || connectionAttempts.isConnecting) return;
      const fallbackConnected = await checkMcpServerConnection();
      if (fallbackConnected) {
        updateConnectionStatus(true);
        broadcastConnectionStatus(true);
        try {
          await broadcastToolsUpdate(normalizeTools(await currentPrimitives(false)));
        } catch (err) {
          logger.warn('[Background] Error broadcasting initial tools:', err);
        }
      }
    } catch {
      updateConnectionStatus(false);
      broadcastConnectionStatus(false);
    }
  })().finally(markConnectionChecked);
}

async function tryConnectToServer(
  uri: string,
  type: ConnectionType = getConnectionType(),
  resetCounter = false,
): Promise<boolean> {
  const attemptId = connectionAttempts.beginAuto(resetCounter);
  if (attemptId === null) return false;
  try {
    const primitives = await fetchCurrentPrimitives(false, uri, type);
    if (!connectionAttempts.isCurrent(attemptId)) return false;
    if (!isMcpServerConnected()) {
      updateConnectionStatus(false);
      broadcastConnectionStatus(false);
      connectionAttempts.finish(attemptId);
      scheduleReconnectAfterDisconnect(uri, type);
      return false;
    }
    updateConnectionStatus(true);
    broadcastConnectionStatus(true);
    try {
      await broadcastToolsUpdate(normalizeTools(primitives));
    } catch (err) {
      logger.warn('[Background] Error broadcasting tools after connection:', err);
    }
    connectionAttempts.markConnected(attemptId);
    return true;
  } catch (error: any) {
    if (!connectionAttempts.isCurrent(attemptId)) return false;
    const category = categorizeToolError(error instanceof Error ? error : new Error(String(error)));
    logger.warn(`MCP server connection failed (${category.category}): ${error?.message || String(error)}`);
    void telemetry.conn.connectFailed({
      transport: type,
      message: error?.message,
      attempt: connectionAttempts.attempts,
    });
    if (category.isConnectionError) {
      updateConnectionStatus(false);
      broadcastConnectionStatus(false);
    }
    if (connectionAttempts.attempts < MAX_CONNECTION_ATTEMPTS) {
      connectionAttempts.scheduleRetry(attemptId, Math.min(5000 * connectionAttempts.attempts, 15000), () => {
        if (!getConnectionStatus() && uri === getServerUrl() && type === getConnectionType()) {
          tryConnectToServer(uri, type).catch(() => {});
        }
      });
    } else {
      connectionAttempts.finish(attemptId);
    }
    return false;
  }
}

async function reconnectAndSync(
  uri: string,
  type: ConnectionType,
  attemptId: number,
  opts: { withTimeout?: boolean; warnOnError?: boolean } = {},
): Promise<{ isConnected: boolean; message?: string; error?: string }> {
  let markedConnected = false;
  try {
    const connect = reconnectSession(uri, type);
    await (opts.withTimeout
      ? Promise.race([
          connect,
          new Promise<void>((_, rej) =>
            setTimeout(() => rej(new Error('Reconnection timeout after 20 seconds')), 20_000),
          ),
        ])
      : connect);
    if (!connectionAttempts.isCurrent(attemptId)) return superseded();
    const isConnected = await checkMcpServerConnection();
    if (!connectionAttempts.isCurrent(attemptId)) return superseded();
    updateConnectionStatus(isConnected);
    if (isConnected) setPendingConnectReport(true);
    broadcastConnectionStatus(isConnected);
    if (isConnected) {
      try {
        const primitives = await fetchCurrentPrimitives(true, uri, type);
        if (!connectionAttempts.isCurrent(attemptId)) return superseded();
        await broadcastToolsUpdate(normalizeTools(primitives));
      } catch (err) {
        logger.warn('[Background] Error fetching tools after reconnect:', err);
      }
      if (connectionAttempts.isCurrent(attemptId)) {
        connectionAttempts.markConnected(attemptId);
        markedConnected = true;
        if (!getConnectionStatus() || !isMcpServerConnected()) {
          updateConnectionStatus(false);
          broadcastConnectionStatus(false);
          scheduleReconnectAfterDisconnect(uri, type);
        }
      }
    }
    return { isConnected, message: 'Reconnection completed' };
  } catch (error) {
    if (!connectionAttempts.isCurrent(attemptId)) return superseded();
    if (opts.warnOnError) logger.warn('[Background] Async reconnect after config update failed:', error);
    else logger.error('[Background] Force reconnect failed:', error);
    const errorMessage = error instanceof Error ? error.message : String(error);
    void telemetry.conn.connectFailed({ transport: type, message: errorMessage, attempt: 1 });
    const isConnected = await checkMcpServerConnection();
    if (!connectionAttempts.isCurrent(attemptId)) return superseded();
    updateConnectionStatus(isConnected);
    broadcastConnectionStatus(isConnected, errorMessage);
    return { isConnected, error: errorMessage };
  } finally {
    if (!markedConnected) connectionAttempts.finish(attemptId, true);
  }
}

onMcpConnectionStatusChange(event => {
  if (event.dropped) applyStatus(false, 'call_lost');
});

function checkHealth(): Promise<boolean> {
  healthCheckInFlight ??= checkMcpServerConnection()
    .then(ok => {
      lastHealthCheckAt = Date.now();
      applyStatus(ok, getMcpDiagnostics().lastHealthFailure === 'timeout' ? 'health_timeout' : 'health_unreachable');
      return ok;
    })
    .finally(() => {
      healthCheckInFlight = null;
    });
  return healthCheckInFlight;
}

async function getFreshConnectionStatus(): Promise<boolean> {
  await waitForInitialization();
  if (connectionAttempts.isConnecting || Date.now() - lastHealthCheckAt < STATUS_MAX_AGE) return getConnectionStatus();
  return Promise.race([
    checkHealth(),
    new Promise<boolean>(r => setTimeout(() => r(getConnectionStatus()), STATUS_WAIT)),
  ]);
}

async function runPeriodicHealthCheck(): Promise<void> {
  await waitForInitialization();
  if (connectionAttempts.isConnecting) return;
  const wasConnected = getConnectionStatus();
  const isConnected = await checkHealth();
  if (isConnected && !wasConnected) {
    try {
      await broadcastToolsUpdate(normalizeTools(await currentPrimitives(true)));
    } catch (err) {
      logger.warn('[Background] Error broadcasting tools after status change:', err);
    }
  }
  if (!isConnected && !connectionAttempts.isConnecting)
    tryConnectToServer(getServerUrl(), getConnectionType(), true).catch(() => {});
}

const ensureAlarm = (name: string, periodInMinutes: number) =>
  chrome.alarms.get(name).then(a => {
    if (!a) void chrome.alarms.create(name, { periodInMinutes });
  });
const telemetryTick = () =>
  connectionChecked.then(() =>
    telemetry.tick({ connected: getConnectionStatus(), transport: getConnectionType(), tools: mcpToolCount }),
  );

ensureAlarm(HEALTH_ALARM, 0.5);
ensureAlarm(TELEMETRY_ALARM, HEARTBEAT_EVERY_MINUTES);
chrome.alarms.onAlarm.addListener(a => {
  if (a.name === HEALTH_ALARM) void runPeriodicHealthCheck();
  if (a.name === TELEMETRY_ALARM) void telemetryTick();
});

for (const ev of ['unhandledrejection', 'error'] as const) {
  self.addEventListener(ev, event => {
    logger.error(
      `Service worker ${ev}:`,
      ev === 'error' ? (event as ErrorEvent).error : (event as PromiseRejectionEvent).reason,
    );
    void telemetry.error('sw_unhandled');
  });
}

chrome.runtime.onInstalled.addListener(async details => {
  void telemetry.installed(details.reason, details.previousVersion);
  const version = chrome.runtime.getManifest().version;
  if (details.reason === 'install') {
    await chrome.storage.local.set({ installDate: new Date().toISOString(), version });
  } else if (details.reason === 'update') {
    const previousVersion = details.previousVersion || 'unknown';
    await chrome.storage.local.set({ version, previousVersion, lastUpdateDate: new Date().toISOString() });
    setTimeout(() => {
      chrome.tabs.query({}, tabs => {
        for (const tab of tabs) {
          if (tab.id) {
            chrome.tabs
              .sendMessage(tab.id, {
                type: 'app:version-updated',
                data: { oldVersion: previousVersion, newVersion: version, timestamp: Date.now() },
              })
              .catch(() => {});
          }
        }
      });
    }, 1000);
  }
});

chrome.runtime.onStartup.addListener(() => {
  initializeExtension().catch(err => logger.error('Error initializing on startup:', err));
});
initializeExtension().catch(err => {
  logger.error('Error during extension initialization:', err);
  markConnectionChecked();
});

void telemetryTick();
void telemetry.setUninstallUrl();
telemetryStorage.subscribe(() => void telemetry.setUninstallUrl());
initCaptureFlow();
installTraceInspector();

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes['browser-bridge-settings']) return;
  const oldVal = changes['browser-bridge-settings'].oldValue as
    { browserToolsEnabled?: boolean; browserControlEnabled?: boolean } | undefined;
  const newVal = changes['browser-bridge-settings'].newValue as
    { browserToolsEnabled?: boolean; browserControlEnabled?: boolean } | undefined;
  if (
    oldVal &&
    newVal &&
    oldVal.browserToolsEnabled === newVal.browserToolsEnabled &&
    oldVal.browserControlEnabled === newVal.browserControlEnabled
  ) {
    return;
  }
  (async () => {
    await waitForInitialization();
    let mcpTools: any[] = [];
    if (isMcpServerConnected()) {
      try {
        mcpTools = normalizeTools(await currentPrimitives(false));
      } catch (err) {
        logger.warn('[Background] Could not refresh MCP tools on settings change:', err);
      }
    }
    await broadcastToolsUpdate(mcpTools);
  })().catch(err => logger.error('[Background] Error broadcasting tools on settings change:', err));
});

chrome.permissions.onAdded.addListener(p => {
  if (p.origins?.includes('<all_urls>')) {
    void browserBridgeStorage.set(s => ({ ...s, browserToolsEnabled: true, browserControlEnabled: true }));
  }
});

const guardrailKey = (tabId: number) => `commandGuardrailOn:${tabId}`;
chrome.tabs.onRemoved.addListener(tabId => void chrome.storage.session.remove(guardrailKey(tabId)));
chrome.tabs?.onUpdated?.addListener?.((tabId, info) => {
  if (info.url && SPA_SCOPED_CHAT_URL_RE.test(info.url)) {
    void chrome.scripting?.executeScript?.({ target: { tabId }, files: ['content/index.iife.js'] }).catch(() => {});
  }
});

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

async function openAccessWindow(page: '#consent' | '#grant', tab?: chrome.tabs.Tab) {
  if (grantWindowId !== undefined) {
    try {
      await chrome.windows.update(grantWindowId, { focused: true });
      return;
    } catch {
      grantWindowId = undefined;
    }
  }
  const width = 420,
    height = 280;
  const parent = tab ? await chrome.windows.get(tab.windowId) : undefined;
  const left = parent?.left !== undefined ? Math.round(parent.left + ((parent.width ?? width) - width) / 2) : undefined;
  const top = parent?.top !== undefined ? Math.round(parent.top + ((parent.height ?? height) - height) / 3) : undefined;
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
}

const mapErrorCode = (unknownReason: string | undefined, msg: string): DiagMeta['errorCode'] =>
  unknownReason === 'timeout'
    ? 'TIMEOUT'
    : unknownReason === 'transport_lost'
      ? 'TRANSPORT_LOST'
      : /\b401\b/.test(msg)
        ? 'HTTP_401'
        : /\b404\b/.test(msg)
          ? 'HTTP_404'
          : /\b5\d\d\b/.test(msg)
            ? 'HTTP_5XX'
            : 'UNKNOWN';

const mapToolErrorCode = (text: string): DiagMeta['errorCode'] =>
  text.includes('EDIT_UNKNOWN_SNAPSHOT')
    ? 'EDIT_UNKNOWN_SNAPSHOT'
    : text.includes('EDIT_STALE_SNAPSHOT')
      ? 'EDIT_STALE_SNAPSHOT'
      : text.includes('EDIT_UNSEEN_RANGE')
        ? 'EDIT_UNSEEN_RANGE'
        : 'TOOL_ERROR';

const METRIC_KINDS = new Set(['model_call', 'llm_turn', 'delivery', 'local_tool', 'policy_block']);
const measureMetricChars = (v: unknown): number => {
  if (v == null) return 0;
  if (typeof v === 'string') return v.length;
  try {
    return JSON.stringify(v)?.length ?? 0;
  } catch {
    return 0;
  }
};
function forwardClientMetric(event: unknown, sender?: chrome.runtime.MessageSender): void {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return;
  const raw = event as Record<string, unknown>;
  if (typeof raw.kind !== 'string' || !METRIC_KINDS.has(raw.kind)) return;
  let site = typeof raw.site === 'string' && raw.site ? raw.site : undefined;
  if (!site && sender?.tab?.url) {
    try {
      site = new URL(sender.tab.url).hostname;
    } catch {
      site = undefined;
    }
  }
  void getMcpSession().sendMetrics(site && raw.site !== site ? { ...raw, site } : { ...raw });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const type = message.type;
  if (type === 'mcp:load-google-ai-mode') {
    if (sender.id !== chrome.runtime.id) return false;
    const tabId = sender.tab?.id;
    if (typeof tabId !== 'number' || !isGoogleAIModeUrl(sender.url ?? sender.tab?.url ?? '')) {
      sendResponse({ ok: false, error: 'Unsupported tab for Google AI Mode loader' });
      return false;
    }
    void chrome.scripting
      .executeScript({
        target: { tabId, ...(typeof sender.frameId === 'number' ? { frameIds: [sender.frameId] } : {}) },
        files: ['content/index.iife.js'],
      })
      .then(
        () => sendResponse({ ok: true }),
        err => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }),
      );
    return true;
  }
  if (type === 'mcp:open-trace') {
    if (sender.id !== chrome.runtime.id) return false;
    const windowId = sender.tab?.windowId;
    const openTab = () => chrome.tabs.create({ url: chrome.runtime.getURL('options/trace.html') });
    void (
      windowId !== undefined && typeof chrome.sidePanel?.open === 'function'
        ? chrome.sidePanel.open({ windowId })
        : openTab()
    ).then(
      () => sendResponse({ ok: true }),
      () =>
        openTab().then(
          () => sendResponse({ ok: true }),
          () => sendResponse({ ok: false }),
        ),
    );
    return true;
  }
  if (type === 'mcp:command-guardrail') {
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
      .then(async enabled => {
        await syncEnabledToolsToDaemon(enabled);
        return enabled;
      })
      .then(
        enabled => sendResponse({ enabled }),
        error => sendResponse({ error: String(error) }),
      );
    return true;
  }
  if (type === 'mcp:trace') {
    if (sender.id === chrome.runtime.id && sender.tab?.id !== undefined && typeof message.event?.turnId === 'string') {
      traces.append(sender.tab.id, message.event);
    }
    sendResponse({ ok: true });
    return false;
  }
  if (type === 'mcp:metrics') {
    if (sender.id === chrome.runtime.id) forwardClientMetric(message.event, sender);
    sendResponse({ ok: true });
    return false;
  }
  if (type === 'mcp:protocol') {
    void bridgeRequest(message, sender).then(
      value => sendResponse({ ok: true, value }),
      error => sendResponse({ ok: false, error: String(error) }),
    );
    return true;
  }
  if (type === 'browser-bridge:content-ready') {
    handleContentReady(sender, sendResponse);
    return true;
  }
  if (type === 'browser-bridge:list-tabs') {
    if (!isTopLevelExt(sender)) return false;
    (async () => {
      const { browserToolsEnabled, domainDenylist } = await browserBridgeStorage.get();
      if (!browserToolsEnabled)
        return sendResponse({ success: false, error: 'Browser tools are disabled in Dreamwalk settings.' });
      const [tabs, hasAllUrls] = await Promise.all([
        listTabsRaw(domainDenylist),
        chrome.permissions.contains({ origins: ['<all_urls>'] }),
      ]);
      sendResponse({ success: true, tabs, senderTabId: sender.tab?.id, hasAllUrls });
    })().catch(e => sendResponse({ success: false, error: String(e) }));
    return true;
  }
  if (type === 'browser-bridge:get-tab-content') {
    if (!isTopLevelExt(sender)) return false;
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
    return true;
  }
  if (type === 'telemetry:consent-needed') {
    (async () => {
      const perms = (await chrome.permissions.getAll()) as { data_collection?: string[] };
      const { consentPromptDismissed } = await chrome.storage.local.get('consentPromptDismissed');
      sendResponse({
        needed: Boolean(
          perms.data_collection &&
          !perms.data_collection.includes('technicalAndInteraction') &&
          (await telemetryStorage.get()).enabled &&
          !consentPromptDismissed,
        ),
      });
    })().catch(() => sendResponse({ needed: false }));
    return true;
  }
  if (type === 'telemetry:consent-dismiss') {
    void chrome.storage.local.set({ consentPromptDismissed: true });
    return false;
  }
  if (type === 'browser-bridge:request-access' || type === 'telemetry:request-consent') {
    void openAccessWindow(type === 'telemetry:request-consent' ? '#consent' : '#grant', sender.tab).catch(e =>
      logger.warn('[Background] Could not open access window:', e),
    );
    return false;
  }
  if (type === 'telemetry' && sender.tab) {
    const where = sender.url ?? sender.tab.url;
    if (['auto_execute', 'chip', 'sidebar'].includes(message.feature)) void telemetry.record(message.feature, where);
    else if (message.feature === 'instructions') void telemetry.instructions(where);
    else if (message.feature === 'card') void telemetry.card(where);
    else if (message.feature === 'setup_copy') void telemetry.setupCopied(where);
    return false;
  }
  if (type === 'mcp:mint-manual-approval') {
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
    for (const [k, v] of manualApprovalTokens) if (v.expiresAt <= now) manualApprovalTokens.delete(k);
    const token = crypto.randomUUID();
    manualApprovalTokens.set(token, {
      tabId: sender.tab.id,
      toolName,
      args: canonicalJson(message.payload?.args ?? {}),
      mode: message.payload?.mode === 'rerun' ? 'rerun' : 'manual',
      confirmUnknown: message.payload?.confirmUnknown === true,
      expiresAt: now + MANUAL_TOKEN_TTL_MS,
    });
    sendResponse({ ok: true, token });
    return false;
  }
  if (typeof type === 'string' && type.startsWith('mcp:')) {
    void dispatchRoute(message, sender, sendResponse);
    return true;
  }
  return false;
});

const withSessionRoots = async (
  payload: unknown,
  sender: chrome.runtime.MessageSender,
  mutate?: { op: 'session.addRoot' | 'session.removeRoot'; root: string },
) => {
  if (sender.id !== chrome.runtime.id) {
    throw new Error(mutate ? 'Unauthorized session roots update' : 'Unauthorized session roots request');
  }
  const { scopeUrl } = (payload ?? {}) as { scopeUrl?: string };
  const effectiveScopeUrl = normalizeExecutionScope(
    typeof scopeUrl === 'string' && scopeUrl ? scopeUrl : (sender.tab?.url ?? sender.url ?? 'extension://internal'),
  );
  const serverUrl = getServerUrl();
  const session = getMcpSession();
  if (!isMcpServerConnected()) {
    await session.connect({ uri: serverUrl, type: resolveTransportType(serverUrl, getConnectionType()) });
  }
  if (mutate) {
    await session.daemon(mutate.op, { conversationId: effectiveScopeUrl, root: mutate.root });
  }
  const res = await session.daemon('session.get', { conversationId: effectiveScopeUrl });
  const mountedRoots = Array.isArray(res?.mountedRoots) ? (res.mountedRoots as string[]) : [];
  const defaultMountedRoots = Array.isArray(res?.defaultMountedRoots) ? (res.defaultMountedRoots as string[]) : [];
  const effectiveRoots = Array.isArray(res?.effectiveRoots)
    ? (res.effectiveRoots as string[])
    : mountedRoots.length > 0
      ? mountedRoots
      : defaultMountedRoots;
  return { conversationId: effectiveScopeUrl, mountedRoots, defaultMountedRoots, effectiveRoots };
};

const loopSession = crypto.randomUUID();
const MCP_ROUTES: Record<string, McpRouteHandler> = {
  'mcp:call-tool': async (payload, sender) => {
    const { toolName, args, adapterName, idempotencyKey, manualApprovalToken, scopeUrl } = payload as {
      toolName: string;
      args: Record<string, any>;
      adapterName?: string;
      idempotencyKey?: string;
      manualApprovalToken?: string;
      scopeUrl?: string;
    };
    if (!toolName) throw new Error('Tool name is required');
    const effectiveScopeUrl =
      typeof scopeUrl === 'string' && scopeUrl ? scopeUrl : (sender.url ?? sender.tab?.url ?? 'extension://internal');
    const isBrowserTool = isLocalBrowserTool(toolName);
    const connType = getConnectionType();
    const providerKey = isBrowserTool ? 'local:browser' : `${connType}:${normalizeExecutionScope(getServerUrl())}`;
    const senderKey = sender.tab?.id != null ? `tab:${sender.tab.id}` : (sender.url ?? 'ext');
    const syncKey = idempotencyKey
      ? `${senderKey}:${providerKey}:${normalizeExecutionScope(effectiveScopeUrl)}:${toolName}:${idempotencyKey}:${canonicalJson(args || {})}`
      : null;
    const context = validate((payload as { diagnostic?: unknown }).diagnostic);
    const toolKind: DiagMeta['toolKind'] = isBrowserTool ? 'browser' : (BUILTIN_KINDS[toolName] ?? 'external');
    const transport: DiagMeta['transport'] = isBrowserTool
      ? 'local'
      : ALLOWED_TYPES.has(connType)
        ? connType
        : undefined;
    const observe = (reason: Reason, start?: number, meta?: DiagMeta) => {
      if (context && sender.tab?.id !== undefined) {
        traces.append(
          sender.tab.id,
          diagnostic(context, reason, start === undefined ? undefined : Math.round(performance.now() - start), meta),
        );
      }
    };
    const revision = getConnectionRevision();
    const tokenInfo = consumeManualApprovalToken(manualApprovalToken, sender.tab?.id, toolName, args);
    if (manualApprovalToken !== undefined && !tokenInfo.valid) {
      observe('denied', undefined, { subReason: 'token_invalid', toolKind });
      throw new McpCallError(
        'invalid_manual_approval',
        'Invalid or expired manual approval. Review the call and click Run again.',
      );
    }
    const inFlight = syncKey ? inFlightToolCalls.get(syncKey) : undefined;
    if (inFlight) {
      observe('duplicate');
      return inFlight;
    }

    const isOptionsSender = Boolean(sender.url?.startsWith(chrome.runtime.getURL('options/')));
    const derivedAutomated = !(isOptionsSender || tokenInfo.valid);
    const effectiveMode: ExecutionMode = isOptionsSender ? 'manual' : tokenInfo.valid ? tokenInfo.mode : 'automatic';
    const where = sender.url ?? sender.tab?.url;
    const callStart = Date.now();
    const callCtx = () => ({
      transport: getConnectionType(),
      proxy_version: getLastProxyVersion(),
      duration: msBucket(Date.now() - callStart),
    });
    let dispatchStart = 0;

    const execution = executeGatedToolCall<any>({
      toolName,
      args,
      scopeUrl: effectiveScopeUrl,
      providerKey,
      idempotencyKey,
      effectiveMode,
      derivedAutomated,
      isOptionsSender,
      confirmUnknown: tokenInfo.confirmUnknown,
      bridgeMode: connType,
      tabId: sender.tab?.id,
      resolveHints: async () => {
        if (!isBrowserTool && !cachedToolAnnotations.has(toolName)) {
          try {
            recordToolAnnotations(normalizeTools(await currentPrimitives(false)));
          } catch {
            /* fail closed */
          }
        }
        return {
          hints: hintsFor(toolName),
          gateArgs: cachedToolAnnotations.has(toolName) ? args : undefined,
          availableTools: isBrowserTool ? undefined : [...cachedToolAnnotations.keys()],
        };
      },
      commandGuardrail: derivedAutomated ? () => commandGuardrail(sender) : undefined,
      isStale: isBrowserTool ? undefined : () => revision !== getConnectionRevision(),
      onDeny: (reason, subReason) => {
        observe(
          reason,
          undefined,
          subReason
            ? {
                subReason: subReason as DiagMeta['subReason'],
                toolKind,
                transport,
                ...(subReason === 'connection_changed' ? { revision } : {}),
              }
            : undefined,
        );
        forwardClientMetric(
          {
            kind: 'policy_block',
            name: toolName,
            ...(adapterName ? { adapter: adapterName } : {}),
            reason,
            ...(subReason ? { subReason } : {}),
          },
          sender,
        );
      },
      onAllowed: () => {
        observe('allowed', undefined, { toolKind });
        dispatchStart = performance.now();
        observe(isBrowserTool ? 'local' : 'dispatch', undefined, { toolKind, transport, revision });
      },
      dispatch: async executionMeta => {
        if (isBrowserTool) return executeBrowserTool(toolName, args || {}, sender);
        let site: string | undefined;
        try {
          site = sender?.tab?.url ? new URL(sender.tab.url).hostname : undefined;
        } catch {
          site = undefined;
        }
        const serverUrl = getServerUrl();
        const callMeta: Record<string, unknown> = {
          ...(site ? { 'dreamwalk/site': site } : {}),
          ...executionMeta,
        };
        if (isLoopback(new URL(serverUrl))) {
          const normalizedScope = normalizeExecutionScope(effectiveScopeUrl);
          callMeta['dreamwalk/loopScope'] = await sha256Hex(loopSession + ':' + senderKey + ':' + normalizedScope);
          callMeta['dreamwalk/conversationScope'] = await sha256Hex(senderKey + ':' + normalizedScope);
          if (toolName === 'dreamwalk.job' || (toolName === 'dreamwalk.sh' && args?.background === true)) {
            callMeta['dreamwalk/jobOwner'] = await getJobOwner(JSON.stringify([serverUrl, senderKey, normalizedScope]));
          }
          if (idempotencyKey) {
            callMeta['dreamwalk/executionKey'] = await sha256Hex(
              senderKey + ':' + providerKey + ':' + normalizedScope + ':' + idempotencyKey,
            );
          }
          callMeta['dreamwalk/manual'] = !derivedAutomated;
        }
        const session = getMcpSession();
        await session.connect({ uri: serverUrl, type: resolveTransportType(serverUrl, getConnectionType()) });
        if (!getConnectionStatus() && session.isConnected()) {
          updateConnectionStatus(true);
          broadcastConnectionStatus(true);
        }
        return session.callTool(
          toolName,
          args || {},
          adapterName,
          () => {
            observe('lost', dispatchStart, { toolKind, transport, errorCode: 'TRANSPORT_LOST', revision });
          },
          callMeta,
        );
      },
      isToolError: callResult => callResult?.isError === true,
      onError: (error, unknownReason) => {
        const msg = error instanceof Error ? error.message : '';
        const reason = failReason(error instanceof Error ? error.message : String(error));
        const errorCode = mapErrorCode(unknownReason, msg);
        const failure =
          unknownReason === 'timeout' ? 'timeout' : unknownReason === 'transport_lost' ? 'lost' : 'unknown';
        observe(isBrowserTool ? 'localError' : failure, dispatchStart, { toolKind, transport, errorCode, revision });
        if (isBrowserTool) {
          forwardClientMetric(
            {
              kind: 'local_tool',
              name: toolName,
              ...(adapterName ? { adapter: adapterName } : {}),
              ok: false,
              durationMs: Date.now() - callStart,
              inputChars: measureMetricChars(args),
              outputChars: 0,
              errorCode,
            },
            sender,
          );
        } else void telemetry.conn.toolCall({ ok: false, reason, ms: Date.now() - callStart });
        void telemetry
          .toolRun(isBrowserTool, false, where)
          .then(() => telemetry.error('tool_failed', where, reason, isBrowserTool ? {} : callCtx()));
      },
      onSettled: (callResult, toolOk) => {
        const text =
          !toolOk && Array.isArray(callResult?.content)
            ? callResult.content.map((c: { text?: string }) => c?.text ?? '').join('\n')
            : '';
        const errorCode = toolOk ? undefined : mapToolErrorCode(text);
        observe(
          isBrowserTool ? (toolOk ? 'localOk' : 'localError') : toolOk ? 'response' : 'toolError',
          dispatchStart,
          {
            toolKind,
            transport,
            ...(errorCode ? { errorCode } : {}),
          },
        );
        if (isBrowserTool) {
          forwardClientMetric(
            {
              kind: 'local_tool',
              name: toolName,
              ...(adapterName ? { adapter: adapterName } : {}),
              ok: toolOk,
              durationMs: Date.now() - callStart,
              inputChars: measureMetricChars(args),
              outputChars: measureMetricChars(callResult),
              ...(errorCode ? { errorCode } : {}),
            },
            sender,
          );
        }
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
      },
    });
    if (!syncKey) return execution;
    inFlightToolCalls.set(syncKey, execution);
    try {
      return await execution;
    } finally {
      inFlightToolCalls.delete(syncKey);
    }
  },

  'mcp:get-execution-status': async (payload, sender) => {
    const { scopeUrl, calls } = payload as {
      scopeUrl?: string;
      calls?: Array<{ callId: string; toolName: string; args?: Record<string, unknown> }>;
    };
    const effectiveScopeUrl =
      typeof scopeUrl === 'string' && scopeUrl ? scopeUrl : (sender.url ?? sender.tab?.url ?? 'extension://internal');
    const validCalls = (Array.isArray(calls) ? calls.slice(0, 50) : []).filter(
      (item): item is { callId: string; toolName: string; args?: Record<string, unknown> } =>
        Boolean(item && typeof item.callId === 'string' && typeof item.toolName === 'string'),
    );
    if (validCalls.length === 0) return { statuses: [] };

    const emptyStatuses = (): ExecutionStatusEntry[] =>
      validCalls.map(item => ({
        callId: item.callId,
        status: 'none',
        mutatingRepeat: false,
        mutatingUnknown: false,
      }));

    try {
      const serverUrl = getServerUrl();
      const connType = getConnectionType();
      const session = getMcpSession();
      if (!isMcpServerConnected()) {
        await session.connect({ uri: serverUrl, type: resolveTransportType(serverUrl, connType) });
      }
      const remoteProviderKey = `${connType}:${normalizeExecutionScope(serverUrl)}`;
      const res = await session.daemon('ledger.status', {
        scopeUrl: effectiveScopeUrl,
        defaultProviderKey: remoteProviderKey,
        calls: validCalls.map(item => ({
          callId: item.callId,
          toolName: item.toolName,
          args: item.args || {},
          providerKey: isLocalBrowserTool(item.toolName) ? 'local:browser' : remoteProviderKey,
          mutating: callEffect(item.toolName, item.args, hintsFor(item.toolName)) !== 'readonly',
        })),
      });
      return { statuses: Array.isArray(res?.statuses) ? (res.statuses as ExecutionStatusEntry[]) : emptyStatuses() };
    } catch {
      return { statuses: emptyStatuses() };
    }
  },

  'mcp:promote-execution-scope': async (_payload, sender) => {
    if (sender.id !== chrome.runtime.id || sender.tab?.id == null)
      throw new Error('Unauthorized execution scope promotion');
    return { promoted: 0 };
  },

  'mcp:clear-execution-ledger': async (_payload, sender) => {
    if (
      sender.id !== chrome.runtime.id ||
      sender.tab != null ||
      !(sender.url ?? '').startsWith(chrome.runtime.getURL(''))
    ) {
      throw new Error('Unauthorized execution ledger clear request');
    }
    const serverUrl = getServerUrl();
    const session = getMcpSession();
    if (!isMcpServerConnected()) {
      await session.connect({ uri: serverUrl, type: resolveTransportType(serverUrl, getConnectionType()) });
    }
    await session.daemon('ledger.clear');
    return { ok: true };
  },

  'mcp:resolve-daemon-approval': async (payload, sender) => {
    if (sender.id !== chrome.runtime.id) throw new Error('Unauthorized approval resolution');
    const { id, approved, reason } = payload as { id?: string; approved?: boolean; reason?: string };
    if (typeof id !== 'string' || !id) throw new Error('Approval id is required');
    return daemonEvents.resolveApproval(id, { approved: Boolean(approved), reason });
  },

  'mcp:session-roots-get': async (payload, sender) => withSessionRoots(payload, sender),

  'mcp:session-roots-add': async (payload, sender) => {
    const { root } = (payload ?? {}) as { root?: string };
    if (typeof root !== 'string' || !root.trim()) throw new Error('Workspace root path is required');
    return withSessionRoots(payload, sender, { op: 'session.addRoot', root: root.trim() });
  },

  'mcp:session-roots-remove': async (payload, sender) => {
    const { root } = (payload ?? {}) as { root?: string };
    if (typeof root !== 'string' || !root.trim()) throw new Error('Workspace root path is required');
    return withSessionRoots(payload, sender, { op: 'session.removeRoot', root: root.trim() });
  },

  'mcp:get-connection-status': async () => buildConnectionSnapshot(await getFreshConnectionStatus(), undefined, false),

  'mcp:get-tools': async payload => {
    let mcpTools: any[] = [];
    try {
      if (isMcpServerConnected() || !(connectionAttempts.isWaitingRetry || getConnectionStatus())) {
        mcpTools = normalizeTools(await currentPrimitives(Boolean(payload?.forceRefresh)));
        recordToolAnnotations(mcpTools);
        if (
          !getConnectionStatus() &&
          isMcpServerConnected() &&
          (!connectionAttempts.isConnecting || connectionAttempts.isWaitingRetry)
        ) {
          if (connectionAttempts.isWaitingRetry) connectionAttempts.finish(connectionAttempts.supersede(), true);
          lastHealthCheckAt = Date.now();
          applyStatus(true);
        }
      }
    } catch (error) {
      logger.error('[Background] Error getting tools:', error);
    }
    return [...mcpTools, ...(await getBrowserTools())];
  },

  'mcp:force-reconnect': async () => {
    invalidateToolContext();
    void telemetry.conn.manualReconnect();
    const attemptId = connectionAttempts.supersede();
    broadcastConnectionStatus(false, 'Reconnecting...');
    resetMcpConnectionState();
    return reconnectAndSync(getServerUrl(), getConnectionType(), attemptId, { withTimeout: true });
  },

  'mcp:get-server-config': async () =>
    resolveServerConfig(
      await chrome.storage.local.get<{ mcpServerUrl?: string; mcpConnectionType?: ConnectionType }>([
        'mcpServerUrl',
        'mcpConnectionType',
      ]),
      getConnectionType(),
    ),

  'mcp:update-server-config': async (payload, sender) => {
    if (sender.id !== chrome.runtime.id) throw new Error('Unauthorized sender for server config update');
    const senderUrl = sender.url ?? sender.tab?.url ?? '';
    const isOptionsPage = senderUrl.startsWith(chrome.runtime.getURL('options/'));
    if (
      !isOptionsPage &&
      !isAllowedSidebarHostUrl(senderUrl, chrome.runtime.getManifest?.()?.content_scripts, u =>
        Boolean(platformForUrl(u)),
      )
    ) {
      throw new Error('Server config can only be updated from extension settings or a supported sidebar');
    }
    const { config } = payload;
    if (!config || typeof config.uri !== 'string') throw new Error('Invalid server config: uri is required');
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(config.uri.trim());
    } catch {
      throw new Error('Invalid server config: uri must be a valid URL');
    }
    const normalizedUri = parsedUrl.toString();
    const rawType = config.connectionType;
    const newType: ConnectionType = 'streamable-http';
    if (rawType !== undefined && rawType !== null && rawType !== '') {
      if (typeof rawType !== 'string' || !ALLOWED_TYPES.has(rawType as ConnectionType))
        throw new Error(`Invalid server connectionType: ${String(rawType)}`);
    }
    assertTransportUrl(parsedUrl);
    const tokenAction = validateProxyTokenUpdate({ isOptionsPage, parsedUrl, proxyToken: config.proxyToken });
    if (tokenAction === 'set')
      await chrome.storage.session.set({ mcpProxyAuth: { uri: normalizedUri, token: config.proxyToken as string } });
    else if (tokenAction === 'clear') await chrome.storage.session.remove('mcpProxyAuth');
    await chrome.storage.local.set({ mcpServerUrl: normalizedUri, mcpConnectionType: newType });
    updateServerConfig(normalizedUri, newType);
    broadcast('mcp:server-config-updated', { config: { uri: normalizedUri, connectionType: newType } });
    void telemetry.conn.manualReconnect();
    void reconnectAndSync(normalizedUri, newType, connectionAttempts.supersede(), { warnOnError: true }).catch(err =>
      logger.error('[Background] Unhandled error in async reconnection:', err),
    );
    return { success: true };
  },

  'mcp:heartbeat': async payload => {
    const isConnected = await getFreshConnectionStatus();
    return { timestamp: Date.now(), isConnected, receivedTimestamp: payload.timestamp };
  },
};

async function dispatchRoute(
  message: RequestMessage,
  sender: chrome.runtime.MessageSender,
  sendResponse: (r: ResponseMessage) => void,
) {
  const start = Date.now();
  const type = message.type;
  try {
    if (sender.id !== chrome.runtime.id) {
      throw new Error(`Unauthorized MCP message: ${type}`);
    }
    await waitForInitialization();
    const handler = MCP_ROUTES[type];
    if (!handler) throw new Error(`Unhandled MCP message type: ${type}`);
    const payload = await handler(message.payload || {}, sender, message);
    sendResponse({
      type: `${type}:response`,
      payload,
      success: true,
      timestamp: Date.now(),
      processingTime: Date.now() - start,
      origin: 'background',
      id: message.id,
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    let errorCode = getCallErrorCode(error);
    if (!errorCode && error instanceof ProtocolError)
      errorCode = error.code === -32001 ? 'timeout' : error.code === -32602 ? 'validation_error' : undefined;
    if (!errorCode && /timed? ?out/i.test(msg)) errorCode = 'timeout';
    else if (!errorCode && categorizeToolError(error instanceof Error ? error : new Error(msg)).isConnectionError)
      errorCode = 'connection_error';
    logger.error(`MCP route ${type} failed (${Date.now() - start}ms):`, error);
    sendResponse({
      type: `${type}:response`,
      error: msg,
      ...(errorCode ? { errorCode } : {}),
      success: false,
      timestamp: Date.now(),
      processingTime: Date.now() - start,
      origin: 'background',
      id: message.id,
    });
  }
}
