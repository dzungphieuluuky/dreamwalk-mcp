import { LocalBridge } from './LocalBridge';
import { Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useStorage } from '@extension/shared';
import { classifyConnectionError } from '@extension/shared/lib/connection-diagnostics';
import { dashboardUrlFor } from '@extension/shared/lib/dashboard-url';
import {
  AI_PLATFORMS,
  BROWSER_BRIDGE_DEFAULTS,
  browserBridgeStorage,
  normalizeHostname,
  telemetryStorage,
  type BrowserBridgeSettings,
} from '@extension/storage';
import { GlassActionButton } from '@/components/liquid-glass/glass-action-button';
import { GlassButton } from '@/components/liquid-glass/glass-button';
import { Card, Field, inputClass, primaryGlassClass, RadioGroup, SavedTag, secondaryGlassClass, Toggle } from '@src/ui';
import { removeFullAccess, requestDataConsent, requestFullAccess, useDataConsent, useFullAccess } from '@src/access';
import { getConnectionStatus, getServerConfig, updateServerConfig, type ConnectionType } from '@src/mcp';

const caution = 'text-xs leading-relaxed text-amber-700 dark:text-amber-500';

const originOf = (raw: string): string | null => {
  try {
    return new URL(raw.trim()).origin;
  } catch {
    return null;
  }
};

const useSavedFlash = () => {
  const [saved, setSaved] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const flash = useCallback(() => {
    setSaved(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setSaved(false), 1500);
  }, []);
  return { saved, flash };
};

const ToggleRow = ({
  label,
  hint,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  hint?: ReactNode;
  checked: boolean;
  disabled?: boolean;
  onChange: (v: boolean) => void;
}) => (
  <div className="flex items-start justify-between gap-4">
    <Field label={label} hint={hint} />
    <Toggle label={label} checked={checked} disabled={disabled} onChange={onChange} />
  </div>
);

const McpDiagnosisCard = ({ error, uri, transport }: { error: string; uri: string; transport: string }) => {
  const d = classifyConnectionError(error, { uri: uri.trim(), transport });
  return (
    <div
      role="alert"
      className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 dark:border-amber-800/60 dark:bg-amber-900/20">
      <p className="text-xs font-medium text-amber-700 dark:text-amber-300">{d.title}</p>
      <p className="mt-0.5 text-xs text-amber-600 dark:text-amber-400">{d.cause}</p>
      <ol className="ml-4 mt-1 list-decimal space-y-0.5 text-xs text-amber-600 dark:text-amber-400">
        {d.fixes.map(fix => (
          <li key={fix}>{fix}</li>
        ))}
      </ol>
      <details className="mt-1">
        <summary className="cursor-pointer text-xs text-amber-600/80 dark:text-amber-400/80">Raw error</summary>
        <p className="break-words text-xs text-amber-600/80 dark:text-amber-400/80">{d.raw}</p>
      </details>
    </div>
  );
};

const StatusDot = ({ state }: { state: boolean | null }) => (
  <span
    className={
      'inline-block h-2 w-2 shrink-0 rounded-full ' +
      (state === null ? 'bg-neutral-400' : state ? 'bg-green-500' : 'bg-amber-500')
    }
  />
);

