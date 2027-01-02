import { McpCallError, getCallErrorCode, isCallErrorCode } from '../../../../packages/core-protocol/src/call-error';
import {
  normalizeToolRecord,
  supportsHashline,
  type CanonicalTool,
} from '../../../../packages/core-protocol/src/schema-sanitizer';
import {
  coerceToolArgs,
  formatValidationError,
  validateToolArgs,
} from '../../../../packages/core-protocol/src/tool-args';
import { isLocalBrowserTool, toolCapability } from '../../../../packages/core-protocol/src/tool-identity';
import { record, type Context } from '../services/diagnostics';
import { useAppState, type ConnectionSnapshot } from '../stores/appState';
import { resolveToolName as resolveStoredToolName } from '../stores/toolEnablement';
import type { ConnectionStatus, ServerConfig } from '../types/stores';
import { ToolResultError } from '../types/mcp';
import { reportModelCall } from '../services/client-metric';
import { formatToolSignature, getMetaToolSchema, META_TOOLS, runMetaTool, toolResultText } from './metaTools';
import { logMessage } from '../utils/helpers';
import { createLogger } from '@extension/shared/lib/logger';

const logger = createLogger('RuntimeBridge');
const SCHEMA_HINT_TRIGGER = /invalid|requir|schema|argument|parameter|missing|must be|expected/i;
const HEALTH_CHECK_INTERVAL = 30_000;
const HEARTBEAT_INTERVAL = 30_000;

export interface ContextMessage {
  type: string;
  payload?: any;
  origin: 'content' | 'background' | 'popup' | 'options';
  timestamp: number;
  id?: string;
}

export interface CallToolMeta {
  signal?: AbortSignal;
  automated?: boolean;
  modelBatchItem?: boolean;
  manualApprovalToken?: string;
  trace?: Context;
  executionMode?: 'automatic' | 'manual' | 'rerun';
  confirmUnknown?: boolean;
}

export interface RuntimeBridgeContract {
  initialize(): void;
  cleanup(): void;
  send<T = unknown>(type: string, payload?: unknown, timeoutMs?: number): Promise<T>;
  prepareToolArgs(toolName: string, args: Record<string, unknown>): Record<string, unknown>;
  callTool(toolName: string, args: Record<string, unknown>, callId?: string, options?: CallToolMeta): Promise<unknown>;
  getAvailableTools(forceRefresh?: boolean): Promise<CanonicalTool[]>;
  forceReconnect(): Promise<boolean>;
  getServerConfig(): Promise<ServerConfig>;
  updateServerConfig(config: Partial<ServerConfig>): Promise<boolean>;
}

const CONNECTION_ERROR_PATTERNS = [
  /connection refused/i,
  /econnrefused/i,
  /network error/i,
  /server unavailable/i,
  /could not connect/i,
  /connection failed/i,
  /transport error/i,
  /fetch failed/i,
  /chrome runtime error/i,
];

const NON_RETRYABLE_CODES = new Set([
  'validation_error',
  'tool_disabled',
  'approval_required',
  'policy_denied',
  'invalid_manual_approval',
  'duplicate_completed',
  'duplicate_unknown',
  'duplicate_repeat',
]);

function isNonRetryableError(error: Error): boolean {
  const code = getCallErrorCode(error);
  if (code && NON_RETRYABLE_CODES.has(code)) return true;
  const msg = error.message.toLowerCase();
  return (
    msg.includes('extension context invalidated') ||
    msg.includes('chrome runtime not available') ||
    msg.includes('invalid arguments') ||
    msg.includes('permission denied') ||
    msg.includes('blocked by approval policy') ||
    msg.includes('requires manual approval') ||
    msg.includes('is disabled') ||
    msg.includes('is not permitted') ||
    msg.includes('unauthorized') ||
    msg.includes('outcome unknown') ||
    msg.includes('do not retry') ||
    msg.includes('ambiguous')
  );
}

function isControlError(error: unknown, errorMessage: string): boolean {
  const code = getCallErrorCode(error);
  if (code && NON_RETRYABLE_CODES.has(code) && code !== 'validation_error') return true;
  return (
    !code &&
    (errorMessage.includes('requires manual approval') ||
      errorMessage.includes('Already executed:') ||
      errorMessage.includes('Execution outcome unknown:') ||
      errorMessage.includes('Previous execution outcome is unknown') ||
      errorMessage.includes('Repeated model command blocked'))
  );
}

