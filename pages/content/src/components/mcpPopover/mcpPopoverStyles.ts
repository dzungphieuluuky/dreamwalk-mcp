// CSS for the component using the provided color scheme.
// This sheet is injected into document.head (light DOM), so it must define the
// --ma-* tokens itself. Dark fork: :root[data-ma-theme="dark"], synced from the
// host-luminance detector in useInjectStyles below. Sync with packages/shared/lib/tokens.css.
export const MCP_POPOVER_STYLES = `
/* Scoped button reset for Liquid Glass controls inside the Light-DOM popover
   (popover-glass.css omits Tailwind preflight to avoid affecting host pages).
   Specificity (0,1,0) beats host element resets (e.g. button { ... }) while
   letting utilities in #mcp-popover-glass-styles (appended after this sheet) win. */
.dw-glass-scope :where([data-glass-host], [data-glass-host] *) {
  box-sizing: border-box;
}
.dw-glass-scope :where(button[data-glass-host], [data-glass-host] button) {
  appearance: none;
  -webkit-appearance: none;
  background-color: transparent;
  background-image: none;
  border: 0 solid transparent;
  color: inherit;
  font: inherit;
  line-height: inherit;
  letter-spacing: inherit;
  padding: 0;
  margin: 0;
}
.dw-studio {
  display: flex; flex-direction: column; gap: 8px; padding: 16px; overflow: auto;
  color: var(--ma-foreground); background: var(--ma-popover); font: 13px/1.45 var(--ma-font-sans); width: 100%;
}
.mcp-popover > .dw-studio { margin-top: 38px; padding-top: 4px; }
.dw-studio label { display: flex; justify-content: space-between; gap: 8px; align-items: center; flex-wrap: wrap; }
.dw-studio button, .dw-studio input, button.dw-context {
  color: var(--ma-foreground); background: var(--ma-card); border: 1px solid var(--ma-control-border);
  border-radius: 8px; font: inherit; padding: 4px 8px; min-height: 32px; box-sizing: border-box;
}
button.dw-context { font: 13px/1.45 var(--ma-font-sans); }
.dw-studio input { width: 112px; }
.dw-studio button:first-child { align-self: flex-start; }
.dw-studio button:disabled { color: var(--ma-muted-foreground); background: var(--ma-disabled); }
.dw-studio button:enabled, button.dw-context { cursor: pointer; }
.dw-studio button:enabled:hover, button.dw-context:hover { background: var(--ma-surface-hover); }
.dw-studio :focus-visible, button.dw-context:focus-visible { outline: 2px solid var(--ma-ring); outline-offset: 2px; }
.dw-warning { margin-top: 8px; padding: 8px 10px; color: var(--ma-warning-foreground); background: var(--ma-warning-subtle); border: 1px solid var(--ma-warning-border); border-radius: 8px; font-size: 12px; line-height: 1.4; }
.dw-warning[data-adapter-health] { margin: 0 0 12px 0; display: flex; flex-direction: column; gap: 6px; flex-shrink: 0; }
.dw-warning-summary { font-weight: 600; color: var(--ma-warning-foreground); }
.dw-warning-recovery { color: var(--ma-warning-foreground); }
.dw-warning-badges { display: flex; flex-wrap: wrap; gap: 6px; }
.dw-health-badge { display: inline-flex; align-items: center; padding: 2px 6px; border-radius: 4px; font-size: 11px; font-weight: 600; border: 1px solid var(--ma-border-strong); background: var(--ma-card); color: var(--ma-foreground); }
.dw-health-badge--healthy { color: var(--ma-success-foreground); background: var(--ma-success-subtle); border-color: var(--ma-success-border); }
.dw-health-badge--degraded_fallback { color: var(--ma-warning-foreground); background: var(--ma-warning-subtle); border-color: var(--ma-warning-border); }
.dw-health-badge--broken { color: var(--ma-error-foreground); background: var(--ma-error-subtle); border-color: var(--ma-error-border); }
.dw-warning-recheck { align-self: flex-start; min-height: 32px; padding: 4px 10px; border-radius: 6px; border: 1px solid var(--ma-control-border); background: var(--ma-card); color: var(--ma-foreground); font: inherit; font-weight: 500; cursor: pointer; }
.dw-warning-recheck:hover { background: var(--ma-surface-hover); }
.dw-warning-recheck:focus-visible { outline: 2px solid var(--ma-ring); outline-offset: 2px; }
.dw-popover-status {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px 10px;
  padding: 0 36px 10px 0;
  margin-bottom: 12px;
  border-bottom: 1px solid var(--ma-border);
  font-family: var(--ma-font-sans);
  font-size: 12px;
  line-height: 1.4;
  color: var(--ma-foreground);
}
.dw-popover-status-indicator {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-weight: 500;
  white-space: nowrap;
}
.dw-popover-status-dot {
  width: 8px;
  height: 8px;
  border-radius: 999px;
  flex-shrink: 0;
  background: var(--ma-control-border);
}
.dw-popover-status-dot--connected { background: var(--ma-success-solid); }
.dw-popover-status-dot--reconnecting { background: var(--ma-warning-solid); }
.dw-popover-status-dot--disconnected { background: var(--ma-error-solid); }
.dw-popover-status-actions {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.dw-popover-status-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 26px;
  padding: 2px 8px;
  border-radius: 6px;
  border: 1px solid var(--ma-control-border);
  background: var(--ma-card);
  color: var(--ma-foreground);
  font-family: var(--ma-font-sans);
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1.2;
  white-space: nowrap;
  cursor: pointer;
}
.dw-popover-status-btn:hover:enabled { background: var(--ma-surface-hover); }
.dw-popover-status-btn:disabled {
  color: var(--ma-muted-foreground);
  background: var(--ma-disabled);
  cursor: default;
}
.dw-popover-status-btn:focus-visible { outline: 2px solid var(--ma-ring); outline-offset: 2px; }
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
  background-color: var(--ma-surface-hover);
  border: 1px solid var(--ma-border);
  cursor: pointer;
  transition: background-color 0.2s ease, border-color 0.2s ease, color 0.2s ease, opacity 0.2s ease, transform 0.2s ease, box-shadow 0.2s ease;
  color: var(--ma-foreground);
  font-family: var(--ma-font-sans, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, sans-serif);
  font-size: 14px;
  font-weight: 600;
  box-shadow: 0 1px 3px rgba(28, 28, 26, 0.08);
  letter-spacing: 0.3px;
  white-space: nowrap;
}

.mcp-main-button:hover {
  background-color: var(--ma-surface-active);
  box-shadow: 0 2px 4px rgba(28, 28, 26, 0.12);
}

.mcp-main-button:active {
  transform: translateY(1px);
  box-shadow: 0 0 1px rgba(28, 28, 26, 0.08);
}

.mcp-main-button.inactive {
  background-color: var(--ma-muted);
  border-color: var(--ma-border);
  color: var(--ma-muted-foreground);
}

.mcp-pill-status-dot {
  display: inline-block;
  width: 6px;
  height: 6px;
  border-radius: 999px;
  margin-left: 5px;
  flex-shrink: 0;
  background-color: var(--ma-control-border);
}
.mcp-pill-status-dot--connected { background-color: var(--ma-success-solid); }
.mcp-pill-status-dot--reconnecting { background-color: var(--ma-warning-solid); }
.mcp-pill-status-dot--disconnected { background-color: var(--ma-error-solid); }
.mcp-pill-status-dot--inactive { background-color: var(--ma-control-border); }

.mcp-popover {
  max-width: calc(100vw - 22px);
  background-color: var(--ma-card);
  border-radius: 12px;
  box-shadow: 0 4px 20px rgba(28, 28, 26, 0.10), 0 2px 8px rgba(28, 28, 26, 0.06);
  padding: 0;
  z-index: 1000;
  border: 1px solid var(--ma-border);
  font-family: var(--ma-font-sans, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, sans-serif);
  overflow: visible;
  max-height: 90vh;
  position: relative;
}

.mcp-close-button {
  position: absolute;
  top: 10px;
  right: 10px;
  width: 28px;
  height: 28px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  background: transparent;
  border: none;
  color: var(--ma-muted-foreground);
  font-size: 18px;
  font-weight: 500;
  z-index: 1002;
  transition: background-color 0.2s ease, border-color 0.2s ease, color 0.2s ease, opacity 0.2s ease, transform 0.2s ease, box-shadow 0.2s ease;
}

.mcp-close-button:hover {
  background-color: var(--ma-surface-hover);
  color: var(--ma-foreground);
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
  background-color: var(--ma-card);
  border-right: 1px solid var(--ma-border);
  border-bottom: 1px solid var(--ma-border);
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
  background-color: var(--ma-card);
  border-right: 1px solid var(--ma-border);
  border-bottom: 1px solid var(--ma-border);
}

.mcp-toggle-item {
  display: block;
  margin-bottom: 6px;
  padding: 8px 10px;
  cursor: pointer;
  border-bottom: 1px solid var(--ma-border);
  transition: background-color 0.15s ease;
  box-sizing: border-box;
  width: 100%;
  background: var(--ma-card);
}

.mcp-toggle-item:hover {
  background-color: var(--ma-surface-hover);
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
  background-color: var(--ma-control-border);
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
  background-color: var(--ma-card);
  transition: .3s;
  border-radius: 50%;
  box-shadow: 0 1px 2px rgba(28, 28, 26, 0.08);
  z-index: 1;
}

input:checked + .mcp-toggle-slider {
  background-color: var(--ma-primary);
}

input:focus-visible + .mcp-toggle-slider {
  outline: 2px solid var(--ma-ring);
  outline-offset: 2px;
}

input:checked + .mcp-toggle-slider:before {
  transform: translateX(18px);
  background-color: var(--ma-primary-foreground);
}

.mcp-toggle-label {
  cursor: pointer;
  font-size: 13px;
  color: var(--ma-foreground);
  font-weight: 500;
  letter-spacing: 0.2px;
  white-space: nowrap;
  vertical-align: middle;
}

.mcp-toggle-item.disabled {
  opacity: 0.65;
  cursor: not-allowed;
  background-color: var(--ma-muted);
}
.mcp-toggle-item.disabled .mcp-toggle-label {
  cursor: not-allowed;
}

.mcp-toggle-item.disabled .mcp-toggle-slider {
  background-color: var(--ma-disabled);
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
  transition: background-color 0.2s ease, border-color 0.2s ease, color 0.2s ease, opacity 0.2s ease, transform 0.2s ease, box-shadow 0.2s ease;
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
  background-color: var(--ma-muted);
  border: 1px solid var(--ma-border);
  border-radius: 10px;
  padding: 16px;
  font-family: monospace;
  font-size: 13px;
  line-height: 1.5;
  color: var(--ma-foreground);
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
  background-color: var(--ma-border);
  border-bottom-left-radius: 3px;
  border-bottom-right-radius: 3px;
  border: none;
}

.mcp-drag-handle:hover {
  background-color: var(--ma-surface-hover);
}

.mcp-drag-handle:hover .mcp-drag-handle-bar {
  background-color: var(--ma-primary);
}

.mcp-drag-handle-bar {
  width: 12px;
  height: 3px;
  background-color: var(--ma-muted-foreground);
  border-radius: 1.5px;
  margin: 0 1px;
  transition: background-color 0.2s ease;
}

:root[data-ma-theme="dark"] .mcp-main-button {
  background-color: var(--ma-surface-hover);
  border-color: var(--ma-border-strong);
  color: var(--ma-foreground);
}

:root[data-ma-theme="dark"] .mcp-main-button:hover {
  background-color: var(--ma-primary);
  color: var(--ma-primary-foreground);
}

:root[data-ma-theme="dark"] .mcp-main-button.inactive {
  background-color: var(--ma-card);
  border-color: var(--ma-border-strong);
  color: var(--ma-muted-foreground);
}

:root[data-ma-theme="dark"] .mcp-popover {
  background-color: var(--ma-card);
  box-shadow: 0 4px 20px rgba(20,20,20,0.25), 0 2px 8px rgba(20,20,20,0.15);
  border: 1px solid var(--ma-border-strong);
  overflow: visible;
}

:root[data-ma-theme="dark"] .mcp-popover.position-above::after,
:root[data-ma-theme="dark"] .mcp-popover.position-below::after {
  background-color: var(--ma-card);
  border-right: 1px solid var(--ma-border-strong);
  border-bottom: 1px solid var(--ma-border-strong);
}

:root[data-ma-theme="dark"] .mcp-toggle-item {
  display: flex;
  justify-content: flex-start;
  align-items: center;
  border-bottom: 1px solid var(--ma-border-strong);
  background: var(--ma-card);
}

:root[data-ma-theme="dark"] .mcp-toggle-item:hover {
  background-color: var(--ma-surface-hover);
}

:root[data-ma-theme="dark"] .mcp-toggle-slider {
  background-color: var(--ma-control-border);
}

:root[data-ma-theme="dark"] input:checked + .mcp-toggle-slider {
  background-color: var(--ma-primary);
}

:root[data-ma-theme="dark"] .mcp-toggle-label {
  color: var(--ma-foreground);
}

:root[data-ma-theme="dark"] .mcp-toggle-item.disabled {
  background-color: var(--ma-bg-subtle);
}

:root[data-ma-theme="dark"] .mcp-toggle-item.disabled .mcp-toggle-slider {
  background-color: var(--ma-disabled);
  border-radius: 34px;
  overflow: hidden;
}

:root[data-ma-theme="dark"] .mcp-instructions-container {
  background-color: var(--ma-card);
  border: 1px solid var(--ma-border-strong);
  color: var(--ma-foreground);
  box-shadow: inset 0 1px 2px rgba(20,20,20,0.10);
}

:root[data-ma-theme="dark"] .mcp-close-button {
  color: var(--ma-muted-foreground);
}

:root[data-ma-theme="dark"] .mcp-close-button:hover {
  background-color: var(--ma-surface-hover);
  color: var(--ma-foreground);
}

:root[data-ma-theme="dark"] .mcp-drag-handle {
  background-color: var(--ma-border-strong);
  border: none;
}

:root[data-ma-theme="dark"] .mcp-drag-handle-bar {
  background-color: var(--ma-muted-foreground);
}

:root[data-ma-theme="dark"] .mcp-drag-handle:hover {
  background-color: var(--ma-surface-hover);
}

:root[data-ma-theme="dark"] .mcp-drag-handle:hover .mcp-drag-handle-bar {
  background-color: var(--ma-primary);
}

/* Hover overlay styles */
.mcp-hover-overlay {
  position: fixed !important;
  background: var(--ma-card) !important;
  border: 1px solid var(--ma-border) !important;
  border-radius: 10px !important;
  box-shadow: 0 6px 20px rgba(28, 28, 26, 0.12), 0 2px 8px rgba(28, 28, 26, 0.06) !important;
  padding: 8px !important;
  display: flex !important;
  flex-direction: column !important;
  gap: 4px !important;
  align-items: stretch !important;
  opacity: 0 !important;
  visibility: hidden !important;
  transform: translateY(-4px) scale(0.98) !important;
  transition: opacity 0.2s cubic-bezier(0.4, 0, 0.2, 1), transform 0.2s cubic-bezier(0.4, 0, 0.2, 1), visibility 0.2s cubic-bezier(0.4, 0, 0.2, 1) !important;
  z-index: 2147483647 !important;
  white-space: nowrap !important;
  pointer-events: none !important;
  width: 150px !important;
  min-width: 150px !important;
  max-width: 150px !important;
  max-height: calc(100vh - 20px) !important;
  overflow-y: auto !important;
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
  background: var(--ma-muted) !important;
  color: var(--ma-foreground) !important;
  font-size: 13px !important;
  font-weight: 500 !important;
  cursor: pointer !important;
  transition: background-color 0.2s ease, border-color 0.2s ease, color 0.2s ease, opacity 0.2s ease, transform 0.2s ease, box-shadow 0.2s ease !important;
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
  background: var(--ma-surface-hover) !important;
  color: var(--ma-foreground) !important;
  transform: scale(1.02) !important;
  box-shadow: 0 2px 8px rgba(9, 105, 218, 0.15) !important;
}

.mcp-hover-button:active {
  transform: scale(0.98) !important;
  box-shadow: 0 1px 3px rgba(9, 105, 218, 0.2) !important;
}

:root[data-ma-theme="dark"] .mcp-hover-overlay {
  background: var(--ma-popover) !important;
  border-color: var(--ma-border) !important;
  box-shadow: 0 8px 25px rgba(0,0,0,0.3), 0 3px 10px rgba(0,0,0,0.2) !important;
}

:root[data-ma-theme="dark"] .mcp-hover-button {
  background: var(--ma-surface-hover) !important;
  color: var(--ma-foreground) !important;
}

:root[data-ma-theme="dark"] .mcp-hover-button:hover {
  background: var(--ma-surface-hover) !important;
  color: var(--ma-foreground) !important;
  box-shadow: 0 2px 8px rgb(9 105 218 / 0.2) !important;
}

.mcp-tab-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.mcp-tab-row:hover {
  background-color: var(--ma-surface-hover);
}

:root[data-ma-theme="dark"] .mcp-tab-row:hover {
  background-color: var(--ma-surface-hover);
}

/* Standalone hover-opened tab picker flyout (page DOM, elevated above site UI). */
.mcp-tab-flyout {
  position: fixed !important;
  width: min(360px, calc(100vw - 16px)) !important;
  display: flex !important;
  flex-direction: column !important;
  background: var(--ma-card) !important;
  border: 1px solid var(--ma-border) !important;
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
.mcp-tab-flyout input[type="checkbox"] { accent-color: var(--ma-foreground) !important; }
.mcp-tab-flyout .mcp-tab-list { scrollbar-width: thin; }
:root[data-ma-theme="dark"] .mcp-tab-flyout {
  background: var(--ma-card) !important;
  border-color: var(--ma-border-strong) !important;
  box-shadow: 0 12px 32px rgba(0,0,0,0.45), 0 4px 12px rgba(0,0,0,0.30), 0 1px 3px rgba(0,0,0,0.25) !important;
}
:root[data-ma-theme="dark"] .mcp-tab-flyout input[type="checkbox"] { accent-color: var(--ma-foreground) !important; }
@media (prefers-reduced-motion: reduce) { .mcp-tab-flyout { animation: none !important; } }
.mcp-toggle-item--nested {
  padding-left: 22px;
  border-left: 2px solid var(--ma-border);
  margin-left: 6px;
  width: calc(100% - 6px);
}
.mcp-toggle-helper {
  margin-top: 4px;
  padding-left: 46px;
  font-size: 11px;
  line-height: 1.3;
  color: var(--ma-muted-foreground);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.mcp-guardrail-status {
  font-size: 12px;
  line-height: 1.4;
  white-space: normal;
  color: var(--ma-muted-foreground);
  padding: 4px 10px 0;
}
.mcp-guardrail-status--nested {
  margin-left: 6px;
  padding-left: 22px;
  border-left: 2px solid var(--ma-border);
}
.dw-guardrail-confirm {
  margin: 6px 0 0 6px;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--ma-warning-border);
  background: var(--ma-warning-subtle);
  color: var(--ma-warning-foreground);
  font-size: 12px;
  line-height: 1.4;
}
.dw-guardrail-confirm-copy {
  margin: 0 0 8px 0;
  font-weight: 500;
  white-space: normal;
}
.dw-guardrail-confirm-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.dw-guardrail-btn {
  min-height: 26px;
  padding: 3px 8px;
  border-radius: 6px;
  font-family: var(--ma-font-sans);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  border: 1px solid var(--ma-control-border);
}
.dw-guardrail-btn--secondary {
  background: var(--ma-card);
  color: var(--ma-foreground);
}
.dw-guardrail-btn--secondary:hover { background: var(--ma-surface-hover); }
.dw-guardrail-btn--danger {
  background: var(--ma-error-solid);
  border-color: var(--ma-error-border);
  color: #ffffff;
}
.dw-guardrail-btn--danger:hover:enabled { opacity: 0.9; }
.dw-guardrail-btn:focus-visible { outline: 2px solid var(--ma-ring); outline-offset: 2px; }
.dw-quick-connect {
  margin: 0 0 12px 0;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--ma-border-strong);
  background: var(--ma-bg-subtle);
  color: var(--ma-foreground);
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-family: var(--ma-font-sans);
  font-size: 12px;
}
.dw-quick-connect-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.dw-quick-connect-title { font-weight: 600; font-size: 12.5px; color: var(--ma-foreground); }
.dw-quick-connect-link {
  background: transparent;
  border: none;
  padding: 0;
  color: var(--ma-foreground);
  font: inherit;
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  text-decoration: underline;
}
.dw-quick-connect-link:focus-visible { outline: 2px solid var(--ma-ring); outline-offset: 2px; border-radius: 3px; }
.dw-quick-connect-endpoint { font-size: 11.5px; color: var(--ma-muted-foreground); }
.dw-quick-connect-cmd-row {
  display: flex;
  align-items: center;
  gap: 6px;
  background: var(--ma-card);
  border: 1px solid var(--ma-border);
  border-radius: 6px;
  padding: 5px 8px;
}
.dw-quick-connect-cmd {
  flex: 1;
  min-width: 0;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11.5px;
  color: var(--ma-foreground);
  overflow-x: auto;
  white-space: nowrap;
}
.dw-quick-connect-copy {
  flex-shrink: 0;
  min-height: 24px;
  padding: 2px 8px;
  border-radius: 5px;
  border: 1px solid var(--ma-control-border);
  background: var(--ma-card);
  color: var(--ma-foreground);
  font-family: var(--ma-font-sans);
  font-size: 11px;
  font-weight: 500;
  cursor: pointer;
}
.dw-quick-connect-copy:hover { background: var(--ma-surface-hover); }
.dw-quick-connect-copy:focus-visible { outline: 2px solid var(--ma-ring); outline-offset: 2px; }
.dw-quick-connect-actions { display: flex; justify-content: flex-end; }
.dw-quick-connect-reconnect {
  min-height: 28px;
  padding: 4px 12px;
  border-radius: 6px;
  border: 1px solid var(--ma-primary);
  background: var(--ma-primary);
  color: var(--ma-primary-foreground);
  font-family: var(--ma-font-sans);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}
.dw-quick-connect-reconnect:hover:enabled { opacity: 0.9; }
.dw-quick-connect-reconnect:disabled { opacity: 0.6; cursor: default; }
.dw-quick-connect-reconnect:focus-visible { outline: 2px solid var(--ma-ring); outline-offset: 2px; }

.mcp-popover-inner {
  display: flex;
  flex-direction: row;
  width: 100%;
  overflow: hidden;
  border-radius: inherit;
}
.mcp-popover-left {
  display: flex;
  flex-direction: column;
  flex: 0 0 230px;
  overflow-y: auto;
  padding: 20px 12px;
  gap: 10px;
  border-right: 1px solid var(--ma-border);
  background: var(--ma-popover);
  box-sizing: border-box;
}
.mcp-popover-right {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  padding: 16px 20px;
  background: var(--ma-popover);
  box-sizing: border-box;
  overflow: auto;
}
@media (max-width: 559px) {
  .mcp-popover-inner {
    flex-direction: column;
    max-height: 85vh;
    overflow-y: auto;
  }
  .mcp-popover-left {
    flex: 0 0 auto;
    width: 100%;
    border-right: none;
    border-bottom: 1px solid var(--ma-border);
    padding: 14px 12px;
    gap: 8px;
  }
  .mcp-popover-right {
    padding: 14px 16px;
    overflow: visible;
  }
}
.dw-instructions-summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 12px;
  margin: 0 0 12px 0;
  border-radius: 8px;
  border: 1px solid var(--ma-border);
  background: var(--ma-bg-subtle);
  color: var(--ma-foreground);
  font-family: var(--ma-font-sans);
  font-size: 12.5px;
  line-height: 1.4;
}
.dw-instructions-summary-text {
  min-width: 0;
  color: var(--ma-muted-foreground);
  font-weight: 500;
}
.dw-instructions-preview-btn {
  flex-shrink: 0;
  min-height: 26px;
  padding: 2px 10px;
  border-radius: 6px;
  border: 1px solid var(--ma-control-border);
  background: var(--ma-card);
  color: var(--ma-foreground);
  font-family: var(--ma-font-sans);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}
.dw-instructions-preview-btn:hover { background: var(--ma-surface-hover); }
.dw-instructions-preview-btn:focus-visible { outline: 2px solid var(--ma-ring); outline-offset: 2px; }
`;
