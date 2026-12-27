// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AdapterHealthReport,
  AdapterHealthSpec,
  SelectorCandidate,
} from '../../packages/host-adapters/src/health';
import type { AdapterCapability, ChipAnchors, PluginContext } from '../../pages/content/src/plugins/plugin-types';
import { attachmentOutcomes } from '../../packages/host-adapters/src/result-attachments';
import { inputChips } from '../../pages/content/src/services/input-chips';

// Lightweight React popover mock so mounting/cleanup tests run without full store wiring.
vi.mock('../../pages/content/src/components/mcpPopover/mcpPopover', async () => {
  const React = await import('react');
  return {
    MCPPopover: () =>
      React.createElement(
        'button',
        { type: 'button', 'data-testid': 'mock-mcp-popover', 'aria-label': 'MCP Settings - Ready' },
        'MCP',
      ),
  };
});

type TextInsertMode = 'auto' | 'prosemirror-paste' | 'textarea-native' | 'exec-command';
type SubmitMode = 'button-only' | 'button-then-enter' | 'click-when-ready';
type AttachMode = 'file-input-then-drop' | 'drop-then-file-input';

interface ButtonInsertionPoint {
  container: Element;
  insertAfter?: Element | null;
  insertBefore?: Element | null;
}

interface HostSelectors {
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

interface PopoverButtonStyleConfig {
  className?: string;
  contentClassName?: string;
  textClassName?: string;
  activeClassName?: string;
  customStyles?: string;
  styleId?: string;
  containerId?: string;
}

interface HostAdapterProfile {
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
  findSubmitButton?: (doc: Document) => HTMLButtonElement | null;
  popoverButton?: PopoverButtonStyleConfig;
  customCss?: { id: string; css: string };
}

interface DeclarativeAdapterInstance {
  readonly name: string;
  readonly version: string;
  readonly hostnames: (string | RegExp)[];
  readonly capabilities: AdapterCapability[];
  initialize(context: PluginContext): Promise<void>;
  activate(): Promise<void>;
  deactivate(): Promise<void>;
  cleanup(): Promise<void>;
  isSupported(): boolean | Promise<boolean>;
  supportsFileUpload(): boolean;
  getChipAnchors(): ChipAnchors | null;
  getHealthSpec(): AdapterHealthSpec;
  probeHealth(): AdapterHealthReport | null;
  insertText(
    text: string,
    options?: {
      targetElement?: HTMLElement;
      source?: 'instructions' | 'tool-result' | 'capture' | 'tab-content' | 'unknown';
      label?: string;
    },
  ): Promise<boolean>;
  submitForm(options?: { formElement?: HTMLFormElement; automatic?: boolean }): Promise<boolean>;
  attachFile(file: File, options?: { inputElement?: HTMLInputElement }): Promise<boolean>;
  injectMCPPopoverManually(): void;
  isMCPPopoverInjected(): boolean;
}

type DeclarativeAdapterCtor = new (profile: HostAdapterProfile) => DeclarativeAdapterInstance;
type UnifiedAdapterCtor = new () => DeclarativeAdapterInstance;

interface DeclarativeAdapterModule {
  DeclarativeHostAdapter: DeclarativeAdapterCtor;
}

interface AdaptersIndexModule {
  ChatGPTAdapter: UnifiedAdapterCtor;
  AIStudioAdapter: UnifiedAdapterCtor;
  ClaudeAdapter: UnifiedAdapterCtor;
  DeepSeekAdapter: UnifiedAdapterCtor;
  GitHubCopilotAdapter: UnifiedAdapterCtor;
  GrokAdapter: UnifiedAdapterCtor;
  KimiAdapter: UnifiedAdapterCtor;
  MistralAdapter: UnifiedAdapterCtor;
  OpenRouterAdapter: UnifiedAdapterCtor;
  PerplexityAdapter: UnifiedAdapterCtor;
  QwenAdapter: UnifiedAdapterCtor;
  T3ChatAdapter: UnifiedAdapterCtor;
  ZAdapter: UnifiedAdapterCtor;
}

const DECLARATIVE_MODULE_PATH = '../../pages/content/src/plugins/adapters/declarative.adapter';
const ADAPTERS_INDEX_PATH = '../../pages/content/src/plugins/adapters/index';

async function loadDeclarativeModule(): Promise<DeclarativeAdapterModule> {
  return (await import(DECLARATIVE_MODULE_PATH)) as DeclarativeAdapterModule;
}

async function loadAdaptersIndex(): Promise<AdaptersIndexModule> {
  return (await import(ADAPTERS_INDEX_PATH)) as AdaptersIndexModule;
}

function createMockContext(): PluginContext {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  return {
    eventBus: {
      emit: vi.fn((event: string, data: unknown) => {
        for (const fn of listeners.get(event) ?? []) fn(data);
      }),
      on: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
        const set = listeners.get(event) ?? new Set();
        set.add(cb);
        listeners.set(event, set);
        return () => set.delete(cb);
      }),
      once: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
        const wrapper = (data: unknown) => {
          listeners.get(event)?.delete(wrapper);
          cb(data);
        };
        const set = listeners.get(event) ?? new Set();
        set.add(wrapper);
        listeners.set(event, set);
        return () => set.delete(wrapper);
      }),
      off: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
        listeners.get(event)?.delete(cb);
      }),
    },
    stores: {
      app: { getState: () => ({}), subscribe: () => () => {} },
      connection: { getState: () => ({ status: 'disconnected' }), subscribe: () => () => {} },
      tool: { getState: () => ({ tools: [] }), subscribe: () => () => {} },
      ui: {
        getState: () => ({
          sidebar: { isVisible: false, isMinimized: false, position: 'left', width: 320 },
          preferences: {},
          setSidebarVisibility: vi.fn(),
          setActiveTab: vi.fn(),
        }),
        subscribe: () => () => {},
      },
      adapter: { getState: () => ({}), subscribe: () => () => {} },
      config: { getState: () => ({}), subscribe: () => () => {} },
    },
    utils: {
      createElement: (tag, attrs, children) => {
        const el = document.createElement(tag);
        if (attrs) {
          for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
        }
        if (children) {
          for (const child of children) el.append(child);
        }
        return el;
      },
      waitForElement: async (selector: string) => document.querySelector<HTMLElement>(selector),
      injectCSS: (css: string, id?: string) => {
        const existing = id ? (document.getElementById(id) as HTMLStyleElement | null) : null;
        if (existing) {
          existing.textContent = css;
          return existing;
        }
        const style = document.createElement('style');
        if (id) style.id = id;
        style.textContent = css;
        document.head.appendChild(style);
        return style;
      },
      observeChanges: (target, cb, options) => {
        const observer = new MutationObserver(cb);
        observer.observe(target, options);
        return observer;
      },
      debounce: fn => fn,
      throttle: fn => fn,
      getUniqueId: (prefix = 'id') => `${prefix}-${Math.random().toString(36).slice(2)}`,
    },
    chrome: {
      runtime: {} as typeof chrome.runtime,
      storage: {} as typeof chrome.storage,
    },
    logger: {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
  };
}