export class RuntimeBridge implements RuntimeBridgeContract {
  private static instance: RuntimeBridge | null = null;
  private initialized = false;
  private isExtensionContextValid = true;
  private lastHealthCheck = 0;
  private heartbeatInterval: ReturnType<typeof setInterval> | null = null;
  private readonly messageListeners = new Map<string, Array<(message: ContextMessage) => void>>();
  private readonly pendingRequests = new Map<
    string,
    { resolve: Function; reject: Function; timeout: ReturnType<typeof setTimeout> }
  >();
  private readonly maxRetries: number;
  private readonly retryDelay: number;

  constructor(config: { maxRetries?: number; retryDelay?: number } = {}) {
    this.maxRetries = config.maxRetries ?? 3;
    this.retryDelay = config.retryDelay ?? 1000;
  }

  get isInitialized(): boolean {
    return this.initialized;
  }

  set isInitialized(value: boolean) {
    this.initialized = value;
  }

  isNonRetryableError(error: Error): boolean {
    return isNonRetryableError(error);
  }

  private readonly chromeListener = (
    message: any,
    sender: chrome.runtime.MessageSender,
    sendResponse: (response?: any) => void,
  ): boolean => {
    try {
      if (!message || typeof message !== 'object') {
        sendResponse({ error: 'Invalid message format' });
        return false;
      }
      if (typeof message.type === 'string' && message.type.startsWith('browser-bridge:')) {
        return false;
      }
      const contextMessage: ContextMessage = {
        type: message.type || message.command || 'unknown',
        payload: message.payload,
        origin: message.origin || this.inferOrigin(sender),
        timestamp: message.timestamp || Date.now(),
        id: message.id,
      };
      if (message.id && this.pendingRequests.has(message.id)) {
        const pending = this.pendingRequests.get(message.id)!;
        clearTimeout(pending.timeout);
        this.pendingRequests.delete(message.id);
        if (message.error || message.success === false) {
          const msg = message.error || 'Unknown error';
          pending.reject(
            isCallErrorCode(message.errorCode) ? new McpCallError(message.errorCode, msg) : new Error(msg),
          );
        } else {
          pending.resolve(message.payload !== undefined ? message.payload : message);
        }
        return false;
      }
      const listeners = this.messageListeners.get(contextMessage.type);
      if (listeners) {
        for (const listener of listeners) {
          try {
            listener(contextMessage);
          } catch (error) {
            logger.error('[RuntimeBridge] Error in message listener:', error);
          }
        }
      }
      if (!message.expectResponse) {
        sendResponse({ received: true, timestamp: Date.now() });
        return false;
      }
      return true;
    } catch (error) {
      logger.error('[RuntimeBridge] Error handling Chrome message:', error);
      sendResponse({ error: error instanceof Error ? error.message : String(error) });
      return false;
    }
  };

  private readonly handleVisibilityChange = () => {
    if (typeof document !== 'undefined' && !document.hidden) {
      this.performHealthCheck();
      if (this.initialized) void this.sendHeartbeat();
    }
  };

  private readonly handleWindowFocus = () => {
    this.performHealthCheck();
  };

