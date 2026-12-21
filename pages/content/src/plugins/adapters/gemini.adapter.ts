import {previews} from '../../services/diagnostics';
import { waitForAttachment } from '../../../../../packages/host-adapters/src/result-attachments';
import { BaseAdapterPlugin } from './base.adapter';
import type { AdapterCapability, PluginContext, ChipAnchors } from '../plugin-types';
import { adapterConfigManager, type AdapterConfig } from './defaultConfigs';
import { inputChips } from '../../services/input-chips';

const FALLBACK_SELECTORS: Partial<Record<keyof AdapterConfig['selectors'], string>> = {
  chatInput: 'div.ql-editor.textarea.new-input-ui p, .ql-editor p, div[contenteditable="true"]',
  submitButton:
    'button:has(mat-icon[fonticon="arrow_upward"]), button:has(mat-icon[data-mat-icon-name="arrow_upward"]), button.mat-mdc-icon-button.send-button, button[aria-label*="Send"], button[data-testid="send-button"], button[data-test-id="send-button"]',
  fileUploadButton: 'button[aria-label="Add files"], button[aria-label*="attach"]',
  fileInput: 'input[type="file"]',
  mainPanel: '.chat-web, .main-content, .conversation-container',
  dropZone: 'div[xapfileselectordropzone], .text-input-field, .input-area, .ql-editor, .chat-input-container',
  filePreview:
    'uploader-file-preview, .file-preview-container, [data-test-id*="file-preview"], .file-preview, .xap-filed-upload-preview, .attachment-preview',
  buttonInsertionContainer: '.leading-actions-wrapper, .input-area .actions, .chat-input-actions',
  fallbackInsertion: '.input-area, .chat-input-container, .conversation-input',
};

const GEMINI_BUTTON_CSS = `
  .mcp-gemini-button-base {
    display: inline-flex; align-items: center; justify-content: center; position: relative;
    height: 40px; min-width: 40px; padding: 0 12px; gap: 6px; border: none; border-radius: 20px;
    background: transparent; color: var(--gem-sys-color--on-surface-variant, #5f6368);
    font-family: 'Google Sans', Roboto, sans-serif; font-size: 14px; font-weight: 500;
    cursor: pointer; user-select: none; white-space: nowrap;
    transition: background-color 150ms ease, color 150ms ease;
  }
  .mcp-gemini-button-base:hover { background: rgba(60, 64, 67, 0.08); color: var(--gem-sys-color--on-surface, #202124); }
  .mcp-gemini-button-base:focus-visible { outline: 2px solid #1a73e8; outline-offset: 2px; }
  .mcp-gemini-button-base.mcp-button-active { background: #e8f0fe; color: #1967d2; }
  .mcp-gemini-button-content { display: inline-flex; align-items: center; gap: 6px; }
  .mcp-gemini-button-text { font-size: 14px; font-weight: 500; }
  @media (prefers-color-scheme: dark) {
    .mcp-gemini-button-base { color: var(--gem-sys-color--on-surface-variant, #e8eaed); }
    .mcp-gemini-button-base:hover { background: rgba(232, 234, 237, 0.08); }
    .mcp-gemini-button-base.mcp-button-active { background: rgba(138, 180, 248, 0.16); color: #8ab4f8; }
  }
  @media (prefers-reduced-motion: reduce) { .mcp-gemini-button-base { transition: none; } }
`;

export class GeminiAdapter extends BaseAdapterPlugin {
  readonly name = 'GeminiAdapter';
  readonly version = '2.0.0';
  readonly hostnames = ['gemini.google.com'];
  readonly capabilities: AdapterCapability[] = [
    'text-insertion',
    'form-submission',
    'file-attachment',
    'dom-manipulation',
  ];

  private config: AdapterConfig | null = null;
  private lastUrl = '';
  private urlCheckInterval: ReturnType<typeof setInterval> | null = null;
  private mutationObserver: MutationObserver | null = null;
  private mcpPopoverContainer: HTMLElement | null = null;

  async initialize(context: PluginContext): Promise<void> {
    if (this.currentStatus === 'initializing' || this.currentStatus === 'active') return;
    await super.initialize(context);
    this.lastUrl = window.location.href;
    if (!this.urlCheckInterval) {
      this.urlCheckInterval = setInterval(() => {
        const url = window.location.href;
        if (url !== this.lastUrl) {
          const prev = this.lastUrl;
          this.lastUrl = url;
          this.onPageChanged?.(url, prev);
        }
      }, 1000);
    }
    try {
      adapterConfigManager.initialize(this.context);
      this.config = await adapterConfigManager.getAdapterConfig('gemini');
    } catch {
      this.config = null;
    }
    this.context.eventBus.on('remote-config:updated', async data => {
      if (!data.changes.includes('gemini_adapter_config')) return;
      try {
        adapterConfigManager.clearCache('gemini');
        this.config = await adapterConfigManager.getAdapterConfig('gemini');
      } catch {
        // keep existing config
      }
    });
  }

