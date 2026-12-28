import type { ConnectionType } from '../../../types/stores';
import SetupHelp, { proxyCommand } from './SetupHelp';
import type React from 'react';
import { useState, useEffect } from 'react';
import { useAppState, useConnectionStatus, useServerConfig, useAvailableTools } from '../../../stores/appState';
import { runtimeBridge } from '@src/core/runtime-bridge';
import { logMessage } from '@src/utils/helpers';
import { Icon, Card, CardContent } from '../ui';
import { GlassActionButton } from '@/components/liquid-glass/glass-action-button';
import { GlassButton } from '@/components/liquid-glass/glass-button';
import { cn } from '@src/lib/utils';
import { classifyConnectionError } from '@extension/shared/lib/connection-diagnostics';

const STATUS_META: Record<string, { dot: string; label: string; detailLabel: string }> = {
  connected: { dot: 'bg-emerald-500', label: 'Connected', detailLabel: 'Connected' },
  reconnecting: { dot: 'bg-amber-500', label: 'Reconnecting…', detailLabel: 'Reconnecting' },
  disconnected: { dot: 'bg-rose-500', label: 'Disconnected', detailLabel: 'Disconnected' },
  error: { dot: 'bg-rose-500', label: 'Error', detailLabel: 'Error' },
  unknown: { dot: 'bg-slate-400', label: 'Unknown', detailLabel: 'Unknown' },
};
const ICON_BTN = 'h-7 w-7 flex items-center justify-center rounded-md text-slate-500 hover:text-slate-700 hover:bg-slate-100 dark:text-slate-400 dark:hover:text-slate-200 dark:hover:bg-slate-800 transition-colors duration-150 disabled:opacity-50';
const FIELD_CLS = 'w-full h-8 px-2 text-sm border border-slate-300 rounded-md bg-white dark:bg-slate-800 dark:border-slate-700 dark:text-slate-200 focus:outline-none focus:ring-1 focus:ring-indigo-500 focus:border-indigo-500';
const TYPE_INFO: Record<ConnectionType, [string, string, string]> = {
  sse: ['SSE', 'HTTP-based streaming connection (traditional)', 'http://localhost:3006/sse'],
  websocket: ['WebSocket', 'Full-duplex WebSocket connection (faster, more features)', 'ws://localhost:3006/message'],
  'streamable-http': ['Streamable HTTP', 'Advanced HTTP streaming (modern MCP protocol)', 'http://localhost:3006/mcp'],
};
const ERROR_RULES: [RegExp, string][] = [
  [/404|not found/i, 'Server URL not found (404). Please verify your MCP server URL and ensure the server is running.'],
  [/403/, 'Access forbidden (403). Please check server permissions and authentication settings.'],
  [/50[023]/, 'Server error detected. The MCP server may be experiencing issues.'],
  [/Connection refused|ECONNREFUSED/, 'Connection refused. Please verify the MCP server is running at the configured URL.'],
  [/timeout|ETIMEDOUT/i, 'Connection timeout. The server may be slow to respond or unreachable.'],
  [/ENOTFOUND/, 'Server not found. Please check the server URL and your network connection.'],
];

const waitSince = async (start: number, minMs: number) => {
  const rem = minMs - (Date.now() - start);
  if (rem > 0) await new Promise(r => setTimeout(r, rem));
};
const formatErr = (msg: string) => ERROR_RULES.find(([re]) => re.test(msg))?.[1] ?? `Connection failed: ${msg}`;
const detailRow = (label: string, value: React.ReactNode, alignTop = false) => (
  <div className={cn('flex justify-between py-1', alignTop ? 'items-start' : 'items-center')}>
    <span className="font-medium">{label}</span>{value}
  </div>
);

function DiagnosisDetails({ text, uri }: { text: string; uri?: string }) {
  const d = classifyConnectionError(text, { uri });
  return (
    <div className="mt-1">
      <p className="text-xs font-medium">{d.title}</p>
      <p className="mt-0.5 text-[11px] opacity-90">{d.cause}</p>
      <ol className="mt-1 ml-4 list-decimal space-y-0.5 text-[11px]">{d.fixes.map(f => <li key={f}>{f}</li>)}</ol>
      <details className="mt-1"><summary className="cursor-pointer text-[11px] opacity-80">Raw error</summary><p className="text-[11px] break-words opacity-80">{d.raw}</p></details>
    </div>
  );
}