class MockDataTransfer {
  files: File[] = [];
  items = {
    add: (file: File) => {
      this.files.push(file);
    },
  };
}

function mockLocation(href: string): () => void {
  const original = Object.getOwnPropertyDescriptor(window, 'location');
  const parsed = new URL(href);
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: {
      href: parsed.href,
      hostname: parsed.hostname,
      pathname: parsed.pathname,
      search: parsed.search,
      hash: parsed.hash,
      origin: parsed.origin,
      protocol: parsed.protocol,
      host: parsed.host,
      toString: () => parsed.href,
    },
  });
  return () => {
    if (original) Object.defineProperty(window, 'location', original);
  };
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await Promise.resolve();
  }
}

const DEFAULT_CAPABILITIES: AdapterCapability[] = [
  'text-insertion',
  'form-submission',
  'file-attachment',
  'dom-manipulation',
];

function createProfile(overrides: Partial<HostAdapterProfile> = {}): HostAdapterProfile {
  return {
    name: 'TestHostAdapter',
    version: '1.0.0',
    hostnames: ['example.test'],
    capabilities: DEFAULT_CAPABILITIES,
    selectors: {
      chatInput: '#prompt-primary, textarea.fallback-input',
      submitButton: 'button[data-testid="send"], button[aria-label="Send"]',
      fileInput: 'input[type="file"][multiple], input[type="file"]',
      fileUploadButton: 'button[aria-label="Attach"]',
      dropZone: '#drop-zone, .composer-drop',
      buttonInsertionContainer: '#toolbar',
      fallbackInsertion: 'form',
    },
    ...overrides,
  };
}

let restoreLocation: (() => void) | null = null;

beforeEach(() => {
  document.body.innerHTML = '';
  document.head.innerHTML = '';
  restoreLocation = mockLocation('https://example.test/chat/1');
  vi.stubGlobal('DataTransfer', MockDataTransfer);
  vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue(
    Object.assign([new DOMRect(0, 0, 100, 32)], { item: () => new DOMRect(0, 0, 100, 32) }),
  );
  // Default inputChips spies so core tests opt into chip interception explicitly.
  vi.spyOn(inputChips, 'tryCapture').mockReturnValue(false);
  vi.spyOn(inputChips, 'flushBeforeSubmit').mockResolvedValue(true);
  vi.spyOn(inputChips, 'teardown').mockImplementation(() => {});
  vi.spyOn(inputChips, 'restoreForAdapter').mockResolvedValue(0);
});