  async activate(): Promise<void> {
    if (this.currentStatus === 'active') return;
    await super.activate();
    this.injectGeminiButtonStyles();
    this.setupDOMObservers();
    this.setupUIIntegration();
    this.context.eventBus.emit('adapter:activated', { pluginName: this.name, timestamp: Date.now() });
  }

  async deactivate(): Promise<void> {
    if (this.currentStatus === 'inactive' || this.currentStatus === 'disabled') return;
    await super.deactivate();
    this.cleanupUI();
    inputChips.teardown();
    this.context.eventBus.emit('adapter:deactivated', { pluginName: this.name, timestamp: Date.now() });
  }

  async cleanup(): Promise<void> {
    await super.cleanup();
    if (this.urlCheckInterval) {
      clearInterval(this.urlCheckInterval);
      this.urlCheckInterval = null;
    }
    this.cleanupUI();
    document.getElementById('mcp-gemini-button-styles')?.remove();
  }

  async insertText(
    text: string,
    options?: {
      targetElement?: HTMLElement;
      source?: 'instructions' | 'tool-result' | 'capture' | 'tab-content' | 'unknown';
      label?: string;
    },
  ): Promise<boolean> {
    if (inputChips.tryCapture(this, text, options)) {
      this.emitExecutionCompleted('insertText', { text }, { success: true, method: 'chip-capture' });
      return true;
    }
    const targetElement = options?.targetElement ?? this.queryFirst<HTMLElement>(this.getSelector('chatInput'));
    if (!targetElement) {
      this.emitExecutionFailed('insertText', 'Chat input element not found');
      return false;
    }
    try {
      const originalValue = targetElement.textContent || '';
      targetElement.focus();
      const selection = window.getSelection();
      if (selection) {
        const range = document.createRange();
        range.selectNodeContents(targetElement);
        range.collapse(false);
        selection.removeAllRanges();
        selection.addRange(range);
      }
      const prefix = originalValue.trim() ? '\n' : '';
      const inserted =
        typeof document.execCommand === 'function' && document.execCommand('insertText', false, prefix + text);
      if (!inserted) {
        const p = document.createElement('p');
        p.textContent = text;
        targetElement.append(p);
        targetElement.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      }
      this.emitExecutionCompleted('insertText', { text }, { success: true, newLength: text.length });
      return true;
    } catch (error) {
      this.emitExecutionFailed('insertText', error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  getChipAnchors(): ChipAnchors | null {
    const p =
      document.querySelector(this.getSelector('chatInput').split(', ')[0].trim()) ??
      document.querySelector('.ql-editor p, .ql-editor');
    const input = ((p as HTMLElement | null)?.closest?.('.ql-editor') as HTMLElement | null) ?? (p as HTMLElement | null);
    if (!input) return null;
    const container = (input.closest('.text-input-field') ??
      input.closest('.input-area-container') ??
      input.closest('.input-area') ??
      input.parentElement) as HTMLElement | null;
    return container ? { input, container, submitButtonSelector: this.getSelector('submitButton') } : null;
  }

  async submitForm(options?: { formElement?: HTMLFormElement }): Promise<boolean> {
    if (!(await inputChips.flushBeforeSubmit(this))) return false;
    let submitButton: HTMLButtonElement | null = null;

    // Lumi UI: .send-button can match <gem-icon-button> instead of the inner <button>.
    for (const icon of document.querySelectorAll('mat-icon[fonticon="arrow_upward"], mat-icon[data-mat-icon-name="arrow_upward"]')) {
      const btn = icon.closest('button');
      if (btn instanceof HTMLButtonElement) {
        const rect = btn.getBoundingClientRect();
        const cs = getComputedStyle(btn);
        if (rect.width > 0 && rect.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0') {
          submitButton = btn;
          break;
        }
      }
    }

    if (!submitButton) {
      for (const selector of this.getSelector('submitButton').split(', ')) {
        const el = document.querySelector(selector.trim());
        const btn = (el instanceof HTMLButtonElement ? el : el?.querySelector('button')) as HTMLButtonElement | null;
        if (btn) {
          submitButton = btn;
          break;
        }
      }
    }

    if (!submitButton) {
      this.emitExecutionFailed('submitForm', 'Submit button not found');
      return false;
    }

    try {
      const hostEl = submitButton.closest('gem-icon-button');
      const rect = submitButton.getBoundingClientRect();
      if (
        submitButton.disabled ||
        submitButton.getAttribute('aria-disabled') === 'true' ||
        hostEl?.hasAttribute('disabled') ||
        submitButton.querySelector('mat-icon[fonticon="stop"], mat-icon[data-mat-icon-name="stop"]') ||
        rect.width === 0 ||
        rect.height === 0
      ) {
        this.emitExecutionFailed('submitForm', 'Submit button is disabled or hidden');
        return false;
      }
      submitButton.click();
      this.emitExecutionCompleted('submitForm', { formElement: options?.formElement?.tagName || 'unknown' }, { success: true });
      return true;
    } catch (error) {
      this.emitExecutionFailed('submitForm', error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  async attachFile(file: File, options?: { inputElement?: HTMLInputElement }): Promise<boolean> {
    try {
      if (!file || file.size === 0) {
        this.emitExecutionFailed('attachFile', 'Invalid file');
        return false;
      }
      if (!this.supportsFileUpload()) {
        this.emitExecutionFailed('attachFile', 'File upload not supported on current page');
        return false;
      }
      if (!(await this.injectFileDropListener())) {
        this.emitExecutionFailed('attachFile', 'Failed to inject file drop listener');
        return false;
      }
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
      });
      window.postMessage(
        {
          type: 'MCP_DROP_FILE',
          fileName: file.name,
          fileType: file.type,
          fileSize: file.size,
          lastModified: file.lastModified,
          fileData: dataUrl,
        },
        '*',
      );
      const path = location.pathname;
      const previewFound = await waitForAttachment(file.name, () => location.pathname === path);
      if (previewFound) {
        previews.add(file);
        this.emitExecutionCompleted(
          'attachFile',
          { fileName: file.name, fileSize: file.size, inputElement: options?.inputElement?.tagName || 'unknown' },
          { success: true, previewFound: true },
        );
        return true;
      }
      this.emitExecutionFailed('attachFile', 'Gemini did not confirm the upload');
      return false;
    } catch (error) {
      this.emitExecutionFailed('attachFile', error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  isSupported(): boolean {
    return this.matchesConfiguredHost(window.location.hostname) && /^https:\/\/gemini\.google\.com\//.test(window.location.href);
  }

  supportsFileUpload(): boolean {
    return !!(this.queryFirst(this.getSelector('dropZone')) || this.queryFirst(this.getSelector('fileUploadButton')) || document.querySelector('input[type="file"]'));
  }

  public injectMCPPopoverManually(): void {
    this.injectMCPPopoverWithRetry();
  }

  public isMCPPopoverInjected(): boolean {
    return !!document.getElementById('mcp-popover-container');
  }

  onPageChanged?(url: string, _oldUrl?: string): void {
    this.lastUrl = url;
    if (this.isSupported()) {
      this.injectGeminiButtonStyles();
      setTimeout(() => this.setupUIIntegration(), 1000);
    }
    this.context.eventBus.emit('app:site-changed', { site: url, hostname: window.location.hostname });
  }

  onHostChanged?(): void {
    if (this.isSupported()) {
      this.setupUIIntegration();
    } else {
      this.context.eventBus.emit('adapter:deactivated', { pluginName: this.name, timestamp: Date.now() });
    }
  }

  onToolDetected?(tools: any[]): void {
    tools.forEach(tool => this.context.stores.tool?.addDetectedTool?.(tool));
  }

  private queryFirst<T extends Element = Element>(selectors: string): T | null {
    for (const s of selectors.split(', ')) {
      const trimmed = s.trim();
      if (!trimmed) continue;
      const el = document.querySelector<T>(trimmed);
      if (el) return el;
    }
    return null;
  }

  private getSelector(name: keyof AdapterConfig['selectors']): string {
    return this.config?.selectors[name] || FALLBACK_SELECTORS[name] || '';
  }

  private injectGeminiButtonStyles(): void {
    if (document.getElementById('mcp-gemini-button-styles')) return;
    const el = document.createElement('style');
    el.id = 'mcp-gemini-button-styles';
    el.textContent = GEMINI_BUTTON_CSS;
    document.head.appendChild(el);
  }

  private setupDOMObservers(): void {
    if (this.mutationObserver) return;
    this.mutationObserver = new MutationObserver(() => {
      if (!this.isMCPPopoverInjected() && this.findButtonInsertionPoint()) {
        this.setupUIIntegration();
      }
    });
    this.mutationObserver.observe(document.body, { childList: true, subtree: true });
  }

  private cleanupUI(): void {
    this.mutationObserver?.disconnect();
    this.mutationObserver = null;
    document.getElementById('mcp-popover-container')?.remove();
    this.mcpPopoverContainer = null;
  }

  private setupUIIntegration(): void {
    let attempts = 0;
    const check = () => {
      if (this.findButtonInsertionPoint()) {
        this.injectMCPPopoverWithRetry();
      } else if (++attempts < 15) {
        setTimeout(check, 500);
      }
    };
    setTimeout(check, 100);
  }

  private findButtonInsertionPoint(): { container: Element; insertAfter: Element | null } | null {
    const wrapper = this.queryFirst(this.getSelector('buttonInsertionContainer'));
    if (wrapper) {
      const btns = wrapper.querySelectorAll('button');
      return { container: wrapper, insertAfter: btns[1] ?? btns[0] ?? null };
    }
    const fallback = this.queryFirst('.input-area .actions, .chat-input-actions, .conversation-input .actions');
    return fallback ? { container: fallback, insertAfter: null } : null;
  }

  private injectMCPPopoverWithRetry(maxRetries = 5, attempt = 1): void {
    if (this.isMCPPopoverInjected()) return;
    const point = this.findButtonInsertionPoint();
    if (!point) {
      if (attempt < maxRetries) setTimeout(() => this.injectMCPPopoverWithRetry(maxRetries, attempt + 1), 1000);
      return;
    }
    const container = document.createElement('div');
    container.id = 'mcp-popover-container';
    container.style.display = 'inline-block';
    container.style.margin = '0 4px';
    if (point.insertAfter && point.insertAfter.parentNode === point.container) {
      point.container.insertBefore(container, point.insertAfter.nextSibling);
    } else {
      point.container.appendChild(container);
    }
    this.mcpPopoverContainer = container;
    void Promise.all([import('react'), import('react-dom/client'), import('../../components/mcpPopover/mcpPopover')])
      .then(([React, ReactDOM, { MCPPopover }]) => {
        ReactDOM.createRoot(container).render(
          React.createElement(MCPPopover, {
            toggleStateManager: this.createToggleStateManager(),
            adapterButtonConfig: {
              className: 'mcp-gemini-button-base',
              contentClassName: 'mcp-gemini-button-content',
              textClassName: 'mcp-gemini-button-text',
              activeClassName: 'mcp-button-active',
            },
            adapterName: this.name,
          }),
        );
      })
      .catch(err => this.context.logger.error('Failed to render MCP popover:', err));
  }

  private createToggleStateManager() {
    const ctx = this.context;
    const mgr = {
      getState: () => {
        const ui = ctx.stores.ui;
        const autoSubmit = ui?.preferences?.autoSubmit ?? false;
        return { mcpEnabled: ui?.mcpEnabled ?? false, autoInsert: autoSubmit, autoSubmit, autoExecute: false };
      },
      setMCPEnabled: (enabled: boolean) => {
        if (ctx.stores.ui?.setMCPEnabled) ctx.stores.ui.setMCPEnabled(enabled, 'mcp-popover-toggle');
        else ctx.stores.ui?.setSidebarVisibility?.(enabled, 'mcp-popover-toggle-fallback');
        const sidebar = (window as any).activeSidebarManager;
        if (sidebar) void (enabled ? sidebar.show() : sidebar.hide()).catch(() => {});
        mgr.updateUI();
      },
      setAutoInsert: (enabled: boolean) => {
        ctx.stores.ui?.updatePreferences?.({ autoSubmit: enabled });
        mgr.updateUI();
      },
      setAutoSubmit: (enabled: boolean) => {
        ctx.stores.ui?.updatePreferences?.({ autoSubmit: enabled });
        mgr.updateUI();
      },
      setAutoExecute: () => mgr.updateUI(),
      updateUI: () => {
        document.getElementById('mcp-popover-container')?.dispatchEvent(
          new CustomEvent('mcp:update-toggle-state', { detail: { toggleState: mgr.getState() } }),
        );
      },
    };
    return mgr;
  }

  private async injectFileDropListener(): Promise<boolean> {
    try {
      const scriptEl = document.createElement('script');
      scriptEl.src = this.context.chrome.runtime.getURL('dragDropListener.js');
      await new Promise<void>((resolve, reject) => {
        scriptEl.onload = () => resolve();
        scriptEl.onerror = () => reject(new Error('Failed to load drop listener script'));
        (document.head || document.documentElement).appendChild(scriptEl);
      });
      scriptEl.remove();
      return true;
    } catch (error) {
      this.context.logger.error('Failed to inject file drop listener:', error);
      return false;
    }
  }

  private emitExecutionCompleted(toolName: string, parameters: any, result: any): void {
    this.context.eventBus.emit('tool:execution-completed', {
      execution: { id: `gemini-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`, toolName, parameters, result, timestamp: Date.now(), status: 'success' },
    });
  }

  private emitExecutionFailed(toolName: string, error: string): void {
    this.context.eventBus.emit('tool:execution-failed', {
      toolName,
      error,
      callId: `gemini-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
    });
  }
}
