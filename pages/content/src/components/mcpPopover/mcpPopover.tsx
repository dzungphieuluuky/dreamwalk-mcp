import type React from 'react';
import { useEffect, useRef, useState, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { useCurrentAdapter, useUserPreferences, useMCPState } from '../../hooks';
import PopoverPortal from './PopoverPortal';
import TabPickerPanel from './TabPickerPanel';
import { instructionsState } from '../sidebar/Instructions/InstructionManager';
import { AutomationService } from '../../services/automation.service';
import { createLogger } from '@extension/shared/lib/logger';
import { telemetry } from '../../utils/telemetry';


const logger = createLogger('mcpPopover');

export interface MCPToggleState {
  mcpEnabled: boolean;
  autoInsert: boolean;
  autoSubmit: boolean;
  autoExecute: boolean;
}

// Hook to detect dark mode
const useThemeDetector = () => {
  const [isDarkMode, setIsDarkMode] = useState(
    window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches,
  );

  useEffect(() => {
    const mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    const handleChange = (e: MediaQueryListEvent) => setIsDarkMode(e.matches);

    mediaQuery.addEventListener('change', handleChange);
    return () => mediaQuery.removeEventListener('change', handleChange);
  }, []);

  return isDarkMode;
};

// CSS for the component using the provided color scheme.
// This sheet is injected into document.head (light DOM), so it must define the
// --ma-* tokens itself. Dark fork: :root[data-ma-theme="dark"], synced from the
// host-luminance detector in useInjectStyles below. DESIGN-TOKENS.md.
const styles = `
:root {
  --ma-bg: #ffffff; --ma-bg-subtle: #fafafa; --ma-card: #ffffff; --ma-popover: #ffffff;
  --ma-muted: #fafafa; --ma-surface-hover: #f2f2f2; --ma-surface-active: #ebebeb; --ma-disabled: #f2f2f2;
  --ma-foreground: #171717; --ma-muted-foreground: #4d4d4d;
  --ma-primary: #171717; --ma-primary-foreground: #ffffff;
  --ma-border: #ebebeb; --ma-border-strong: #c9c9c9; --ma-control-border: #8f8f8f; --ma-ring: #0072f5;
  --ma-success-foreground: #297a3a; --ma-success-subtle: #effbef; --ma-success-solid: #45a557; --ma-success-border: #45a557;
  --ma-error-foreground: #cb2a2f; --ma-error-subtle: #fff0f0; --ma-error-solid: #da2f35; --ma-error-border: #da2f35;
  --ma-warning-foreground: #a35200; --ma-warning-subtle: #fff6e5; --ma-warning-solid: #ffb224; --ma-warning-border: #ffb224;
  --ma-info-foreground: #0068d6; --ma-info-subtle: #f0f7ff; --ma-info-solid: #0072f5; --ma-info-border: #0072f5;
  --ma-shadow-float: 0 16px 24px -8px rgb(0 0 0 / 0.08);
  --ma-font-sans: Inter, ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif;
}
:root[data-ma-theme="dark"] {
  --ma-bg: #0a0a0a; --ma-bg-subtle: #000000; --ma-card: #1a1a1a; --ma-popover: #1f1f1f;
  --ma-muted: #111111; --ma-surface-hover: #1f1f1f; --ma-surface-active: #292929; --ma-disabled: #1a1a1a;
  --ma-foreground: #ededed; --ma-muted-foreground: #a1a1a1;
  --ma-primary: #ededed; --ma-primary-foreground: #000000;
  --ma-border: #2e2e2e; --ma-border-strong: #454545; --ma-control-border: #878787; --ma-ring: #0072f5;
  --ma-success-foreground: #62c073; --ma-success-subtle: #0b2212; --ma-success-solid: #45a557; --ma-success-border: #45a557;
  --ma-error-foreground: #ff6166; --ma-error-subtle: #2a1314; --ma-error-solid: #da2f35; --ma-error-border: #da2f35;
  --ma-warning-foreground: #ff990a; --ma-warning-subtle: #291800; --ma-warning-solid: #ffb224; --ma-warning-border: #ffb224;
  --ma-info-foreground: #52a8ff; --ma-info-subtle: #0f1c2e; --ma-info-solid: #0072f5; --ma-info-border: #0072f5;
  --ma-shadow-float: 0 16px 24px -8px rgb(0 0 0 / 0.45);
}
.mcp-popover-container {
  position: relative;
  display: inline-block;
}

.mcp-main-button {
  display: flex;
  align-items: center;
  width: max-content;
  height: max-content;
  justify-content: center;
  padding: 4px 8px;
  border-radius: 10px;
  background-color: var(--ma-info-subtle, #e8f0fe);
  border: 1px solid var(--ma-border-strong, #dadce0);
  cursor: pointer;
  transition: all 0.2s ease;
  color: var(--ma-foreground, #202124);
  font-family: var(--ma-font-sans, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, sans-serif);
  font-size: 14px;
  font-weight: 600;
  box-shadow: 0 1px 3px rgba(28, 28, 26, 0.08);
  letter-spacing: 0.3px;
  white-space: nowrap;
}

.mcp-main-button:hover {
  background-color: var(--ma-surface-active, #aecbfa);
  box-shadow: 0 2px 4px rgba(28, 28, 26, 0.12);
}

.mcp-main-button:active {
  transform: translateY(1px);
  box-shadow: 0 0 1px rgba(28, 28, 26, 0.08);
}

.mcp-main-button.inactive {
  background-color: var(--ma-muted, #f5f7f9);
  border-color: var(--ma-border-strong, #dadce0);
  color: var(--ma-muted-foreground, #5f6368);
}

.mcp-popover {
  max-width: calc(100vw - 22px);
  background-color: var(--ma-card, #ffffff);
  border-radius: 12px;
  box-shadow: 0 4px 20px rgba(28, 28, 26, 0.10), 0 2px 8px rgba(28, 28, 26, 0.06);
  padding: 0;
  z-index: 1000;
  border: 1px solid var(--ma-border-strong, #dadce0);
  font-family: var(--ma-font-sans, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, sans-serif);
  overflow: visible;
  max-height: 90vh;
  position: relative;
}

.mcp-close-button {
  position: absolute;
  top: 12px;
  right: 12px;
  width: 24px;
  height: 24px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  background: transparent;
  border: none;
  color: var(--ma-muted-foreground, #5f6368);
  font-size: 18px;
  font-weight: 500;
  z-index: 1002;
  transition: all 0.2s ease;
}

.mcp-close-button:hover {
  background-color: var(--ma-info-subtle, #e8f0fe);
  color: var(--ma-info-foreground);
}

.mcp-close-button:active {
  transform: scale(0.95);
}

/* Default arrow (positioned at the bottom for popover above trigger) */
.mcp-popover.position-above::after {
  content: '';
  position: absolute;
  bottom: -8px;
  left: 50%;
  transform: translateX(-50%) rotate(45deg);
  width: 14px;
  height: 14px;
  background-color: var(--ma-card, #ffffff);
  border-right: 1px solid var(--ma-border-strong, #dadce0);
  border-bottom: 1px solid var(--ma-border-strong, #dadce0);
}

/* Arrow for popover positioned below the trigger */
.mcp-popover.position-below::after {
  content: '';
  position: absolute;
  top: -8px;
  left: 50%;
  transform: translateX(-50%) rotate(-135deg);
  width: 14px;
  height: 14px;
  background-color: var(--ma-card, #ffffff);
  border-right: 1px solid var(--ma-border-strong, #dadce0);
  border-bottom: 1px solid var(--ma-border-strong, #dadce0);
}

.mcp-toggle-item {
  display: block;
  margin-bottom: 6px;
  padding: 8px 10px;
  cursor: pointer;
  border-bottom: 1px solid var(--ma-border-strong, #dadce0);
  transition: background-color 0.15s ease;
  box-sizing: border-box;
  width: 100%;
  background: var(--ma-card, #ffffff);
}

.mcp-toggle-item:hover {
  background-color: var(--ma-info-subtle, #e8f0fe);
}

.mcp-toggle-item:last-child {
  margin-bottom: 0;
  border-bottom: none;
}

.mcp-toggle-checkbox {
  position: relative;
  width: 36px;
  height: 18px;
  flex-shrink: 0;
  display: inline-block;
  margin-right: 10px;
  vertical-align: middle;
  border-radius: 34px;
  
}

.mcp-toggle-checkbox input {
  opacity: 0;
  width: 0;
  height: 0;
  margin: 0;
  padding: 0;
}

.mcp-toggle-slider {
  position: absolute;
  cursor: pointer;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  background-color: var(--ma-border-strong, #dadce0);
  transition: .3s;
  border-radius: 34px;
  box-sizing: border-box;
  overflow: hidden;
}

.mcp-toggle-slider:before {
  position: absolute;
  content: "";
  height: 12px;
  width: 12px;
  left: 3px;
  bottom: 3px;
  background-color: var(--ma-card, #ffffff);
  transition: .3s;
  border-radius: 50%;
  box-shadow: 0 1px 2px rgba(28, 28, 26, 0.08);
  z-index: 1;
}

input:checked + .mcp-toggle-slider {
  background-color: var(--ma-info-foreground);
}

input:focus-visible + .mcp-toggle-slider {
  outline: 2px solid var(--ma-ring);
  outline-offset: 2px;
}

input:checked + .mcp-toggle-slider:before {
  transform: translateX(18px);
}

.mcp-toggle-label {
  font-size: 13px;
  color: var(--ma-foreground, #202124);
  font-weight: 500;
  letter-spacing: 0.2px;
  white-space: nowrap;
  vertical-align: middle;
}

.mcp-toggle-item.disabled {
  opacity: 0.65;
  cursor: not-allowed;
  background-color: var(--ma-muted, #f5f7f9);
}

.mcp-toggle-item.disabled .mcp-toggle-slider {
  background-color: var(--ma-border-strong, #dadce0);
  cursor: not-allowed;
  border-radius: 34px;
  overflow: hidden;
}

.mcp-instruction-btn {
  display: flex;
  justify-content: center;
  align-items: center;
  border-radius: 8px;
  font-weight: 500;
  transition: all 0.2s ease;
  box-shadow: 0 1px 2px rgba(28, 28, 26, 0.05);
}

.mcp-instruction-btn:hover {
  transform: translateY(-1px);
  box-shadow: 0 2px 4px rgba(28, 28, 26, 0.10);
}

.mcp-instruction-btn:active {
  transform: translateY(0);
}

.mcp-instructions-container {
  background-color: var(--ma-muted, #f8f9fa);
  border: 1px solid var(--ma-border, #eaecef);
  border-radius: 10px;
  padding: 16px;
  font-family: monospace;
  font-size: 13px;
  line-height: 1.5;
  color: var(--ma-foreground, #3c4043);
  box-shadow: inset 0 1px 2px rgb(28 28 26 / 0.03);
  width: 100%;
  box-sizing: border-box;
  overflow-wrap: break-word;
}

.mcp-popover {
  position: relative;
}

.mcp-drag-handle {
  position: absolute;
  top: 0;
  left: 50%;
  transform: translateX(-50%);
  width: 80px;
  height: 6px;
  cursor: move;
  z-index: 1001;
  display: flex;
  flex-direction: row;
  align-items: center;
  justify-content: center;
  background-color: var(--ma-border-strong, #dadce0);
  border-bottom-left-radius: 3px;
  border-bottom-right-radius: 3px;
  border: none;
}

.mcp-drag-handle:hover {
  background-color: var(--ma-info-subtle, #e8f0fe);
}

.mcp-drag-handle:hover .mcp-drag-handle-bar {
  background-color: var(--ma-info-foreground);
}

.mcp-drag-handle-bar {
  width: 12px;
  height: 3px;
  background-color: var(--ma-muted-foreground, #5f6368);
  border-radius: 1.5px;
  margin: 0 1px;
  transition: background-color 0.2s ease;
}

@media (prefers-color-scheme: dark) {
  .mcp-main-button {
    background-color: var(--ma-info-subtle, #e8f0fe);
    border-color: var(--ma-info-foreground);
    color: var(--ma-foreground, #ececea);
  }

  .mcp-main-button:hover {
    background-color: var(--ma-info-foreground);
    color: var(--ma-primary-foreground);
  }

  .mcp-main-button.inactive {
    background-color: var(--ma-card, #ffffff);
    border-color: var(--ma-border-strong, #c9c8c0);
    color: var(--ma-muted-foreground, #9aa0a6);
  }

  .mcp-popover {
    background-color: var(--ma-card, #ffffff);
    box-shadow: 0 4px 20px rgba(20,20,20,0.25), 0 2px 8px rgba(20,20,20,0.15);
    border: 1px solid var(--ma-border-strong, #c9c8c0);
    overflow: visible;
  }

  .mcp-popover.position-above::after,
  .mcp-popover.position-below::after {
    background-color: var(--ma-card, #ffffff);
    border-right: 1px solid var(--ma-border-strong, #c9c8c0);
    border-bottom: 1px solid var(--ma-border-strong, #c9c8c0);
  }

  .mcp-toggle-item {
    display: flex;
    justify-content: flex-start;
    align-items: center;
    border-bottom: 1px solid var(--ma-border-strong, #c9c8c0);
    background: var(--ma-card, #ffffff);
  }

  .mcp-toggle-item:hover {
    background-color: var(--ma-info-subtle, #e8f0fe);
  }

  .mcp-toggle-slider {
    background-color: var(--ma-border-strong, #c9c8c0);
  }

  input:checked + .mcp-toggle-slider {
    background-color: var(--ma-info-foreground);
  }

  .mcp-toggle-label {
    color: var(--ma-foreground, #ececea);
  }

  .mcp-toggle-item.disabled {
    background-color: var(--ma-bg-subtle, #f5f5f3);
  }

  .mcp-toggle-item.disabled .mcp-toggle-slider {
    background-color: var(--ma-border-strong, #c9c8c0);
    border-radius: 34px;
    overflow: hidden;
  }

  .mcp-instructions-container {
    background-color: var(--ma-card, #ffffff);
    border: 1px solid var(--ma-border-strong, #c9c8c0);
    color: var(--ma-foreground, #ececea);
    box-shadow: inset 0 1px 2px rgba(20,20,20,0.10);
  }

  .mcp-close-button {
    color: var(--ma-muted-foreground, #9aa0a6);
  }

  .mcp-close-button:hover {
    background-color: var(--ma-info-subtle, #e8f0fe);
    color: var(--ma-info-foreground);
  }
  
  .mcp-drag-handle {
    background-color: var(--ma-border-strong, #c9c8c0);
    border: none;
  }

  .mcp-drag-handle-bar {
    background-color: var(--ma-muted-foreground, #9aa0a6);
  }
  
  .mcp-drag-handle:hover {
    background-color: var(--ma-info-subtle, #e8f0fe);
  }

  .mcp-drag-handle:hover .mcp-drag-handle-bar {
    background-color: var(--ma-info-foreground);
  }
}

/* Hover overlay styles */
.mcp-hover-overlay {
  position: fixed !important;
  background: var(--ma-card, #ffffff) !important;
  border: 1px solid var(--ma-border, #e1e5e9) !important;
  border-radius: 10px !important;
  box-shadow: 0 6px 20px rgba(28, 28, 26, 0.12), 0 2px 8px rgba(28, 28, 26, 0.06) !important;
  padding: 8px !important;
  display: flex !important;
  flex-direction: column !important;
  gap: 4px !important;
  align-items: stretch !important;
  opacity: 0 !important;
  visibility: hidden !important;
  transform: translateY(-8px) scale(0.95) !important;
  transition: all 0.25s cubic-bezier(0.4, 0, 0.2, 1) !important;
  z-index: 2147483647 !important;
  white-space: nowrap !important;
  pointer-events: none !important;
  width: 150px !important;
  min-width: 150px !important;
  max-width: 150px !important;
  box-sizing: border-box !important;
  font-family: inherit !important;
  font-synthesis: none !important;
  text-rendering: optimizeLegibility !important;
  -webkit-font-smoothing: antialiased !important;
  -moz-osx-font-smoothing: grayscale !important;
}

.mcp-hover-overlay.visible {
  opacity: 1 !important;
  visibility: visible !important;
  transform: translateY(0) scale(1) !important;
  pointer-events: auto !important;
}

.mcp-hover-button {
  display: flex !important;
  align-items: center !important;
  justify-content: flex-start !important;
  gap: 8px !important;
  padding: 10px 12px !important;
  border-radius: 6px !important;
  border: none !important;
  background: var(--ma-muted, #f8f9fa) !important;
  color: var(--ma-foreground, #374151) !important;
  font-size: 13px !important;
  font-weight: 500 !important;
  cursor: pointer !important;
  transition: all 0.2s ease !important;
  width: 100% !important;
  min-width: 110px !important;
  max-width: none !important;
  box-sizing: border-box !important;
  font-family: var(--ma-font-sans, -apple-system, "Segoe UI", Roboto, sans-serif) !important;
  text-align: left !important;
  letter-spacing: -0.01em !important;
  white-space: nowrap !important;
  overflow: hidden !important;
}

.mcp-hover-button:hover {
  background: var(--ma-info-subtle, #e3f2fd) !important;
  color: var(--ma-info-foreground, #1565c0) !important;
  transform: scale(1.02) !important;
  box-shadow: 0 2px 8px rgba(9, 105, 218, 0.15) !important;
}

.mcp-hover-button:active {
  transform: scale(0.98) !important;
  box-shadow: 0 1px 3px rgba(9, 105, 218, 0.2) !important;
}

@media (prefers-color-scheme: dark) {
  .mcp-hover-overlay {
    background: var(--ma-popover) !important;
    border-color: var(--ma-border) !important;
    box-shadow: 0 8px 25px rgba(0,0,0,0.3), 0 3px 10px rgba(0,0,0,0.2) !important;
  }

  .mcp-hover-button {
    background: var(--ma-surface-hover) !important;
    color: var(--ma-foreground) !important;
  }

  .mcp-hover-button:hover {
    background: var(--ma-info-subtle) !important;
    color: var(--ma-info-foreground) !important;
    box-shadow: 0 2px 8px rgb(9 105 218 / 0.2) !important;
  }
}

.mcp-tab-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.mcp-tab-row:hover {
  background-color: var(--ma-info-subtle, #e8f0fe);
}

@media (prefers-color-scheme: dark) {
  .mcp-tab-row:hover {
    background-color: var(--ma-info-subtle, #e8f0fe);
  }
}

/* Standalone hover-opened tab picker flyout (page DOM, elevated above site UI). */
.mcp-tab-flyout {
  position: fixed !important;
  width: min(360px, calc(100vw - 16px)) !important;
  display: flex !important;
  flex-direction: column !important;
  background: var(--ma-card, #ffffff) !important;
  border: 1px solid var(--ma-border-strong, #dadce0) !important;
  border-radius: 12px !important;
  overflow: hidden !important;
  box-shadow: 0 12px 32px rgba(28, 28, 26, 0.16), 0 4px 12px rgba(28, 28, 26, 0.08), 0 1px 3px rgba(28, 28, 26, 0.06) !important;
  z-index: 2147483646 !important;
  box-sizing: border-box !important;
  font-family: var(--ma-font-sans, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, sans-serif) !important;
}
.mcp-tab-flyout--down { animation: mcp-flyout-in-down 120ms cubic-bezier(0.2,0,0.2,1) !important; transform-origin: left top !important; }
.mcp-tab-flyout--up   { animation: mcp-flyout-in-up   120ms cubic-bezier(0.2,0,0.2,1) !important; transform-origin: left bottom !important; }
@keyframes mcp-flyout-in-down { from { opacity: 0; transform: translateY(-4px); } to { opacity: 1; transform: translateY(0); } }
@keyframes mcp-flyout-in-up   { from { opacity: 0; transform: translateY(4px);  } to { opacity: 1; transform: translateY(0); } }
.mcp-tab-flyout input[type="checkbox"] { accent-color: var(--ma-info-foreground) !important; }
.mcp-tab-flyout .mcp-tab-list { scrollbar-width: thin; }
@media (prefers-color-scheme: dark) {
  .mcp-tab-flyout {
    background: var(--ma-card, #ffffff) !important;
    border-color: var(--ma-border-strong, #c9c8c0) !important;
    box-shadow: 0 12px 32px rgba(0,0,0,0.45), 0 4px 12px rgba(0,0,0,0.30), 0 1px 3px rgba(0,0,0,0.25) !important;
  }
  .mcp-tab-flyout input[type="checkbox"] { accent-color: var(--ma-info-foreground) !important; }
}
@media (prefers-reduced-motion: reduce) { .mcp-tab-flyout { animation: none !important; } }
`;
function useInjectStyles(isDarkMode: boolean) {
  useEffect(() => {
    document.documentElement.dataset.maTheme = isDarkMode ? 'dark' : 'light';
    if (!document.getElementById('mcp-popover-styles')) {
      const styleEl = document.createElement('style');
      styleEl.id = 'mcp-popover-styles';
      styleEl.textContent = styles;
      document.head.appendChild(styleEl);
    }
    return () => {
      delete document.documentElement.dataset.maTheme;
    };
  }, [isDarkMode]);
}

interface MCPPopoverProps {
  toggleStateManager: {
    getState(): MCPToggleState;
    setMCPEnabled(enabled: boolean): void;
    setAutoInsert(enabled: boolean): void;
    setAutoSubmit(enabled: boolean): void;
    setAutoExecute(enabled: boolean): void;
    updateUI(): void;
  };
  /**
   * Adapter-specific button styling configuration
   * Allows adapters to override the default MCP button styling
   * to match the host website's design system
   */
  adapterButtonConfig?: {
    className?: string;        // Main button class (e.g., 'mcp-gh-button-base')
    contentClassName?: string; // Content wrapper class (e.g., 'mcp-gh-button-content')  
    textClassName?: string;    // Text label class (e.g., 'mcp-gh-button-text')
    iconClassName?: string;    // Icon class (e.g., 'mcp-gh-button-icon')
    activeClassName?: string;  // Active state class (e.g., 'mcp-button-active')
  };
  /**
   * Name of the adapter providing the styling
   * Used for debugging and logging
   */
  adapterName?: string;
}

interface ToggleItemProps {
  id: string;
  label: string;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean, trusted: boolean) => void;
}

