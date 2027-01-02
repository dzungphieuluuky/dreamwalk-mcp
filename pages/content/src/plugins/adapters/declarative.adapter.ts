import { ensureUiDeps, loadPopoverChunk } from '../../components/ui-deps';
import { BaseAdapterPlugin, type AdapterCapability, type ChipAnchors, type PluginContext } from '../adapter-controller';
import { subscribeDomHub } from '../../core/dom-hub';
import { clickWhenReady } from '../../services/automation-batch';
import { inputChips, withProgrammaticInput } from '../../services/input-chips';
import { useAppState } from '../../stores/appState';
import { previews } from '../../services/diagnostics';
import { canPromoteConversation } from '../../../../../packages/core-automation/src/conversation-scope';
import {
  countVisiblePreviews,
  hasVisibleUploadError,
  recordAttachmentOutcome,
  waitForAttachmentResult,
} from '../../../../../packages/host-adapters/src/result-attachments';
import {
  isControlDisabled,
  isElementVisible,
  type AdapterHealthSpec,
  type SelectorCandidate,
} from '../../../../../packages/host-adapters/src/health';

export type TextInsertMode = 'auto' | 'prosemirror-paste' | 'textarea-native' | 'exec-command';
export type SubmitMode = 'button-only' | 'button-then-enter' | 'click-when-ready';
export type AttachMode = 'file-input-then-drop' | 'drop-then-file-input';

export interface ButtonInsertionPoint {
  container: Element;
  insertAfter?: Element | null;
  insertBefore?: Element | null;
}

export interface HostSelectors {
  chatInput: string;
  submitButton: string;
  fileInput?: string;
  fileUploadButton?: string;
  dropZone?: string;
  mainPanel?: string;
  filePreview?: string;
  buttonInsertionContainer?: string;
  fallbackInsertion?: string;
  chipSubmitButtonSelector?: string;
}

export interface PopoverButtonStyleConfig {
  className?: string;
  contentClassName?: string;
  textClassName?: string;
  iconClassName?: string;
  activeClassName?: string;
  customStyles?: string;
  styleId?: string;
  containerId?: string;
}

export interface HostAdapterProfile {
  name: string;
  version: string;
  hostnames: (string | RegExp)[];
  capabilities: AdapterCapability[];
  selectors: HostSelectors;
  healthSpec?: Omit<AdapterHealthSpec, 'adapterName'>;
  textInsertMode?: TextInsertMode;
  submitMode?: SubmitMode;
  attachMode?: AttachMode;
  enableInputChips?: boolean;
  resolveChipContainer?: (input: HTMLElement) => HTMLElement | null;
  isUrlSupported?: (url: URL) => boolean;
  findButtonInsertionPoint?: (doc: Document) => ButtonInsertionPoint | null;
  findSubmitButton?: (doc: Document) => HTMLElement | null;
  isSubmitTarget?: (target: Element, input: HTMLElement) => boolean;
  insertText?: (
    adapter: DeclarativeHostAdapter,
    text: string,
    options?: {
      targetElement?: HTMLElement;
      source?: 'instructions' | 'tool-result' | 'capture' | 'tab-content' | 'unknown';
      label?: string;
      raw?: boolean;
      blocks?: string[];
    },
  ) => Promise<boolean>;
  attachFile?: (
    adapter: DeclarativeHostAdapter,
    file: File,
    options?: { inputElement?: HTMLInputElement },
  ) => Promise<boolean>;
  submitForm?: (
    adapter: DeclarativeHostAdapter,
    options?: { formElement?: HTMLFormElement; automatic?: boolean },
  ) => Promise<boolean>;
  popoverButton?: PopoverButtonStyleConfig;
  customCss?: { id: string; css: string };
}

type NavigationLike = Window & { navigation?: EventTarget };

const DEFAULT_CONTAINER_ID = 'mcp-popover-container';

