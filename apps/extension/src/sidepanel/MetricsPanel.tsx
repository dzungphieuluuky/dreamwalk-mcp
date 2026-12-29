import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { GlassButton } from '@/components/liquid-glass/glass-button';
import { dashboardUrlFor, metricsOriginFor } from '../../../../packages/shared/lib/dashboard-url';
import { getConnectionStatus, getServerConfig } from '../../../../pages/options/src/mcp';
import {
  computeToolShares,
  dedupeActivityText,
  evaluateSidepanelProblems,
  formatCompactMs,
  formatHonestMs,
  formatHonestPercent,
  formatTruncatedCompact,
  parseSseChunk,
  resolveMetricsAuthHeader,
  type MetricEvent,
  type MetricsSnapshot,
  type MetricsUpstreamRow,
  type StoredProxyAuth,
} from './metrics-stream';

const secondaryGlassClass =
  'border border-[#c9c9c9] bg-[#ffffff] text-[#171717] dark:border-[#454545] dark:bg-[#262626] dark:text-[#ededed]';

type StreamState = 'connecting' | 'live' | 'auth_required' | 'disconnected' | 'unavailable';

const STATUS_META: Record<StreamState, { label: string; tone: 'neutral-live' | 'warn' | 'err' | 'muted' }> = {
  live: { label: 'Live', tone: 'neutral-live' },
  connecting: { label: 'Connecting…', tone: 'muted' },
  auth_required: { label: 'Auth required', tone: 'warn' },
  disconnected: { label: 'Reconnecting', tone: 'warn' },
  unavailable: { label: 'Unavailable', tone: 'muted' },
};

const MAX_RECENT_EVENTS = 15;
const BACKOFF_BASE_MS = 1000;
const BACKOFF_MAX_MS = 10_000;

function isSnapshot(value: unknown): value is MetricsSnapshot {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    'totals' in (value as Record<string, unknown>) &&
    'latency' in (value as Record<string, unknown>)
  );
}

function isUpstream(value: unknown): value is MetricsUpstreamRow {
  return Boolean(value) && typeof value === 'object' && typeof (value as MetricsUpstreamRow).name === 'string';
}

function isMetricEvent(value: unknown): value is MetricEvent {
  return Boolean(value) && typeof value === 'object' && typeof (value as MetricEvent).name === 'string';
}

function eventTone(status: string | number): 'neutral' | 'warn' | 'err' | 'muted' {
  if (status === 'ok') return 'neutral';
  if (status === 'blocked') return 'warn';
  if (status === 'tool_error' || status === 'rpc_error' || (typeof status === 'number' && status >= 400)) return 'err';
  return 'muted';
}

function eventStatusLabel(status: string | number): string {
  if (status === 'ok') return 'ok';
  if (status === 'tool_error') return 'tool err';
  if (status === 'rpc_error') return 'rpc err';
  if (status === 'blocked') return 'blocked';
  return String(status);
}

function isErrorEvent(ev: MetricEvent): boolean {
  if (ev.kind === 'http_error') return true;
  return ev.status === 'tool_error' || ev.status === 'rpc_error' || (typeof ev.status === 'number' && ev.status >= 400);
}

