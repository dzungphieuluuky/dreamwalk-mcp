import type React from 'react';
import { useEffect, useRef, useState } from 'react';
import { GlassButtonGroup, GlassButtonGroupItem } from '@/components/liquid-glass/glass-button-group';
import { proxyCommand } from '../sidebar/ServerStatus/SetupHelp';
import {
  addThemeChangeListener,
  isDarkTheme,
  removeThemeChangeListener,
} from '../../render_prescript/src/utils/themeDetector';
import { MCP_POPOVER_STYLES } from './mcpPopoverStyles';
import popoverGlassCss from './popover-glass.css?inline';

export const POPOVER_THEME = {
  mainBackground: 'var(--ma-popover)',
  secondaryBackground: 'var(--ma-bg-subtle)',
  buttonBackground: 'var(--ma-muted)',
  buttonBackgroundHover: 'var(--ma-surface-hover)',
  buttonBackgroundActive: 'var(--ma-surface-active)',
  toggleBackground: 'var(--ma-control-border)',
  toggleBackgroundChecked: 'var(--ma-primary)',
  toggleBackgroundDisabled: 'var(--ma-disabled)',
  primaryText: 'var(--ma-foreground)',
  secondaryText: 'var(--ma-muted-foreground)',
  disabledText: 'var(--ma-muted-foreground)',
  borderColor: 'var(--ma-border)',
  dividerColor: 'var(--ma-border)',
  boxShadow: 'var(--ma-shadow-float)',
  innerShadow: 'inset 0 1px 2px rgb(28 28 26 / 0.06)',
};

export const ICON_PATHS = {
  check: 'M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z',
  attach:
    'M16.5 6v11.5c0 2.21-1.79 4-4 4s-4-1.79-4-4V5c0-1.38 1.12-2.5 2.5-2.5s2.5 1.12 2.5 2.5v10.5c0 .55-.45 1-1 1s-1-.45-1-1V6H10v9.5c0 1.38 1.12 2.5 2.5 2.5s2.5-1.12 2.5-2.5V5c0-2.21-1.79-4-4-4S7 2.79 7 5v12.5c0 3.04 2.46 5.5 5.5 5.5s5.5-2.46 5.5-5.5V6h-1.5z',
  eyeOff:
    'M12 7c2.76 0 5 2.24 5 5 0 .65-.13 1.26-.36 1.83l2.92 2.92c1.51-1.26 2.7-2.89 3.43-4.75-1.73-4.39-6-7.5-11-7.5-1.4 0-2.74.25-3.98.7l2.16 2.16C10.74 7.13 11.35 7 12 7zM2 4.27l2.28 2.28.46.46C3.08 8.3 1.78 10.02 1 12c1.73 4.39 6 7.5 11 7.5 1.55 0 3.03-.3 4.38-.84l.42.42L19.73 22 21 20.73 3.27 3 2 4.27zM7.53 9.8l1.55 1.55c-.05.21-.08.43-.08.65 0 1.66 1.34 3 3 3 .22 0 .44-.03.65-.08l1.55 1.55c-.67.33-1.41.53-2.2.53-2.76 0-5-2.24-5-5 0-.79.2-1.53.53-2.2zm4.31-.78l3.15 3.15.02-.16c0-1.66-1.34-3-3-3l-.17.01z',
  eye: 'M12 4.5C7 4.5 2.73 7.61 1 12c1.73 4.39 6 7.5 11 7.5s9.27-3.11 11-7.5c-1.73-4.39-6-7.5-11-7.5zM12 17c-2.76 0-5-2.24-5-5s2.24-5 5-5 5 2.24 5 5-2.24 5-5 5zm0-8c-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3-1.34-3-3-3z',
  tabs: 'M3 5h10v2H3V5zm0 4h10v2H3V9zm0 4h7v2H3v-2zm14-8h4v14a2 2 0 0 1-2 2h-2a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z',
  gear: 'M19.14,12.94c0.04-0.3,0.06-0.61,0.06-0.94c0-0.32-0.02-0.64-0.07-0.94l2.03-1.58c0.18-0.14,0.23-0.41,0.12-0.61 l-1.92-3.32c-0.12-0.22-0.37-0.29-0.59-0.22l-2.39,0.96c-0.5-0.38-1.03-0.7-1.62-0.94L14.4,2.81c-0.04-0.24-0.24-0.41-0.48-0.41 h-3.84c-0.24,0-0.43,0.17-0.47,0.41L9.25,5.35C8.66,5.59,8.12,5.92,7.63,6.29L5.24,5.33c-0.22-0.08-0.47,0-0.59,0.22L2.74,8.87 C2.62,9.08,2.66,9.34,2.86,9.48l2.03,1.58C4.84,11.36,4.82,11.69,4.82,12s0.02,0.64,0.07,0.94l-2.03,1.58 c-0.18,0.14-0.23,0.41-0.12,0.61l1.92,3.32c0.12,0.22,0.37,0.29,0.59,0.22l2.39-0.96c0.5,0.38,1.03,0.7,1.62,0.94l0.36,2.54 c0.05,0.24,0.24,0.41,0.48,0.41h3.84c0.24,0,0.44-0.17,0.47-0.41l0.36-2.54c0.59-0.24,1.13-0.56,1.62-0.94l2.39,0.96 c0.22,0.08,0.47,0,0.59-0.22l1.92-3.32c0.12-0.22,0.07-0.47-0.12-0.61L19.14,12.94z M12,15.6c-1.98,0-3.6-1.62-3.6-3.6 s1.62-3.6,3.6-3.6s3.6,1.62,3.6,3.6S13.98,15.6,12,15.6z',
};

export const Icon = ({ d }: { d: string }) => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" style={{ flexShrink: 0 }}>
    <path d={d} />
  </svg>
);

export const useThemeDetector = () => {
  const [isDarkMode, setIsDarkMode] = useState(isDarkTheme);
  useEffect(() => {
    addThemeChangeListener(setIsDarkMode);
    return () => removeThemeChangeListener(setIsDarkMode);
  }, []);
  return isDarkMode;
};

export function useInjectStyles(isDarkMode: boolean) {
  useEffect(() => {
    document.documentElement.dataset.maTheme = isDarkMode ? 'dark' : 'light';
    if (!document.getElementById('mcp-popover-styles')) {
      const styleEl = document.createElement('style');
      styleEl.id = 'mcp-popover-styles';
      styleEl.textContent = MCP_POPOVER_STYLES;
      document.head.appendChild(styleEl);
    }
    if (!document.getElementById('mcp-popover-glass-styles')) {
      const glassStyleEl = document.createElement('style');
      glassStyleEl.id = 'mcp-popover-glass-styles';
      glassStyleEl.textContent = popoverGlassCss;
      document.head.appendChild(glassStyleEl);
    }
    return () => {
      delete document.documentElement.dataset.maTheme;
    };
  }, [isDarkMode]);
}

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
          <p className="dw-guardrail-confirm-copy">
            Manual approval will turn off. Automated commands will run without review.
          </p>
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
          {enabled
            ? 'Auto Execute can run checked commands. Others need approval.'
            : 'Manual approval is off. Auto Execute runs commands without review.'}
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
