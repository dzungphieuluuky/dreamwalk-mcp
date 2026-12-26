import type React from 'react';
import { useEffect, useRef, useState } from 'react';
import { GlassButtonGroup, GlassButtonGroupItem } from '@/components/liquid-glass/glass-button-group';

export interface ToggleItemProps {
  id: string;
  label: string;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean, trusted: boolean) => void;
}

export const ToggleItem: React.FC<ToggleItemProps> = ({ id, label, checked, disabled, onChange }) => {
  const lastClickTrustedRef = useRef<boolean | null>(null);
  // Tokens fork light/dark in CSS (packages/shared/lib/tokens.css) — no per-theme hex needed.
  const toggleTheme = {
    itemBackground: 'var(--ma-card)',
    itemBorderColor: 'var(--ma-border)',
    labelColor: 'var(--ma-foreground)',
    toggleBackground: 'var(--ma-control-border)',
    toggleBackgroundChecked: 'var(--ma-primary)',
    toggleBackgroundDisabled: 'var(--ma-disabled)',
  };

  return (
    <div
      className={`mcp-toggle-item${disabled ? ' disabled' : ''}`}
      style={{ borderBottom: `1px solid ${toggleTheme.itemBorderColor}`, backgroundColor: toggleTheme.itemBackground }}>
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
          <span
            className="mcp-toggle-slider"
            style={{
              backgroundColor: disabled
                ? toggleTheme.toggleBackgroundDisabled
                : checked
                  ? toggleTheme.toggleBackgroundChecked
                  : toggleTheme.toggleBackground,
            }}
          />
        </span>
        <span
          className="mcp-toggle-label"
          style={{ cursor: disabled ? 'not-allowed' : 'pointer', color: toggleTheme.labelColor }}>
          {label}
        </span>
      </label>
    </div>
  );
};

export const CommandGuardrail: React.FC<{ disabled: boolean }> = ({ disabled }) => {
  const [enabled, setEnabled] = useState<boolean>();
  const [pending, setPending] = useState(true);
  const [error, setError] = useState(false);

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

  if (error)
    return (
      <button type="button" onClick={() => void sync()}>
        Guardrail unavailable. Retry
      </button>
    );
  if (enabled === undefined) return <span>Checking guardrail…</span>;

  return (
    <div>
      <ToggleItem
        id="command-guardrail-toggle"
        label="Command Guardrail"
        checked={enabled}
        disabled={pending || (disabled && enabled)}
        onChange={(next, trusted) => {
          if (!trusted) return;
          if (
            !next &&
            !window.confirm(
              'Disable Command Guardrail for this site in this tab until you turn it back on or close the tab?' +
                '\n\nAutomated commands may delete files or overwrite data without approval.',
            )
          )
            return;
          void sync(next);
        }}
      />
      <div role="status" style={{ fontSize: 12, lineHeight: 1.4, whiteSpace: 'normal', color: 'var(--ma-foreground)' }}>
        {enabled ? (
          'Ask before running risky commands.'
        ) : (
          <strong style={{ display: 'block' }}>⚠ Destructive commands may run without approval in this tab.</strong>
        )}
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