const sharedToggleStateManager = {
  getState: () => {
    const { mcpEnabled, preferences } = useAppState.getState();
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

function splitSelectors(raw?: string): string[] {
  if (!raw) return [];
  const out: string[] = [];
  let buf = '';
  let depthParen = 0;
  let depthBracket = 0;
  let quote: string | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      buf += ch;
      if (ch === quote && raw[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === '(') depthParen++;
    else if (ch === ')' && depthParen > 0) depthParen--;
    else if (ch === '[') depthBracket++;
    else if (ch === ']' && depthBracket > 0) depthBracket--;
    if (ch === ',' && depthParen === 0 && depthBracket === 0) {
      const trimmed = buf.trim();
      if (trimmed) out.push(trimmed);
      buf = '';
      continue;
    }
    buf += ch;
  }
  const trimmed = buf.trim();
  if (trimmed) out.push(trimmed);
  return out;
}

function safeQueryAll<T extends Element = HTMLElement>(root: Document | Element, selectorList?: string): T[] {
  if (!selectorList) return [];
  const found: T[] = [];
  for (const selector of splitSelectors(selectorList)) {
    try {
      found.push(...Array.from(root.querySelectorAll<T>(selector)));
    } catch {
      // Skip malformed/unsupported selectors rather than breaking the whole lookup.
    }
  }
  return found;
}

function safeQueryFirst<T extends Element = HTMLElement>(root: Document | Element, selectorList?: string): T | null {
  if (!selectorList) return null;
  for (const selector of splitSelectors(selectorList)) {
    try {
      const el = root.querySelector<T>(selector);
      if (el) return el;
    } catch {
      // Skip malformed/unsupported selectors.
    }
  }
  return null;
}

function toCandidates(selectorList: string | undefined, allowHidden = false): SelectorCandidate[] {
  const parts = splitSelectors(selectorList);
  return parts.map((selector, idx) => ({
    selector,
    tier: idx === 0 ? 'primary' : 'fallback',
    ...(allowHidden ? { allowHidden: true } : {}),
  }));
}

function buildSharedButtonCss(cfg: PopoverButtonStyleConfig): string {
  const base = cfg.className;
  if (!base) return '';
  const content = cfg.contentClassName;
  const text = cfg.textClassName;
  const icon = cfg.iconClassName;
  const active = cfg.activeClassName ?? 'mcp-button-active';
  const rules: string[] = [
    `.${base}{display:inline-flex;align-items:center;justify-content:center;position:relative;height:32px;min-width:32px;padding:0 10px;gap:6px;border:1px solid rgba(128,128,128,.22);border-radius:9999px;background:transparent;color:inherit;font:500 13px/1 system-ui,-apple-system,sans-serif;cursor:pointer;user-select:none;white-space:nowrap;transition:background-color .15s ease,border-color .15s ease,color .15s ease}`,
    `.${base}:hover{background:rgba(128,128,128,.12);border-color:rgba(128,128,128,.36)}`,
    `.${base}:focus-visible{outline:2px solid #2563eb;outline-offset:2px}`,
    `.${base}.${active}{background:rgba(37,99,235,.14);border-color:rgba(37,99,235,.4);color:#2563eb}`,
    `.${base}:disabled,.${base}[aria-disabled="true"]{opacity:.5;cursor:not-allowed}`,
    `:root[data-ma-theme="dark"] .${base}:hover{background:rgba(255,255,255,.1)}\n:root[data-ma-theme="dark"] .${base}.${active}{background:rgba(96,165,250,.2);border-color:rgba(96,165,250,.45);color:#93c5fd}`,
    `@media (prefers-reduced-motion:reduce){.${base}{transition:none}}`,
  ];
  if (content) rules.push(`.${content}{display:inline-flex;align-items:center;gap:6px}`);
  if (text) rules.push(`.${text}{font-size:13px;font-weight:500;line-height:1}`);
  if (icon)
    rules.push(`.${icon}{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px}`);
  return rules.join('\n');
}

function makeDragEvent(type: string, dt: DataTransfer): Event {
  if (typeof DragEvent === 'function') {
    try {
      const ev = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt });
      if (!ev.dataTransfer) {
        Object.defineProperty(ev, 'dataTransfer', { configurable: true, value: dt });
      }
      return ev;
    } catch {
      // Fall through when a DOM implementation rejects synthetic DataTransfer in DragEventInit.
    }
  }
  const ev = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'dataTransfer', { configurable: true, value: dt });
  return ev;
}