afterEach(() => {
  restoreLocation?.();
  restoreLocation = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('DeclarativeHostAdapter core contract', () => {
  it('runs initialize/activate/deactivate/cleanup with zero setInterval calls', async () => {
    const { DeclarativeHostAdapter } = await loadDeclarativeModule();
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    const winIntervalSpy = vi.spyOn(window, 'setInterval');

    document.body.innerHTML = `
      <form>
        <div id="toolbar"><button type="button" id="plus">+</button></div>
        <textarea id="prompt-primary"></textarea>
        <button type="button" data-testid="send">Send</button>
      </form>
    `;

    const adapter = new DeclarativeHostAdapter(
      createProfile({
        customCss: { id: 'dw-test-style', css: '.dw-test-cls { color: red; }' },
        popoverButton: { containerId: 'dw-test-popover-container' },
        findButtonInsertionPoint: doc => {
          const toolbar = doc.getElementById('toolbar');
          const plus = doc.getElementById('plus');
          return toolbar ? { container: toolbar, insertAfter: plus } : null;
        },
      }),
    );

    await adapter.initialize(createMockContext());
    await adapter.activate();
    await flushMicrotasks();

    expect(document.getElementById('dw-test-style')).not.toBeNull();
    expect(adapter.isMCPPopoverInjected()).toBe(true);
    expect(intervalSpy).not.toHaveBeenCalled();
    expect(winIntervalSpy).not.toHaveBeenCalled();

    await adapter.deactivate();
    expect(adapter.isMCPPopoverInjected()).toBe(false);
    expect(inputChips.teardown).toHaveBeenCalled();

    await adapter.cleanup();
    expect(document.getElementById('dw-test-style')).toBeNull();
    expect(document.getElementById('dw-test-popover-container')).toBeNull();
    expect(intervalSpy).not.toHaveBeenCalled();
    expect(winIntervalSpy).not.toHaveBeenCalled();
  });

  it('checks hostname matching (string + RegExp) and isUrlSupported hook in isSupported()', async () => {
    const { DeclarativeHostAdapter } = await loadDeclarativeModule();
    const ctx = createMockContext();

    const stringAdapter = new DeclarativeHostAdapter(
      createProfile({
        hostnames: ['chat.example.test'],
        isUrlSupported: url => url.pathname.startsWith('/chat/'),
      }),
    );
    await stringAdapter.initialize(ctx);

    restoreLocation?.();
    restoreLocation = mockLocation('https://chat.example.test/chat/abc');
    expect(stringAdapter.isSupported()).toBe(true);

    restoreLocation();
    restoreLocation = mockLocation('https://chat.example.test/settings');
    expect(stringAdapter.isSupported()).toBe(false);

    restoreLocation();
    restoreLocation = mockLocation('https://other.test/chat/abc');
    expect(stringAdapter.isSupported()).toBe(false);

    const regexAdapter = new DeclarativeHostAdapter(createProfile({ hostnames: [/^app\.regex\.test$/] }));
    await regexAdapter.initialize(ctx);

    restoreLocation();
    restoreLocation = mockLocation('https://app.regex.test/');
    expect(regexAdapter.isSupported()).toBe(true);

    restoreLocation();
    restoreLocation = mockLocation('https://evil-app.regex.test/');
    expect(regexAdapter.isSupported()).toBe(false);
  });

  it('reports supportsFileUpload() based on capability and DOM controls', async () => {
    const { DeclarativeHostAdapter } = await loadDeclarativeModule();
    const ctx = createMockContext();

    const noCapAdapter = new DeclarativeHostAdapter(
      createProfile({ capabilities: ['text-insertion', 'form-submission'] }),
    );
    await noCapAdapter.initialize(ctx);
    document.body.innerHTML = '<input type="file">';
    expect(noCapAdapter.supportsFileUpload()).toBe(false);

    const uploadAdapter = new DeclarativeHostAdapter(createProfile());
    await uploadAdapter.initialize(ctx);

    document.body.innerHTML = '<textarea id="prompt-primary"></textarea>';
    expect(uploadAdapter.supportsFileUpload()).toBe(false);

    document.body.innerHTML = '<input type="file" hidden>';
    expect(uploadAdapter.supportsFileUpload()).toBe(true);

    document.body.innerHTML = '<button aria-label="Attach">Attach</button>';
    expect(uploadAdapter.supportsFileUpload()).toBe(true);

    document.body.innerHTML = '<div id="drop-zone"></div>';
    expect(uploadAdapter.supportsFileUpload()).toBe(true);
  });

  it('resolves getChipAnchors() with defaults, custom resolveChipContainer, and enableInputChips: false', async () => {
    const { DeclarativeHostAdapter } = await loadDeclarativeModule();
    const ctx = createMockContext();

    document.body.innerHTML = `
      <div id="form-wrapper">
        <form data-logged-out="true">
          <textarea id="prompt-primary"></textarea>
          <button data-testid="send">Send</button>
        </form>
      </div>
    `;
    const input = document.getElementById('prompt-primary')!;
    const form = document.querySelector('form')!;
    const wrapper = document.getElementById('form-wrapper')!;

    const disabledChips = new DeclarativeHostAdapter(createProfile({ enableInputChips: false }));
    await disabledChips.initialize(ctx);
    expect(disabledChips.getChipAnchors()).toBeNull();

    const defaultChips = new DeclarativeHostAdapter(
      createProfile({
        selectors: {
          ...createProfile().selectors,
          chipSubmitButtonSelector: 'button[data-testid="send"]',
        },
      }),
    );
    await defaultChips.initialize(ctx);
    expect(defaultChips.getChipAnchors()).toEqual({
      input,
      container: form,
      submitButtonSelector: 'button[data-testid="send"]',
    });

    const customChips = new DeclarativeHostAdapter(
      createProfile({
        resolveChipContainer: el => {
          const f = el.closest('form');
          return f?.matches('[data-logged-out]') ? f.parentElement : (f ?? el.parentElement);
        },
      }),
    );
    await customChips.initialize(ctx);
    expect(customChips.getChipAnchors()?.container).toBe(wrapper);

    document.body.innerHTML = '';
    expect(defaultChips.getChipAnchors()).toBeNull();
  });

  it('returns explicit healthSpec or auto-derives primary/fallback with allowHidden fileInput and probes health', async () => {
    const { DeclarativeHostAdapter } = await loadDeclarativeModule();
    const ctx = createMockContext();

    const autoAdapter = new DeclarativeHostAdapter(createProfile());
    await autoAdapter.initialize(ctx);
    const derived = autoAdapter.getHealthSpec();
    expect(derived.adapterName).toBe('TestHostAdapter');
    expect(derived.selectors.composer?.[0]).toMatchObject({ selector: '#prompt-primary', tier: 'primary' });
    expect(derived.selectors.composer?.[1]).toMatchObject({ selector: 'textarea.fallback-input', tier: 'fallback' });
    expect(derived.selectors.submit?.[0]).toMatchObject({ selector: 'button[data-testid="send"]', tier: 'primary' });
    expect(derived.selectors.submit?.[1]).toMatchObject({ selector: 'button[aria-label="Send"]', tier: 'fallback' });
    expect(derived.selectors.attachment?.some(c => c.allowHidden === true)).toBe(true);

    // Primary healthy DOM
    document.body.innerHTML = `
      <form>
        <textarea id="prompt-primary"></textarea>
        <input type="file" multiple hidden />
        <button data-testid="send">Send</button>
      </form>
    `;
    expect(autoAdapter.probeHealth()?.overall).toBe('healthy');

    // Fallback DOM -> degraded
    document.body.innerHTML = `
      <form>
        <textarea class="fallback-input"></textarea>
        <input type="file" hidden />
        <button aria-label="Send">Send</button>
      </form>
    `;
    const degraded = autoAdapter.probeHealth();
    expect(degraded?.overall).toBe('degraded');
    expect(degraded?.capabilities.composer.status).toBe('degraded_fallback');

    // Missing composer -> broken
    document.body.innerHTML = '<button data-testid="send">Send</button>';
    expect(autoAdapter.probeHealth()?.overall).toBe('broken');

    // Explicit healthSpec override
    const explicitComposer: SelectorCandidate[] = [{ selector: '#explicit-box', tier: 'primary' }];
    const explicitAdapter = new DeclarativeHostAdapter(
      createProfile({
        name: 'ExplicitAdapter',
        healthSpec: { selectors: { composer: explicitComposer } },
      }),
    );
    await explicitAdapter.initialize(ctx);
    expect(explicitAdapter.getHealthSpec()).toEqual({
      adapterName: 'ExplicitAdapter',
      selectors: { composer: explicitComposer },
    });
  });

  it('insertText handles textarea native setter (empty + append), ProseMirror paste + fallback, chip capture, and missing input', async () => {
    const { DeclarativeHostAdapter } = await loadDeclarativeModule();
    const ctx = createMockContext();

    // 1. Missing input returns false
    const adapter = new DeclarativeHostAdapter(createProfile());
    await adapter.initialize(ctx);
    expect(await adapter.insertText('hello')).toBe(false);

    // 2. Textarea native setter + input/change events (empty + append with newline)
    document.body.innerHTML = '<textarea id="prompt-primary"></textarea>';
    const ta = document.getElementById('prompt-primary') as HTMLTextAreaElement;
    const events: string[] = [];
    ta.addEventListener('input', () => events.push('input'));
    ta.addEventListener('change', () => events.push('change'));

    expect(await adapter.insertText('first line')).toBe(true);
    expect(ta.value).toBe('first line');
    expect(events).toEqual(['input', 'change']);

    events.length = 0;
    expect(await adapter.insertText('second line')).toBe(true);
    expect(ta.value).toBe('first line\nsecond line');
    expect(events).toEqual(['input', 'change']);

    // 3. inputChips.tryCapture intercepts insertion
    vi.mocked(inputChips.tryCapture).mockReturnValueOnce(true);
    expect(await adapter.insertText('captured', { source: 'tool-result' })).toBe(true);
    expect(ta.value).toBe('first line\nsecond line');

    // 4. Contenteditable ProseMirror paste (when paste handler mutates DOM)
    const pmAdapter = new DeclarativeHostAdapter(
      createProfile({
        textInsertMode: 'prosemirror-paste',
        selectors: { chatInput: '.ProseMirror[contenteditable="true"]', submitButton: 'button' },
      }),
    );
    await pmAdapter.initialize(ctx);
    document.body.innerHTML = '<div class="ProseMirror" contenteditable="true"></div>';
    const editor = document.querySelector<HTMLElement>('.ProseMirror')!;
    let pastedCount = 0;
    editor.addEventListener('paste', () => {
      pastedCount += 1;
      editor.innerHTML = '<p>pasted content</p>';
    });
    expect(await pmAdapter.insertText('pasted content')).toBe(true);
    expect(pastedCount).toBe(1);
    expect(editor.textContent).toContain('pasted content');

    // 5. Fallback when paste does not mutate DOM (jsdom compatibility)
    document.body.innerHTML = '<div class="ProseMirror" contenteditable="true"></div>';
    const fallbackEditor = document.querySelector<HTMLElement>('.ProseMirror')!;
    const fallbackInputs: string[] = [];
    fallbackEditor.addEventListener('input', e => fallbackInputs.push(e.type));
    expect(await pmAdapter.insertText('fallback text')).toBe(true);
    expect(fallbackEditor.textContent).toContain('fallback text');
    expect(fallbackInputs).toContain('input');
  });

  it('submitForm enforces button-only, button-then-enter, click-when-ready, and inputChips.flushBeforeSubmit gating', async () => {
    const { DeclarativeHostAdapter } = await loadDeclarativeModule();
    const ctx = createMockContext();

    // A. button-only: clicks visible enabled button; refuses disabled/hidden/missing without pressing Enter
    const buttonOnly = new DeclarativeHostAdapter(createProfile({ submitMode: 'button-only' }));
    await buttonOnly.initialize(ctx);

    document.body.innerHTML = `
      <form>
        <textarea id="prompt-primary"></textarea>
        <button type="button" data-testid="send">Send</button>
      </form>
    `;
    const btn = document.querySelector('button')!;
    const ta = document.getElementById('prompt-primary')!;
    const clicks = vi.fn();
    const enters = vi.fn();
    btn.addEventListener('click', clicks);
    ta.addEventListener('keydown', e => {
      if (e.key === 'Enter') enters();
    });

    expect(await buttonOnly.submitForm()).toBe(true);
    expect(clicks).toHaveBeenCalledTimes(1);

    // Disabled button refused
    btn.disabled = true;
    expect(await buttonOnly.submitForm()).toBe(false);
    expect(clicks).toHaveBeenCalledTimes(1);
    expect(enters).not.toHaveBeenCalled();

    // Hidden button refused
    btn.disabled = false;
    btn.style.display = 'none';
    expect(await buttonOnly.submitForm()).toBe(false);
    expect(enters).not.toHaveBeenCalled();

    // Missing button refused without pressing Enter
    btn.remove();
    expect(await buttonOnly.submitForm()).toBe(false);
    expect(enters).not.toHaveBeenCalled();

    // B. flushBeforeSubmit gating prevents submission
    document.body.innerHTML = `
      <form>
        <textarea id="prompt-primary"></textarea>
        <button type="button" data-testid="send">Send</button>
      </form>
    `;
    const gatedClicks = vi.fn();
    document.querySelector('button')!.addEventListener('click', gatedClicks);
    vi.mocked(inputChips.flushBeforeSubmit).mockResolvedValueOnce(false);
    expect(await buttonOnly.submitForm()).toBe(false);
    expect(gatedClicks).not.toHaveBeenCalled();

    // C. button-then-enter: falls back to Enter keydown when button absent
    const btnOrEnter = new DeclarativeHostAdapter(createProfile({ submitMode: 'button-then-enter' }));
    await btnOrEnter.initialize(ctx);
    document.body.innerHTML = '<textarea id="prompt-primary"></textarea>';
    const enterSpy = vi.fn();
    document.getElementById('prompt-primary')!.addEventListener('keydown', e => {
      if (e.key === 'Enter') enterSpy();
    });
    expect(await btnOrEnter.submitForm()).toBe(true);
    expect(enterSpy).toHaveBeenCalledTimes(1);

    // D. click-when-ready: waits until submit button enables
    vi.useFakeTimers();
    const waitAdapter = new DeclarativeHostAdapter(createProfile({ submitMode: 'click-when-ready' }));
    await waitAdapter.initialize(ctx);
    document.body.innerHTML = `
      <form>
        <textarea id="prompt-primary"></textarea>
        <button type="button" data-testid="send" disabled>Send</button>
      </form>
    `;
    const delayedBtn = document.querySelector('button')!;
    const readyClick = vi.fn();
    delayedBtn.addEventListener('click', readyClick);

    const submitPromise = waitAdapter.submitForm();
    setTimeout(() => {
      delayedBtn.disabled = false;
    }, 150);
    await vi.advanceTimersByTimeAsync(500);
    expect(await submitPromise).toBe(true);
    expect(readyClick).toHaveBeenCalledTimes(1);
  });

  it('attachFile supports file-input-then-drop, drop-then-file-input, and rejects empty/null files', async () => {
    const { DeclarativeHostAdapter } = await loadDeclarativeModule();
    const ctx = createMockContext();
    const file = new File(['hello world'], 'result.txt', { type: 'text/plain' });

    const inputFirst = new DeclarativeHostAdapter(createProfile({ attachMode: 'file-input-then-drop' }));
    await inputFirst.initialize(ctx);

    // Rejects empty / null files
    expect(await inputFirst.attachFile(null as unknown as File)).toBe(false);
    expect(await inputFirst.attachFile(new File([], 'empty.txt'))).toBe(false);

    // file-input-then-drop attaches via file input when present and confirms via visible chip
    document.body.innerHTML = `
      <form>
        <div id="previews"></div>
        <div id="drop-zone"></div>
        <input type="file" multiple />
      </form>
    `;
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const dropZone = document.getElementById('drop-zone')!;
    const previewContainer = document.getElementById('previews')!;
    const renderChip = (name: string) => {
      const chip = document.createElement('div');
      chip.className = 'file-preview';
      chip.setAttribute('data-file-name', name);
      chip.textContent = name;
      previewContainer.appendChild(chip);
    };
    const inputEvents: string[] = [];
    const dropEvents: string[] = [];
    fileInput.addEventListener('input', () => inputEvents.push('input'));
    fileInput.addEventListener('change', () => {
      inputEvents.push('change');
      const attached = fileInput.files?.[fileInput.files.length - 1];
      if (attached) renderChip(attached.name);
    });
    dropZone.addEventListener('drop', e => {
      dropEvents.push('drop');
      const dropped = (e as DragEvent).dataTransfer?.files?.[0];
      if (dropped) renderChip(dropped.name);
    });

    expect(await inputFirst.attachFile(file)).toBe(true);
    expect(attachmentOutcomes.get(file)).toEqual({ status: 'attached', confirmedBy: 'name', reason: 'name_match' });
    expect(inputEvents).toContain('change');
    expect(dropEvents).toHaveLength(0);

    // drop-then-file-input dispatches dragenter/dragover/drop on dropZone first
    previewContainer.innerHTML = '';
    const dropFile = new File(['dropped body'], 'dropped.txt', { type: 'text/plain' });
    const dropFirst = new DeclarativeHostAdapter(createProfile({ attachMode: 'drop-then-file-input' }));
    await dropFirst.initialize(ctx);
    const dragSequence: string[] = [];
    let droppedFiles: File[] = [];
    for (const type of ['dragenter', 'dragover', 'drop']) {
      dropZone.addEventListener(type, e => {
        dragSequence.push(type);
        if (type === 'drop') {
          droppedFiles = Array.from((e as DragEvent).dataTransfer?.files ?? []);
        }
      });
    }
    expect(await dropFirst.attachFile(dropFile)).toBe(true);
    expect(attachmentOutcomes.get(dropFile)).toEqual({
      status: 'attached',
      confirmedBy: 'name',
      reason: 'name_match',
    });
    expect(dragSequence).toEqual(['dragenter', 'dragover', 'drop']);
    expect(droppedFiles.map(f => f.name)).toEqual(['dropped.txt']);
  });

  it('attachFile waits for async upload spinner to clear before confirming', async () => {
    vi.useFakeTimers();
    const { DeclarativeHostAdapter } = await loadDeclarativeModule();
    const adapter = new DeclarativeHostAdapter(createProfile({ attachMode: 'file-input-then-drop' }));
    await adapter.initialize(createMockContext());

    document.body.innerHTML = `
      <form>
        <textarea id="prompt-primary"></textarea>
        <div id="previews"></div>
        <input type="file" multiple />
      </form>
    `;
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const previewContainer = document.getElementById('previews')!;
    const file = new File(['async upload'], 'async-file.txt', { type: 'text/plain' });

    fileInput.addEventListener('change', () => {
      setTimeout(() => {
        const chip = document.createElement('div');
        chip.className = 'file-preview';
        chip.setAttribute('data-file-name', file.name);
        chip.setAttribute('aria-busy', 'true');
        chip.textContent = file.name;
        previewContainer.appendChild(chip);

        setTimeout(() => {
          chip.removeAttribute('aria-busy');
        }, 1_000);
      }, 100);
    });

    let settled = false;
    const promise = adapter.attachFile(file).then(ok => {
      settled = true;
      return ok;
    });

    await vi.advanceTimersByTimeAsync(500);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(await promise).toBe(true);
    expect(attachmentOutcomes.get(file)).toEqual({ status: 'attached', confirmedBy: 'name', reason: 'name_match' });
  });

  it('attachFile returns false with upload_error when host renders .upload-error', async () => {
    const { DeclarativeHostAdapter } = await loadDeclarativeModule();
    const adapter = new DeclarativeHostAdapter(createProfile({ attachMode: 'file-input-then-drop' }));
    await adapter.initialize(createMockContext());

    document.body.innerHTML = `
      <form>
        <textarea id="prompt-primary"></textarea>
        <div id="previews"></div>
        <input type="file" multiple />
      </form>
    `;
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const previewContainer = document.getElementById('previews')!;
    const file = new File(['bad upload'], 'bad.txt', { type: 'text/plain' });

    fileInput.addEventListener('change', () => {
      const err = document.createElement('div');
      err.className = 'upload-error';
      err.textContent = 'Upload failed';
      previewContainer.appendChild(err);
    });

    expect(await adapter.attachFile(file)).toBe(false);
    expect(attachmentOutcomes.get(file)).toEqual({ status: 'failed', reason: 'upload_error' });
  });

  it('attachFile fails with no_chip_timeout on silent drop without preview chip', async () => {
    vi.useFakeTimers();
    const { DeclarativeHostAdapter } = await loadDeclarativeModule();
    const adapter = new DeclarativeHostAdapter(createProfile({ attachMode: 'drop-then-file-input' }));
    await adapter.initialize(createMockContext());

    document.body.innerHTML = `
      <form>
        <textarea id="prompt-primary"></textarea>
        <div id="drop-zone"></div>
      </form>
    `;
    const file = new File(['ignored drop'], 'ignored.txt', { type: 'text/plain' });
    const promise = adapter.attachFile(file);

    await vi.advanceTimersByTimeAsync(6_500);
    expect(await promise).toBe(false);
    expect(attachmentOutcomes.get(file)).toEqual({ status: 'failed', reason: 'no_chip_timeout' });
  });

  it('attachFile emits only the newly attached file per change event on input[multiple]', async () => {
    const { DeclarativeHostAdapter } = await loadDeclarativeModule();
    const adapter = new DeclarativeHostAdapter(createProfile({ attachMode: 'file-input-then-drop' }));
    await adapter.initialize(createMockContext());

    document.body.innerHTML = `
      <form>
        <textarea id="prompt-primary"></textarea>
        <div id="previews"></div>
        <input type="file" multiple />
      </form>
    `;
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const previewContainer = document.getElementById('previews')!;
    const receivedNames: string[] = [];
    fileInput.addEventListener('change', () => {
      for (const f of Array.from(fileInput.files ?? [])) {
        receivedNames.push(f.name);
        const chip = document.createElement('div');
        chip.className = 'file-preview';
        chip.setAttribute('data-file-name', f.name);
        chip.textContent = f.name;
        previewContainer.appendChild(chip);
      }
    });

    const first = new File(['one'], 'first.txt', { type: 'text/plain' });
    const second = new File(['two'], 'second.txt', { type: 'text/plain' });
    expect(await adapter.attachFile(first)).toBe(true);
    expect(await adapter.attachFile(second)).toBe(true);
    expect(receivedNames).toEqual(['first.txt', 'second.txt']);
  });

  it('attachFile survives ephemeral /new -> /c/promoted-4 promotion and aborts on real navigation', async () => {
    vi.useFakeTimers();
    const { DeclarativeHostAdapter } = await loadDeclarativeModule();
    const adapter = new DeclarativeHostAdapter(createProfile({ attachMode: 'file-input-then-drop' }));
    await adapter.initialize(createMockContext());

    document.body.innerHTML = `
      <form>
        <textarea id="prompt-primary"></textarea>
        <div id="previews"></div>
        <input type="file" multiple />
      </form>
    `;
    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const previewContainer = document.getElementById('previews')!;

    // Ephemeral /new -> /c/promoted-4 survives settle and confirms
    restoreLocation?.();
    restoreLocation = mockLocation('https://example.test/new');
    const promotedFile = new File(['promoted'], 'promoted.txt', { type: 'text/plain' });
    fileInput.addEventListener(
      'change',
      () => {
        setTimeout(() => {
          restoreLocation?.();
          restoreLocation = mockLocation('https://example.test/c/promoted-4');
          const chip = document.createElement('div');
          chip.className = 'file-preview';
          chip.setAttribute('data-file-name', promotedFile.name);
          chip.textContent = promotedFile.name;
          previewContainer.appendChild(chip);
        }, 150);
      },
      { once: true },
    );

    const promotedPromise = adapter.attachFile(promotedFile);
    await vi.advanceTimersByTimeAsync(400);
    expect(await promotedPromise).toBe(true);
    expect(attachmentOutcomes.get(promotedFile)).toEqual({
      status: 'attached',
      confirmedBy: 'name',
      reason: 'name_match',
    });

    // Real /c/promoted-4 -> /c/other navigation aborts cleanly
    const abortedFile = new File(['aborted'], 'aborted.txt', { type: 'text/plain' });
    fileInput.addEventListener(
      'change',
      () => {
        setTimeout(() => {
          restoreLocation?.();
          restoreLocation = mockLocation('https://example.test/c/other');
        }, 100);
      },
      { once: true },
    );

    const abortedPromise = adapter.attachFile(abortedFile);
    await vi.advanceTimersByTimeAsync(400);
    expect(await abortedPromise).toBe(false);
    expect(attachmentOutcomes.get(abortedFile)).toEqual({ status: 'unknown', reason: 'aborted' });
  });

  it('mounts popover at insertion point, remounts via MutationObserver after SPA detach, and cleans up', async () => {
    const { DeclarativeHostAdapter } = await loadDeclarativeModule();
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');

    document.body.innerHTML = `
      <div id="toolbar">
        <button id="before-btn" type="button">Before</button>
        <button id="after-btn" type="button">After</button>
      </div>
      <textarea id="prompt-primary"></textarea>
      <button data-testid="send">Send</button>
    `;

    const adapter = new DeclarativeHostAdapter(
      createProfile({
        popoverButton: { containerId: 'dw-spa-popover' },
        findButtonInsertionPoint: doc => {
          const toolbar = doc.getElementById('toolbar');
          const afterBtn = doc.getElementById('after-btn');
          return toolbar ? { container: toolbar, insertBefore: afterBtn } : null;
        },
      }),
    );

    await adapter.initialize(createMockContext());
    await adapter.activate();
    await flushMicrotasks();

    const mounted = document.getElementById('dw-spa-popover');
    expect(mounted).not.toBeNull();
    expect(mounted?.nextElementSibling?.id).toBe('after-btn');
    expect(adapter.isMCPPopoverInjected()).toBe(true);

    // Simulate SPA rerender detaching the popover container
    mounted?.remove();
    expect(adapter.isMCPPopoverInjected()).toBe(false);

    // Trigger MutationObserver callback by mutating the toolbar
    const rerenderMarker = document.createElement('span');
    document.getElementById('toolbar')!.appendChild(rerenderMarker);
    await new Promise(resolve => setTimeout(resolve, 130));
    await flushMicrotasks(12);

    expect(adapter.isMCPPopoverInjected()).toBe(true);
    expect(document.getElementById('dw-spa-popover')).not.toBeNull();
    expect(intervalSpy).not.toHaveBeenCalled();

    await adapter.cleanup();
    expect(adapter.isMCPPopoverInjected()).toBe(false);
    expect(document.getElementById('dw-spa-popover')).toBeNull();
  });
});

describe('Unified 13-adapter contract parity', () => {
  const EXPECTED_CAPABILITIES: AdapterCapability[] = [
    'text-insertion',
    'form-submission',
    'file-attachment',
    'dom-manipulation',
  ];

  const CASES: Array<{
    key: keyof AdaptersIndexModule;
    name: string;
    hostnames: string[];
  }> = [
    { key: 'ChatGPTAdapter', name: 'ChatGPTAdapter', hostnames: ['chatgpt.com'] },
    { key: 'AIStudioAdapter', name: 'AIStudioAdapter', hostnames: ['aistudio.google.com'] },
    { key: 'ClaudeAdapter', name: 'ClaudeAdapter', hostnames: ['claude.ai'] },
    { key: 'DeepSeekAdapter', name: 'DeepSeekAdapter', hostnames: ['chat.deepseek.com'] },
    { key: 'GitHubCopilotAdapter', name: 'GitHubCopilotAdapter', hostnames: ['github.com/copilot'] },
    { key: 'GrokAdapter', name: 'GrokAdapter', hostnames: ['x.com', 'grok.com'] },
    { key: 'KimiAdapter', name: 'KimiAdapter', hostnames: ['kimi.com', 'kimi.ai'] },
    { key: 'MistralAdapter', name: 'MistralAdapter', hostnames: ['chat.mistral.ai'] },
    { key: 'OpenRouterAdapter', name: 'OpenRouterAdapter', hostnames: ['openrouter.ai'] },
    { key: 'PerplexityAdapter', name: 'PerplexityAdapter', hostnames: ['perplexity.ai', 'www.perplexity.ai'] },
    { key: 'QwenAdapter', name: 'QwenAdapter', hostnames: ['qwen.ai', 'chat.qwen.ai'] },
    { key: 'T3ChatAdapter', name: 'T3ChatAdapter', hostnames: ['t3.chat'] },
    { key: 'ZAdapter', name: 'ZAdapter', hostnames: ['z.ai', 'chat.z.ai'] },
  ];

  for (const spec of CASES) {
    it(`${spec.name} preserves contract, extends DeclarativeHostAdapter, and exposes valid healthSpec`, async () => {
      const [{ DeclarativeHostAdapter }, index] = await Promise.all([loadDeclarativeModule(), loadAdaptersIndex()]);
      const AdapterClass = index[spec.key];
      const adapter = new AdapterClass();
      await adapter.initialize(createMockContext());

      expect(adapter).toBeInstanceOf(DeclarativeHostAdapter);
      expect(adapter.name).toBe(spec.name);
      expect(adapter.hostnames).toEqual(spec.hostnames);
      expect(adapter.capabilities).toEqual(EXPECTED_CAPABILITIES);

      const healthSpec = adapter.getHealthSpec();
      expect(healthSpec.adapterName).toBe(adapter.name);
      expect(Array.isArray(healthSpec.selectors.composer)).toBe(true);
      expect((healthSpec.selectors.composer ?? []).length).toBeGreaterThan(0);
      expect(Array.isArray(healthSpec.selectors.submit)).toBe(true);
      expect((healthSpec.selectors.submit ?? []).length).toBeGreaterThan(0);
    });
  }

  it('GitHubCopilotAdapter supports github.com/copilot and rejects github.com/owner/repo', async () => {
    const index = await loadAdaptersIndex();
    const adapter = new index.GitHubCopilotAdapter();
    await adapter.initialize(createMockContext());

    restoreLocation?.();
    restoreLocation = mockLocation('https://github.com/copilot');
    expect(adapter.isSupported()).toBe(true);

    restoreLocation();
    restoreLocation = mockLocation('https://github.com/copilot/c/123');
    expect(adapter.isSupported()).toBe(true);

    restoreLocation();
    restoreLocation = mockLocation('https://github.com/owner/repo');
    expect(adapter.isSupported()).toBe(false);
  });

  it('GrokAdapter supports grok.com and x.com/i/grok and rejects x.com/home', async () => {
    const index = await loadAdaptersIndex();
    const adapter = new index.GrokAdapter();
    await adapter.initialize(createMockContext());

    restoreLocation?.();
    restoreLocation = mockLocation('https://grok.com/');
    expect(adapter.isSupported()).toBe(true);

    restoreLocation();
    restoreLocation = mockLocation('https://x.com/i/grok');
    expect(adapter.isSupported()).toBe(true);

    restoreLocation();
    restoreLocation = mockLocation('https://x.com/home');
    expect(adapter.isSupported()).toBe(false);
  });

  it('ZAdapter uses file-input-then-drop, non-hidden dropZone, and supports chat.z.ai root and /c/ routes', async () => {
    const index = await loadAdaptersIndex();
    const adapter = new index.ZAdapter();
    await adapter.initialize(createMockContext());

    const profile = (adapter as unknown as { profile: HostAdapterProfile }).profile;
    expect(profile.attachMode).toBe('file-input-then-drop');
    expect(profile.selectors.dropZone).toBe('form.w-full, #chat-input');
    expect(profile.selectors.dropZone).not.toContain('hidden');

    restoreLocation?.();
    restoreLocation = mockLocation('https://chat.z.ai/');
    expect(adapter.isSupported()).toBe(true);

    restoreLocation();
    restoreLocation = mockLocation('https://chat.z.ai/c/123');
    expect(adapter.isSupported()).toBe(true);
  });
});