const ToggleItem: React.FC<ToggleItemProps> = ({ id, label, checked, disabled, onChange }) => {
  // Tokens fork light/dark in CSS (DESIGN-TOKENS.md) — no per-theme hex needed.
  const toggleTheme = {
    itemBackground: 'var(--ma-card)',
    itemBackgroundHover: 'var(--ma-surface-hover)',
    itemBorderColor: 'var(--ma-border)',
    labelColor: 'var(--ma-foreground)',
    toggleBackground: 'var(--ma-control-border)',
    toggleBackgroundChecked: 'var(--ma-primary)',
    toggleBackgroundDisabled: 'var(--ma-disabled)',
  };

  return (
    <div
      className={`mcp-toggle-item${disabled ? ' disabled' : ''}`}
      style={{
        borderBottom: `1px solid ${toggleTheme.itemBorderColor}`,
        backgroundColor: toggleTheme.itemBackground,
      }}>
      <label
        htmlFor={id}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'flex-start',
        }}>
        <span className="mcp-toggle-checkbox">
          <input
            type="checkbox"
            id={id}
            checked={checked}
            disabled={disabled}
            onChange={e => onChange(e.target.checked, e.nativeEvent.isTrusted)}
          />
          <span
            className="mcp-toggle-slider"
            style={{
              backgroundColor: disabled
                ? toggleTheme.toggleBackgroundDisabled
                : checked
                  ? toggleTheme.toggleBackgroundChecked
                  : toggleTheme.toggleBackground,
            }}></span>
        </span>
        <span
          className="mcp-toggle-label"
          style={{
            cursor: disabled ? 'not-allowed' : 'pointer',
            color: toggleTheme.labelColor,
          }}>
          {label}
        </span>
      </label>
    </div>
  );
};

