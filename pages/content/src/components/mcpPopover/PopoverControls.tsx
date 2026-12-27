import type React from 'react';
import { useEffect, useRef, useState } from 'react';
import { GlassButtonGroup, GlassButtonGroupItem } from '@/components/liquid-glass/glass-button-group';
import { proxyCommand } from '../sidebar/ServerStatus/SetupHelp';

export interface ToggleItemProps {
  id: string;
  label: string;
  checked: boolean;
  disabled: boolean;
  nested?: boolean;
  helperText?: string;
  onChange: (checked: boolean, trusted: boolean) => void;
}

export const ToggleItem: React.FC<ToggleItemProps> = ({
  id,
  label,
  checked,
  disabled,
  nested = false,
  helperText,
  onChange,
}) => {
  const lastClickTrustedRef = useRef<boolean | null>(null);

  return (
    <div className={`mcp-toggle-item${disabled ? ' disabled' : ''}${nested ? ' mcp-toggle-item--nested' : ''}`}>
      <label htmlFor={id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-start' }}>
        <span className="mcp-toggle-checkbox">
          <input
            type="checkbox"
            id={id}
            checked={checked}
            disabled={disabled}
            onClick={e => {
              const native = (e as unknown as { nativeEvent?: Event }).nativeEvent ?? (e as unknown as Event);
              const trusted = Boolean(native?.isTrusted);
              lastClickTrustedRef.current = trusted;
              queueMicrotask(() => {
                if (lastClickTrustedRef.current === trusted) lastClickTrustedRef.current = null;
              });
            }}
            onChange={e => {
              const input = e.currentTarget;
              const next = input.checked;
              const native = (e as unknown as { nativeEvent?: Event }).nativeEvent ?? (e as unknown as Event);
              // Preact binds checkbox onChange to native 'change', which Chromium marks isTrusted=true
              // even on programmatic input.click(); trust the preceding click event when present.
              const trusted =
                lastClickTrustedRef.current !== null ? lastClickTrustedRef.current : Boolean(native?.isTrusted);
              lastClickTrustedRef.current = null;
              // Preact diffs controlled checked against the prior VNode, so a rejected click
              // (untrusted or cancelled confirm) must restore DOM state explicitly.
              input.checked = checked;
              onChange(next, trusted);
            }}
          />
          <span className="mcp-toggle-slider" />
        </span>
        <span className="mcp-toggle-label">{label}</span>
      </label>
      {helperText && <div className="mcp-toggle-helper">{helperText}</div>}
    </div>
  );
};

export const CommandGuardrail: React.FC<{ disabled: boolean; nested?: boolean }> = ({ disabled, nested = false }) => {
  const [enabled, setEnabled] = useState<boolean>();
  const [pending, setPending] = useState(true);
  const [error, setError] = useState(false);
  const [confirmingDisable, setConfirmingDisable] = useState(false);

  const sync = async (next?: boolean) => {
    setPending(true);
    try {
      const result = await chrome.runtime.sendMessage({ type: 'mcp:command-guardrail', enabled: next });
      if (typeof result?.enabled !== 'boolean') throw new Error('Missing guardrail state');
      setEnabled(result.enabled);
      setError(false);
    } catch {
      setEnabled(undefined);
      setError(true);
    } finally {
      setPending(false);
    }
  };

  useEffect(() => {
    void sync();
  }, []);

  useEffect(() => {
    if (disabled || !enabled) setConfirmingDisable(false);
  }, [disabled, enabled]);

  if (error)
    return (
      <button type="button" onClick={() => void sync()}>
        Guardrail unavailable. Retry
      </button>
    );
  if (enabled === undefined) return <span>Checking guardrail…</span>;

  return (
    <div className={nested ? 'mcp-toggle-nested-group' : undefined}>
      <ToggleItem
        id="command-guardrail-toggle"
        label="Command Guardrail"
        checked={enabled}
        disabled={pending || (disabled && enabled)}
        nested={nested}
        onChange={(next, trusted) => {
          if (!trusted) return;
          if (!next) {
            setConfirmingDisable(true);
            return;
          }
          setConfirmingDisable(false);
          void sync(true);
        }}
      />
      {confirmingDisable && enabled ? (
        <div className="dw-guardrail-confirm" role="alertdialog" aria-label="Disable Command Guardrail confirmation">
          <p className="dw-guardrail-confirm-copy">Destructive commands may run without approval in this tab.</p>
          <div className="dw-guardrail-confirm-actions">
            <button
              type="button"
              className="dw-guardrail-btn dw-guardrail-btn--secondary"
              onClick={() => setConfirmingDisable(false)}>
              Cancel
            </button>
            <button
              type="button"
              className="dw-guardrail-btn dw-guardrail-btn--danger"
              disabled={pending}
              onClick={e => {
                const native = (e as unknown as { nativeEvent?: Event }).nativeEvent ?? (e as unknown as Event);
                if (!native?.isTrusted) return;
                setConfirmingDisable(false);
                void sync(false);
              }}>
              Disable guardrail
            </button>
          </div>
        </div>
      ) : (
        <div
          role="status"
          className={nested ? 'mcp-guardrail-status mcp-guardrail-status--nested' : 'mcp-guardrail-status'}>
          {enabled ? (
            'Ask before running risky commands.'
          ) : (
            <strong style={{ display: 'block' }}>⚠ Destructive commands may run without approval in this tab.</strong>
          )}
        </div>
      )}
    </div>
  );
};

const TRANSPORT_LABELS: Record<string, string> = {
  sse: 'SSE',
  'streamable-http': 'Streamable HTTP',
  websocket: 'WebSocket',
};

export interface DisconnectedQuickConnectProps {
  connectionType: string;
  serverUri: string;
  isReconnecting?: boolean;
  onReconnect: () => unknown;
  onOpenServerSettings: () => unknown;
}

export const DisconnectedQuickConnect: React.FC<DisconnectedQuickConnectProps> = ({
  connectionType,
  serverUri,
  isReconnecting = false,
  onReconnect,
  onOpenServerSettings,
}) => {
  const [copied, setCopied] = useState(false);
  const command = proxyCommand(connectionType, serverUri);
  const transportLabel = TRANSPORT_LABELS[connectionType] ?? connectionType.toUpperCase();
  const endpointDisplay = serverUri.replace(/^[a-z]+:\/\//i, '');

  const handleCopyCommand = () => {
    void navigator.clipboard.writeText(command).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="dw-quick-connect" role="region" aria-label="Quick Connect">
      <div className="dw-quick-connect-header">
        <span className="dw-quick-connect-title">Proxy disconnected</span>
        <button type="button" className="dw-quick-connect-link" onClick={() => void onOpenServerSettings()}>
          Server Settings
        </button>
      </div>
      <div className="dw-quick-connect-endpoint">
        {transportLabel} · {endpointDisplay}
      </div>
      <div className="dw-quick-connect-cmd-row">
        <code className="dw-quick-connect-cmd">{command}</code>
        <button type="button" className="dw-quick-connect-copy" onClick={handleCopyCommand}>
          {copied ? 'Copied!' : 'Copy'}
        </button>
      </div>
      <div className="dw-quick-connect-actions">
        <button
          type="button"
          className="dw-quick-connect-reconnect"
          disabled={isReconnecting}
          onClick={() => void onReconnect()}>
          {isReconnecting ? 'Reconnecting…' : 'Reconnect'}
        </button>
      </div>
    </div>
  );
};

export interface PopoverStatusBarProps {
  statusTone: 'connected' | 'reconnecting' | 'disconnected';
  statusLabel: string;
  isSidebarVisible: boolean;
  onReconnect: () => unknown;
  onOpenTrace: () => unknown;
  onToggleSidebar: () => unknown;
}

export const PopoverStatusBar: React.FC<PopoverStatusBarProps> = ({
  statusTone,
  statusLabel,
  isSidebarVisible,
  onReconnect,
  onOpenTrace,
  onToggleSidebar,
}) => (
  <div className="dw-popover-status" data-connection-status={statusTone}>
    <span className="dw-popover-status-indicator">
      <span className={`dw-popover-status-dot dw-popover-status-dot--${statusTone}`} aria-hidden="true" />
      <span>{statusLabel}</span>
    </span>
    <GlassButtonGroup
      aria-label="Connection actions"
      size="sm"
      material="tinted"
      className="bg-white text-neutral-900 border border-neutral-300 dark:bg-neutral-800 dark:text-neutral-100 dark:border-neutral-600">
      <GlassButtonGroupItem disabled={statusTone === 'reconnecting'} onClick={() => void onReconnect()}>
        Reconnect
      </GlassButtonGroupItem>
      <GlassButtonGroupItem onClick={() => void onOpenTrace()}>Trace</GlassButtonGroupItem>
      <GlassButtonGroupItem onClick={() => void onToggleSidebar()}>
        {isSidebarVisible ? 'Hide Sidebar' : 'Show Sidebar'}
      </GlassButtonGroupItem>
    </GlassButtonGroup>
  </div>
);
