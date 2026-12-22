// Per-host overrides: radius + font only (DESIGN-TOKENS.md §2/§7). Colours come
// from the shared --ma-* token set on every host — no per-host palettes.
const HOST_OVERRIDES: Record<string, string> = {
  'gemini.google.com': `.function-block{--ma-radius-card:16px;--ma-font-sans:'Google Sans',Roboto,sans-serif;}`,
  'aistudio.google.com': `.function-block{--ma-radius-card:12px;--ma-font-sans:'Google Sans',Roboto,sans-serif;}`,
  'chatgpt.com': `.function-block{--ma-radius-card:12px;}`,
  'www.perplexity.ai': `.function-block{--ma-radius-card:8px;--ma-font-sans:'FK Grotesk Neue',ui-sans-serif,sans-serif;}`,
  'chat.deepseek.com': `.function-block{--ma-radius-card:12px;}`,
  'grok.com': `.function-block{--ma-radius-card:12px;}`,
};

const baseStyles = `
  /* --ma-* tokens (light). SYNC with packages/ui/lib/tokens.css — DESIGN-TOKENS.md */
  .function-block {
    --ma-bg: #ffffff;
    --ma-bg-subtle: #fafafa;
    --ma-card: #ffffff;
    --ma-popover: #ffffff;
    --ma-muted: #fafafa;
    --ma-surface-hover: #f2f2f2;
    --ma-surface-active: #ebebeb;
    --ma-disabled: #f2f2f2;
    --ma-foreground: #171717;
    --ma-muted-foreground: #4d4d4d;
    --ma-primary: #171717;
    --ma-primary-foreground: #ffffff;
    --ma-border: #ebebeb;
    --ma-border-strong: #c9c9c9;
    --ma-control-border: #8f8f8f;
    --ma-ring: #0072f5;
    --ma-success-foreground: #297a3a;
    --ma-success-subtle: #effbef;
    --ma-success-solid: #45a557;
    --ma-success-border: #45a557;
    --ma-error-foreground: #cb2a2f;
    --ma-error-subtle: #fff0f0;
    --ma-error-solid: #da2f35;
    --ma-error-border: #da2f35;
    --ma-warning-foreground: #a35200;
    --ma-warning-subtle: #fff6e5;
    --ma-warning-solid: #ffb224;
    --ma-warning-border: #ffb224;
    --ma-info-foreground: #0068d6;
    --ma-info-subtle: #f0f7ff;
    --ma-info-solid: #0072f5;
    --ma-info-border: #0072f5;
    --ma-shadow-card: 0 2px 2px rgb(0 0 0 / 0.04);
    --ma-shadow-float: 0 16px 24px -8px rgb(0 0 0 / 0.08);
    --ma-radius-sm: 6px;
    --ma-radius-md: 8px;
    --ma-radius-card: 10px;
    --ma-radius-lg: 14px;
    --ma-radius-pill: 999px;
    --ma-font-sans: Inter, ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif;
    --ma-font-mono: ui-monospace, "SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace;
    --ma-motion-fast: 150ms ease;
    --ma-motion-expand: 200ms ease;
    --mcp-line: color-mix(in srgb, currentColor 13%, transparent);
    --mcp-fill: color-mix(in srgb, currentColor 4%, transparent);
    --mcp-fill-strong: color-mix(in srgb, currentColor 8%, transparent);
  }

  /* --ma-* tokens (dark). SYNC with packages/ui/lib/tokens.css — DESIGN-TOKENS.md */
  .function-block.theme-dark {
    --ma-bg: #0a0a0a;
    --ma-bg-subtle: #000000;
    --ma-card: #1a1a1a;
    --ma-popover: #1f1f1f;
    --ma-muted: #111111;
    --ma-surface-hover: #1f1f1f;
    --ma-surface-active: #292929;
    --ma-disabled: #1a1a1a;
    --ma-foreground: #ededed;
    --ma-muted-foreground: #a1a1a1;
    --ma-primary: #ededed;
    --ma-primary-foreground: #000000;
    --ma-border: #2e2e2e;
    --ma-border-strong: #454545;
    --ma-control-border: #878787;
    --ma-ring: #0072f5;
    --ma-success-foreground: #62c073;
    --ma-success-subtle: #0b2212;
    --ma-success-solid: #45a557;
    --ma-success-border: #45a557;
    --ma-error-foreground: #ff6166;
    --ma-error-subtle: #2a1314;
    --ma-error-solid: #da2f35;
    --ma-error-border: #da2f35;
    --ma-warning-foreground: #ff990a;
    --ma-warning-subtle: #291800;
    --ma-warning-solid: #ffb224;
    --ma-warning-border: #ffb224;
    --ma-info-foreground: #52a8ff;
    --ma-info-subtle: #0f1c2e;
    --ma-info-solid: #0072f5;
    --ma-info-border: #0072f5;
    --ma-shadow-card: none;
    --ma-shadow-float: 0 16px 24px -8px rgb(0 0 0 / 0.45);
  }

  /* Card container — opaque surface keeps host code-block backgrounds out */
  .function-block {
    position: relative;
    width: 100%;
    min-width: 0;
    margin: 10px 0;
    padding: 0;
    box-sizing: border-box;
    overflow: hidden;
    contain: layout style;
    content-visibility: auto;
    contain-intrinsic-size: auto 120px;
    border: 1px solid var(--ma-border-strong) !important;
    border-radius: 12px;
    box-shadow: none !important;
    background: var(--ma-card) !important;
    color: var(--ma-foreground) !important;
    font-family: var(--ma-font-sans);
    font-size: 14px;
    line-height: 1.45;
    transition: border-color var(--ma-motion-expand);
  }
  .function-block-stabilized {
    position: fixed !important;
    z-index: 1000 !important;
    box-shadow: 0 4px 12px rgba(0,0,0,0.2) !important;
  }
  .function-block .language-tag,
  .function-block .function-name .call-id { display: none; }

  /* Header row: [icon] name  description ............ [Run] [v] */
  .function-block .function-name {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    width: 100%;
    max-width: 100%;
    min-height: 40px;
    padding: 8px 8px 8px 12px;
    box-sizing: border-box;
    overflow: hidden;
    cursor: pointer;
    font-size: 14px;
    font-weight: 500;
    line-height: 1.4;
    color: inherit !important;
    background: transparent !important;
    border: none !important;
    transition: background-color var(--ma-motion-fast);
  }
  .function-block .function-name:hover { background: var(--mcp-fill) !important; }
  .function-block.expanded .function-name { border-bottom: 1px solid var(--mcp-line) !important; }

  .function-block .function-name-left {
    display: flex;
    flex-direction: row !important;
    align-items: center !important;
    gap: 8px;
    flex: 1;
    min-width: 0;
    max-width: 100%;
    overflow: hidden;
  }
  .function-block .function-name-row { display: inline-flex; align-items: center; gap: 6px; min-width: 0; flex-shrink: 0; max-width: 65%; }
  .function-block .function-name-text {
    font-family: var(--ma-font-mono);
    font-size: 13px;
    font-weight: 500;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .function-block .function-name-text::before {
    content: '';
    display: inline-block;
    width: 14px;
    height: 14px;
    margin-right: 8px;
    vertical-align: -2px;
    background-color: currentColor;
    opacity: 0.55;
    -webkit-mask: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z'/%3E%3C/svg%3E") center / contain no-repeat;
  }
  .function-block .function-description {
    margin: 0 !important;
    font-size: 13px !important;
    font-weight: 400;
    opacity: 0.55 !important;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 0;
  }
  .function-block .function-name-right {
    display: flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
    overflow: visible;
  }
  .function-block .function-buttons {
    display: flex;
    align-items: center;
    gap: 4px;
    margin: 0 !important;
  }

  /* Header & action buttons */
  .function-block .expand-button {
    display: flex;
    align-items: center;
    justify-content: center;
    min-width: 28px;
    height: 28px;
    margin: 0;
    padding: 0;
    border: none !important;
    border-radius: 8px;
    background: transparent !important;
    color: inherit !important;
    opacity: 0.55;
    cursor: pointer;
    transition: background-color var(--ma-motion-fast), opacity var(--ma-motion-fast);
  }
  .function-block .expand-button:hover { opacity: 1; background: var(--mcp-fill-strong) !important; }
  .function-block .expand-button svg { transition: transform var(--ma-motion-expand); }

  .function-block .execute-button,
  .function-block .raw-toggle,
  .function-block .insert-result-button,
  .function-block .attach-file-button,
  .function-block .function-reexecute-button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px !important;
    height: 28px;
    min-height: 0;
    min-width: 0;
    padding: 0 10px;
    border-radius: 8px;
    font-family: var(--ma-font-sans);
    font-size: 12.5px;
    font-weight: 500;
    line-height: 1;
    cursor: pointer;
    box-shadow: none !important;
    background-image: none !important;
    transition: background-color var(--ma-motion-fast), opacity var(--ma-motion-fast);
  }
  .function-block .execute-button svg,
  .function-block .raw-toggle svg,
  .function-block .insert-result-button svg,
  .function-block .attach-file-button svg { width: 12px; height: 12px; }
  .function-block .execute-button,
  .function-block .execute-button > * {
    color: var(--ma-primary-foreground) !important;
  }
  .function-block .execute-button {
    background: var(--ma-primary) !important;
    border: 1px solid transparent !important;
  }
  .function-block .execute-button:hover { opacity: 0.85; }
  .function-block .execute-button:disabled { opacity: 0.5; cursor: default; }
  .function-block .execute-button:disabled > svg:first-child { display: none; }

  .function-block .raw-toggle,
  .function-block .insert-result-button,
  .function-block .attach-file-button,
  .function-block .function-reexecute-button {
    background: transparent !important;
    color: inherit !important;
    border: 1px solid var(--mcp-line) !important;
  }
  .function-block .raw-toggle:hover,
  .function-block .insert-result-button:hover,
  .function-block .attach-file-button:hover,
  .function-block .function-reexecute-button:hover { background: var(--mcp-fill-strong) !important; }
  .function-block .insert-result-button.insert-success,
  .function-block .attach-file-button.attach-success { color: var(--ma-success-solid) !important; border-color: currentColor !important; }
  .function-block .insert-result-button.insert-error,
  .function-block .attach-file-button.attach-error { color: var(--ma-error-foreground) !important; border-color: currentColor !important; }

  /* Expandable body */
  .function-block .expandable-content {
    overflow: hidden;
    width: 100%;
    box-sizing: border-box;
    background: transparent !important;
    border: none !important;
    transition: max-height 0.3s ease, opacity 0.25s ease, padding 0.25s ease;
    max-height: 0;
    opacity: 0;
    padding: 0 12px !important;
  }
  .function-block.expanded .expandable-content {
    max-height: 2000px;
    opacity: 1;
    padding: 12px !important;
  }
  .function-block.auto-expanded .expandable-content {
    animation: smoothExpand 0.35s ease forwards;
  }
  @keyframes smoothExpand {
    from { max-height: 0; opacity: 0; padding: 0 12px; }
    to   { max-height: 2000px; opacity: 1; padding: 12px; }
  }
  .function-block .expandable-content > .raw-toggle { margin-top: 10px; }

  /* Parameters & raw call view */
  .function-block .param-name {
    margin: 10px 0 4px;
    padding: 0;
    font-size: 12px;
    font-weight: 500;
    opacity: 0.6;
    color: inherit !important;
  }
  .function-block .param-name:first-child { margin-top: 0; }
  .function-block .param-value,
  .function-block .xml-results-panel {
    padding: 8px 10px;
    border-radius: 8px;
    border: 1px solid var(--ma-border) !important;
    background: var(--ma-muted) !important;
    color: var(--ma-foreground) !important;
    font-family: var(--ma-font-mono);
    font-size: 12.5px;
    line-height: 1.5;
    white-space: pre-wrap;
    word-break: break-word;
    max-height: 300px;
    overflow: auto;
    box-shadow: none !important;
  }
  .function-block .param-value pre,
  .function-block .xml-results-panel pre {
    margin: 0;
    padding: 0 !important;
    background: transparent !important;
    color: var(--ma-foreground) !important;
    font-family: var(--ma-font-mono) !important;
    font-size: 12px !important;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .function-block .function-result-text { white-space: pre-wrap; word-break: break-word; }
  .function-block .param-value::-webkit-scrollbar,
  .function-block .result-pre::-webkit-scrollbar { width: 6px; height: 6px; }
  .function-block .param-value::-webkit-scrollbar-track,
  .function-block .result-pre::-webkit-scrollbar-track { background: transparent; }
  .function-block .param-value::-webkit-scrollbar-thumb,
  .function-block .result-pre::-webkit-scrollbar-thumb { background: var(--ma-border-strong); border-radius: 3px; }

  /* Streaming & stalled indicators */
  .function-block .stalled-indicator {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 8px;
    margin-top: 6px;
    border-radius: var(--ma-radius-sm);
    background: var(--ma-warning-subtle);
    color: var(--ma-warning-foreground);
    border: 1px solid var(--ma-warning-border);
    font-size: 12px;
  }
  .function-block .literal-error {
    margin: 6px 12px 10px;
    padding: 6px 10px;
    border-radius: var(--ma-radius-sm);
    background: var(--ma-warning-subtle);
    color: var(--ma-warning-foreground);
    border: 1px solid var(--ma-warning-border);
    font-size: 12px;
    line-height: 1.4;
    white-space: normal;
    word-break: break-word;
  }
  .function-block .incomplete-tag {
    font-size: 11px;
    color: var(--ma-warning-foreground);
    background: var(--ma-warning-subtle);
    padding: 1px 6px;
    border-radius: var(--ma-radius-sm);
  }
  .spinner,
  .function-name-spinner {
    display: inline-block;
    width: 14px;
    height: 14px;
    border: 2px solid var(--mcp-line);
    border-top-color: currentColor;
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
    flex-shrink: 0;
  }
  @keyframes spin { to { transform: rotate(360deg); } }

  /* Result panel: one summary row under header; body behind its chevron */
  .function-block .function-results-panel:not(.xml-results-panel) {
    margin: 0 !important;
    border: none !important;
    border-top: 1px solid var(--mcp-line) !important;
    border-radius: 0;
    background: transparent !important;
    box-shadow: none !important;
  }
  .function-results-panel.collapsed .function-result-success,
  .function-results-panel.collapsed .function-result-error { display: none; }
  .function-block .result-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 8px 6px 12px;
    min-height: 36px;
    box-sizing: border-box;
    cursor: pointer;
    user-select: none;
    font-size: 12.5px;
    background: transparent !important;
    border: none;
  }
  .function-block .result-header:hover { background: var(--mcp-fill) !important; }
  .result-header-left,
  .result-header-right { display: flex; align-items: center; gap: 8px; }
  .result-status-dot { width: 6px; height: 6px; border-radius: 50%; flex-shrink: 0; }
  .result-status-dot.ok { background-color: var(--ma-success-solid); }
  .result-status-dot.err { background-color: var(--ma-error-foreground); }
  .result-label { font-weight: 500; }
  .result-callid { display: none; }
  .result-meta { color: var(--ma-muted-foreground); font-size: 11px; }
  .result-timing {
    opacity: 0.75;
    font-family: var(--ma-font-mono);
    font-size: 11px;
    padding: 1px 6px;
    border-radius: var(--ma-radius-sm);
    background: var(--mcp-fill-strong);
  }
  .result-error-inline {
    color: var(--ma-error-foreground);
    font-size: 11px;
    max-width: 42ch;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .result-copy-button,
  .result-expand-button,
  .result-show-all {
    background: none;
    border: none;
    border-radius: 6px;
    padding: 3px 8px;
    font-size: 11px;
    font-family: var(--ma-font-sans);
    cursor: pointer;
    color: inherit;
    opacity: 0.6;
  }
  .result-copy-button:hover,
  .result-expand-button:hover,
  .result-show-all:hover { opacity: 1; background: var(--mcp-fill-strong); }
  .result-show-all { margin: 4px 12px 10px; border: 1px solid var(--mcp-line); }
  .result-toggle {
    background: none;
    border: none;
    padding: 4px;
    border-radius: 6px;
    cursor: pointer;
    color: inherit;
    opacity: 0.55;
    display: inline-flex;
    align-items: center;
  }
  .result-toggle:hover { opacity: 1; }
  .result-toggle .result-chevron { transition: transform 0.2s ease; }
  .function-results-panel:not(.collapsed) .result-toggle .result-chevron { transform: rotate(180deg); }
  .function-block .function-result-success .result-pre {
    margin: 0 12px 10px;
    padding: 8px 10px;
    border-radius: 8px;
    background: var(--ma-muted) !important;
    color: var(--ma-foreground) !important;
    font-family: var(--ma-font-mono);
    font-size: 12px;
    line-height: 1.5;
    white-space: pre-wrap;
    word-break: break-word;
    max-height: 260px;
    overflow: auto;
  }
  .function-block .function-result-error {
    margin: 0 12px 10px;
    padding: 8px 10px;
    border-radius: 8px;
    background: var(--ma-error-subtle);
    color: var(--ma-error-foreground);
    font-size: 12px;
  }
  .function-block .function-results-loading {
    padding: 8px 12px;
    font-size: 12.5px;
    opacity: 0.6;
    color: inherit;
  }
  .function-block .insert-button-container {
    display: flex;
    align-items: center;
    justify-content: flex-start !important;
    gap: 6px;
    margin: 0 !important;
    padding: 0 12px 10px;
  }

  /* History panel: only inside an opened card, as one quiet line */
  .function-block:not(.expanded) .function-history-panel { display: none !important; }
  .function-block .function-history-header { display: none; }
  .function-block .function-execution-info { display: inline; margin: 0 8px 0 0; opacity: 0.6; }
  .function-block .function-execution-info br { display: none; }
  .function-block .function-reexecute-button { display: inline-flex; vertical-align: middle; }
  .function-block .function-history-panel {
    margin: 0;
    padding: 8px 12px;
    border: none !important;
    border-top: 1px solid var(--mcp-line) !important;
    border-radius: 0;
    background: transparent !important;
    font-size: 12.5px;
  }

  /* Folded context in sent user messages */
  .function-block.system-message-container,
  .function-block.function-result-container {
    display: block;
    width: fit-content !important;
    align-self: flex-start;
    max-width: 100%;
    margin: 6px 0 0;
    border-radius: 999px;
  }
  .function-block.system-message-container:not(.expanded) .expandable-content,
  .function-block.function-result-container:not(.expanded) .expandable-content { display: none !important; }
  .function-block.system-message-container.expanded,
  .function-block.function-result-container.expanded {
    display: block;
    width: 100% !important;
    border-radius: 12px;
  }
  .function-block.system-message-container .function-name,
  .function-block.function-result-container .function-name {
    min-height: 0;
    padding: 4px 6px 4px 12px;
    font-size: 12.5px;
    opacity: 0.75;
  }
  .function-block.system-message-container .function-name-text,
  .function-block.function-result-container .function-name-text { font-family: inherit; font-size: 12.5px; }
  .function-block.system-message-container .expand-button,
  .function-block.function-result-container .expand-button { min-width: 24px; height: 24px; }
  .function-block .system-message-content,
  .function-block .function-result-content { max-height: 320px; font-size: 12px !important; }
  .system-message-user-text { white-space: pre-wrap; word-break: break-word; }

  /* Execution ledger banners & unknown-outcome confirmation */
  .function-block .ledger-banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
    margin: 0;
    padding: 6px 12px;
    border-top: 1px solid var(--ma-border);
    font-size: 12px;
    line-height: 1.4;
    word-break: break-word;
  }
  .function-block .ledger-banner-text {
    flex: 1;
    min-width: 0;
  }
  .function-block .ledger-banner--completed {
    background: var(--ma-muted);
    color: var(--ma-muted-foreground);
  }
  .function-block .ledger-banner--warning {
    background: var(--ma-warning-subtle);
    color: var(--ma-warning-foreground);
    border-top-color: var(--ma-warning-border);
  }
  .function-block .execute-button[data-confirm-unknown="true"],
  .function-block .function-reexecute-button[data-confirm-unknown="true"] {
    background: var(--ma-warning-subtle) !important;
    color: var(--ma-warning-foreground) !important;
    border: 1px solid var(--ma-warning-border) !important;
  }
  .function-block .execute-button[data-confirm-unknown="true"] > * {
    color: var(--ma-warning-foreground) !important;
  }

  /* Step 4A transparency controls (Geist --ma-* semantic tokens only) */
  .function-block .dw-risk-badge {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 1px 6px;
    border-radius: var(--ma-radius-pill);
    border: 1px solid var(--ma-border-strong);
    background: var(--ma-muted);
    color: var(--ma-muted-foreground);
    font-family: var(--ma-font-sans);
    font-size: 11px;
    font-weight: 500;
    line-height: 1.4;
    white-space: nowrap;
    vertical-align: middle;
    flex-shrink: 0;
  }
  .function-block .dw-risk-badge--readonly {
    background: var(--ma-success-subtle);
    color: var(--ma-success-foreground);
    border-color: var(--ma-success-border);
  }
  .function-block .dw-risk-badge--mutating {
    background: var(--ma-warning-subtle);
    color: var(--ma-warning-foreground);
    border-color: var(--ma-warning-border);
  }
  .function-block .dw-risk-badge--shell {
    background: var(--ma-error-subtle);
    color: var(--ma-error-foreground);
    border-color: var(--ma-error-border);
  }
  .function-block .dw-risk-icon {
    font-family: var(--ma-font-mono);
    font-size: 10px;
    font-weight: 600;
    line-height: 1;
  }

  .function-block .dw-lifecycle-pill {
    display: inline-flex;
    align-items: center;
    padding: 1px 7px;
    border-radius: var(--ma-radius-pill);
    border: 1px solid var(--ma-border-strong);
    background: var(--ma-muted);
    color: var(--ma-muted-foreground);
    font-family: var(--ma-font-sans);
    font-size: 11px;
    font-weight: 500;
    line-height: 1.45;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .function-block .dw-lifecycle-pill--neutral {
    background: var(--ma-muted);
    color: var(--ma-muted-foreground);
    border-color: var(--ma-border-strong);
  }
  .function-block .dw-lifecycle-pill--info {
    background: var(--ma-info-subtle);
    color: var(--ma-info-foreground);
    border-color: var(--ma-info-border);
  }
  .function-block .dw-lifecycle-pill--success {
    background: var(--ma-success-subtle);
    color: var(--ma-success-foreground);
    border-color: var(--ma-success-border);
  }
  .function-block .dw-lifecycle-pill--warning {
    background: var(--ma-warning-subtle);
    color: var(--ma-warning-foreground);
    border-color: var(--ma-warning-border);
  }
  .function-block .dw-lifecycle-pill--error {
    background: var(--ma-error-subtle);
    color: var(--ma-error-foreground);
    border-color: var(--ma-error-border);
  }

  .function-block .dw-countdown-bar {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 8px 12px;
    border-top: 1px solid var(--ma-border);
    background: var(--ma-info-subtle);
    color: var(--ma-info-foreground);
    font-family: var(--ma-font-sans);
    font-size: 12px;
    line-height: 1.4;
  }
  .function-block .dw-countdown-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }
  .function-block .dw-countdown-label {
    font-weight: 500;
    color: var(--ma-info-foreground);
  }
  .function-block .dw-cancel-button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 24px;
    min-height: 0;
    padding: 0 10px;
    border-radius: var(--ma-radius-sm);
    border: 1px solid var(--ma-control-border);
    background: var(--ma-card);
    color: var(--ma-foreground);
    font-family: var(--ma-font-sans);
    font-size: 11.5px;
    font-weight: 500;
    line-height: 1;
    cursor: pointer;
    transition: background-color var(--ma-motion-fast);
  }
  .function-block .dw-cancel-button:hover {
    background: var(--ma-surface-hover);
  }
  .function-block .dw-cancel-button:focus-visible {
    outline: 2px solid var(--ma-ring);
    outline-offset: 2px;
  }

  .function-block .dw-countdown-progress {
    display: block;
    width: 100%;
    height: 5px;
    margin: 0;
    padding: 0;
    appearance: none;
    -webkit-appearance: none;
    border: 0 solid;
    border-radius: var(--ma-radius-pill);
    background: var(--ma-border-strong);
    color: var(--ma-info-solid);
    overflow: clip;
    container-type: inline-size;
  }
  .function-block .dw-countdown-progress::-webkit-progress-bar {
    background: var(--ma-border-strong);
    border-radius: var(--ma-radius-pill);
  }
  .function-block .dw-countdown-progress::-webkit-progress-value {
    background: var(--ma-info-solid);
    border-radius: var(--ma-radius-pill);
    transition: width var(--ma-motion-fast);
  }
  .function-block .dw-countdown-progress::-moz-progress-bar {
    background: var(--ma-info-solid);
    border-radius: var(--ma-radius-pill);
  }
  @keyframes dw-progress-indeterminate {
    0% { translate: -100cqi 0; }
    100% { translate: 100cqi 0; }
  }
  .function-block .dw-countdown-progress:indeterminate::-webkit-progress-bar {
    background: var(--ma-border-strong);
  }
  .function-block .dw-countdown-progress:indeterminate::-webkit-progress-value {
    background: transparent;
  }
  .function-block .dw-countdown-progress:indeterminate::before {
    content: '';
    display: block;
    width: 40%;
    height: 100%;
    border-radius: var(--ma-radius-pill);
    background: var(--ma-info-solid);
    animation: dw-progress-indeterminate 1.4s ease-in-out infinite;
  }
  .function-block .dw-countdown-progress:indeterminate::-moz-progress-bar {
    width: 40%;
    border-radius: var(--ma-radius-pill);
    background: var(--ma-info-solid);
    animation: dw-progress-indeterminate 1.4s ease-in-out infinite;
  }

  .function-block .dw-action-strip {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
    padding: 8px 12px;
    border-top: 1px solid var(--ma-border);
    font-family: var(--ma-font-sans);
    font-size: 12px;
    line-height: 1.4;
  }
  .function-block .dw-action-strip--warning {
    background: var(--ma-warning-subtle);
    color: var(--ma-warning-foreground);
    border-top-color: var(--ma-warning-border);
  }
  .function-block .dw-action-strip--error {
    background: var(--ma-error-subtle);
    color: var(--ma-error-foreground);
    border-top-color: var(--ma-error-border);
  }
  .function-block .dw-action-strip--info {
    background: var(--ma-info-subtle);
    color: var(--ma-info-foreground);
    border-top-color: var(--ma-info-border);
  }
  .function-block .dw-action-message {
    flex: 1;
    min-width: 140px;
    word-break: break-word;
  }
  .function-block .dw-action-buttons {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
  }
  .function-block .dw-action-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 26px;
    min-height: 0;
    padding: 0 9px;
    border-radius: var(--ma-radius-sm);
    font-family: var(--ma-font-sans);
    font-size: 11.5px;
    font-weight: 500;
    line-height: 1;
    white-space: nowrap;
    cursor: pointer;
    transition: background-color var(--ma-motion-fast), opacity var(--ma-motion-fast);
  }
  .function-block .dw-action-btn--primary {
    border: 1px solid transparent;
    background: var(--ma-primary);
    color: var(--ma-primary-foreground);
  }
  .function-block .dw-action-btn--primary:hover {
    opacity: 0.85;
  }
  .function-block .dw-action-btn--secondary {
    border: 1px solid var(--ma-control-border);
    background: var(--ma-card);
    color: var(--ma-foreground);
  }
  .function-block .dw-action-btn--secondary:hover {
    background: var(--ma-surface-hover);
  }
  .function-block .dw-action-btn:focus-visible {
    outline: 2px solid var(--ma-ring);
    outline-offset: 2px;
  }

  /* Focus, mobile, freeze completed cards, reduced motion */
  .function-block :focus-visible { outline: 2px solid var(--ma-ring); outline-offset: 2px; }
  @media (max-width: 768px) {
    .function-block .function-name { padding: 6px 8px; }
    .function-block .function-name-row { max-width: 65%; }
  }
  .function-block.function-complete *:not(.dw-countdown-progress),
  .function-block.exec-success *:not(.dw-countdown-progress),
  .function-block.exec-error *:not(.dw-countdown-progress) {
    animation: none !important;
    will-change: auto !important;
  }
  .function-block .dw-countdown-progress:indeterminate::before,
  .function-block .dw-countdown-progress:indeterminate::-moz-progress-bar {
    animation: dw-progress-indeterminate 1.4s ease-in-out infinite !important;
  }
  @media (prefers-reduced-motion: reduce) {
    .function-block *,
    .function-block *::before,
    .function-block *::after {
      animation-duration: 0.01ms !important;
      animation-iteration-count: 1 !important;
      transition-duration: 0.01ms !important;
    }
    .function-block .dw-countdown-progress:indeterminate::before,
    .function-block .dw-countdown-progress:indeterminate::-moz-progress-bar {
      animation-duration: 3.6s !important;
      animation-iteration-count: infinite !important;
    }
  }
`;

export const styles = baseStyles + (HOST_OVERRIDES[location.hostname] ?? '');
