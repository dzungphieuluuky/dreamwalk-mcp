import { createLogger } from '@extension/shared/lib/logger';
import { getMcpDiagnostics, type TransportType } from '../mcpclient/index';
import { telemetry } from '../../utils/telemetry';
import type { DropCause } from '../../utils/telemetry-core';
import {
  ConnectionAttemptController,
  DEFAULT_CONNECTION_TYPE,
  DEFAULT_STREAMABLE_HTTP_URL,
  defaultServerUrlFor,
  resolveServerConfig,
} from './connectionLifecycle';
import { normalizeConversationKey as normalizeExecutionScope } from '../../../packages/core-automation/src/conversation-scope';
import { invalidateToolContext } from './tool-registry';

export type ConnectionType = TransportType;

export const MAX_CONNECTION_ATTEMPTS = 3;
export const connectionAttempts = new ConnectionAttemptController();

const logger = createLogger('BACKGROUND');

let serverUrl: string = DEFAULT_STREAMABLE_HTTP_URL;
let connectionType: ConnectionType = DEFAULT_CONNECTION_TYPE;
let isConnected = false;
let connectionCount = 0;
let configReadyPromise: Promise<void> | null = null;

// Connection-health telemetry (in memory; a restarted worker records a fresh connect).
let connectedAt = 0;
let pendingConnectReport = false;
let nextDropCause: DropCause | undefined;
let lastProxyVersion = 'unknown';

export function initializeServerConfig(force = false): Promise<void> {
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

export function waitForInitialization(): Promise<void> {
  return initializeServerConfig();
}

export function getServerUrl(): string {
  return serverUrl;
}

export function getConnectionType(): ConnectionType {
  return connectionType;
}

export function activeRemoteScopeKey(): string {
  return `${connectionType}:${normalizeExecutionScope(getServerUrl())}`;
}

export function updateServerConfig(url: string, type?: ConnectionType): void {
  invalidateToolContext();
  serverUrl = url;
  if (type) {
    connectionType = type;
  }
  logger.debug('[Background] Server config updated to:', { url, type: connectionType });
}

export function getConnectionStatus(): boolean {
  return isConnected;
}

export function updateConnectionStatus(status: boolean): void {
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

export function getConnectionCount(): number {
  return connectionCount;
}

export function incrementConnectionCount(): void {
  connectionCount++;
}

export function decrementConnectionCount(): void {
  connectionCount = Math.max(0, connectionCount - 1);
}

export function getPendingConnectReport(): boolean {
  return pendingConnectReport;
}

export function setPendingConnectReport(value: boolean): void {
  pendingConnectReport = value;
}

export function setNextDropCause(cause: DropCause | undefined): void {
  nextDropCause = cause;
}

export function setLastProxyVersion(version: string): void {
  lastProxyVersion = version;
}

export function getLastProxyVersion(): string {
  return lastProxyVersion;
}