const ServerStatus: React.FC<{ status: string }> = ({ status: initialStatus }) => {
  const { status: connectionStatus, isReconnecting: storeIsReconnecting, error: connectionError, discoveryStatus } = useConnectionStatus();
  const { config: serverConfig, setConfig: setServerConfig } = useServerConfig();
  const { tools: availableTools } = useAvailableTools();
  const backgroundConnectionError = useAppState(s => s.error) || '';

  const [showDetails, setShowDetails] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [isReconnecting, setIsReconnecting] = useState(false);
  const [lastReconnectTime, setLastReconnectTime] = useState('');
  const [serverUri, setServerUri] = useState(serverConfig.uri || '');
  const [connectionType, setConnectionType] = useState<ConnectionType>(serverConfig.connectionType || 'sse');
  const [statusMessage, setStatusMessage] = useState('');
  const [hasBackgroundError, setHasBackgroundError] = useState(false);
  const [isEditingUri, setIsEditingUri] = useState(false);
  const [isEditingConnectionType, setIsEditingConnectionType] = useState(false);
  const [lastErrorMessage, setLastErrorMessage] = useState('');
  const [configFetched, setConfigFetched] = useState(false);

  const status = connectionStatus || initialStatus || 'unknown';
  const meta = STATUS_META[isReconnecting ? 'reconnecting' : status] ?? STATUS_META.unknown;
  const errText = backgroundConnectionError || lastErrorMessage;

  useEffect(() => {
    if (serverConfig.uri && !isEditingUri) setServerUri(serverConfig.uri);
    if (serverConfig.connectionType && !isEditingConnectionType) setConnectionType(serverConfig.connectionType);
  }, [serverConfig.uri, serverConfig.connectionType, isEditingUri, isEditingConnectionType]);

  useEffect(() => {
    const id = setTimeout(() => { runtimeBridge.forceConnectionStatusCheck().catch(e => logMessage(`[ServerStatus] Status check failed: ${e}`)); }, 100);
    return () => clearTimeout(id);
  }, []);

  useEffect(() => {
    if (isReconnecting || storeIsReconnecting) return;
    if (hasBackgroundError) setStatusMessage('Extension background services unavailable. Try reloading the page.');
    else if (status === 'connected') setStatusMessage('MCP Server is connected and ready');
    else if (status === 'disconnected') setStatusMessage('MCP Server is unavailable. Some features will be limited.');
    else if (status === 'error') setStatusMessage(connectionError || 'Error connecting to extension services. Try reloading the page.');
    else setStatusMessage('Checking MCP Server status...');
  }, [status, connectionError, hasBackgroundError, isReconnecting, storeIsReconnecting]);

  useEffect(() => {
    const u1 = useAppState.subscribe(s => ({ status: s.status, error: s.error }), d => {
      setLastErrorMessage(d.error || '');
      if (d.status === 'connected') setLastReconnectTime(new Date().toLocaleTimeString());
    }, { equalityFn: (a, b) => a.status === b.status && a.error === b.error });
    const u2 = useAppState.subscribe(s => ({ valid: s.bridgeValid, error: s.bridgeError }), d => {
      setHasBackgroundError(!d.valid);
      if (!d.valid) setStatusMessage(`Extension context invalidated: ${d.error ?? 'unknown'}`);
    }, { equalityFn: (a, b) => a.valid === b.valid && a.error === b.error });
    return () => { u1(); u2(); };
  }, []);

  useEffect(() => {
    if (configFetched || isEditingUri || isEditingConnectionType) return;
    runtimeBridge.getServerConfig()
      .then(cfg => { setServerUri(cfg?.uri || ''); if (cfg?.connectionType) setConnectionType(cfg.connectionType); })
      .catch(e => { logMessage(`[ServerStatus] Error fetching server config: ${e}`); setHasBackgroundError(true); setServerUri(''); })
      .finally(() => setConfigFetched(true));
  }, [configFetched, isEditingUri, isEditingConnectionType]);

  const handleReconnect = async () => {
    const start = Date.now();
    try {
      setIsReconnecting(true); setStatusMessage('Attempting to reconnect to MCP server...');
      if (hasBackgroundError) { await new Promise(r => setTimeout(r, 2000)); setHasBackgroundError(false); }
      const ok = await runtimeBridge.forceReconnect();
      setLastReconnectTime(new Date().toLocaleTimeString());
      await waitSince(start, 1200);
      if (ok) {
        setStatusMessage('Successfully reconnected to MCP server');
        await runtimeBridge.getAvailableTools(true).catch(e => logMessage(`[ServerStatus] Refresh error: ${e}`));
      } else setStatusMessage('Failed to reconnect to MCP server. Some features will be limited.');
    } catch (error) {
      await waitSince(start, 1200);
      const msg = error instanceof Error ? error.message : String(error);
      setLastErrorMessage(msg); setStatusMessage(formatErr(msg));
    } finally { setIsReconnecting(false); }
  };

  const handleSaveServerConfig = async () => {
    if (hasBackgroundError) throw new Error('Background communication not available');
    const start = Date.now();
    setIsReconnecting(true); setLastReconnectTime(new Date().toLocaleTimeString());
    setStatusMessage('Saving configuration and connecting...'); setLastErrorMessage('');
    try {
      setServerConfig({ uri: serverUri, connectionType });
      await runtimeBridge.updateServerConfig({ uri: serverUri, connectionType });
      setIsEditingUri(false); setIsEditingConnectionType(false);
      const ok = await runtimeBridge.forceReconnect();
      await waitSince(start, 1500);
      if (!ok) {
        const fail = 'Failed to connect to new MCP server';
        setLastErrorMessage(fail); setStatusMessage(fail); throw new Error(fail);
      }
      setStatusMessage('Successfully connected to MCP server');
      await runtimeBridge.getAvailableTools(true).catch(e => logMessage(`[ServerStatus] Refresh error: ${e}`));
      setShowSettings(false);
    } catch (error) {
      await waitSince(start, 1500);
      const msg = error instanceof Error ? error.message : String(error);
      setLastErrorMessage(msg);
      setStatusMessage(msg === 'Failed to connect to new MCP server' ? msg : `Configuration failed: ${msg}`);
      throw error;
    } finally { setIsReconnecting(false); }
  };

  const handleCancelSettings = () => {
    setShowSettings(false); setIsEditingUri(false); setIsEditingConnectionType(false);
    if (serverConfig.uri) setServerUri(serverConfig.uri);
    if (serverConfig.connectionType) setConnectionType(serverConfig.connectionType);
  };

  const partialFailed = status === 'connected'
    ? [discoveryStatus?.resources === 'failed' ? 'resources' : null, discoveryStatus?.prompts === 'failed' ? 'prompts' : null].filter(Boolean)
    : [];

  return (
    <div className="border-b border-slate-200 dark:border-slate-800">
      <div className="px-3 py-2.5 flex items-center justify-between">
        <div className="flex items-center gap-2 min-w-0">
          <span className={cn('w-2 h-2 rounded-full flex-shrink-0', meta.dot, isReconnecting && 'animate-pulse')} />
          <span className="text-sm font-medium text-slate-800 dark:text-slate-200">{meta.label}</span>
          {status === 'connected' && <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">· {availableTools.length} tools</span>}
        </div>
        <div className="flex items-center gap-1">
          <button onClick={handleReconnect} disabled={isReconnecting} className={ICON_BTN} aria-label="Reconnect to server" title="Reconnect to server"><Icon name="refresh" size="sm" className={cn(isReconnecting && 'animate-spin')} /></button>
          <button onClick={() => setShowSettings(v => !v)} className={ICON_BTN} aria-label="Server settings" title="Server settings"><Icon name="settings" size="sm" /></button>
          <button onClick={() => setShowDetails(v => !v)} className={ICON_BTN} aria-label="Show details" title="Show details"><Icon name="info" size="sm" /></button>
        </div>
      </div>

      {(status === 'disconnected' || status === 'error') && (
        <div className="mx-3 mb-2 px-3 py-2 rounded-md bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800/50">
          <p className="text-xs text-rose-700 dark:text-rose-300">{statusMessage}</p>
          {errText && <div className="text-rose-600/90 dark:text-rose-400/90"><DiagnosisDetails text={errText} uri={serverUri} /></div>}
        </div>
      )}
      {partialFailed.length > 0 && (
        <div className="mx-3 mb-2 px-3 py-1.5 rounded-md bg-amber-50 dark:bg-amber-900/10 border border-amber-200/60 dark:border-amber-800/40 text-[11px] text-amber-800 dark:text-amber-300">
          Partial discovery warning: {partialFailed.join(', ')} failed to load.
        </div>
      )}
      {status === 'disconnected' && !hasBackgroundError && <SetupHelp connectionType={connectionType} serverUri={serverUri} />}
      {hasBackgroundError && (
        <div className="mx-3 mb-2 px-3 py-2 rounded-md bg-amber-50 dark:bg-amber-900/10 border border-amber-200/50 dark:border-amber-800/30 flex items-center gap-2">
          <div className="animate-spin w-3 h-3 border border-amber-500 border-t-transparent rounded-full" />
          <span className="text-xs text-amber-700 dark:text-amber-300">Connecting to extension services...</span>
        </div>
      )}

      {showSettings && (
        <div className="mx-3 mb-3 animate-in slide-in-from-top-2 duration-200">
          <Card className="border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-sm"><CardContent className="p-3 text-xs text-slate-700 dark:text-slate-300">
            <div className="mb-3 text-sm font-semibold text-slate-800 dark:text-slate-100">Server Configuration</div>
            <div className="mb-4">
              <label htmlFor="connection-type" className="block mb-2 text-slate-600 dark:text-slate-400 font-medium">Connection Type</label>
              <select id="connection-type" value={connectionType} onChange={e => { setConnectionType(e.target.value as ConnectionType); setIsEditingConnectionType(true); }} onFocus={() => setIsEditingConnectionType(true)} className={FIELD_CLS}>
                <option value="sse">Server-Sent Events (SSE)</option><option value="websocket">WebSocket</option><option value="streamable-http">Streamable HTTP</option>
              </select>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">{TYPE_INFO[connectionType][1]}</p>
            </div>
            <div className="mb-4">
              <label htmlFor="server-uri" className="block mb-2 text-slate-600 dark:text-slate-400 font-medium">Server URI</label>
              <input id="server-uri" type="text" value={serverUri} onChange={e => { setServerUri(e.target.value); setIsEditingUri(true); }} onFocus={() => setIsEditingUri(true)} placeholder={TYPE_INFO[connectionType][2]} className={cn(FIELD_CLS, 'placeholder:text-slate-400 dark:placeholder:text-slate-500')} />
              <details className="mt-2 text-xs text-slate-500 dark:text-slate-400">
                <summary className="text-xs font-medium cursor-pointer">Setup help</summary>
                <div className="mt-2 mb-2"><strong>To start Dreamwalk MCP Proxy:</strong></div>
                <div className="bg-slate-100 dark:bg-slate-800 p-2 rounded-md font-mono text-[11px] border border-slate-200 dark:border-slate-700 break-all">{proxyCommand(connectionType, serverUri)}</div>
                <div className="mt-2 space-y-1">
                  <div>Available transports: <code>streamableHttp</code>, <code>sse</code>, <code>ws</code></div>
                  <div className="p-2 bg-slate-50 dark:bg-slate-800/50 rounded-md border border-slate-200 dark:border-slate-700 space-y-1">
                    <div className="font-medium text-slate-700 dark:text-slate-200">Public Endpoints Supported:</div>
                    <div>• <strong>Zapier:</strong> Public MCP endpoints with CORS enabled</div>
                    <div>• <strong>Composio:</strong> SSE and Streamable HTTP endpoints</div>
                    <div>• <strong>Custom servers:</strong> Any MCP server with CORS headers</div>
                    <div className="pt-1 text-slate-500 dark:text-slate-400"><strong>Note:</strong> WebSocket connections require local servers or proxy due to browser security restrictions.</div>
                  </div>
                </div>
              </details>
            </div>
            <div className="flex justify-end items-center gap-2 overflow-visible pt-1">
              <GlassButton material="tinted" size="sm" className="border border-neutral-300 bg-white text-neutral-900 dark:border-neutral-600 dark:bg-neutral-800 dark:text-neutral-100" onClick={handleCancelSettings}>Cancel</GlassButton>
              <GlassActionButton material="tinted" size="sm" className="bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-900" pendingLabel="Connecting…" successLabel="Connected" errorLabel="Failed — retry" resetAfter={2400} resetKey={`${serverUri}|${connectionType}`} disabled={hasBackgroundError} onAction={handleSaveServerConfig} onActionError={() => {}}>Save & Reconnect</GlassActionButton>
            </div>
            {hasBackgroundError && (
              <div className="mt-3 p-3 bg-rose-50 dark:bg-rose-900/20 rounded-lg border border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200 flex items-center gap-2">
                <Icon name="alert-triangle" size="sm" className="text-rose-600 dark:text-rose-400" /><p className="font-medium">Extension background services unavailable. Try reloading the page.</p>
              </div>
            )}
          </CardContent></Card>
        </div>
      )}

      {showDetails && (
        <div className="mx-3 mb-3 animate-in slide-in-from-top-2 duration-200">
          <Card className="border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-sm"><CardContent className="p-3 text-xs text-slate-700 dark:text-slate-300">
            <div className="mb-3 text-sm font-semibold text-slate-800 dark:text-slate-100">Connection Details</div>
            <div className="space-y-1">
              {detailRow('Status:', <span className={cn('text-[11px] px-1.5 py-0.5 rounded font-medium', status === 'connected' ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/20 dark:text-emerald-400' : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300')}>{meta.detailLabel}</span>)}
              {detailRow('Server URI:', <span className="text-right text-slate-600 dark:text-slate-300 max-w-[200px] break-all">{serverUri || 'Not configured'}</span>, true)}
              {detailRow('Connection Type:', <span className="text-[11px] px-1.5 py-0.5 rounded font-medium bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300">{TYPE_INFO[connectionType][0]}</span>)}
              {detailRow('Last updated:', <span className="text-slate-600 dark:text-slate-300">{new Date().toLocaleTimeString()}</span>)}
              {lastReconnectTime && detailRow('Last reconnect:', <span className="text-slate-600 dark:text-slate-300">{lastReconnectTime}</span>)}
            </div>
            {status === 'disconnected' && (
              <div className="mt-4 p-3 bg-amber-50 dark:bg-amber-900/20 rounded-lg border border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-200 flex items-start gap-2">
                <Icon name="info" size="sm" className="text-amber-600 dark:text-amber-400 mt-0.5" />
                <div>
                  <p className="font-medium mb-2">Troubleshooting tips:</p>
                  <ul className="list-disc ml-4 space-y-1 text-xs">
                    <li>Check if the MCP server is running at the configured URI</li><li>Verify network connectivity to the server</li>
                    <li>Restart the MCP server if needed</li><li>Use the Reconnect button to try again</li>
                  </ul>
                  {errText && <div className="mt-3 p-2 bg-amber-100 dark:bg-amber-800/50 rounded border border-amber-200 dark:border-amber-700"><p className="font-medium text-xs mb-1">Last Error:</p><DiagnosisDetails text={errText} uri={serverUri} /></div>}
                </div>
              </div>
            )}
            {hasBackgroundError && (
              <div className="mt-4 p-3 bg-rose-50 dark:bg-rose-900/20 rounded-lg border border-rose-200 dark:border-rose-800 text-rose-800 dark:text-rose-200 flex items-start gap-2">
                <Icon name="alert-triangle" size="sm" className="text-rose-600 dark:text-rose-400 mt-0.5" />
                <div>
                  <p className="font-medium mb-2">Extension Communication Issue:</p>
                  <ul className="list-disc ml-4 space-y-1 text-xs">
                    <li>Try reloading the current page</li><li>If the issue persists, restart your browser</li><li>You may need to reinstall the extension if problems continue</li>
                  </ul>
                </div>
              </div>
            )}
          </CardContent></Card>
        </div>
      )}
    </div>
  );
};

export default ServerStatus;