function formatEventTime(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function formatActivityDurationLabel(ev: MetricEvent): string {
  if (
    (ev.kind === 'rpc' || ev.kind === 'tool') &&
    Number.isFinite(ev.durationMs) &&
    ev.durationMs >= 0 &&
    ev.durationMs < 1
  ) {
    return '<1 ms';
  }
  return ev.durationMs > 0 ? formatCompactMs(ev.durationMs) : ev.kind;
}

function applyMetricEvent(prev: MetricsSnapshot | null, ev: MetricEvent): MetricsSnapshot | null {
  if (!prev) return prev;
  const events = [...prev.events, ev].slice(-200);
  if (ev.kind === 'tool' || ev.kind === 'rpc') {
    const isTool = ev.kind === 'tool';
    const isToolErr = ev.status === 'tool_error';
    const isRpcErr = ev.status === 'rpc_error';
    const requests = prev.totals.requests + 1;
    const errors = prev.totals.errors + (isToolErr || isRpcErr ? 1 : 0);
    const inputTokensEst = prev.totals.inputTokensEst + (ev.inputTokensEst ?? 0);
    const outputTokensEst = prev.totals.outputTokensEst + (ev.outputTokensEst ?? 0);
    const llmOutputTokensEst = prev.totals.llmOutputTokensEst ?? 0;
    return {
      ...prev,
      now: ev.ts || Date.now(),
      totals: {
        ...prev.totals,
        requests,
        toolCalls: prev.totals.toolCalls + (isTool ? 1 : 0),
        errors,
        toolErrors: prev.totals.toolErrors + (isToolErr ? 1 : 0),
        rpcErrors: prev.totals.rpcErrors + (isRpcErr ? 1 : 0),
        inputTokensEst,
        outputTokensEst,
        totalTokensEst: inputTokensEst + outputTokensEst + llmOutputTokensEst,
        errorRate: requests > 0 ? Math.min(1, errors / requests) : 0,
      },
      events,
    };
  }
  if (ev.kind === 'llm_turn') {
    const llmOutputTokensEst = (prev.totals.llmOutputTokensEst ?? 0) + (ev.outputTokensEst ?? 0);
    const totalTokensEst = prev.totals.inputTokensEst + prev.totals.outputTokensEst + llmOutputTokensEst;
    return {
      ...prev,
      now: ev.ts || Date.now(),
      totals: {
        ...prev.totals,
        llmOutputTokensEst,
        totalTokensEst,
      },
      events,
    };
  }
  return { ...prev, now: ev.ts || Date.now(), events };
}

export function MetricsPanel() {
  const [streamState, setStreamState] = useState<StreamState>('connecting');
  const [snapshot, setSnapshot] = useState<MetricsSnapshot | null>(null);
  const [actionError, setActionError] = useState('');
  const [resetting, setResetting] = useState(false);
  const [dashUrl, setDashUrl] = useState<string | null>(null);
  const [toolFilter, setToolFilter] = useState('');
  const [kindFilter, setKindFilter] = useState<'all' | 'errors' | 'llm'>('all');
  const [retryTrigger, setRetryTrigger] = useState(0);

  const connectionRef = useRef<{ origin: string | null; authHeaders: Record<string, string> }>({
    origin: null,
    authHeaders: {},
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (toolFilter || kindFilter !== 'all') {
        setToolFilter('');
        setKindFilter('all');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [toolFilter, kindFilter]);

  useEffect(() => {
    let active = true;
    let abortController: AbortController | null = null;
    let retryTimer: number | undefined;
    let attempt = 0;

    const clearRetry = () => {
      if (retryTimer !== undefined) {
        window.clearTimeout(retryTimer);
        retryTimer = undefined;
      }
    };

    const stopStream = () => {
      clearRetry();
      abortController?.abort();
      abortController = null;
    };

    const scheduleReconnect = (fn: () => void) => {
      if (!active) return;
      clearRetry();
      const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.min(attempt, 4));
      attempt += 1;
      retryTimer = window.setTimeout(fn, delay);
    };

    const connect = async () => {
      stopStream();
      if (!active) return;

      setActionError('');
      setStreamState('connecting');

      let serverUri = '';
      let metricsSupported = false;
      let storedAuth: StoredProxyAuth | null = null;

      try {
        const [cfg, status, sessionData] = await Promise.all([
          getServerConfig().catch(() => null),
          getConnectionStatus().catch(() => null),
          chrome.storage.session.get<{ mcpProxyAuth?: StoredProxyAuth }>('mcpProxyAuth').catch(() => ({})),
        ]);
        if (!active) return;
        serverUri = cfg?.uri || status?.uri || '';
        metricsSupported = status?.serverInfo?.metricsSupported === true;
        storedAuth = (sessionData as { mcpProxyAuth?: StoredProxyAuth })?.mcpProxyAuth ?? null;
      } catch {
        if (!active) return;
        setStreamState('unavailable');
        return;
      }

      const origin = metricsOriginFor(serverUri, { metricsSupported });
      const nextDashUrl = dashboardUrlFor(serverUri, { metricsSupported });
      const authHeaders = resolveMetricsAuthHeader(serverUri, storedAuth);
      connectionRef.current = { origin, authHeaders };
      setDashUrl(nextDashUrl);

      if (!origin) {
        setSnapshot(null);
        setStreamState('unavailable');
        return;
      }

      const controller = new AbortController();
      abortController = controller;

      try {
        const response = await fetch(`${origin}/metrics/stream`, {
          method: 'GET',
          headers: { Accept: 'text/event-stream', ...authHeaders },
          signal: controller.signal,
          cache: 'no-store',
        });

        if (!active || controller.signal.aborted) return;

        if (response.status === 401 || response.status === 403) {
          setStreamState('auth_required');
          return;
        }
        if (response.status === 404 || response.status === 501) {
          setStreamState('unavailable');
          return;
        }
        if (!response.ok || !response.body) {
          setStreamState('disconnected');
          scheduleReconnect(() => void connect());
          return;
        }

        attempt = 0;
        setStreamState('live');

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';

        while (active && !controller.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer = parseSseChunk(buffer, decoder.decode(value, { stream: true }), ev => {
            if (!active) return;
            if ((ev.event === 'snapshot' || ev.event === 'tick' || ev.event === 'reset') && isSnapshot(ev.data)) {
              setSnapshot(ev.data);
            } else if (ev.event === 'upstream' && isUpstream(ev.data)) {
              const row = ev.data;
              setSnapshot(prev => {
                if (!prev) return prev;
                const exists = prev.upstreams.some(u => u.name === row.name);
                const upstreams = exists
                  ? prev.upstreams.map(u => (u.name === row.name ? row : u))
                  : [...prev.upstreams, row];
                return { ...prev, upstreams };
              });
            } else if (ev.event === 'metric' && isMetricEvent(ev.data)) {
              const metricEv = ev.data;
              setSnapshot(prev => applyMetricEvent(prev, metricEv));
            }
          });
        }

        if (!active || controller.signal.aborted) return;
        setStreamState('disconnected');
        scheduleReconnect(() => void connect());
      } catch {
        if (!active || controller.signal.aborted) return;
        setStreamState('disconnected');
        scheduleReconnect(() => void connect());
      }
    };

    void connect();

    const onStorage = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (
        (area === 'local' && (changes.mcpServerUrl || changes.mcpConnectionType)) ||
        (area === 'session' && changes.mcpProxyAuth)
      ) {
        attempt = 0;
        void connect();
      }
    };
    const onMessage = (msg: { type?: string; origin?: string }) => {
      if (msg?.type === 'connection:status-changed' && (!msg.origin || msg.origin === 'background')) {
        attempt = 0;
        void connect();
      }
    };
    chrome.storage.onChanged.addListener(onStorage);
    chrome.runtime.onMessage.addListener(onMessage);

    return () => {
      active = false;
      chrome.storage.onChanged.removeListener(onStorage);
      chrome.runtime.onMessage.removeListener(onMessage);
      stopStream();
    };
  }, [retryTrigger]);

  const handleRetry = useCallback(() => {
    setRetryTrigger(prev => prev + 1);
  }, []);

  const handleReset = useCallback(async () => {
    const { origin, authHeaders } = connectionRef.current;
    if (!origin) return;
    setResetting(true);
    setActionError('');
    try {
      const response = await fetch(`${origin}/metrics/reset`, {
        method: 'POST',
        headers: authHeaders,
      });
      if (response.status === 401 || response.status === 403) {
        setStreamState('auth_required');
        return;
      }
      if (!response.ok) {
        setActionError('Reset failed.');
      }
    } catch {
      setActionError('Reset failed. Check proxy connection.');
    } finally {
      setResetting(false);
    }
  }, []);

  const handleOpenDashboard = useCallback(() => {
    if (dashUrl) void chrome.tabs.create({ url: dashUrl });
  }, [dashUrl]);

  const statusMeta = STATUS_META[streamState];
  const isLoading = !snapshot && streamState === 'connecting';
  const isStale = Boolean(snapshot) && streamState !== 'live';
  const totals = snapshot?.totals;
  const latency = snapshot?.latency;
  const ttft = snapshot?.ttft;
  const upstreams = snapshot?.upstreams ?? [];
  const tools = snapshot?.tools ?? [];
  const problems = useMemo(() => evaluateSidepanelProblems(snapshot), [snapshot]);
  const shareMap = useMemo(() => new Map(computeToolShares(tools, 'calls').map(s => [s.name, s])), [tools]);
  const recentEvents = useMemo(() => {
    if (!snapshot) return [];
    return snapshot.events
      .filter(ev => {
        if (toolFilter && ev.name !== toolFilter) return false;
        if (kindFilter === 'errors' && !isErrorEvent(ev)) return false;
        if (kindFilter === 'llm' && ev.kind !== 'llm_turn') return false;
        return true;
      })
      .slice(-MAX_RECENT_EVENTS)
      .reverse();
  }, [snapshot, toolFilter, kindFilter]);

  const inFlightCount = snapshot?.inFlight?.length ?? 0;
  const errInfo = totals ? formatHonestPercent(totals.errors, totals.requests) : formatHonestPercent(0, 0);
  const llmOut = totals?.llmOutputTokensEst ?? 0;
  const totalTokens = totals ? (totals.totalTokensEst ?? totals.inputTokensEst + totals.outputTokensEst + llmOut) : 0;
  const savedTokens = totals?.tokensSavedEst ?? 0;
  const savedRatio =
    totalTokens + savedTokens > 0 ? Math.min(100, Math.max(0, (savedTokens / (totalTokens + savedTokens)) * 100)) : 0;

  return (
    <div
      className="mp-root"
      data-loading={isLoading ? 'true' : undefined}
      aria-busy={isLoading ? 'true' : undefined}
      data-stale={isStale ? 'true' : undefined}>
      <div className="mp-toolbar">
        <div role="status" className="mp-status">
          <span className="mp-badge" data-tone={statusMeta.tone}>
            <span className="mp-dot" aria-hidden="true" />
            {isStale ? 'Stale · Reconnecting' : statusMeta.label}
          </span>
          {actionError && <span className="mp-err-note">{actionError}</span>}
        </div>
        <div className="mp-actions">
          {(streamState === 'disconnected' || streamState === 'auth_required' || streamState === 'unavailable') && (
            <GlassButton material="tinted" size="sm" className={secondaryGlassClass} onClick={handleRetry}>
              Retry
            </GlassButton>
          )}
          <GlassButton
            material="tinted"
            size="sm"
            className={secondaryGlassClass}
            disabled={streamState !== 'live' || resetting}
            onClick={() => void handleReset()}>
            Reset
          </GlassButton>
          <GlassButton
            material="tinted"
            size="sm"
            className={secondaryGlassClass}
            disabled={!dashUrl}
            onClick={handleOpenDashboard}>
            Open Dashboard
          </GlassButton>
        </div>
      </div>

      {streamState === 'auth_required' && (
        <p className="mp-notice">
          Proxy requires authentication. Enter the proxy token in Settings to stream live metrics.
        </p>
      )}
      {streamState === 'unavailable' && (
        <p className="mp-notice">
          Live metrics are unavailable for the current server. Connect to a local Dreamwalk proxy to stream metrics.
        </p>
      )}

      {problems.length > 0 && (
        <div className="mp-attention" role="region" aria-label="Needs attention">
          {problems.map(p => (
            <button
              key={p.id}
              type="button"
              className="mp-attention-chip"
              data-severity={p.severity}
              onClick={() => {
                if (p.action.filterType === 'tool' && p.action.filterValue) {
                  setKindFilter('all');
                  setToolFilter(prev => (prev === p.action.filterValue ? '' : p.action.filterValue!));
                } else if (p.action.filterType === 'errors') {
                  setToolFilter('');
                  setKindFilter(prev => (prev === 'errors' ? 'all' : 'errors'));
                } else if (p.action.filterType === 'llm') {
                  setToolFilter('');
                  setKindFilter(prev => (prev === 'llm' ? 'all' : 'llm'));
                }
              }}>
              <span className="mp-dot" aria-hidden="true" />
              <span>{p.title}</span>
            </button>
          ))}
        </div>
      )}

      <div className="mp-kpi-grid">
        <div className="mp-kpi">
          <span className="mp-kpi-label">Requests</span>
          <strong className="mp-kpi-value">
            {isLoading ? <span className="mp-skel mp-skel-val" aria-hidden="true" /> : totals ? totals.requests : 0}
          </strong>
          <span className="mp-kpi-sub">
            {isLoading ? (
              <span className="mp-skel mp-skel-sub" aria-hidden="true" />
            ) : (
              `${totals ? totals.toolCalls : 0} tool${inFlightCount > 0 ? ` · ${inFlightCount} active` : ''}`
            )}
          </span>
        </div>

        <button
          type="button"
          className="mp-kpi mp-kpi-action"
          data-active={kindFilter === 'errors' ? 'true' : undefined}
          aria-pressed={kindFilter === 'errors'}
          onClick={() => {
            setToolFilter('');
            setKindFilter(prev => (prev === 'errors' ? 'all' : 'errors'));
          }}>
          <span className="mp-kpi-label">Error rate</span>
          <strong className="mp-kpi-value" data-tone={isLoading ? undefined : errInfo.tone}>
            {isLoading ? <span className="mp-skel mp-skel-val" aria-hidden="true" /> : errInfo.text}
          </strong>
          <span className="mp-kpi-sub">
            {isLoading ? (
              <span className="mp-skel mp-skel-sub" aria-hidden="true" />
            ) : totals ? (
              `${totals.toolErrors} tool · ${totals.rpcErrors} rpc · ${totals.policyBlocks} blk`
            ) : (
              '0 errors'
            )}
          </span>
        </button>

        <div className="mp-kpi">
          <span className="mp-kpi-label">Latency</span>
          <strong className="mp-kpi-value">
            {isLoading ? (
              <span className="mp-skel mp-skel-val" aria-hidden="true" />
            ) : latency ? (
              formatHonestMs(latency.p95Ms, latency.count)
            ) : (
              '—'
            )}
          </strong>
          <span className="mp-kpi-sub">
            {isLoading ? (
              <span className="mp-skel mp-skel-sub" aria-hidden="true" />
            ) : (
              `p50 ${latency ? formatHonestMs(latency.p50Ms, latency.count) : '—'} · avg ${latency ? formatHonestMs(latency.avgMs, latency.count) : '—'}`
            )}
          </span>
        </div>

        <button
          type="button"
          className="mp-kpi mp-kpi-action"
          data-active={kindFilter === 'llm' ? 'true' : undefined}
          aria-pressed={kindFilter === 'llm'}
          onClick={() => {
            setToolFilter('');
            setKindFilter(prev => (prev === 'llm' ? 'all' : 'llm'));
          }}>
          <span className="mp-kpi-label">TTFT</span>
          <strong className="mp-kpi-value">
            {isLoading ? (
              <span className="mp-skel mp-skel-val" aria-hidden="true" />
            ) : ttft && ttft.count > 0 ? (
              formatHonestMs(ttft.latestMs || ttft.avgMs, ttft.count)
            ) : (
              '—'
            )}
          </strong>
          <span className="mp-kpi-sub">
            {isLoading ? (
              <span className="mp-skel mp-skel-sub" aria-hidden="true" />
            ) : ttft && ttft.count > 0 ? (
              `p50 ${formatHonestMs(ttft.p50Ms, ttft.count)}${ttft.latestTokensPerSec > 0 ? ` · ${Math.round(ttft.latestTokensPerSec)} t/s` : ''}`
            ) : (
              'no turns'
            )}
          </span>
        </button>

        <div className="mp-kpi mp-kpi-wide">
          <span className="mp-kpi-label">Tokens</span>
          <strong className="mp-kpi-value">
            {isLoading ? (
              <span className="mp-skel mp-skel-val" aria-hidden="true" />
            ) : totalTokens > 0 ? (
              `~${formatTruncatedCompact(totalTokens)}`
            ) : (
              '0'
            )}
          </strong>
          <span className="mp-kpi-sub">
            {isLoading ? (
              <span className="mp-skel mp-skel-sub" aria-hidden="true" />
            ) : totals ? (
              `in ${formatTruncatedCompact(totals.inputTokensEst)} · out ${formatTruncatedCompact(totals.outputTokensEst)}${llmOut > 0 ? ` · llm ${formatTruncatedCompact(llmOut)}` : ''}${savedTokens > 0 ? ` · ${formatTruncatedCompact(savedTokens)} saved` : ''}${ttft && ttft.latestContextTokens > 0 ? ` · ctx ${formatTruncatedCompact(ttft.latestContextTokens)}` : ''}`
            ) : (
              'in 0 · out 0'
            )}
          </span>
          <svg viewBox="0 0 100 3" preserveAspectRatio="none" className="mp-bar-svg" aria-hidden="true">
            <rect x="0" y="0" width="100" height="3" rx="1.5" className="mp-bar-track" />
            {savedTokens > 0 && (
              <rect
                x="0"
                y="0"
                width={Math.max(2, savedRatio).toFixed(1)}
                height="3"
                rx="1.5"
                className="mp-bar-saved"
              />
            )}
          </svg>
        </div>
      </div>

      {inFlightCount > 0 && (
        <div className="mp-inflight" role="status">
          <span className="mp-inflight-label">{inFlightCount} in-flight:</span>
          <span className="mp-inflight-names">{(snapshot?.inFlight ?? []).map(item => item.name).join(', ')}</span>
        </div>
      )}

      <section className="mp-section">
        <h2>Upstreams</h2>
        {isLoading ? (
          <ul className="mp-list" aria-hidden="true">
            <li className="mp-row">
              <span className="mp-skel mp-skel-val" />
              <span className="mp-skel mp-skel-sub" />
            </li>
          </ul>
        ) : upstreams.length === 0 ? (
          <p className="mp-empty">No upstream servers reported.</p>
        ) : (
          <ul className="mp-list">
            {upstreams.map(u => (
              <li key={u.name} className="mp-row">
                <div className="mp-row-main">
                  <span className="mp-row-name">{u.name}</span>
                  <span className="mp-badge" data-tone={u.connected ? 'neutral' : 'err'}>
                    <span className="mp-dot" aria-hidden="true" />
                    {u.connected ? 'Connected' : 'Disconnected'}
                  </span>
                </div>
                <span className="mp-row-meta">
                  {u.tools} {u.tools === 1 ? 'tool' : 'tools'}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="mp-section">
        <h2>Tools</h2>
        {isLoading ? (
          <ul className="mp-list" aria-hidden="true">
            <li className="mp-row">
              <span className="mp-skel mp-skel-val" />
              <span className="mp-skel mp-skel-sub" />
            </li>
            <li className="mp-row">
              <span className="mp-skel mp-skel-val" />
              <span className="mp-skel mp-skel-sub" />
            </li>
          </ul>
        ) : tools.length === 0 ? (
          <p className="mp-empty">No tool calls recorded yet.</p>
        ) : (
          <ul className="mp-list">
            {tools.map(tool => {
              const share = shareMap.get(tool.name);
              const pct = share ? Math.max(0, Math.min(100, share.barRatio * 100)) : 0;
              const selected = toolFilter === tool.name;
              const errCount = tool.toolErrors + tool.rpcErrors;
              const errPct = formatHonestPercent(errCount, tool.calls);
              const errRate = tool.calls > 0 ? errCount / tool.calls : 0;
              const barTone =
                tool.calls >= 5 && errRate >= 0.1
                  ? 'error'
                  : tool.calls >= 5 && tool.p95Ms >= 2000
                    ? 'warn'
                    : undefined;
              return (
                <li key={tool.name}>
                  <button
                    type="button"
                    className="mp-row mp-row-btn"
                    data-selected={selected ? 'true' : undefined}
                    aria-pressed={selected}
                    onClick={() => {
                      setKindFilter('all');
                      setToolFilter(prev => (prev === tool.name ? '' : tool.name));
                    }}>
                    <div className="mp-row-main">
                      <span className="mp-row-name">{tool.name}</span>
                      <span className="mp-row-meta">
                        {tool.calls} {tool.calls === 1 ? 'call' : 'calls'}
                      </span>
                    </div>
                    <span className="mp-row-meta">
                      {errPct.text} err · avg {formatHonestMs(tool.avgMs, tool.calls)} · p95{' '}
                      {formatHonestMs(tool.p95Ms, tool.calls)}
                    </span>
                    <svg viewBox="0 0 100 3" preserveAspectRatio="none" className="mp-bar-svg" aria-hidden="true">
                      <rect x="0" y="0" width="100" height="3" rx="1.5" className="mp-bar-track" />
                      <rect
                        x="0"
                        y="0"
                        width={pct > 0 ? Math.max(3, pct).toFixed(1) : '0'}
                        height="3"
                        rx="1.5"
                        className="mp-bar-fill"
                        data-share-bar=""
                        data-tone={barTone}
                      />
                    </svg>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="mp-section">
        <div className="mp-section-head">
          <h2>Recent activity</h2>
          {(toolFilter || kindFilter !== 'all') && (
            <button
              type="button"
              className="mp-filter-chip"
              onClick={() => {
                setToolFilter('');
                setKindFilter('all');
              }}>
              {toolFilter || kindFilter} ×
            </button>
          )}
        </div>
        {isLoading ? (
          <ul className="mp-list" aria-hidden="true">
            <li className="mp-row">
              <span className="mp-skel mp-skel-val" />
              <span className="mp-skel mp-skel-sub" />
            </li>
            <li className="mp-row">
              <span className="mp-skel mp-skel-val" />
              <span className="mp-skel mp-skel-sub" />
            </li>
          </ul>
        ) : recentEvents.length === 0 ? (
          <p className="mp-empty">
            {snapshot && snapshot.events.length > 0 ? 'No matching events.' : 'No recent events.'}
          </p>
        ) : (
          <ul className="mp-list">
            {recentEvents.map((ev, idx) => {
              const detail = dedupeActivityText(ev);
              return (
                <li key={`${ev.ts}-${ev.kind}-${ev.name}-${idx}`} className="mp-row">
                  <div className="mp-row-main">
                    <span className="mp-row-name">{ev.name}</span>
                    <span className="mp-badge" data-tone={eventTone(ev.status)}>
                      {eventStatusLabel(ev.status)}
                    </span>
                  </div>
                  <span className="mp-row-meta">
                    {detail ? `${detail} · ` : ''}
                    {formatActivityDurationLabel(ev)}
                    {ev.ts ? ` · ${formatEventTime(ev.ts)}` : ''}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