  initialize(): void {
    if (this.initialized) return;
    if (!this.validateExtensionContext()) {
      throw new Error('Chrome extension context is not available');
    }
    chrome.runtime.onMessage.addListener(this.chromeListener);
    this.setupMessageListeners();
    this.performHealthCheck();
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.handleVisibilityChange);
    if (typeof window !== 'undefined') window.addEventListener('focus', this.handleWindowFocus);
    this.startHeartbeat();
    this.initialized = true;
    void this.requestInitialState().catch(error => {
      logMessage(
        `[RuntimeBridge] Initial state request failed (non-blocking): ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  private validateExtensionContext(): boolean {
    try {
      if (typeof chrome === 'undefined' || !chrome.runtime?.id || typeof chrome.runtime.sendMessage !== 'function') {
        this.markBridgeInvalid('Chrome runtime API not available');
        return false;
      }
      chrome.runtime.getManifest();
      this.isExtensionContextValid = true;
      useAppState.getState().setBridgeValid(true, null);
      return true;
    } catch (error) {
      this.markBridgeInvalid(error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  private markBridgeInvalid(error: string): void {
    this.isExtensionContextValid = false;
    useAppState.getState().setBridgeValid(false, error);
  }

  private performHealthCheck(): void {
    const now = Date.now();
    if (now - this.lastHealthCheck < HEALTH_CHECK_INTERVAL) return;
    this.lastHealthCheck = now;
    try {
      if (!chrome.runtime?.id) throw new Error('Extension context invalidated');
      if (!this.isExtensionContextValid) {
        this.isExtensionContextValid = true;
        useAppState.getState().setBridgeValid(true, null);
      }
    } catch (error) {
      if (this.isExtensionContextValid) {
        this.markBridgeInvalid(error instanceof Error ? error.message : String(error));
      }
    }
  }

  private inferOrigin(sender: chrome.runtime.MessageSender): ContextMessage['origin'] {
    if (sender.tab) return 'content';
    if (sender.url?.includes('popup.html')) return 'popup';
    if (sender.url?.includes('options.html')) return 'options';
    return 'background';
  }

  private setupMessageListeners(): void {
    this.onMessage('connection:status-changed', message => {
      const payload = message.payload ?? {};
      if (payload.status) this.applyStatusSnapshot(payload);
    });
    this.onMessage('mcp:tool-update', message => {
      const payload = message.payload;
      const tools = Array.isArray(payload) ? payload : Array.isArray(payload?.tools) ? payload.tools : [];
      const normalized = tools
        .map(normalizeToolRecord)
        .filter((t: CanonicalTool | null): t is CanonicalTool => t !== null);
      useAppState.getState().setAvailableTools(normalized);
    });
    this.onMessage('mcp:server-config-updated', message => {
      const config = message.payload?.config;
      if (config) useAppState.getState().setServerConfig(config);
    });
    this.onMessage('mcp:heartbeat-response', message => {
      const { timestamp, isConnected } = message.payload ?? {};
      if (!timestamp) return;
      if (typeof isConnected === 'boolean') {
        const current = useAppState.getState().status;
        const expected: ConnectionStatus = isConnected ? 'connected' : 'disconnected';
        if (current !== expected) {
          this.applyStatusSnapshot({ status: expected, isConnected, timestamp });
        }
      }
      useAppState.getState().setHeartbeat(timestamp);
    });
  }

  private applyStatusSnapshot(
    snapshot: Partial<ConnectionSnapshot> & { status: string; isConnected?: boolean },
    fetchTools = true,
  ): void {
    const normalizedStatus = snapshot.status as ConnectionStatus;
    const previousStatus = useAppState.getState().status;
    const applied = useAppState.getState().applyConnectionSnapshot({
      status: normalizedStatus,
      isConnected: typeof snapshot.isConnected === 'boolean' ? snapshot.isConnected : normalizedStatus === 'connected',
      ...(typeof snapshot.revision === 'number' ? { revision: snapshot.revision } : {}),
      ...(snapshot.uri ? { uri: snapshot.uri } : {}),
      ...(snapshot.transport ? { transport: snapshot.transport } : {}),
      ...(snapshot.error !== undefined ? { error: snapshot.error } : {}),
      ...('serverInfo' in snapshot ? { serverInfo: snapshot.serverInfo } : {}),
      ...('discoveryStatus' in snapshot ? { discoveryStatus: snapshot.discoveryStatus } : {}),
      timestamp: typeof snapshot.timestamp === 'number' ? snapshot.timestamp : Date.now(),
    });
    if (!applied) return;
    if (fetchTools && normalizedStatus === 'connected' && previousStatus !== 'connected') {
      void this.getAvailableTools(true).catch(error => {
        logMessage(
          `[RuntimeBridge] Failed to auto-fetch tools after connection: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }
  }

  private async requestInitialState(): Promise<void> {
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let hadFailure = false;
      try {
        const statusResponse = await this.getCurrentConnectionStatus();
        if (statusResponse) this.applyStatusSnapshot(statusResponse, false);
      } catch {
        hadFailure = true;
      }
      try {
        const config = await this.getServerConfig();
        useAppState.getState().setServerConfig(config);
      } catch {
        hadFailure = true;
      }
      try {
        await this.getAvailableTools(true);
      } catch {
        hadFailure = true;
      }
      if (!hadFailure) return;
      if (attempt < maxAttempts) {
        await new Promise(resolve => setTimeout(resolve, Math.min(1000 * Math.pow(2, attempt - 1), 5000)));
      }
    }
  }