function createInputEvent(data: string): Event {
  if (typeof InputEvent === 'function') {
    try {
      return new InputEvent('input', { bubbles: true, inputType: 'insertText', data });
    } catch {
      // Fallback below for minimal DOM environments.
    }
  }
  return new Event('input', { bubbles: true });
}

function dispatchEnterKey(target: HTMLElement): void {
  const init: KeyboardEventInit = {
    key: 'Enter',
    code: 'Enter',
    keyCode: 13,
    which: 13,
    bubbles: true,
    cancelable: true,
  };
  target.dispatchEvent(new KeyboardEvent('keydown', init));
  target.dispatchEvent(new KeyboardEvent('keypress', init));
  target.dispatchEvent(new KeyboardEvent('keyup', init));
}

export class DeclarativeHostAdapter extends BaseAdapterPlugin {
  readonly name: string;
  readonly version: string;
  readonly hostnames: string[] | RegExp[];
  readonly capabilities: AdapterCapability[];

  protected readonly profile: HostAdapterProfile;

  private unsubscribeDomHub: (() => void) | null = null;
  private mcpPopoverContainer: HTMLElement | null = null;
  private mcpPopoverRoot: { unmount: () => void } | null = null;
  private lastUrl = '';
  private routeCleanup: (() => void) | null = null;
  private remountScheduled = false;
  private isMounting = false;
  private readonly injectedStyleIds = new Set<string>();

  constructor(profile: HostAdapterProfile) {
    super();
    this.profile = profile;
    this.name = profile.name;
    this.version = profile.version;
    this.hostnames = profile.hostnames as string[] | RegExp[];
    this.capabilities = profile.capabilities;
  }

  private get containerId(): string {
    return this.profile.popoverButton?.containerId ?? DEFAULT_CONTAINER_ID;
  }

  async initialize(context: PluginContext): Promise<void> {
    if (this.currentStatus === 'initializing' || this.currentStatus === 'active') return;
    await super.initialize(context);
    this.lastUrl = window.location.href;
  }

  async activate(): Promise<void> {
    if (this.currentStatus === 'active') return;
    await super.activate();
    this.lastUrl = window.location.href;
    this.injectStyles();
    this.setupRouteListener();
    this.setupMutationObserver();
    this.mountPopover();
    if (this.profile.enableInputChips !== false) {
      void inputChips.restoreForAdapter(this);
    }
  }

  async deactivate(): Promise<void> {
    if (this.currentStatus === 'inactive' || this.currentStatus === 'disabled') return;
    await super.deactivate();
    this.teardownObservers();
    this.unmountPopover();
    inputChips.teardown();
  }

  async cleanup(): Promise<void> {
    await super.cleanup();
    this.teardownObservers();
    this.unmountPopover();
    this.removeInjectedStyles();
    inputChips.teardown();
  }

  isSupported(): boolean | Promise<boolean> {
    let url: URL;
    try {
      url = new URL(window.location.href);
    } catch {
      return false;
    }

    const hostMatched = this.hostnames.some(entry => {
      if (typeof entry !== 'string') return entry.test(url.hostname);
      if (entry === '*') return true;
      const slashIdx = entry.indexOf('/');
      if (slashIdx !== -1) {
        const host = entry.slice(0, slashIdx);
        const pathPrefix = '/' + entry.slice(slashIdx + 1).replace(/^\/+|\/+$/g, '');
        const hostOk = url.hostname === host || url.hostname.endsWith(`.${host}`);
        const pathOk = url.pathname === pathPrefix || url.pathname.startsWith(`${pathPrefix}/`);
        return hostOk && pathOk;
      }
      return url.hostname.includes(entry);
    });

    if (!hostMatched) return false;
    return this.profile.isUrlSupported ? this.profile.isUrlSupported(url) : true;
  }

