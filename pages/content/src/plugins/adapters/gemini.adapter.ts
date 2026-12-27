import { previews } from '../../services/diagnostics';
import { subscribeDomHub } from '../../core/dom-hub';
import { clickWhenReady } from '../../services/automation-batch';
import { useUIStore } from '../../stores/ui.store';
import {
  attachmentsReady,
  countVisiblePreviews,
  hasVisibleUploadBusy,
  hasVisibleUploadError,
  inputHasFile,
  recordAttachmentOutcome,
  uploadToInput,
  waitForAttachmentResult,
  type AttachmentConfirmMode,
} from '../../../../../packages/host-adapters/src/result-attachments';
import { BaseAdapterPlugin } from './base.adapter';
import type { AdapterCapability, PluginContext, ChipAnchors } from '../plugin-types';
import { resolveFirstHealthyElement, type AdapterHealthSpec } from '../../../../../packages/host-adapters/src/health';
import { adapterConfigManager, type AdapterConfig } from './defaultConfigs';
import { inputChips } from '../../services/input-chips';

const FALLBACK_SELECTORS: Partial<Record<keyof AdapterConfig['selectors'], string>> = {
  chatInput: 'div.ql-editor.textarea.new-input-ui p, .ql-editor p, div[contenteditable="true"]',
  submitButton:
    'button:has(mat-icon[fonticon="arrow_upward"]), button:has(mat-icon[data-mat-icon-name="arrow_upward"]), button.mat-mdc-icon-button.send-button, button[aria-label*="Send"], button[data-testid="send-button"], button[data-test-id="send-button"], form button[type="submit"]',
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

let dropBridgeToken: string | null = null;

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
  private routeListenersAttached = false;
  private navEventTarget: EventTarget | null = null;
  private readonly handleUrlChange = () => {
    const url = window.location.href;
    if (url !== this.lastUrl) {
      const prev = this.lastUrl;
      this.lastUrl = url;
      this.onPageChanged?.(url, prev);
      void inputChips.restoreForAdapter(this);
    }
  };
  private unsubscribeDomHub: (() => void) | null = null;
  private uiSetupTimer: ReturnType<typeof setTimeout> | null = null;
  private mcpPopoverContainer: HTMLElement | null = null;
  private mcpPopoverRoot: { unmount: () => void } | null = null;
  private remountScheduled = false;
  private readonly confirmedAttachments = new Map<string, AttachmentConfirmMode>();

  async initialize(context: PluginContext): Promise<void> {
    if (this.currentStatus === 'initializing' || this.currentStatus === 'active') return;
    await super.initialize(context);
    this.lastUrl = window.location.href;
    if (!this.routeListenersAttached) {
      window.addEventListener('popstate', this.handleUrlChange);
      window.addEventListener('hashchange', this.handleUrlChange);
      const nav = (window as { navigation?: EventTarget }).navigation ?? null;
      this.navEventTarget = nav;
      nav?.addEventListener('navigatesuccess', this.handleUrlChange);
      nav?.addEventListener('currententrychange', this.handleUrlChange);
      this.routeListenersAttached = true;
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
    void inputChips.restoreForAdapter(this);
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
    if (this.routeListenersAttached) {
      window.removeEventListener('popstate', this.handleUrlChange);
      window.removeEventListener('hashchange', this.handleUrlChange);
      this.navEventTarget?.removeEventListener('navigatesuccess', this.handleUrlChange);
      this.navEventTarget?.removeEventListener('currententrychange', this.handleUrlChange);
      this.navEventTarget = null;
      this.routeListenersAttached = false;
    }
    this.cleanupUI();
    document.getElementById('mcp-gemini-button-styles')?.remove();
  }

  getHealthSpec(): AdapterHealthSpec {
    return {
      adapterName: this.name,
      selectors: {
        composer: [
          {
            selector: 'div.ql-editor.textarea.new-input-ui, [data-test-id="prompt-input"][contenteditable="true"]',
            tier: 'primary',
          },
          {
            selector: '.ql-editor[contenteditable="true"], div[contenteditable="true"][role="textbox"]',
            tier: 'fallback',
          },
          { selector: 'form [contenteditable="true"]', tier: 'legacy' },
        ],
        attachment: [
          { selector: 'input[type="file"]', tier: 'primary', allowHidden: true },
          { selector: 'div[xapfileselectordropzone]', tier: 'primary' },
          {
            selector: 'button[aria-label="Add files"], button[aria-label*="attach"], .text-input-field',
            tier: 'fallback',
          },
          { selector: '.input-area', tier: 'legacy' },
        ],
        submit: [
          {
            selector:
              'button[data-test-id="send-button"], button[data-testid="send-button"], button:has(mat-icon[fonticon="arrow_upward"])',
            tier: 'primary',
          },
          {
            selector:
              'button:has(mat-icon[data-mat-icon-name="arrow_upward"]), button.mat-mdc-icon-button.send-button, button[aria-label*="Send"]',
            tier: 'fallback',
          },
          { selector: 'form button[type="submit"]', tier: 'legacy' },
        ],
      },
    };
  }

  async insertText(
    text: string,
    options?: {
      targetElement?: HTMLElement;
      source?: 'instructions' | 'tool-result' | 'capture' | 'tab-content' | 'unknown';
      label?: string;
      raw?: boolean;
    },
  ): Promise<boolean> {
    if (inputChips.tryCapture(this, text, options)) {
      this.emitExecutionCompleted('insertText', { text }, { success: true, method: 'chip-capture' });
      return true;
    }
    const targetElement =
      options?.targetElement ??
      this.getChipAnchors()?.input ??
      (resolveFirstHealthyElement(this.getHealthSpec().selectors.composer ?? [])?.element as HTMLElement | undefined) ??
      this.queryFirst<HTMLElement>(this.getSelector('chatInput'));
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
    const input =
      Array.from(
        document.querySelectorAll<HTMLElement>(
          '[data-test-id="prompt-input"][contenteditable="true"], .ql-editor, div[contenteditable="true"][role="textbox"], form [contenteditable="true"]',
        ),
      ).find(el => el.checkVisibility({ visibilityProperty: true })) ?? null;
    if (!input) return null;
    const container = (input.closest('.text-input-field') ??
      input.closest('.input-area-container') ??
      input.closest('.input-area') ??
      input.closest('form') ??
      input.parentElement) as HTMLElement | null;
    return container ? { input, container, submitButtonSelector: this.getSelector('submitButton') } : null;
  }

  private findSendButton(input: HTMLElement): HTMLButtonElement | null {
    const submitButtonSelector = this.getSelector('submitButton');
    const root = input.closest('form, .input-area-container, .input-area') ?? document;
    for (const el of root.querySelectorAll(submitButtonSelector)) {
      const button = el instanceof HTMLButtonElement ? el : el.querySelector('button');
      if (!button?.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
      if (
        button.closest('gem-icon-button[disabled], gem-icon-button[aria-disabled="true"]') ||
        button.querySelector('mat-icon[fonticon="stop"], mat-icon[data-mat-icon-name="stop"]')
      )
        continue;
      return button;
    }
    return null;
  }

  private confirmedFilesReady(names: string[], container: HTMLElement | null, input: HTMLElement): boolean {
    if (!names.length) return true;
    if (hasVisibleUploadError(container) || hasVisibleUploadBusy(container)) return false;
    const picker = input.closest('form')?.querySelector<HTMLInputElement>('input[type="file"]');
    return names.every(name => {
      const mode = this.confirmedAttachments.get(name);
      if (mode === 'count') return countVisiblePreviews(container) >= names.length;
      if (mode === 'input') return inputHasFile(picker, name) || attachmentsReady([name]);
      return attachmentsReady([name]);
    });
  }

  async submitForm(options?: { formElement?: HTMLFormElement; automatic?: boolean }): Promise<boolean> {
    const anchors = this.getChipAnchors();
    if (!anchors) return false;
    const { input, container } = anchors;
    const path = location.pathname;
    const auto = options?.automatic;
    if (!(await inputChips.flushBeforeSubmit(this)) || location.pathname !== path) return false;

    const files = auto ? (input.innerText.match(/dw-result-[\w-]+\.txt/g) ?? []) : [];
    if (auto && !files.length && !input.innerText.trim()) return false;

    // Gemini may replace the microphone or a disabled Send button after the upload finishes.
    const findSend = () => this.findSendButton(input);
    try {
      const sent = await clickWhenReady(findSend, input, 10_000, () => {
        const state = useUIStore.getState();
        return (
          this.currentStatus === 'active' &&
          (!auto ||
            (state.mcpEnabled && state.preferences.autoSubmit && this.confirmedFilesReady(files, container, input)))
        );
      });
      if (!sent) {
        this.emitExecutionFailed('submitForm', 'Send unavailable or composer changed');
        return false;
      }
      for (const name of files) this.confirmedAttachments.delete(name);
      this.emitExecutionCompleted(
        'submitForm',
        { formElement: options?.formElement?.tagName || 'unknown' },
        { success: true },
      );
      return true;
    } catch (error) {
      this.emitExecutionFailed('submitForm', error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  async attachFile(file: File, options?: { inputElement?: HTMLInputElement }): Promise<boolean> {
    try {
      if (!file || file.size === 0) {
        if (file) recordAttachmentOutcome(file, { status: 'failed', reason: 'dispatch_failed' });
        this.emitExecutionFailed('attachFile', 'Invalid file');
        return false;
      }
      if (!this.supportsFileUpload()) {
        recordAttachmentOutcome(file, { status: 'failed', reason: 'missing_picker' });
        this.emitExecutionFailed('attachFile', 'File upload not supported on current page');
        return false;
      }
      const path = location.pathname;
      const anchors = this.getChipAnchors();
      const editor = anchors?.input;
      const form = editor?.closest('form');
      const container = (anchors?.container ?? form ?? document.body) as HTMLElement;
      const picker = form?.querySelector<HTMLInputElement>(
        'input[type="file"][multiple]:not([accept]):not([webkitdirectory])',
      );
      const baselineCount = countVisiblePreviews(container);
      this.confirmedAttachments.delete(file.name);
      let usedInput = false;
      if (editor?.matches('[data-test-id="prompt-input"]') && picker) {
        usedInput = true;
        uploadToInput(picker, file);
      } else {
        if (!(await this.injectFileDropListener())) {
          recordAttachmentOutcome(file, { status: 'failed', reason: 'dispatch_failed' });
          this.emitExecutionFailed('attachFile', 'Failed to inject file drop listener');
          return false;
        }
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result as string);
          reader.onerror = () => reject(new Error('Failed to read file as data URL'));
          reader.readAsDataURL(file);
        });
        if (location.pathname !== path) {
          recordAttachmentOutcome(file, { status: 'unknown', reason: 'aborted' });
          return false;
        }
        window.postMessage(
          {
            type: 'MCP_DROP_FILE',
            token: dropBridgeToken,
            fileName: file.name,
            fileType: file.type,
            fileSize: file.size,
            lastModified: file.lastModified,
            fileData: dataUrl,
          },
          window.location.origin,
        );
      }
      const res = await waitForAttachmentResult(file.name, () => location.pathname === path, {
        container,
        fileInput: usedInput ? picker : null,
        baselineCount,
        findSubmitButton: () => (editor ? this.findSendButton(editor) : null),
        inputSettleMs: 600,
        noChipTimeoutMs: 6_000,
        busyTimeoutMs: 30_000,
      });
      recordAttachmentOutcome(file, res);
      if (res.status === 'attached') {
        previews.add(file);
        if (res.confirmedBy) this.confirmedAttachments.set(file.name, res.confirmedBy);
        this.emitExecutionCompleted(
          'attachFile',
          { fileName: file.name, fileSize: file.size, inputElement: options?.inputElement?.tagName || 'unknown' },
          { success: true, previewFound: true, confirmedBy: res.confirmedBy },
        );
        return true;
      }
      this.emitExecutionFailed('attachFile', `Gemini did not confirm the upload (${res.reason})`);
      return false;
    } catch (error) {
      if (file) recordAttachmentOutcome(file, { status: 'failed', reason: 'dispatch_failed' });
      this.emitExecutionFailed('attachFile', error instanceof Error ? error.message : String(error));
      return false;
    }
  }

  isSupported(): boolean {
    return (
      this.matchesConfiguredHost(window.location.hostname) &&
      /^https:\/\/gemini\.google\.com\//.test(window.location.href)
    );
  }

  supportsFileUpload(): boolean {
    return !!(
      this.queryFirst(this.getSelector('dropZone')) ||
      this.queryFirst(this.getSelector('fileUploadButton')) ||
      document.querySelector('input[type="file"]')
    );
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
    if (this.unsubscribeDomHub) return;
    this.unsubscribeDomHub = subscribeDomHub(
      () => {
        if (!this.isMCPPopoverInjected() && this.findButtonInsertionPoint()) {
          this.scheduleRemount();
        }
      },
      { types: ['childList'], throttleMs: 100 },
    );
  }

  private scheduleRemount(): void {
    if (this.remountScheduled) return;
    this.remountScheduled = true;
    queueMicrotask(() => {
      this.remountScheduled = false;
      if (this.currentStatus !== 'active' || this.isMCPPopoverInjected()) return;
      if (this.mcpPopoverContainer && !this.mcpPopoverContainer.isConnected) {
        this.unmountPopover();
      }
      this.setupUIIntegration();
    });
  }

  private unmountPopover(): void {
    if (this.mcpPopoverRoot) {
      try {
        this.mcpPopoverRoot.unmount();
      } catch {
        // Container may already have been detached by host SPA re-render.
      }
      this.mcpPopoverRoot = null;
    }
    if (this.mcpPopoverContainer) {
      this.mcpPopoverContainer.remove();
      this.mcpPopoverContainer = null;
    }
    document.getElementById('mcp-popover-container')?.remove();
  }

  private cleanupUI(): void {
    if (this.uiSetupTimer !== null) {
      clearTimeout(this.uiSetupTimer);
      this.uiSetupTimer = null;
    }
    this.unsubscribeDomHub?.();
    this.unsubscribeDomHub = null;
    this.remountScheduled = false;
    this.unmountPopover();
  }

  private setupUIIntegration(): void {
    if (this.uiSetupTimer !== null) {
      clearTimeout(this.uiSetupTimer);
      this.uiSetupTimer = null;
    }
    let attempts = 0;
    const check = () => {
      this.uiSetupTimer = null;
      if (typeof document === 'undefined' || this.currentStatus === 'disabled') return;
      if (this.findButtonInsertionPoint()) {
        this.injectMCPPopoverWithRetry();
      } else if (++attempts < 15) {
        this.uiSetupTimer = setTimeout(check, 500);
      }
    };
    this.uiSetupTimer = setTimeout(check, 100);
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
    this.uiSetupTimer = null;
    if (typeof document === 'undefined' || this.currentStatus === 'disabled') return;
    if (this.isMCPPopoverInjected()) return;
    const point = this.findButtonInsertionPoint();
    if (!point) {
      if (attempt < maxRetries) {
        this.uiSetupTimer = setTimeout(() => this.injectMCPPopoverWithRetry(maxRetries, attempt + 1), 1000);
      }
      return;
    }
    this.unmountPopover();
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
        if (this.currentStatus === 'disabled' || this.mcpPopoverContainer !== container || !container.isConnected) {
          return;
        }
        const root = ReactDOM.createRoot(container);
        this.mcpPopoverRoot = root;
        root.render(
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
    // MCPPopover already writes these preferences to the UI store.
    return {
      getState: () => {
        const { mcpEnabled, preferences } = useUIStore.getState();
        return {
          mcpEnabled,
          autoInsert: !!preferences.autoInsert,
          autoSubmit: !!preferences.autoSubmit,
          autoExecute: !!preferences.autoExecute,
        };
      },
      setMCPEnabled() {},
      setAutoInsert() {},
      setAutoSubmit() {},
      setAutoExecute() {},
      updateUI() {},
    };
  }

  private async injectFileDropListener(): Promise<boolean> {
    try {
      dropBridgeToken ??= crypto.randomUUID();
      const scriptEl = document.createElement('script');
      scriptEl.src = this.context.chrome.runtime.getURL('dragDropListener.js');
      scriptEl.dataset.mcpDropToken = dropBridgeToken;
      await new Promise<void>((resolve, reject) => {
        scriptEl.onload = () => {
          delete scriptEl.dataset.mcpDropToken;
          resolve();
        };
        scriptEl.onerror = () => {
          delete scriptEl.dataset.mcpDropToken;
          reject(new Error('Failed to load drop listener script'));
        };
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
      execution: {
        id: `gemini-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
        toolName,
        parameters,
        result,
        timestamp: Date.now(),
        status: 'success',
      },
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