  private readonly handleHeartbeatVisibility = () => {
    if (typeof document !== 'undefined' && document.hidden === false && this.heartbeatInterval !== null) {
      void this.sendHeartbeat();
    }
  };

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatInterval = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden === true) return;
      void this.sendHeartbeat();
    }, HEARTBEAT_INTERVAL);
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.handleHeartbeatVisibility);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatInterval !== null) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
    if (typeof document !== 'undefined')
      document.removeEventListener('visibilitychange', this.handleHeartbeatVisibility);
  }

  private async sendHeartbeat(): Promise<void> {
    try {
      await this.sendMessage('background', 'mcp:heartbeat', { timestamp: Date.now() }, { timeout: 5000 });
    } catch {
      // Background script owns connection state transitions.
    }
  }

  async send<T = unknown>(type: string, payload?: unknown, timeoutMs = 5000): Promise<T> {
    return this.sendMessage('background', type, payload, { timeout: timeoutMs }) as Promise<T>;
  }

  async sendMessage(
    target: 'background' | 'popup' | 'options' | 'content',
    type: string,
    payload?: any,
    options: { timeout?: number; retries?: number } = {},
  ): Promise<any> {
    if (!this.isExtensionContextValid) throw new Error('Extension context is invalid - cannot send message');
    if (!this.initialized) throw new Error('RuntimeBridge not initialized');
    const maxRetries = options.retries ?? this.maxRetries;
    const timeout = options.timeout ?? 5000;
    let lastError: Error | null = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await this.attemptSendMessage(target, type, payload, timeout);
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        if (type === 'mcp:call-tool' || isNonRetryableError(lastError)) throw lastError;
        if (attempt < maxRetries) {
          await new Promise(resolve => setTimeout(resolve, this.retryDelay * Math.pow(2, attempt)));
        }
      }
    }
    throw new Error(`Failed to send message after ${maxRetries} retries: ${lastError?.message}`);
  }

  private attemptSendMessage(
    target: 'background' | 'popup' | 'options' | 'content',
    type: string,
    payload?: any,
    timeout = 5000,
  ): Promise<any> {
    const messageId = `msg_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
    const message: ContextMessage = { type, payload, origin: 'content', timestamp: Date.now(), id: messageId };
    return new Promise((resolve, reject) => {
      const timeoutHandle = setTimeout(() => {
        this.pendingRequests.delete(messageId);
        reject(new Error(`Message timeout after ${timeout}ms for ${type} to ${target}`));
      }, timeout);
      this.pendingRequests.set(messageId, { resolve, reject, timeout: timeoutHandle });
      try {
        if (!chrome.runtime?.sendMessage) throw new Error('Chrome runtime not available');
        const wire =
          target === 'background' ? { ...message, expectResponse: true } : { ...message, target, expectResponse: true };
        chrome.runtime.sendMessage(wire, response => {
          clearTimeout(timeoutHandle);
          this.pendingRequests.delete(messageId);
          if (chrome.runtime.lastError) {
            reject(new Error(`Chrome runtime error: ${chrome.runtime.lastError.message}`));
            return;
          }
          if (!response) {
            resolve(null);
            return;
          }
          if (response.error || response.success === false) {
            const msg = response.error || 'Unknown error';
            reject(isCallErrorCode(response.errorCode) ? new McpCallError(response.errorCode, msg) : new Error(msg));
          } else {
            resolve(response.payload !== undefined ? response.payload : response);
          }
        });
      } catch (error) {
        clearTimeout(timeoutHandle);
        this.pendingRequests.delete(messageId);
        if (error instanceof Error && error.message.includes('Extension context invalidated')) {
          this.markBridgeInvalid(error.message);
        }
        reject(error);
      }
    });
  }

  broadcast(type: string, payload?: any, excludeOrigin?: ContextMessage['origin']): void {
    if (!this.isExtensionContextValid) return;
    try {
      if (!chrome.runtime?.sendMessage) throw new Error('Chrome runtime not available');
      chrome.runtime.sendMessage({
        type,
        payload,
        origin: 'content',
        timestamp: Date.now(),
        broadcast: true,
        excludeOrigin,
      });
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message.includes('Extension context invalidated') ||
          error.message.includes('Chrome runtime not available'))
      ) {
        this.markBridgeInvalid(error.message);
      }
    }
  }

  onMessage(type: string, listener: (message: ContextMessage) => void): () => void {
    const list = this.messageListeners.get(type) ?? [];
    list.push(listener);
    this.messageListeners.set(type, list);
    return () => {
      const current = this.messageListeners.get(type);
      if (!current) return;
      const idx = current.indexOf(listener);
      if (idx > -1) current.splice(idx, 1);
      if (current.length === 0) this.messageListeners.delete(type);
    };
  }

  syncStore(storeName: string, state: any): void {
    this.broadcast('store:sync', { storeName, state });
  }

  async requestStoreState(storeName: string, fromOrigin: ContextMessage['origin'] = 'background'): Promise<any> {
    return this.sendMessage(fromOrigin, 'store:request', { storeName });
  }

  resolveToolName(name: string, trace?: Context): string {
    const tools = useAppState.getState().availableTools;
    try {
      const resolved = META_TOOLS.has(name) ? name : resolveStoredToolName(name, tools);
      const exact = tools.some(t => t.name === name) || META_TOOLS.has(name) || isLocalBrowserTool(name);
      record(trace, resolved !== name ? 'short' : exact ? 'exact' : 'missing');
      return resolved;
    } catch (error) {
      record(trace, 'ambiguous');
      throw error;
    }
  }

  prepareToolArgs(toolName: string, args: Record<string, unknown>): Record<string, unknown> {
    if (META_TOOLS.has(toolName)) return args ?? {};
    const tools = useAppState.getState().availableTools;
    let resolved = toolName;
    try {
      resolved = resolveStoredToolName(toolName, tools);
    } catch {
      // Fall back to raw toolName on ambiguity.
    }
    const tool = tools.find(t => t.name === resolved);
    return tool ? coerceToolArgs(tool, args) : (args ?? {});
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown>,
    callId?: string,
    options?: CallToolMeta,
  ): Promise<any> {
    if (!this.initialized) throw new Error('RuntimeBridge not initialized');
    if (!toolName || typeof toolName !== 'string') throw new Error('Tool name is required and must be a string');
    const trace = options?.trace;
    const automated = options?.automated === true;
    const modelCall =
      options?.modelBatchItem ??
      (options?.executionMode === 'manual' || (automated && options?.executionMode !== 'rerun'));
    const manualApprovalToken = !automated ? options?.manualApprovalToken : undefined;

    if (META_TOOLS.has(toolName)) {
      record(trace, 'local');
      const start = performance.now();
      try {
        const metaTool = getMetaToolSchema(toolName);
        const coercedMetaArgs = metaTool ? coerceToolArgs(metaTool, args) : (args ?? {});
        if (metaTool) {
          const issues = validateToolArgs(metaTool, coercedMetaArgs);
          if (issues.length > 0) {
            if (modelCall) reportModelCall('invalid_args');
            record(trace, 'invalid');
            throw new McpCallError('validation_error', formatValidationError(metaTool, issues));
          }
        }
        if (modelCall) reportModelCall('valid');
        const result = await runMetaTool(
          toolName,
          coercedMetaArgs,
          (name, subArgs, subCallId) => {
            let child: Context | undefined;
            if (trace) {
              child = { ...trace, attemptId: crypto.randomUUID() };
              record(child, 'candidate');
              record(child, 'parsed');
            }
            return this.callTool(name, subArgs, subCallId, { automated, trace: child, modelBatchItem: modelCall });
          },
          { parentCallId: callId, signal: options?.signal },
        );
        if (result?.isError === true) throw new ToolResultError(toolResultText(result), result.structuredContent);
        record(trace, 'localOk', start);
        return result;
      } catch (error) {
        record(trace, 'localError', start);
        throw error;
      }
    }

    toolName = this.resolveToolName(toolName, automated || !manualApprovalToken ? trace : undefined);
    const state = useAppState.getState();
    const tool = state.availableTools.find(t => t.name === toolName);
    const unknown = !tool && !isLocalBrowserTool(toolName);
    if (modelCall && unknown && state.status === 'connected' && state.availableTools.length) {
      reportModelCall('unknown_tool');
    }
    if (!state.isLoadingEnablement && state.availableTools.length > 0 && !state.isToolEnabled(toolName)) {
      record(trace, 'disabled');
      throw new Error(`Tool "${toolName}" is disabled. Enable it in the Dreamwalk sidebar before calling.`);
    }
    if (!state.isLoadingEnablement && state.availableTools.length) record(trace, 'enabled');
    if (!isLocalBrowserTool(toolName) && state.status !== 'connected') {
      record(trace, 'offline');
      throw new Error(`Not connected to MCP server. Current status: ${state.status}. Please check your connection.`);
    }

    const coercedArgs = tool ? coerceToolArgs(tool, args) : (args ?? {});
    const role = toolCapability(toolName, tool?.providerId);
    if (
      (role === 'read' && coercedArgs?.hashline !== undefined) ||
      (role === 'edit' && coercedArgs?.mode === 'hashline')
    ) {
      if (!tool || !supportsHashline(tool)) {
        if (modelCall && !unknown) reportModelCall('invalid_args');
        record(trace, 'invalid');
        throw new Error(`Tool "${toolName}" does not advertise Hashline support. Use the current tool instructions.`);
      }
    }

    if (tool) {
      const issues = validateToolArgs(tool, coercedArgs);
      if (issues.length > 0) {
        if (modelCall) reportModelCall('invalid_args');
        record(trace, 'invalid');
        throw new McpCallError('validation_error', formatValidationError(tool, issues));
      }
    }

    if (modelCall && !unknown) reportModelCall('valid');
    const adapterName = state.activeAdapterName || 'unknown';
    const executionId = state.startToolExecution(toolName, coercedArgs);
    if (state.status === 'connected') record(trace, 'ready');
    const started = performance.now();
    let result: any;
    try {
      const diagnostic = record(trace, 'bridge');
      result = await this.sendMessage(
        'background',
        'mcp:call-tool',
        {
          toolName,
          args: coercedArgs,
          adapterName,
          ...(diagnostic ? { diagnostic } : {}),
          idempotencyKey: callId ?? executionId,
          scopeUrl: globalThis.location?.href ?? '',
          automated,
          ...(options?.executionMode ? { executionMode: options.executionMode } : {}),
          ...(options?.confirmUnknown ? { confirmUnknown: true } : {}),
          ...(manualApprovalToken ? { manualApprovalToken } : {}),
        },
        { timeout: 305_000 },
      );
      record(trace, 'received', started);
    } catch (error) {
      record(trace, 'bridgeError', started);
      const errorMessage = error instanceof Error ? error.message : String(error);
      useAppState.getState().completeToolExecution(executionId, null, 'error', errorMessage);
      if (isControlError(error, errorMessage)) throw error;
      const errorCode = getCallErrorCode(error);
      if (
        errorCode === 'connection_error' ||
        (!errorCode && CONNECTION_ERROR_PATTERNS.some(p => p.test(errorMessage)))
      ) {
        useAppState.getState().setDisconnected(`Tool call failed: ${errorMessage}`);
      }
      const failedTool = useAppState.getState().availableTools.find(x => x.name === toolName);
      if (
        failedTool &&
        !errorMessage.includes('Expected signature:') &&
        (errorCode === 'validation_error' || SCHEMA_HINT_TRIGGER.test(errorMessage))
      ) {
        throw new Error(`${errorMessage}\n\nExpected signature: ${formatToolSignature(failedTool)}`);
      }
      throw error;
    }

    if (result?.isError === true) {
      this.appendSchemaHint(toolName, result);
      const message = toolResultText(result);
      useAppState.getState().completeToolExecution(executionId, result, 'error', message);
      throw new ToolResultError(message, result.structuredContent);
    }
    useAppState.getState().completeToolExecution(executionId, result, 'success');
    return result;
  }

  private appendSchemaHint(toolName: string, result: any): void {
    const code = result?.structuredContent?.code;
    if (typeof code === 'string' && code.startsWith('EDIT_')) return;
    const item = Array.isArray(result?.content)
      ? result.content.find((c: any) => c?.type === 'text' && typeof c.text === 'string')
      : undefined;
    if (!item) return;
    const text: string = item.text;
    if (text.length > 600 || text.includes('Expected signature:') || !SCHEMA_HINT_TRIGGER.test(text)) return;
    const tool = useAppState.getState().availableTools.find(t => t.name === toolName);
    if (!tool) return;
    item.text = `${text}\n\nExpected signature: ${formatToolSignature(tool)}`;
  }

  async getAvailableTools(forceRefresh = false): Promise<CanonicalTool[]> {
    if (!this.initialized) throw new Error('RuntimeBridge not initialized');
    const tools = await this.sendMessage('background', 'mcp:get-tools', { forceRefresh }, { timeout: 10_000 });
    const normalized = (Array.isArray(tools) ? tools : [])
      .map(normalizeToolRecord)
      .filter((t): t is CanonicalTool => t !== null);
    useAppState.getState().setAvailableTools(normalized);
    return normalized;
  }

  async forceReconnect(): Promise<boolean> {
    if (!this.initialized) throw new Error('RuntimeBridge not initialized');
    const state = useAppState.getState();
    state.startReconnecting();
    try {
      const response = await this.sendMessage('background', 'mcp:force-reconnect', {}, { timeout: 25_000 });
      const isConnected = response?.isConnected ?? false;
      if (isConnected) {
        state.setConnected(Date.now());
        try {
          await this.getAvailableTools(true);
        } catch {
          // Non-fatal
        }
      } else {
        state.setDisconnected(response?.error || 'Reconnect attempt failed');
      }
      return isConnected;
    } catch (error) {
      state.setDisconnected(`Reconnect failed: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  }

  async forceConnectionStatusCheck(): Promise<void> {
    if (!this.initialized) throw new Error('RuntimeBridge not initialized');
    try {
      const statusResponse = await this.getCurrentConnectionStatus();
      if (statusResponse) this.applyStatusSnapshot(statusResponse);
    } catch {
      // Best-effort
    }
  }

  async getServerConfig(): Promise<ServerConfig> {
    if (!this.initialized) throw new Error('RuntimeBridge not initialized');
    return this.sendMessage('background', 'mcp:get-server-config', {}, { timeout: 5_000 });
  }

  async getCurrentConnectionStatus(): Promise<ConnectionSnapshot> {
    if (!this.initialized) throw new Error('RuntimeBridge not initialized');
    return this.sendMessage('background', 'mcp:get-connection-status', {}, { timeout: 5_000 });
  }

  async updateServerConfig(config: Partial<ServerConfig>): Promise<boolean> {
    if (!this.initialized) throw new Error('RuntimeBridge not initialized');
    const response = await this.sendMessage('background', 'mcp:update-server-config', { config }, { timeout: 15_000 });
    const success = !!response?.success;
    if (success) useAppState.getState().setServerConfig(config);
    return success;
  }

  getConnectionStatus(): ConnectionStatus {
    return useAppState.getState().status;
  }

  isReady(): boolean {
    return this.initialized;
  }

  cleanup(): void {
    this.stopHeartbeat();
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', this.handleVisibilityChange);
    if (typeof window !== 'undefined') window.removeEventListener('focus', this.handleWindowFocus);
    if (this.initialized && chrome.runtime?.id && typeof chrome.runtime.onMessage?.removeListener === 'function') {
      chrome.runtime.onMessage.removeListener(this.chromeListener);
    }
    for (const [, pending] of this.pendingRequests) {
      clearTimeout(pending.timeout);
      pending.reject(new Error('RuntimeBridge cleanup'));
    }
    this.pendingRequests.clear();
    this.messageListeners.clear();
    this.initialized = false;
  }

  static getInstance(): RuntimeBridge {
    if (!RuntimeBridge.instance) RuntimeBridge.instance = new RuntimeBridge();
    return RuntimeBridge.instance;
  }

  static resetInstance(): void {
    if (RuntimeBridge.instance) {
      RuntimeBridge.instance.cleanup();
      RuntimeBridge.instance = null;
    }
  }
}

export const runtimeBridge = RuntimeBridge.getInstance();