  supportsFileUpload(): boolean {
    if (!this.capabilities.includes('file-attachment')) return false;
    const { fileInput, fileUploadButton, dropZone } = this.profile.selectors;
    if (safeQueryFirst(document, fileInput)) return true;
    if (safeQueryFirst(document, fileUploadButton)) return true;
    if (safeQueryFirst(document, dropZone)) return true;
    return false;
  }

  getHealthSpec(): AdapterHealthSpec {
    if (this.profile.healthSpec) {
      return {
        adapterName: this.name,
        ...this.profile.healthSpec,
      };
    }
    const { chatInput, submitButton, fileInput, fileUploadButton, dropZone } = this.profile.selectors;
    const attachment: SelectorCandidate[] = [
      ...toCandidates(fileInput, true),
      ...toCandidates(fileUploadButton).map(c => ({ ...c, tier: 'fallback' as const })),
      ...toCandidates(dropZone).map(c => ({ ...c, tier: 'fallback' as const })),
    ];
    return {
      adapterName: this.name,
      selectors: {
        composer: toCandidates(chatInput),
        submit: toCandidates(submitButton),
        ...(attachment.length ? { attachment } : {}),
      },
    };
  }

  getChipAnchors(): ChipAnchors | null {
    if (this.profile.enableInputChips === false) return null;
    const input = this.resolveChatInput();
    if (!input) return null;
    const container = this.profile.resolveChipContainer?.(input) ?? input.closest('form') ?? input.parentElement;
    if (!container) return null;
    const submitButtonSelector = this.profile.selectors.chipSubmitButtonSelector ?? this.profile.selectors.submitButton;
    return {
      input,
      container,
      submitButtonSelector,
      ...(this.profile.isSubmitTarget ? { isSubmitTarget: target => this.profile.isSubmitTarget!(target, input) } : {}),
    };
  }

  hasPendingChips(): boolean {
    return this.profile.enableInputChips !== false && inputChips.hasPendingChips(this);
  }