const OptionsInner = () => {
  const [windowId, setWindowId] = useState<number>();
  useEffect(() => {
    void chrome.windows.getCurrent().then(current => setWindowId(current.id));
  }, []);
  const settings = useStorage(browserBridgeStorage);
  const telemetrySettings = useStorage(telemetryStorage);
  const { saved, flash } = useSavedFlash();

  const update = useCallback(
    (patch: Partial<BrowserBridgeSettings>) => {
      void browserBridgeStorage.set(s => ({ ...s, ...patch }));
      flash();
    },
    [flash],
  );

  const version = chrome.runtime.getManifest().version;

  /* --- Browser access (<all_urls>) --- */
  const hasAccess = useFullAccess();
  const dataConsent = useDataConsent();
  const [accessNote, setAccessNote] = useState('');

  const allowAccess = async () => {
    setAccessNote('');
    const granted = await requestFullAccess();
    if (!granted) setAccessNote('Access was not allowed. Click Allow access to try again.');
    return granted;
  };

  const revokeAccess = async () => {
    await removeFullAccess();
    update({ browserToolsEnabled: false, browserControlEnabled: false });
  };

  const toggleBrowserTools = async (next: boolean) => {
    if (next && !hasAccess && !(await allowAccess())) return;
    update({ browserToolsEnabled: next });
  };

  /* --- Capture shortcut --- */
  const [shortcut, setShortcut] = useState<string | null>(null);
  useEffect(() => {
    chrome.commands.getAll().then(cmds => setShortcut(cmds.find(c => c.name === 'capture-page')?.shortcut || ''));
  }, []);

  /* --- Denylist --- */
  const [denyInput, setDenyInput] = useState('');
  const addDeny = () => {
    const host = normalizeHostname(denyInput);
    if (!host) return;
    const currentList = Array.isArray(settings.domainDenylist) ? settings.domainDenylist : [];
    if (!currentList.includes(host)) update({ domainDenylist: [...currentList, host] });
    setDenyInput('');
  };

  /* --- MCP server --- */
  const [uri, setUri] = useState('');
  const [proxyToken, setProxyToken] = useState('');
  const savedAuthOriginRef = useRef<string | null>(null);
  const tokenDirtyRef = useRef(false);
  const [ctype, setCtype] = useState<ConnectionType>('sse');
  const [connected, setConnected] = useState<boolean | null>(null);
  const [metricsSupported, setMetricsSupported] = useState(false);
  const statusRevisionRef = useRef<number>(0);
  const [mcpErr, setMcpErr] = useState('');

  useEffect(() => {
    getServerConfig()
      .then(async cfg => {
        const { mcpProxyAuth } = await chrome.storage.session.get<{ mcpProxyAuth?: { uri: string; token: string } }>(
          'mcpProxyAuth',
        );
        if (mcpProxyAuth?.uri === cfg.uri) {
          setProxyToken(mcpProxyAuth.token);
          savedAuthOriginRef.current = originOf(cfg.uri);
          tokenDirtyRef.current = false;
        }
        setUri(cfg.uri);
        setCtype(cfg.connectionType);
      })
      .catch(e => setMcpErr(String(e)));
  }, []);

  useEffect(() => {
    let active = true;
    const applySnapshot = (snapshot?: {
      isConnected?: boolean;
      revision?: number;
      serverInfo?: { metricsSupported?: boolean } | null;
    }) => {
      if (!active || !snapshot || typeof snapshot.isConnected !== 'boolean') return;
      if (typeof snapshot.revision === 'number') {
        if (snapshot.revision < statusRevisionRef.current) return;
        statusRevisionRef.current = snapshot.revision;
      }
      setConnected(snapshot.isConnected);
      setMetricsSupported(snapshot.isConnected && snapshot.serverInfo?.metricsSupported === true);
    };
    const refresh = () =>
      getConnectionStatus()
        .then(s => applySnapshot(s))
        .catch(() => {
          if (active && statusRevisionRef.current === 0) {
            setConnected(null);
            setMetricsSupported(false);
          }
        });
    void refresh();
    const onMessage = (msg: {
      type?: string;
      origin?: string;
      payload?: { isConnected?: boolean; revision?: number; serverInfo?: { metricsSupported?: boolean } | null };
    }) => {
      if (msg?.type === 'connection:status-changed' && (!msg.origin || msg.origin === 'background')) {
        applySnapshot(msg.payload);
      }
    };
    chrome.runtime.onMessage.addListener(onMessage);
    const onStorage = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'local' && (changes.mcpServerUrl || changes.mcpConnectionType)) {
        setMetricsSupported(false);
        void refresh();
      }
    };
    chrome.storage.onChanged.addListener(onStorage);
    return () => {
      active = false;
      chrome.runtime.onMessage.removeListener(onMessage);
      chrome.storage.onChanged.removeListener(onStorage);
    };
  }, []);

  const saveServer = async () => {
    setMcpErr('');
    const nextUri = uri.trim();
    const nextOrigin = originOf(nextUri);
    let tokenToSave = proxyToken.trim();
    if (
      !tokenDirtyRef.current &&
      tokenToSave &&
      savedAuthOriginRef.current &&
      nextOrigin !== savedAuthOriginRef.current
    ) {
      tokenToSave = '';
      setProxyToken('');
    }
    try {
      await updateServerConfig({ uri: nextUri, connectionType: ctype, proxyToken: tokenToSave });
      savedAuthOriginRef.current = tokenToSave ? nextOrigin : null;
      tokenDirtyRef.current = false;
    } catch (e) {
      setMcpErr(e instanceof Error ? e.message : String(e));
      throw e;
    }
  };

  const dashUrl = dashboardUrlFor(uri, { metricsSupported });

  return (
    <div className="min-h-screen bg-neutral-50 text-neutral-900 dark:bg-neutral-950 dark:text-neutral-100">
      <div className="mx-auto flex max-w-[680px] flex-col gap-6 px-5 py-10">
        <header className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <img src="/icon-34.png" alt="" className="h-8 w-8" />
            <div>
              <h1 className="text-lg font-semibold">Dreamwalk MCP</h1>
              <p className="text-xs text-neutral-500 dark:text-neutral-400">Settings · v{version}</p>
            </div>
          </div>
          <SavedTag show={saved} />
        </header>
        <LocalBridge />
        <div className="flex flex-wrap items-center gap-2">
          <GlassButton
            material="tinted"
            size="sm"
            className={secondaryGlassClass}
            onClick={() => {
              if (chrome.sidePanel && windowId !== undefined)
                void chrome.sidePanel
                  .open({ windowId })
                  .catch(() => chrome.tabs.create({ url: chrome.runtime.getURL('options/trace.html') }));
              else void chrome.tabs.create({ url: chrome.runtime.getURL('options/trace.html') });
            }}>
            Open Trace
          </GlassButton>
          <GlassButton
            material="tinted"
            size="sm"
            className={secondaryGlassClass}
            disabled={!dashUrl}
            onClick={() => {
              if (dashUrl) void chrome.tabs.create({ url: dashUrl });
            }}>
            Open Dashboard
          </GlassButton>
        </div>

        {/* 1. Browser access: the Chrome permission first, then what the AI may do with it */}
        <Card
          title="Browser access"
          description="Lets Dreamwalk read your open tabs when you attach them or allow the AI to.">
          <div
            className={
              'flex flex-wrap items-center justify-between gap-3 rounded-lg border px-4 py-3 ' +
              (hasAccess
                ? 'border-green-200 bg-green-50 dark:border-green-900/60 dark:bg-green-950/30'
                : 'border-amber-200 bg-amber-50 dark:border-amber-900/60 dark:bg-amber-950/30')
            }>
            <div className="flex items-center gap-2.5">
              <StatusDot state={hasAccess} />
              <div>
                <p className="text-sm font-medium">
                  {hasAccess === null ? 'Checking…' : hasAccess ? 'Access allowed' : 'Access not allowed'}
                </p>
                <p className="text-xs text-neutral-600 dark:text-neutral-400">
                  {hasAccess
                    ? 'Tabs can be read. Sites in the block list below stay off limits.'
                    : 'Your browser will ask you to confirm. Needed to attach tabs or use browser tools.'}
                </p>
              </div>
            </div>
            {hasAccess ? (
              <GlassButton material="tinted" size="sm" className={secondaryGlassClass} onClick={revokeAccess}>
                Remove access
              </GlassButton>
            ) : (
              <GlassButton
                material="tinted"
                size="sm"
                className={primaryGlassClass}
                onClick={allowAccess}
                disabled={hasAccess === null}>
                Allow access
              </GlassButton>
            )}
          </div>
          {accessNote ? <span className={caution}>{accessNote}</span> : null}

          <ToggleRow
            label="AI can read your tabs"
            hint="Lets the AI list your tabs and read their pages using tools."
            checked={settings.browserToolsEnabled && !!hasAccess}
            onChange={toggleBrowserTools}
          />
          <ToggleRow
            label="AI can control tabs"
            hint={<span className={caution}>Open, close, navigate and focus tabs, not just read them.</span>}
            checked={settings.browserControlEnabled}
            disabled={!settings.browserToolsEnabled || !hasAccess}
            onChange={v => update({ browserControlEnabled: v })}
          />

          <Field label="Blocked sites" hint="The AI can never read or touch these, e.g. mail.google.com.">
            <div className="flex items-center gap-2">
              <input
                className={`${inputClass} min-w-0 flex-1`}
                placeholder="example.com"
                value={denyInput}
                onChange={e => setDenyInput(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addDeny();
                  }
                }}
              />
              <GlassButton material="tinted" size="sm" className={secondaryGlassClass} onClick={addDeny}>
                Add
              </GlassButton>
            </div>
            {settings.domainDenylist.length > 0 ? (
              <ul className="flex flex-wrap gap-2">
                {settings.domainDenylist.map(host => (
                  <li
                    key={host}
                    className="flex items-center gap-1.5 rounded-full bg-neutral-200 py-1 pl-3 pr-1.5 text-xs text-neutral-700 dark:bg-neutral-800 dark:text-neutral-200">
                    {host}
                    <button
                      type="button"
                      aria-label={`Remove ${host}`}
                      className="flex h-4 w-4 items-center justify-center rounded-full text-neutral-500 hover:bg-neutral-300 hover:text-neutral-800 dark:hover:bg-neutral-700 dark:hover:text-neutral-100"
                      onClick={() => update({ domainDenylist: settings.domainDenylist.filter(h => h !== host) })}>
                      ×
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
          </Field>
        </Card>

        {/* 2. MCP server */}
        <Card title="MCP server" description="Where Dreamwalk finds your tools, usually the local proxy.">
          <Field label="Server URL">
            <div className="flex items-center gap-3">
              <input
                className={inputClass}
                placeholder="http://localhost:3006/sse"
                value={uri}
                onChange={e => setUri(e.target.value)}
              />
              <span className="flex items-center gap-1.5 whitespace-nowrap text-xs text-neutral-500 dark:text-neutral-400">
                <StatusDot state={connected} />
                {connected === null ? 'Unknown' : connected ? 'Connected' : 'Disconnected'}
              </span>
            </div>
          </Field>
          <Field
            label="Proxy token"
            hint="Optional for loopback servers. Clear to remove. Expires when the browser closes.">
            <input
              type="password"
              autoComplete="off"
              aria-label="Proxy token"
              className={inputClass}
              value={proxyToken}
              onChange={e => {
                tokenDirtyRef.current = true;
                setProxyToken(e.target.value);
              }}
            />
          </Field>
          <Field label="Transport">
            <select
              aria-label="Transport"
              className={inputClass}
              value={ctype}
              onChange={e => setCtype(e.target.value as ConnectionType)}>
              <option value="sse">SSE</option>
              <option value="websocket">WebSocket</option>
              <option value="streamable-http">Streamable HTTP</option>
            </select>
          </Field>
          <div className="flex items-center gap-3">
            <GlassActionButton
              material="tinted"
              size="md"
              className={primaryGlassClass}
              pendingLabel="Saving…"
              successLabel="Saved"
              errorLabel="Save failed — retry"
              resetAfter={2400}
              resetKey={`${uri}|${ctype}|${proxyToken}`}
              onAction={saveServer}
              onActionError={() => {}}>
              Save
            </GlassActionButton>
          </div>
          {mcpErr ? <McpDiagnosisCard error={mcpErr} uri={uri} transport={ctype} /> : null}
        </Card>

        {/* 3. Page capture */}
        <Card title="Page capture" description="Send the page you are on to an AI chat with a keyboard shortcut.">
          <Field label="Shortcut">
            <div className="flex items-center gap-3">
              <kbd className="rounded-md border border-neutral-300 bg-neutral-100 px-2.5 py-1 font-mono text-xs text-neutral-700 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-200">
                {shortcut === null ? '…' : shortcut || 'Not set'}
              </kbd>
              <GlassButton
                material="tinted"
                size="sm"
                className={secondaryGlassClass}
                onClick={() => chrome.tabs.create({ url: 'chrome://extensions/shortcuts' })}>
                Change
              </GlassButton>
            </div>
          </Field>

          <Field label="Send to">
            <select
              className={inputClass}
              aria-label="Send to"
              value={settings.defaultAiPlatform}
              onChange={e =>
                update({ defaultAiPlatform: e.target.value as BrowserBridgeSettings['defaultAiPlatform'] })
              }>
              {Object.values(AI_PLATFORMS).map(p => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
            <RadioGroup
              name="openBehavior"
              value={settings.openBehavior}
              onChange={v => update({ openBehavior: v })}
              options={[
                { value: 'focus-existing', label: 'Use an open tab if there is one' },
                { value: 'always-new-tab', label: 'Always open a new tab' },
              ]}
            />
          </Field>

          <Field label="What to capture">
            <RadioGroup
              name="captureMode"
              value={settings.captureMode}
              onChange={v => update({ captureMode: v })}
              options={[
                { value: 'article', label: 'Main article' },
                { value: 'full_text', label: 'All page text' },
              ]}
            />
          </Field>

          <ToggleRow
            label="Send right away"
            hint={<span className={caution}>Submits the message as soon as it is inserted.</span>}
            checked={settings.autoSubmitCapture}
            onChange={v => update({ autoSubmitCapture: v })}
          />

          <details className="group">
            <summary className="cursor-pointer select-none text-sm font-medium text-neutral-800 dark:text-neutral-200">
              Message template
            </summary>
            <div className="mt-3 flex flex-col gap-2">
              <span className="text-xs text-neutral-500 dark:text-neutral-400">
                Placeholders: <code>{'{title}'}</code> <code>{'{url}'}</code> <code>{'{content}'}</code>
              </span>
              <textarea
                className={`${inputClass} min-h-[140px] resize-y font-mono text-xs`}
                value={settings.captureTemplate}
                onChange={e => update({ captureTemplate: e.target.value })}
                spellCheck={false}
              />
              <div>
                <GlassButton
                  material="tinted"
                  size="sm"
                  className={secondaryGlassClass}
                  onClick={() => update({ captureTemplate: BROWSER_BRIDGE_DEFAULTS.captureTemplate })}>
                  Reset to default
                </GlassButton>
              </div>
            </div>
          </details>
        </Card>

        {/* 4. Usage statistics (opt-out) */}
        <Card title="Usage statistics" description="Anonymous counts that show which features and sites are used.">
          <ToggleRow
            label="Share anonymous usage statistics"
            hint="Sends a random install id, the extension version, your browser and OS, which supported AI sites you used and how many times each feature ran. Never sends chat content, page content, URLs, tool names or arguments."
            checked={telemetrySettings.enabled}
            onChange={v => {
              void telemetryStorage.set({ enabled: v });
              flash();
            }}
          />
          {dataConsent === false && telemetrySettings.enabled ? (
            <div className="mt-3 flex items-center justify-between gap-3 rounded-md border border-neutral-200 p-3 text-sm dark:border-neutral-800">
              <span className="text-neutral-600 dark:text-neutral-300">
                Firefox has not been given permission to share these statistics, so nothing is sent.
              </span>
              <GlassButton
                material="tinted"
                size="sm"
                className={primaryGlassClass}
                onClick={() => void requestDataConsent()}>
                Allow
              </GlassButton>
            </div>
          ) : null}
        </Card>
      </div>
    </div>
  );
};

const Options = () => (
  <Suspense fallback={<div className="min-h-screen bg-neutral-50 dark:bg-neutral-950" />}>
    <OptionsInner />
  </Suspense>
);

export default Options;