const CommandGuardrail = ({ disabled }: { disabled: boolean }) => {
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

  if (error) return <button type="button" onClick={() => void sync()}>Guardrail unavailable. Retry</button>;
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
          if (!next && !window.confirm(
            'Disable Command Guardrail for this site in this tab until you turn it back on or close the tab?' +
            '\n\nAutomated commands may delete files or overwrite data without approval.',
          )) return;
          void sync(next);
        }}
      />
      <div role="status" style={{ fontSize: 12, lineHeight: 1.4, whiteSpace: 'normal', color: 'var(--ma-foreground)' }}>
        {enabled ? 'Ask before running risky commands.' : <strong>⚠ Destructive commands may run without approval in this tab.</strong>}
      </div>
    </div>
  );
};

export const MCPPopover: React.FC<MCPPopoverProps> = ({ toggleStateManager, adapterButtonConfig, adapterName }) => {
  const isDarkMode = useThemeDetector();

  // Use Zustand hooks for adapter and user preferences
  const { plugin: activePlugin, insertText, attachFile, isReady: isAdapterActive } = useCurrentAdapter();
  const { preferences, updatePreferences } = useUserPreferences();
  
  // Use MCP state hook to get persistent MCP toggle state
  const { mcpEnabled: mcpEnabledFromStore, setMCPEnabled } = useMCPState();

  // Debug: Log adapter state changes
  useEffect(() => {
    logger.debug(`Adapter state changed:`, {
      isAdapterActive,
      hasActivePlugin: !!activePlugin,
      pluginName: activePlugin?.name,
      hasInsertText: !!insertText,
      hasAttachFile: !!attachFile,
      capabilities: activePlugin?.capabilities,
      adapterName,
      hasAdapterButtonConfig: !!adapterButtonConfig
    });
  }, [isAdapterActive, activePlugin, insertText, attachFile, adapterName, adapterButtonConfig]);

  // Debug: Log instructions state for debugging
  useEffect(() => {
    logger.debug(`Instructions state:`, {
      hasInstructions: !!instructionsState.instructions,
      instructionsLength: instructionsState.instructions.length,
      preferences: preferences
    });
  }, [instructionsState.instructions, preferences]);

  // Color scheme for the popover
  // Tokens fork light/dark in CSS (DESIGN-TOKENS.md) — no per-theme hex needed.
  const theme = {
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
  useInjectStyles(isDarkMode);
  const [state, setState] = useState<MCPToggleState>(() => {
    // Initialize state with current MCP state from store
    const initialState = toggleStateManager.getState();
    return {
      ...initialState,
      mcpEnabled: mcpEnabledFromStore // Use the persistent MCP state from store
    };
  });
  // Instructions come directly from the global state (managed by Instructions panel in sidebar)
  const [instructions, setInstructions] = useState(instructionsState.instructions || '');
  const [copyStatus, setCopyStatus] = useState<'Copy' | 'Copied!' | 'Error'>('Copy');
  const [insertStatus, setInsertStatus] = useState<'Insert' | 'Inserted!' | 'No Adapter' | 'No Content' | 'Failed'>('Insert');
  const [attachStatus, setAttachStatus] = useState<'Attach' | 'Attached!' | 'No File' |'Not Supported'| 'Error'>('Attach');
  const [isPopoverOpen, setIsPopoverOpen] = useState(false);
  const [isHoverOverlayVisible, setIsHoverOverlayVisible] = useState(false);
  const [hoverOverlayPosition, setHoverOverlayPosition] = useState({ x: 0, y: 0 });
  const [isSidebarVisible, setIsSidebarVisible] = useState(true); // Track sidebar visibility
  const popoverRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const hoverTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const hoverOverlayRef = useRef<HTMLDivElement>(null);

  // Standalone tab-picker flyout (opened by hovering either "Tabs" affordance).
  const [isTabPanelOpen, setIsTabPanelOpen] = useState(false);
  const [tabPanelAnchor, setTabPanelAnchor] = useState<DOMRect | null>(null);
  const tabPanelTriggerRef = useRef<HTMLElement | null>(null);
  const tabOpenTimerRef = useRef<NodeJS.Timeout | null>(null);
  const tabCloseTimerRef = useRef<NodeJS.Timeout | null>(null);

  // Update state from manager
  const updateState = useCallback(() => {
    const currentState = toggleStateManager.getState();
    setState(prevState => ({
      ...currentState,
      mcpEnabled: mcpEnabledFromStore // Always sync with persistent MCP state from store
    }));
  }, [toggleStateManager, mcpEnabledFromStore]);

  // Sync state when MCP state changes from store (e.g., from other UI components or on page load)
  useEffect(() => {
    logger.debug(`MCP state changed to: ${mcpEnabledFromStore}, updating MCP toggle UI`);
    setState(prevState => {
      const newState = {
        ...prevState,
        mcpEnabled: mcpEnabledFromStore
      };
      logger.debug(`State updated:`, newState);
      return newState;
    });
  }, [mcpEnabledFromStore]);

  // Subscribe to global instructions state changes (Instructions panel is source of truth)
  useEffect(() => {
    // Initial sync
    setInstructions(instructionsState.instructions || '');
    
    // Subscribe to changes in the global instructions state
    const unsubscribe = instructionsState.subscribe(newInstructions => {
      setInstructions(newInstructions);
    });

    // Clean up subscription on unmount
    return () => {
      unsubscribe();
    };
  }, []);

  // Initialize and sync popover state with persistent MCP state from store
  useEffect(() => {
    // Force initial state sync to ensure popover reflects current persistent MCP state
    const currentToggleState = toggleStateManager.getState();
    logger.debug(`Initial state sync - toggleManager: ${currentToggleState.mcpEnabled}, store MCP: ${mcpEnabledFromStore}`);

    // Sync automation state from user preferences
    const syncedState = {
      ...currentToggleState,
      mcpEnabled: mcpEnabledFromStore, // Always prioritize persistent MCP state from store
      autoInsert: preferences.autoInsert || false,
      autoSubmit: preferences.autoSubmit || false,
      autoExecute: preferences.autoExecute || false,
    };

    setState(syncedState);

    // Also sync the legacy toggle state manager
    toggleStateManager.setAutoInsert(preferences.autoInsert || false);
    toggleStateManager.setAutoSubmit(preferences.autoSubmit || false);
    toggleStateManager.setAutoExecute(preferences.autoExecute || false);
  }, [toggleStateManager, mcpEnabledFromStore, preferences.autoInsert, preferences.autoSubmit, preferences.autoExecute]); // Include dependencies

  // Track sidebar visibility from window.activeSidebarManager and Zustand store
  useEffect(() => {
    // Listen for sidebar visibility changes via custom events
    const handleSidebarVisibilityChange = (event: CustomEvent) => {
      const { visible } = event.detail;
      logger.debug(`Sidebar visibility changed to: ${visible}`);
      setIsSidebarVisible(visible);
    };

    window.addEventListener('ui:sidebar-toggle' as any, handleSidebarVisibilityChange);

    // Also check activeSidebarManager if available
    const checkSidebarVisibility = () => {
      const manager = (window as any).activeSidebarManager;
      if (manager && manager._isVisible !== undefined) {
        setIsSidebarVisible(manager._isVisible);
      }
    };

    // Check initially and periodically
    checkSidebarVisibility();
    const intervalId = setInterval(checkSidebarVisibility, 1000);

    return () => {
      window.removeEventListener('ui:sidebar-toggle' as any, handleSidebarVisibilityChange);
      clearInterval(intervalId);
    };
  }, []);

  // Handlers for toggles
  const handleMCP = (checked: boolean) => {
    logger.debug(`MCP toggle changed to: ${checked}`);
    
    // Update the persistent MCP state in store (this will automatically control sidebar visibility)
    setMCPEnabled(checked, 'mcp-popover-user-toggle');
    
    // Also inform the legacy toggle state manager for compatibility
    toggleStateManager.setMCPEnabled(checked);
    
    // State will be updated automatically through the MCP state effect
  };

  const handleAutoInsert = (checked: boolean) => {
    logger.debug(`Auto Attach toggle changed to: ${checked}`);
    
    // Update user preferences store
    updatePreferences({ autoInsert: checked });
    
    // Also update legacy toggle state manager for compatibility
    toggleStateManager.setAutoInsert(checked);
    updateState();
    
    // Update automation state on window for render_prescript access
    AutomationService.getInstance().updateAutomationStateOnWindow().catch(console.error);
  };

  const handleAutoSubmit = (checked: boolean) => {
    logger.debug(`Auto Submit toggle changed to: ${checked}`);
    
    // Update user preferences store
    updatePreferences({ autoSubmit: checked });
    
    // Also update legacy toggle state manager for compatibility
    toggleStateManager.setAutoSubmit(checked);
    updateState();
    
    // Update automation state on window for render_prescript access
    AutomationService.getInstance().updateAutomationStateOnWindow().catch(console.error);
  };

  const handleAutoExecute = (checked: boolean) => {
    logger.debug(`Auto Execute toggle changed to: ${checked}`);
    
    // Update user preferences store
    updatePreferences({ autoExecute: checked });
    
    // Also update legacy toggle state manager for compatibility
    toggleStateManager.setAutoExecute(checked);
    updateState();
    
    // Update automation state on window for render_prescript access
    AutomationService.getInstance().updateAutomationStateOnWindow().catch(console.error);
  };

  // Action buttons
  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(instructions);
      setCopyStatus('Copied!');
      setTimeout(() => setCopyStatus('Copy'), 1200);
    } catch {
      setCopyStatus('Error');
      setTimeout(() => setCopyStatus('Copy'), 1200);
    }
  };


  const handleInsert = async () => {
    if (!instructions.trim()) {
      setInsertStatus('No Content');
      setTimeout(() => setInsertStatus('Insert'), 1200);
      return;
    }

    // Add more detailed debugging
    logger.debug(`handleInsert called - isAdapterActive: ${isAdapterActive}, activePlugin: ${!!activePlugin}, insertText: ${!!insertText}`);
    if (activePlugin) {
      logger.debug(`Active plugin details:`, {
        name: activePlugin.name,
        capabilities: activePlugin.capabilities,
        hasInsertText: !!activePlugin.insertText
      });
    }

    // Try with a small delay first to allow state to propagate
    if (!isAdapterActive || !activePlugin || !insertText) {
      logger.debug(`Adapter not immediately ready, waiting 100ms and retrying...`);
      await new Promise(resolve => setTimeout(resolve, 100));
    }

    if (isAdapterActive && activePlugin && insertText) {
      try {
        logger.debug(`Attempting to insert text using ${activePlugin.name} adapter`);
        const success = await insertText(instructions, { source: 'instructions' });
        if (success) {
          telemetry('instructions');
          setInsertStatus('Inserted!');
          logger.debug(`Text inserted successfully using ${activePlugin.name} adapter`);
        } else {
          setInsertStatus('Failed');
          logger.warn(`Text insertion failed using ${activePlugin.name} adapter`);
        }
      } catch (error) {
        logger.error(`Error inserting text:`, error);
        setInsertStatus('Failed');
      }
    } else {
      setInsertStatus('No Adapter');
      logger.warn(`No active adapter available for text insertion. isAdapterActive: ${isAdapterActive}, activePlugin: ${!!activePlugin}, insertText: ${!!insertText}`);
      if (activePlugin) {
        logger.warn(`Active plugin details:`, {
          name: activePlugin.name,
          capabilities: activePlugin.capabilities,
          hasInsertTextMethod: !!activePlugin.insertText
        });
      }
    }
    setTimeout(() => setInsertStatus('Insert'), 1200);
  };


  const handleToggleSidebar = async () => {
    logger.debug(`Toggle sidebar requested. Current state: ${isSidebarVisible}`);

    try {
      const manager = (window as any).activeSidebarManager;

      if (manager) {
        if (isSidebarVisible) {
          logger.debug('[MCPPopover] Hiding sidebar via activeSidebarManager');
          await manager.hide();
        } else {
          logger.debug('[MCPPopover] Showing sidebar via activeSidebarManager');
          await manager.show();
        }
      } else {
        logger.warn('[MCPPopover] activeSidebarManager not available, using fallback');
        // Fallback: Use Zustand store directly
        const { useUIStore } = await import('../../stores/ui.store');
        const store = useUIStore.getState();
        store.setSidebarVisibility(!isSidebarVisible, 'mcp-popover-toggle');
      }

      // Update local state immediately for responsive UI
      setIsSidebarVisible(!isSidebarVisible);
    } catch (error) {
      logger.error('[MCPPopover] Error toggling sidebar:', error);
    }
  };

  const handleAttach = async () => {
    // Add more detailed debugging
    logger.debug(`handleAttach called - isAdapterActive: ${isAdapterActive}, activePlugin: ${!!activePlugin}, attachFile: ${!!attachFile}`);
    if (activePlugin) {
      logger.debug(`Active plugin details for attach:`, {
        name: activePlugin.name,
        capabilities: activePlugin.capabilities,
        hasAttachFile: !!activePlugin.attachFile,
        supportsFileAttachment: activePlugin.capabilities.includes('file-attachment')
      });
    }

    if (!instructions.trim()) {
      setAttachStatus('No File');
      setTimeout(() => setAttachStatus('Attach'), 1200);
      return;
    }

    // Try with a small delay first to allow state to propagate
    if (!isAdapterActive || !activePlugin || !attachFile) {
      logger.debug(`Adapter not immediately ready for attachment, waiting 100ms and retrying...`);
      await new Promise(resolve => setTimeout(resolve, 100));
    }

    if (isAdapterActive && activePlugin && attachFile) {
      if (!activePlugin.capabilities.includes('file-attachment')) {
      setAttachStatus('Not Supported');
      logger.warn(`File attachment not supported by ${activePlugin.name} adapter`);
      return;
      }

      const fileName = 'dreamwalk_mcp_instructions.txt';
      const file = new File([instructions], fileName, { type: 'text/plain' });
      try {
      logger.debug(`Attempting to attach file using ${activePlugin.name} adapter`);
      const success = await attachFile(file);
      if (success) {
        setAttachStatus('Attached!');
        logger.debug(`File attached successfully using ${activePlugin.name} adapter`);
      } else {
        setAttachStatus('Error');
        logger.warn(`File attachment failed using ${activePlugin.name} adapter`);
      }
      } catch (error) {
      logger.error(`Error attaching file:`, error);
      setAttachStatus('Error');
      }
    } else {
      setAttachStatus('No File');
      logger.warn(`Cannot attach file. isAdapterActive: ${isAdapterActive}, activePlugin: ${!!activePlugin}, attachFile: ${!!attachFile}`);
      if (activePlugin) {
      logger.warn(`Active plugin details:`, {
        name: activePlugin.name,
        capabilities: activePlugin.capabilities,
        hasAttachFileMethod: !!activePlugin.attachFile
      });
      }
    }
    setTimeout(() => setAttachStatus('Attach'), 1200);
  };

  // Update hover overlay position
  const updateHoverOverlayPosition = useCallback(() => {
    if (buttonRef.current) {
      const rect = buttonRef.current.getBoundingClientRect();
      const overlayWidth = 150; // fixed width from CSS (updated for 4 buttons)
      const overlayHeight = 180; // approximate height for 4 buttons

      // Calculate position above the button
      let x = rect.right - overlayWidth + 10; // Align to right edge with some offset
      let y = rect.top - overlayHeight - 10; // Position above with gap

      // Keep within viewport bounds
      const viewportWidth = window.innerWidth;
      
      // Adjust horizontal position if going off screen
      if (x < 10) {
        x = 10;
      } else if (x + overlayWidth > viewportWidth - 10) {
        x = viewportWidth - overlayWidth - 10;
      }
      
      // Adjust vertical position if going off screen
      if (y < 10) {
        y = rect.bottom + 10; // Position below if not enough space above
      }
      
      setHoverOverlayPosition({ x, y });
    }
  }, []);

  // Hover overlay handlers
  const handleMouseEnter = useCallback(() => {
    if (hoverTimeoutRef.current) {
      clearTimeout(hoverTimeoutRef.current);
    }
    updateHoverOverlayPosition();
    setIsHoverOverlayVisible(true);
  }, [updateHoverOverlayPosition]);

  const handleMouseLeave = useCallback(() => {
    hoverTimeoutRef.current = setTimeout(() => {
      setIsHoverOverlayVisible(false);
    }, 200);
  }, []);

  const handleHoverOverlayEnter = () => {
    if (hoverTimeoutRef.current) {
      clearTimeout(hoverTimeoutRef.current);
    }
  };

  const handleHoverOverlayLeave = () => {
    setIsHoverOverlayVisible(false);
  };

  // --- Standalone tab-picker flyout: open-state + hover-intent helpers ---
  const cancelTabPanelOpen = useCallback(() => {
    if (tabOpenTimerRef.current) {
      clearTimeout(tabOpenTimerRef.current);
      tabOpenTimerRef.current = null;
    }
  }, []);

  const cancelTabPanelClose = useCallback(() => {
    if (tabCloseTimerRef.current) {
      clearTimeout(tabCloseTimerRef.current);
      tabCloseTimerRef.current = null;
    }
  }, []);

  const openTabPanel = useCallback(
    (el: HTMLElement) => {
      cancelTabPanelOpen();
      cancelTabPanelClose();
      tabPanelTriggerRef.current = el;
      setTabPanelAnchor(el.getBoundingClientRect());
      setIsTabPanelOpen(true);
    },
    [cancelTabPanelOpen, cancelTabPanelClose],
  );

  const closeTabPanel = useCallback(() => {
    cancelTabPanelOpen();
    cancelTabPanelClose();
    setIsTabPanelOpen(false);
  }, [cancelTabPanelOpen, cancelTabPanelClose]);

  const scheduleTabPanelOpen = useCallback(
    (el: HTMLElement) => {
      cancelTabPanelOpen();
      cancelTabPanelClose();
      tabOpenTimerRef.current = setTimeout(() => openTabPanel(el), 150);
    },
    [cancelTabPanelOpen, cancelTabPanelClose, openTabPanel],
  );

  const scheduleTabPanelClose = useCallback(() => {
    cancelTabPanelOpen();
    cancelTabPanelClose();
    tabCloseTimerRef.current = setTimeout(() => setIsTabPanelOpen(false), 300);
  }, [cancelTabPanelOpen, cancelTabPanelClose]);

  // Live rect while the trigger is connected; frozen anchor once it unmounts (overlay).
  const getTabPanelAnchorRect = useCallback(
    () =>
      tabPanelTriggerRef.current?.isConnected
        ? tabPanelTriggerRef.current.getBoundingClientRect()
        : (tabPanelAnchor as DOMRect),
    [tabPanelAnchor],
  );

  // Trigger hover/click handlers (shared by both "Tabs" affordances).
  const handleTabTriggerEnter = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      cancelTabPanelClose();
      if (!isTabPanelOpen) scheduleTabPanelOpen(e.currentTarget);
    },
    [cancelTabPanelClose, isTabPanelOpen, scheduleTabPanelOpen],
  );

  const handleTabTriggerLeave = useCallback(() => {
    cancelTabPanelOpen();
    if (isTabPanelOpen) scheduleTabPanelClose();
  }, [cancelTabPanelOpen, isTabPanelOpen, scheduleTabPanelClose]);

  const handleTabTriggerClick = useCallback(
    (e: React.MouseEvent<HTMLElement>) => {
      cancelTabPanelOpen();
      if (isTabPanelOpen) closeTabPanel();
      else openTabPanel(e.currentTarget);
    },
    [cancelTabPanelOpen, isTabPanelOpen, closeTabPanel, openTabPanel],
  );

  // Pointer entered the panel: keep it open, and keep the hover overlay alive so it
  // doesn't vanish mid-path when the panel was opened from it.
  const handleTabPanelPointerEnter = useCallback(() => {
    cancelTabPanelClose();
    handleHoverOverlayEnter();
  }, [cancelTabPanelClose]);

  const closePopover = () => {
    setIsPopoverOpen(false);
    buttonRef.current?.focus({ preventScroll: true });
  };

  // Popover show/hide logic
  const containerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      // Check if click is outside both the button and the popover
      const isButtonClick = buttonRef.current && buttonRef.current.contains(e.target as Node);
      const isPopoverClick = popoverRef.current && popoverRef.current.contains(e.target as Node);
      const isPortalClick = document.getElementById('mcp-popover-portal')?.contains(e.target as Node);
      const isTabPanelClick = document.getElementById('mcp-tab-flyout')?.contains(e.target as Node);

      if (!isButtonClick && !isPopoverClick && !isPortalClick && !isTabPanelClick) {
        setIsPopoverOpen(false);
      }
    };

    if (isPopoverOpen) {
      setIsHoverOverlayVisible(false);
      if (buttonRef.current?.matches(':focus-visible')) {
        popoverRef.current?.querySelector<HTMLButtonElement>('.mcp-close-button')?.focus({ preventScroll: true });
      }
      // Add a slight delay to avoid immediate trigger
      setTimeout(() => {
        document.addEventListener('mousedown', handleClickOutside);
      }, 10);
    } else {
      document.removeEventListener('mousedown', handleClickOutside);
    }

    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [isPopoverOpen]);

  // Update hover overlay position on scroll/resize
  useEffect(() => {
    if (isHoverOverlayVisible) {
      updateHoverOverlayPosition();
      
      const handleScrollResize = () => {
        updateHoverOverlayPosition();
      };
      
      window.addEventListener('scroll', handleScrollResize, true);
      window.addEventListener('resize', handleScrollResize);
      
      return () => {
        window.removeEventListener('scroll', handleScrollResize, true);
        window.removeEventListener('resize', handleScrollResize);
      };
    }
    return undefined;
  }, [isHoverOverlayVisible, updateHoverOverlayPosition]);

  // Cleanup hover + tab-panel timers on unmount
  useEffect(() => {
    return () => {
      if (hoverTimeoutRef.current) clearTimeout(hoverTimeoutRef.current);
      if (tabOpenTimerRef.current) clearTimeout(tabOpenTimerRef.current);
      if (tabCloseTimerRef.current) clearTimeout(tabCloseTimerRef.current);
    };
  }, []);

  // Derived disabled states
  const autoInsertDisabled = !state.mcpEnabled;
  const autoSubmitDisabled = !state.mcpEnabled || !state.autoInsert;
  const autoExecuteDisabled = !state.mcpEnabled;

  // Determine button styling based on adapter configuration
  const buttonClassName = adapterButtonConfig?.className
    ? `${adapterButtonConfig.className}${state.mcpEnabled && adapterButtonConfig.activeClassName ? ` ${adapterButtonConfig.activeClassName}` : ''}`
    : `mcp-main-button${state.mcpEnabled ? '' : ' inactive'}`;

  const buttonContent = adapterButtonConfig?.contentClassName ? (
    <span className={adapterButtonConfig.contentClassName}>
        <img 
          src={chrome.runtime.getURL('icon-34.png')} 
          alt="MCP Logo" 
          className={adapterButtonConfig.iconClassName || ''}
        style={{ width: '20px', height: '20px', borderRadius: '50%' }}
        />
      <span className={adapterButtonConfig.textClassName || ''}>MCP</span>
    </span>
  ) : (
    <>
      <img 
        src={chrome.runtime.getURL('icon-34.png')} 
        alt="MCP Logo" 
        style={{ width: '20px', height: '20px', marginRight: '1px', verticalAlign: 'middle', borderRadius: '50%' }}
      />
      MCP
    </>
  );

  return (
    <div className="mcp-popover-container" id="mcp-popover-container" ref={containerRef}>
      <div 
        style={{ position: 'relative', display: 'inline-block' }}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
      >
        <button
          className={buttonClassName}
          aria-label={`MCP Settings - ${state.mcpEnabled ? 'Active' : 'Inactive'}`}
          title={`MCP Settings - ${state.mcpEnabled ? 'Sidebar Visible' : 'Sidebar Hidden'}`}
          type="button"
          aria-expanded={isPopoverOpen}
          ref={buttonRef}
          onClick={() => setIsPopoverOpen(!isPopoverOpen)}>
          {buttonContent}
        </button>
      </div>
      
      {/* Hover overlay portal */}
      {!isPopoverOpen && isHoverOverlayVisible && createPortal(
        <div 
          className={`mcp-hover-overlay ${isHoverOverlayVisible ? 'visible' : ''}`}
          ref={hoverOverlayRef}
          onMouseEnter={handleHoverOverlayEnter}
          onMouseLeave={handleHoverOverlayLeave}
          style={{
            left: `${hoverOverlayPosition.x}px`,
            top: `${hoverOverlayPosition.y}px`,
          }}
        >
          <button
            className="mcp-hover-button"
            onClick={handleInsert}
            title="Insert instructions"
            type="button"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" style={{ flexShrink: 0 }}>
              <path d="M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/>
            </svg>
            Insert
          </button>
          <button
            className="mcp-hover-button"
            onClick={handleAttach}
            title="Attach instructions as file"
            type="button"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" style={{ flexShrink: 0 }}>
              <path d="M16.5 6v11.5c0 2.21-1.79 4-4 4s-4-1.79-4-4V5c0-1.38 1.12-2.5 2.5-2.5s2.5 1.12 2.5 2.5v10.5c0 .55-.45 1-1 1s-1-.45-1-1V6H10v9.5c0 1.38 1.12 2.5 2.5 2.5s2.5-1.12 2.5-2.5V5c0-2.21-1.79-4-4-4S7 2.79 7 5v12.5c0 3.04 2.46 5.5 5.5 5.5s5.5-2.46 5.5-5.5V6h-1.5z"/>
            </svg>
            Attach
          </button>
          <button
            className="mcp-hover-button"
            onClick={handleToggleSidebar}
            title={isSidebarVisible ? "Hide sidebar" : "Show sidebar"}
            type="button"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" style={{ flexShrink: 0 }}>
              {isSidebarVisible ? (
                // Eye-off icon (hide)
                <path d="M12 7c2.76 0 5 2.24 5 5 0 .65-.13 1.26-.36 1.83l2.92 2.92c1.51-1.26 2.7-2.89 3.43-4.75-1.73-4.39-6-7.5-11-7.5-1.4 0-2.74.25-3.98.7l2.16 2.16C10.74 7.13 11.35 7 12 7zM2 4.27l2.28 2.28.46.46C3.08 8.3 1.78 10.02 1 12c1.73 4.39 6 7.5 11 7.5 1.55 0 3.03-.3 4.38-.84l.42.42L19.73 22 21 20.73 3.27 3 2 4.27zM7.53 9.8l1.55 1.55c-.05.21-.08.43-.08.65 0 1.66 1.34 3 3 3 .22 0 .44-.03.65-.08l1.55 1.55c-.67.33-1.41.53-2.2.53-2.76 0-5-2.24-5-5 0-.79.2-1.53.53-2.2zm4.31-.78l3.15 3.15.02-.16c0-1.66-1.34-3-3-3l-.17.01z"/>
              ) : (
                // Eye icon (show)
                <path d="M12 4.5C7 4.5 2.73 7.61 1 12c1.73 4.39 6 7.5 11 7.5s9.27-3.11 11-7.5c-1.73-4.39-6-7.5-11-7.5zM12 17c-2.76 0-5-2.24-5-5s2.24-5 5-5 5 2.24 5 5-2.24 5-5 5zm0-8c-1.66 0-3 1.34-3 3s1.34 3 3 3 3-1.34 3-3-1.34-3-3-3z"/>
              )}
            </svg>
            {isSidebarVisible ? 'Hide Sidebar' : 'Show Sidebar'}
          </button>
          <button
            className="mcp-hover-button"
            data-mcp-tabs-trigger="true"
            onClick={handleTabTriggerClick}
            onMouseEnter={handleTabTriggerEnter}
            onMouseLeave={handleTabTriggerLeave}
            title="Attach browser tabs"
            type="button"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" style={{ flexShrink: 0 }}>
              <path d="M3 5h10v2H3V5zm0 4h10v2H3V9zm0 4h7v2H3v-2zm14-8h4v14a2 2 0 0 1-2 2h-2a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z" />
            </svg>
            Tabs
          </button>
          <button
            className="mcp-hover-button"
            onClick={() => setIsPopoverOpen(!isPopoverOpen)}
            title="Configure MCP settings"
            type="button"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" style={{ flexShrink: 0 }}>
              <path d="M19.14,12.94c0.04-0.3,0.06-0.61,0.06-0.94c0-0.32-0.02-0.64-0.07-0.94l2.03-1.58c0.18-0.14,0.23-0.41,0.12-0.61 l-1.92-3.32c-0.12-0.22-0.37-0.29-0.59-0.22l-2.39,0.96c-0.5-0.38-1.03-0.7-1.62-0.94L14.4,2.81c-0.04-0.24-0.24-0.41-0.48-0.41 h-3.84c-0.24,0-0.43,0.17-0.47,0.41L9.25,5.35C8.66,5.59,8.12,5.92,7.63,6.29L5.24,5.33c-0.22-0.08-0.47,0-0.59,0.22L2.74,8.87 C2.62,9.08,2.66,9.34,2.86,9.48l2.03,1.58C4.84,11.36,4.82,11.69,4.82,12s0.02,0.64,0.07,0.94l-2.03,1.58 c-0.18,0.14-0.23,0.41-0.12,0.61l1.92,3.32c0.12,0.22,0.37,0.29,0.59,0.22l2.39-0.96c0.5,0.38,1.03,0.7,1.62,0.94l0.36,2.54 c0.05,0.24,0.24,0.41,0.48,0.41h3.84c0.24,0,0.44-0.17,0.47-0.41l0.36-2.54c0.59-0.24,1.13-0.56,1.62-0.94l2.39,0.96 c0.22,0.08,0.47,0,0.59-0.22l1.92-3.32c0.12-0.22,0.07-0.47-0.12-0.61L19.14,12.94z M12,15.6c-1.98,0-3.6-1.62-3.6-3.6 s1.62-3.6,3.6-3.6s3.6,1.62,3.6,3.6S13.98,15.6,12,15.6z"/>
            </svg>
            Configure
          </button>
        </div>,
        document.body
      )}
      <PopoverPortal isOpen={isPopoverOpen} triggerRef={buttonRef}>
        <div
          className="mcp-popover position-above"
          ref={popoverRef}
          onKeyDown={event => {
            if (event.key === 'Escape' && !isTabPanelOpen) {
              event.stopPropagation();
              closePopover();
            }
          }}
          style={{
            display: 'flex',
            flexDirection: 'row',
            minHeight: 280,
            padding: 0,
            width: '650px',
            position: 'relative',
            borderRadius: '16px',
            boxShadow: theme.boxShadow,
            overflow: 'hidden',
            backgroundColor: theme.mainBackground,
            border: `1px solid ${theme.borderColor}`,
          }}>
          <button
            className="mcp-close-button"
            onClick={closePopover}
            aria-label="Close"
            title="Close"
            type="button"
            style={{
              color: theme.secondaryText,
            }}>
            ✕
          </button>
          {/* Toggles column */}
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              flex: '0 0 230px',
              overflowY: 'auto',
              padding: '20px 12px',
              gap: 12,
              borderRight: `1px solid ${theme.dividerColor}`,
              background: theme.mainBackground,
              boxSizing: 'border-box',
            }}>
            <ToggleItem id="mcp-toggle" label="MCP" checked={state.mcpEnabled} disabled={false} onChange={handleMCP} />
            <ToggleItem
              id="auto-insert-toggle"
              label="Auto Attach"
              checked={state.autoInsert}
              disabled={autoInsertDisabled}
              onChange={handleAutoInsert}
            />
            <ToggleItem
              id="auto-submit-toggle"
              label="Auto Submit"
              checked={state.autoSubmit}
              disabled={autoSubmitDisabled}
              onChange={handleAutoSubmit}
            />
            <ToggleItem
              id="auto-execute-toggle"
              label="Auto Execute"
              checked={state.autoExecute}
              disabled={autoExecuteDisabled}
              onChange={handleAutoExecute}
            />
            <CommandGuardrail disabled={!state.mcpEnabled} />
            <button
              className="mcp-instruction-btn"
              data-mcp-tabs-trigger="true"
              style={{
                marginTop: 'auto',
                padding: '10px 0',
                fontSize: 13,
                fontWeight: 500,
                borderRadius: 8,
                border: `1px solid ${isTabPanelOpen ? theme.buttonBackgroundActive : theme.borderColor}`,
                background: isTabPanelOpen ? theme.buttonBackground : theme.secondaryBackground,
                color: theme.primaryText,
                cursor: 'pointer',
                gap: 6,
              }}
              onClick={handleTabTriggerClick}
              onMouseEnter={e => {
                e.currentTarget.style.background = theme.buttonBackground;
                handleTabTriggerEnter(e);
              }}
              onMouseLeave={e => {
                e.currentTarget.style.background = isTabPanelOpen ? theme.buttonBackground : theme.secondaryBackground;
                handleTabTriggerLeave();
              }}
              type="button">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" style={{ flexShrink: 0 }}>
                <path d="M3 5h10v2H3V5zm0 4h10v2H3V9zm0 4h7v2H3v-2zm14-8h4v14a2 2 0 0 1-2 2h-2a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z" />
              </svg>
              Tabs
            </button>
          </div>
          {/* Instruction panel column */}
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              flex: 1,
              padding: '20px 20px 16px 20px',
              background: theme.mainBackground,
              boxSizing: 'border-box',
              overflow: 'auto',
            }}>
            <div
              style={{
                fontWeight: '600',
                fontSize: 16,
                marginBottom: 16,
                letterSpacing: 0.5,
                color: theme.primaryText,
                paddingBottom: 4,
                borderBottom: `1px solid ${theme.dividerColor}`,
              }}>
              Instructions
            </div>
            <div
              className="mcp-instructions-container"
              role="region"
              aria-label="Instructions"
              tabIndex={0}
              style={{
                flex: 1,
                minHeight: 180,
                maxHeight: 320,
                overflowY: 'auto',
                overflowX: 'auto',
                margin: '0 0 20px 0',
                whiteSpace: 'pre-wrap',
                width: '100%',
                boxSizing: 'border-box',
                backgroundColor: theme.secondaryBackground,
                color: theme.primaryText,
                border: `1px solid ${theme.borderColor}`,
                boxShadow: theme.innerShadow,
              }}>
              {instructions || (
                <div style={{ 
                  color: theme.secondaryText, 
                  fontStyle: 'italic',
                  padding: '10px',
                  textAlign: 'center' 
                }}>
                  {!instructionsState.instructions 
                    ? 'Loading instructions...' 
                    : 'Generating instructions...'
                  }
                </div>
              )}
            </div>
            <div
              style={{
                display: 'flex',
                gap: 20,
                justifyContent: 'space-between',
                width: '100%',
                marginTop: 0,
                marginBottom: 16,
                paddingRight: 16,
              }}>
              <button
                className="mcp-instruction-btn"
                style={{
                  flex: 1,
                  padding: '12px 0',
                  fontSize: 14,
                  fontWeight: 500,
                  borderRadius: 8,
                  border: `1px solid ${theme.borderColor}`,
                  background: theme.secondaryBackground,
                  cursor: 'pointer',
                  color: theme.primaryText,
                }}
                onClick={handleCopy}
                onMouseEnter={e => (e.currentTarget.style.background = theme.buttonBackground)}
                onMouseLeave={e => (e.currentTarget.style.background = theme.secondaryBackground)}
                type="button">
                {copyStatus}
              </button>
              <button
                className="mcp-instruction-btn"
                style={{
                  flex: 1,
                  padding: '12px 0',
                  fontSize: 14,
                  fontWeight: 500,
                  borderRadius: 8,
                  border: `1px solid ${theme.borderColor}`,
                  background: theme.secondaryBackground,
                  cursor: 'pointer',
                  color: theme.primaryText,
                }}
                onClick={handleInsert}
                onMouseEnter={e => (e.currentTarget.style.background = theme.buttonBackground)}
                onMouseLeave={e => (e.currentTarget.style.background = theme.secondaryBackground)}
                type="button">
                {insertStatus}
              </button>
              <button
                className="mcp-instruction-btn"
                style={{
                  flex: 1,
                  padding: '12px 0',
                  fontSize: 14,
                  fontWeight: 500,
                  borderRadius: 8,
                  border: `1px solid ${theme.borderColor}`,
                  background: theme.secondaryBackground,
                  cursor: 'pointer',
                  color: theme.primaryText,
                }}
                onClick={handleAttach}
                onMouseEnter={e => (e.currentTarget.style.background = theme.buttonBackground)}
                onMouseLeave={e => (e.currentTarget.style.background = theme.secondaryBackground)}
                type="button">
                {attachStatus}
              </button>
            </div>
          </div>
        </div>
      </PopoverPortal>
      {isTabPanelOpen && tabPanelAnchor && (
        <TabPickerPanel
          theme={theme}
          anchorRect={tabPanelAnchor}
          getAnchorRect={getTabPanelAnchorRect}
          onClose={closeTabPanel}
          onPointerEnter={handleTabPanelPointerEnter}
          onPointerLeave={scheduleTabPanelClose}
        />
      )}
    </div>
  );
};

export default MCPPopover;