  async insertText(
    text: string,
    options?: {
      targetElement?: HTMLElement;
      source?: 'instructions' | 'tool-result' | 'capture' | 'tab-content' | 'unknown';
      label?: string;
      raw?: boolean;
      blocks?: string[];
    },
  ): Promise<boolean> {
    if (this.profile.insertText) {
      return this.profile.insertText(this, text, options);
    }
    if (this.profile.enableInputChips !== false && inputChips.tryCapture(this, text, options)) {
      this.emitExecutionCompleted('insertText', { text }, { success: true, method: 'input-chip' });
      return true;
    }

    const target = options?.targetElement ?? this.resolveChatInput();
    if (!target) {
      this.emitExecutionFailed('insertText', 'Could not find chat input element');
      return false;
    }

    try {
      const mode = this.profile.textInsertMode ?? 'auto';
      if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
        const proto =
          target instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        const nextValue = target.value ? `${target.value}\n${text}` : text;
        if (setter) {
          setter.call(target, nextValue);
        } else {
          target.value = nextValue;
        }
        target.dispatchEvent(createInputEvent(text));
        target.dispatchEvent(new Event('change', { bubbles: true }));
        this.emitExecutionCompleted('insertText', { text }, { success: true, method: 'textarea-native' });
        return true;
      }

      target.focus();
      const before = target.textContent ?? '';
      const shouldTryPaste =
        mode === 'prosemirror-paste' ||
        (mode === 'auto' && (target.classList.contains('ProseMirror') || target.hasAttribute('data-lexical-editor')));

      if (shouldTryPaste && this.tryProseMirrorPaste(target, text, before)) {
        this.emitExecutionCompleted('insertText', { text }, { success: true, method: 'prosemirror-paste' });
        return true;
      }

      let mutated = false;
      if (typeof document.execCommand === 'function') {
        try {
          mutated =
            withProgrammaticInput(() => document.execCommand('insertText', false, text)) &&
            (target.textContent ?? '') !== before;
        } catch {
          mutated = false;
        }
      }

      if (!mutated) {
        const p = document.createElement('p');
        p.textContent = text;
        target.appendChild(p);
      }

      target.dispatchEvent(createInputEvent(text));
      target.dispatchEvent(new Event('change', { bubbles: true }));
      this.emitExecutionCompleted('insertText', { text }, { success: true, method: 'contenteditable-fallback' });
      return true;
    } catch (err) {
      this.emitExecutionFailed('insertText', err instanceof Error ? err.message : String(err));
      return false;
    }
  }

  async submitForm(options?: { formElement?: HTMLFormElement; automatic?: boolean }): Promise<boolean> {
    if (this.profile.submitForm) {
      return this.profile.submitForm(this, options);
    }
    if (this.profile.enableInputChips !== false && !(await inputChips.flushBeforeSubmit(this))) {
      return false;
    }

    const mode = this.profile.submitMode ?? 'button-then-enter';
    if (mode === 'click-when-ready') {
      const input = this.resolveChatInput();
      if (!input) {
        this.emitExecutionFailed('submitForm', 'Could not find chat input element');
        return false;
      }
      const ok = await clickWhenReady(() => this.findSubmitControl() as HTMLButtonElement | null, input, 10_000).catch(
        () => false,
      );
      if (ok) {
        this.emitExecutionCompleted('submitForm', {}, { success: true, method: 'click-when-ready' });
      } else {
        this.emitExecutionFailed('submitForm', 'Submit button did not become ready');
      }
      return ok;
    }

    const button = this.findSubmitControl();
    if (button) {
      if (this.isClickableControl(button)) {
        button.click();
        this.emitExecutionCompleted('submitForm', {}, { success: true, method: 'button-click' });
        return true;
      }
      this.emitExecutionFailed('submitForm', 'Submit button is disabled or hidden');
      return false;
    }

    if (mode === 'button-only') {
      this.emitExecutionFailed('submitForm', 'Submit button not found (button-only mode)');
      return false;
    }

    const input = this.resolveChatInput();
    if (!input) {
      this.emitExecutionFailed('submitForm', 'Neither submit button nor chat input found');
      return false;
    }
    input.focus();
    dispatchEnterKey(input);
    this.emitExecutionCompleted('submitForm', {}, { success: true, method: 'enter-key' });
    return true;
  }

  async attachFile(file: File, options?: { inputElement?: HTMLInputElement }): Promise<boolean> {
    if (this.profile.attachFile) {
      return this.profile.attachFile(this, file, options);
    }
    if (!file || file.size === 0) {
      if (file) recordAttachmentOutcome(file, { status: 'failed', reason: 'dispatch_failed' });
      this.emitExecutionFailed('attachFile', 'Invalid file: file is empty or null');
      return false;
    }

    const input = this.resolveChatInput();
    const composer = (input?.closest('form') ?? input?.parentElement ?? document.body) as HTMLElement;
    const baselineCount = countVisiblePreviews(composer);
    const mode = this.profile.attachMode ?? 'file-input-then-drop';
    let usedInput = false;
    let dispatched = false;
    if (mode === 'drop-then-file-input') {
      dispatched = await this.tryDropAttachment(file);
      if (!dispatched) {
        dispatched = this.tryFileInputAttachment(file, options?.inputElement);
        usedInput = dispatched;
      }
    } else {
      dispatched = this.tryFileInputAttachment(file, options?.inputElement);
      usedInput = dispatched;
      if (!dispatched) dispatched = await this.tryDropAttachment(file);
    }

    if (!dispatched) {
      recordAttachmentOutcome(file, { status: 'failed', reason: 'dispatch_failed' });
      this.emitExecutionFailed('attachFile', 'All attachment methods failed');
      return false;
    }

    if (hasVisibleUploadError(composer)) {
      recordAttachmentOutcome(file, { status: 'failed', reason: 'upload_error' });
      this.emitExecutionFailed('attachFile', 'Upload error detected after attachment dispatch');
      return false;
    }

    let startHref = location.href;
    let startPath = location.pathname;
    const startStatus = this.currentStatus;
    const fileInput = usedInput
      ? (options?.inputElement ??
        safeQueryFirst<HTMLInputElement>(document, this.profile.selectors.fileInput ?? 'input[type="file"]'))
      : null;
    const res = await waitForAttachmentResult(
      file.name,
      () => {
        const statusOk = startStatus === 'active' ? this.currentStatus === 'active' : this.currentStatus !== 'disabled';
        if (!statusOk) return false;
        if (location.pathname !== startPath) {
          if (!canPromoteConversation(startHref, location.href)) return false;
          startHref = location.href;
          startPath = location.pathname;
        }
        return true;
      },
      {
        container: composer,
        fileInput,
        baselineCount,
        findSubmitButton: () => this.findSubmitControl() as HTMLButtonElement | null,
        inputSettleMs: 600,
        noChipTimeoutMs: 6_000,
        busyTimeoutMs: 13_500,
      },
    );
    recordAttachmentOutcome(file, res);
    if (res.status === 'attached') {
      if (res.confirmedBy === 'name' || res.confirmedBy === 'count') previews.add(file);
      this.emitExecutionCompleted('attachFile', { name: file.name, size: file.size }, { success: true });
      return true;
    }
    this.emitExecutionFailed('attachFile', `Attachment did not confirm (${res.reason})`);
    return false;
  }

  public injectMCPPopoverManually(): void {
    this.mountPopover();
  }

  public isMCPPopoverInjected(): boolean {
    return Boolean(this.mcpPopoverContainer?.isConnected && document.getElementById(this.containerId));
  }

  protected resolveChatInput(): HTMLElement | null {
    const all = safeQueryAll<HTMLElement>(document, this.profile.selectors.chatInput);
    return all.find(el => isElementVisible(el)) ?? all[0] ?? null;
  }

  protected findSubmitControl(): HTMLElement | null {
    if (this.profile.findSubmitButton) {
      return this.profile.findSubmitButton(document);
    }
    const candidates = safeQueryAll<HTMLElement>(document, this.profile.selectors.submitButton);
    return candidates.find(el => this.isClickableControl(el)) ?? candidates[0] ?? null;
  }

  private isClickableControl(el: HTMLElement): boolean {
    return isElementVisible(el) && !isControlDisabled(el) && el.getClientRects().length > 0;
  }

  private tryProseMirrorPaste(target: HTMLElement, text: string, before: string): boolean {
    try {
      const dt = new DataTransfer();
      if (typeof dt.setData === 'function') {
        dt.setData('text/plain', text);
      }
      let ev: Event;
      if (typeof ClipboardEvent === 'function') {
        try {
          ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
          if (!(ev as ClipboardEvent).clipboardData) {
            Object.defineProperty(ev, 'clipboardData', { configurable: true, value: dt });
          }
        } catch {
          ev = new Event('paste', { bubbles: true, cancelable: true });
          Object.defineProperty(ev, 'clipboardData', { configurable: true, value: dt });
        }
      } else {
        ev = new Event('paste', { bubbles: true, cancelable: true });
        Object.defineProperty(ev, 'clipboardData', { configurable: true, value: dt });
      }
      target.dispatchEvent(ev);
      return (target.textContent ?? '') !== before;
    } catch {
      return false;
    }
  }

  private tryFileInputAttachment(file: File, explicitInput?: HTMLInputElement): boolean {
    const input =
      explicitInput ??
      safeQueryFirst<HTMLInputElement>(document, this.profile.selectors.fileInput ?? 'input[type="file"]');
    if (!input) return false;
    try {
      const dt = new DataTransfer();
      dt.items.add(file);
      try {
        input.files = dt.files;
      } catch {
        Object.defineProperty(input, 'files', { configurable: true, value: dt.files });
      }
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    } catch {
      return false;
    }
  }

  private async tryDropAttachment(file: File): Promise<boolean> {
    const zone = safeQueryFirst<HTMLElement>(
      document,
      this.profile.selectors.dropZone ?? this.profile.selectors.chatInput,
    );
    if (!zone) return false;
    try {
      const pageWindow = (window as unknown as { wrappedJSObject?: Window & typeof globalThis }).wrappedJSObject;
      const clone = (globalThis as unknown as { cloneInto?: <T>(value: T, target: object) => T }).cloneInto;
      if (pageWindow?.DataTransfer && pageWindow?.DragEvent && pageWindow?.File && typeof clone === 'function') {
        // Firefox empties synthetic DataTransfer.files across the content-script Xray boundary.
        const dt = new pageWindow.DataTransfer();
        const bytes = new Uint8Array(await file.arrayBuffer());
        const pageFile = new pageWindow.File(
          clone([bytes], pageWindow),
          file.name,
          clone({ type: file.type }, pageWindow),
        );
        dt.items.add(pageFile);
        const target = (zone as HTMLElement & { wrappedJSObject?: HTMLElement }).wrappedJSObject ?? zone;
        for (const type of ['dragenter', 'dragover', 'drop'] as const) {
          const init = clone({ bubbles: true, cancelable: true }, pageWindow) as DragEventInit;
          (init as { dataTransfer: DataTransfer }).dataTransfer = dt;
          target.dispatchEvent(new pageWindow.DragEvent(type, init));
        }
        return true;
      }
      const dt = new DataTransfer();
      dt.items.add(file);
      zone.dispatchEvent(makeDragEvent('dragenter', dt));
      zone.dispatchEvent(makeDragEvent('dragover', dt));
      zone.dispatchEvent(makeDragEvent('drop', dt));
      return true;
    } catch {
      return false;
    }
  }

  private findInsertionPoint(): ButtonInsertionPoint | null {
    if (this.profile.findButtonInsertionPoint) {
      return this.profile.findButtonInsertionPoint(document);
    }
    const primary = safeQueryFirst(document, this.profile.selectors.buttonInsertionContainer);
    if (primary) return { container: primary, insertAfter: null };
    const fallback = safeQueryFirst(document, this.profile.selectors.fallbackInsertion);
    return fallback ? { container: fallback, insertAfter: null } : null;
  }

  private mountPopover(): void {
    if (this.isMounting || this.isMCPPopoverInjected()) return;
    const existing = document.getElementById(this.containerId);
    if (existing) {
      this.mcpPopoverContainer = existing;
      return;
    }
    const point = this.findInsertionPoint();
    if (!point?.container) return;

    this.isMounting = true;
    this.unmountPopover();

    const container = document.createElement('div');
    container.id = this.containerId;
    container.style.display = 'inline-block';
    container.style.margin = '0 4px';

    if (point.insertBefore && point.insertBefore.parentNode === point.container) {
      point.container.insertBefore(container, point.insertBefore);
    } else if (point.insertAfter && point.insertAfter.parentNode === point.container) {
      point.container.insertBefore(container, point.insertAfter.nextSibling);
    } else {
      point.container.appendChild(container);
    }

    this.mcpPopoverContainer = container;
    this.isMounting = false;

    const btnCfg = this.profile.popoverButton;
    const adapterButtonConfig = btnCfg?.className
      ? {
          className: btnCfg.className,
          contentClassName: btnCfg.contentClassName,
          textClassName: btnCfg.textClassName,
          iconClassName: btnCfg.iconClassName,
          activeClassName: btnCfg.activeClassName,
        }
      : undefined;

    void loadPopoverChunk()
      .then(({ mountPopover }) => {
        if (this.mcpPopoverContainer !== container || !container.isConnected) return;
        this.mcpPopoverRoot = mountPopover(container, ensureUiDeps(), {
          toggleStateManager: sharedToggleStateManager,
          adapterButtonConfig,
          adapterName: this.name,
        });
      })
      .catch(err => {
        this.context?.logger.error(`Failed to render MCP popover for ${this.name}:`, err);
      });
  }

  private unmountPopover(): void {
    if (this.mcpPopoverRoot) {
      try {
        this.mcpPopoverRoot.unmount();
      } catch {
        // Ignore unmount errors when host already tore down the DOM node.
      }
      this.mcpPopoverRoot = null;
    }
    if (this.mcpPopoverContainer) {
      this.mcpPopoverContainer.remove();
      this.mcpPopoverContainer = null;
    }
    const stray = document.getElementById(this.containerId);
    if (stray) stray.remove();
  }

  private setupMutationObserver(): void {
    if (this.unsubscribeDomHub || !document.body) return;
    this.unsubscribeDomHub = subscribeDomHub(
      () => {
        if (this.currentStatus !== 'active' || this.isMCPPopoverInjected() || this.remountScheduled) {
          return;
        }
        this.scheduleRemount();
      },
      { types: ['childList'], throttleMs: 100 },
    );
  }

  private setupRouteListener(): void {
    if (this.routeCleanup) return;
    const onRouteChange = () => {
      const nextUrl = window.location.href;
      if (nextUrl !== this.lastUrl) {
        const prev = this.lastUrl;
        this.lastUrl = nextUrl;
        this.onPageChanged?.(nextUrl, prev);
        if (this.profile.enableInputChips !== false) {
          void inputChips.restoreForAdapter(this);
        }
      }
      if (this.currentStatus === 'active' && !this.isMCPPopoverInjected()) {
        this.scheduleRemount();
      }
    };
    window.addEventListener('popstate', onRouteChange);
    window.addEventListener('hashchange', onRouteChange);
    const nav = (window as NavigationLike).navigation;
    nav?.addEventListener('navigatesuccess', onRouteChange);
    this.routeCleanup = () => {
      window.removeEventListener('popstate', onRouteChange);
      window.removeEventListener('hashchange', onRouteChange);
      nav?.removeEventListener('navigatesuccess', onRouteChange);
    };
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
      this.mountPopover();
    });
  }

  private teardownObservers(): void {
    if (this.unsubscribeDomHub) {
      this.unsubscribeDomHub();
      this.unsubscribeDomHub = null;
    }
    if (this.routeCleanup) {
      this.routeCleanup();
      this.routeCleanup = null;
    }
    this.remountScheduled = false;
  }

  private injectStyles(): void {
    if (this.profile.customCss) {
      this.ensureStyle(this.profile.customCss.id, this.profile.customCss.css);
    }
    const btnCfg = this.profile.popoverButton;
    if (btnCfg) {
      const css = btnCfg.customStyles ?? buildSharedButtonCss(btnCfg);
      if (css) {
        const id = btnCfg.styleId ?? `dw-${this.name.toLowerCase()}-button-styles`;
        this.ensureStyle(id, css);
      }
    }
  }

  private ensureStyle(id: string, css: string): void {
    let style = document.getElementById(id) as HTMLStyleElement | null;
    if (!style) {
      style = document.createElement('style');
      style.id = id;
      (document.head || document.documentElement).appendChild(style);
    }
    style.textContent = css;
    this.injectedStyleIds.add(id);
  }

  private removeInjectedStyles(): void {
    for (const id of this.injectedStyleIds) {
      document.getElementById(id)?.remove();
    }
    this.injectedStyleIds.clear();
    if (this.profile.customCss?.id) {
      document.getElementById(this.profile.customCss.id)?.remove();
    }
    if (this.profile.popoverButton?.styleId) {
      document.getElementById(this.profile.popoverButton.styleId)?.remove();
    }
  }

  private emitExecutionCompleted(toolName: string, parameters: Record<string, unknown>, result: unknown): void {
    this.context?.stores?.tool?.()?.recordExecutionCompleted?.({
      id: `${this.name}-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
      toolName,
      parameters,
      result,
      timestamp: Date.now(),
      status: 'success',
    });
  }

  private emitExecutionFailed(toolName: string, error: string): void {
    this.context?.stores
      ?.tool?.()
      ?.recordExecutionFailed?.(
        toolName,
        error,
        `${this.name}-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
      );
  }
}
