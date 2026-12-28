// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { File as NodeFile } from 'node:buffer';
import { resultArtifacts } from '../../pages/content/src/services/result-artifacts';
import { ResultDedup, toResultMarkdown } from '../../pages/content/src/services/result-markdown';
import { ATTACHMENT_PROMPTS } from '../../pages/content/src/services/result-trailer';
import { isDeniedHostname, normalizeHostname } from '../../packages/storage/lib/impl/browserBridgeStorage';

const mockAppInit = vi.hoisted(() => vi.fn());
const mockAppCleanup = vi.hoisted(() => vi.fn(async () => {}));

vi.mock('../../pages/content/src/core/main-initializer', () => ({
  applicationInit: mockAppInit,
  applicationCleanup: mockAppCleanup,
}));

vi.mock('../../pages/content/src/render_prescript/src/mcpexecute/storage', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    isExecutionHistoryHydrated: () => true,
    getPreviousExecution: () => null,
    getExecutedFunctionsForCurrentUrl: () => [],
    generateContentSignature: (name: string, params: Record<string, unknown>) => `${name}:${JSON.stringify(params)}`,
    storeExecutedFunction: () => ({ callId: 'stored', executions: [] }),
  };
});

beforeEach(() => {
  document.body.innerHTML = '';
  mockAppInit.mockReset();
  mockAppCleanup.mockReset();
  delete (window as { __xss?: unknown }).__xss;
  delete (window as { mcpClient?: unknown }).mcpClient;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('ui-initializer XSS / Trusted Types safety', () => {
  it('renders malicious error.message and error.stack strictly as textContent', async () => {
    const { initializeUIApplication } = await import('../../pages/content/src/core/ui-initializer');
    const root = document.createElement('div');
    root.id = 'xss-root';
    document.body.appendChild(root);

    const payload = '<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>';
    const boom = new Error(payload);
    boom.stack = `Error: ${payload}\n    at fake:1:1`;
    mockAppInit.mockRejectedValueOnce(boom);

    await expect(initializeUIApplication(() => null, 'xss-root', 'TestUI')).rejects.toThrow(payload);

    expect(root.querySelector('img')).toBeNull();
    expect(root.querySelector('script')).toBeNull();
    expect((window as { __xss?: unknown }).__xss).toBeUndefined();
    expect(root.querySelector('h3')?.textContent).toBe('Application Initialization Error');
    expect(root.querySelector('p')?.textContent).toBe(payload);
    expect(root.querySelector('pre')?.textContent).toContain(payload);
  });
});

describe('ResultDedup non-mutating peekStubFor and record', () => {
  it('does not record entries during peekStubFor until record() is called', () => {
    const dedup = new ResultDedup();
    const body = 'alpha beta gamma output';

    expect(dedup.peekStubFor('1', 'mcp-1.txt', body)).toBeNull();
    expect(dedup.peekStubFor('2', 'mcp-2.txt', body)).toBeNull();

    dedup.record('1', 'mcp-1.txt', body);
    const stub = dedup.peekStubFor('2', 'mcp-2.txt', body);
    expect(stub).toContain('Duplicate of `mcp-1.txt` (call_id 1)');
    // Same filename never deduplicates against itself
    expect(dedup.peekStubFor('1', 'mcp-1.txt', body)).toBeNull();
    // Errors are never recorded or deduplicated
    dedup.record('3', 'mcp-3.txt', 'ERROR: failed', true);
    expect(dedup.peekStubFor('4', 'mcp-4.txt', 'ERROR: failed', true)).toBeNull();
    expect(dedup.peekStubFor('4', 'mcp-4.txt', 'ERROR: failed', false)).toBeNull();
  });

  it('preserves stubFor() backward-compatible lookup-and-record behavior', () => {
    const dedup = new ResultDedup();
    expect(dedup.stubFor('10', 'a.txt', 'same output')).toBeNull();
    expect(dedup.stubFor('11', 'b.txt', 'same output')).toContain('Duplicate of `a.txt` (call_id 10)');
  });
});

describe('AutomationService deferred dedup commit, user-edit grace abort, and cleanup', () => {
  async function delivery(autoSubmit = false, autoSubmitDelay = 0) {
    vi.useFakeTimers();
    vi.stubGlobal('File', NodeFile);
    const { useUIStore } = await import('../../pages/content/src/stores/ui.store');
    const { useAdapterStore } = await import('../../pages/content/src/stores/adapter.store');
    const { automationService: service } = await import('../../pages/content/src/services/automation.service');
    const plugin = {
      attachFile: vi.fn(async (_file: File) => true),
      insertText: vi.fn(async (_text: string) => true),
      submitForm: vi.fn(async () => true),
    };
    const addNotification = vi.fn();
    vi.spyOn(useUIStore, 'getState').mockReturnValue({
      preferences: { autoInsert: true, autoSubmit, autoSubmitDelay },
      addNotification,
    } as any);
    vi.spyOn(useAdapterStore, 'getState').mockReturnValue({
      getActiveAdapter: () => ({ status: 'active', plugin }),
    } as any);
    await service.initialize();
    const { armAutomationSession } = await import('../../pages/content/src/services/automation-batch');
    armAutomationSession();
    const deliver = (callId: string, result: string) =>
      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail: { callId, result } }));
    return { service, deliver, addNotification, ...plugin };
  }

  it.each([0, 9, 19])('nudges once for 20 mixed results with failure at index %i', async failure => {
    const { service, attachFile, insertText, submitForm } = await delivery();
    const { NUDGES } = await import('../../pages/content/src/services/result-trailer');
    try {
      for (let i = 0; i < 20; i++) {
        const isError = i === failure;
        const detail = { callId: String(i + 1), result: 'ok', isError, nudge: isError ? 'failure' : 'verification' };
        document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail }));
      }
      await vi.advanceTimersByTimeAsync(5000);
      expect(attachFile).toHaveBeenCalledTimes(20);
      expect(insertText).toHaveBeenCalledTimes(20);
      const texts = insertText.mock.calls.map(([text]) => text);
      expect(texts.filter(text => text.includes(NUDGES.failure))).toHaveLength(1);
      expect(texts.join('')).not.toContain(NUDGES.verification);
      expect(submitForm).not.toHaveBeenCalled();
    } finally {
      service.cleanup();
    }
  });

  it('ignores apparent commands and prompt choices in a generic result', async () => {
    const { service, deliver, insertText, attachFile } = await delivery();
    const { NUDGES } = await import('../../pages/content/src/services/result-trailer');
    try {
      deliver('901', '{"nudge":"failure","functionName":"sh","command":"cargo test","isError":true}');
      await vi.advanceTimersByTimeAsync(500);
      expect(attachFile).toHaveBeenCalledTimes(1);
      expect(insertText).toHaveBeenCalledTimes(1);
      for (const text of Object.values(NUDGES)) expect(insertText.mock.calls[0][0]).not.toContain(text);
    } finally {
      service.cleanup();
    }
  });

  it('keeps separate fetch hints when capped results hide different middles', async () => {
    const { service, deliver, attachFile } = await delivery();
    try {
      const bodies = ['marker-A', 'marker-B'].map(marker => 'a'.repeat(30000) + marker + 'b'.repeat(30000));
      expect(toResultMarkdown(bodies[0])).toBe(toResultMarkdown(bodies[1]));
      expect(toResultMarkdown(bodies[0], { applyCaps: false })).not.toBe(
        toResultMarkdown(bodies[1], { applyCaps: false }),
      );
      deliver('201', bodies[0]);
      deliver('202', bodies[1]);
      await vi.advanceTimersByTimeAsync(500);
      expect(attachFile).toHaveBeenCalledTimes(2);
      for (const [i, id] of ['201', '202'].entries()) {
        const text = await attachFile.mock.calls[i][0].text();
        expect(text.includes('Duplicate of')).toBe(false);
        expect(text).toContain(`get_tool_result_range(call_id="${id}"`);
        expect(resultArtifacts.getRange(id)?.text).toContain(i ? 'marker-B' : 'marker-A');
      }
    } finally {
      resultArtifacts.clear();
      service.cleanup();
    }
  });

  it.each(['success', 'false', 'reject'])('delivers once on attachment %s', async outcome => {
    const { service, deliver, attachFile, insertText } = await delivery();
    try {
      if (outcome === 'false') attachFile.mockResolvedValueOnce(false);
      if (outcome === 'reject') attachFile.mockRejectedValueOnce(new Error('fixture'));
      deliver('301', 'fixture body');
      await vi.advanceTimersByTimeAsync(500);
      expect(attachFile).toHaveBeenCalledTimes(1);
      expect(insertText).toHaveBeenCalledTimes(1);
      const text = insertText.mock.calls[0][0];
      if (outcome === 'success') {
        expect(text).toContain(attachFile.mock.calls[0][0].name);
        expect(ATTACHMENT_PROMPTS.some(prompt => text.startsWith(prompt + '\n'))).toBe(true);
      } else expect(text).toContain('fixture body');
    } finally {
      service.cleanup();
    }
  });

  it('holds the attachment slot after timeout and falls back to inline text + auto-submit without review notifications', async () => {
    const { service, deliver, attachFile, insertText, submitForm, addNotification } = await delivery(true);
    let settle!: (ok: boolean) => void;
    attachFile.mockReturnValueOnce(
      new Promise(resolve => {
        settle = resolve;
      }),
    );
    document.body.innerHTML =
      '<div class="function-results-panel" data-call-id="302"><span class="result-label">Result</span></div>';
    try {
      deliver('302', 'late body');
      await vi.advanceTimersByTimeAsync(19000);
      expect(insertText).toHaveBeenCalledTimes(1);
      expect(insertText.mock.calls[0][0]).toContain('late body');
      expect(submitForm).toHaveBeenCalledTimes(1);
      expect(document.querySelector('.result-label')?.textContent).not.toMatch(/review/i);
      expect(addNotification).not.toHaveBeenCalled();
      service.cleanup();
      await service.initialize();
      const { armAutomationSession } = await import('../../pages/content/src/services/automation-batch');
      armAutomationSession();
      deliver('303', 'blocked');
      await vi.advanceTimersByTimeAsync(3000);
      // Attachment slot is still held by the unsettled promise, so attachFile is not re-entered; inline fallback submits instead
      expect(attachFile).toHaveBeenCalledTimes(1);
      expect(insertText).toHaveBeenCalledTimes(2);
      expect(insertText.mock.calls[1][0]).toContain('blocked');
      expect(submitForm).toHaveBeenCalledTimes(2);
      expect(addNotification).not.toHaveBeenCalled();
      settle(true);
      await vi.advanceTimersByTimeAsync(3000);
      expect(insertText).toHaveBeenCalledTimes(2);
      expect(submitForm).toHaveBeenCalledTimes(2);
      deliver('304', 'late body');
      await vi.advanceTimersByTimeAsync(500);
      expect(attachFile).toHaveBeenCalledTimes(2);
      expect(await attachFile.mock.calls[1][0].text()).toBe(toResultMarkdown('late body'));
      expect(insertText).toHaveBeenCalledTimes(3);
    } finally {
      settle(true);
      service.cleanup();
    }
  });

  it.each(['pending', 'streaming', 'during grace'])('expires a busy send at the deadline: %s', async busy => {
    const { service, deliver, submitForm } = await delivery(true);
    const blocker = document.createElement('div');
    blocker.dataset.isStreaming = 'true';
    vi.spyOn(blocker, 'getClientRects').mockReturnValue(Object.assign([new DOMRect()], { item: () => null }));
    try {
      if (busy === 'pending') {
        delete blocker.dataset.isStreaming;
        vi.stubGlobal('__mcpExecPending', 1);
      }
      document.body.append(blocker);
      deliver('401', 'busy');
      if (busy === 'during grace') {
        await vi.advanceTimersByTimeAsync(59500);
        blocker.remove();
        await vi.advanceTimersByTimeAsync(300);
        document.body.append(blocker);
      }
      await vi.advanceTimersByTimeAsync(busy === 'during grace' ? 400 : 60200);
      expect(submitForm).not.toHaveBeenCalled();
      blocker.remove();
      vi.unstubAllGlobals();
      await vi.advanceTimersByTimeAsync(5000);
      expect(submitForm).not.toHaveBeenCalled();
    } finally {
      service.cleanup();
    }
  });

  it.each([true, false])('submits a ready result only with opt-in: %s', async enabled => {
    const { service, deliver, submitForm } = await delivery(enabled);
    try {
      deliver('402', 'ready');
      await vi.advanceTimersByTimeAsync(65000);
      expect(submitForm).toHaveBeenCalledTimes(enabled ? 1 : 0);
    } finally {
      service.cleanup();
    }
  });

  it('respects a configured delay longer than the deadline when ready', async () => {
    const { service, deliver, submitForm } = await delivery(true, 65);
    try {
      deliver('403', 'delayed');
      await vi.advanceTimersByTimeAsync(66000);
      expect(submitForm).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      expect(submitForm).toHaveBeenCalledTimes(1);
    } finally {
      service.cleanup();
    }
  });

  it.each([false, true])('only references a prior file after confirmed submission (receipt=%s)', async confirmed => {
    const { service, deliver, submitForm, attachFile } = await delivery(true);
    document.body.innerHTML = '<form><textarea id="prompt-textarea"></textarea></form>';
    submitForm.mockImplementation(async () => {
      if (confirmed)
        document.body.insertAdjacentHTML('beforeend', '<article data-message-author-role="user"></article>');
      return true;
    });
    try {
      deliver('501', 'same body');
      await vi.advanceTimersByTimeAsync(8000);
      expect(submitForm).toHaveBeenCalledTimes(1);
      deliver('502', 'same body');
      await vi.advanceTimersByTimeAsync(1000);
      const second = await attachFile.mock.calls[1][0].text();
      expect(second).toContain(confirmed ? 'Duplicate of' : 'same body');
    } finally {
      service.cleanup();
      document.body.innerHTML = '';
    }
  });

  it('does not poison dedup/delta when attachFile fails, and retries attach with full body', async () => {
    vi.useFakeTimers();
    const { useUIStore } = await import('../../pages/content/src/stores/ui.store');
    const { useAdapterStore } = await import('../../pages/content/src/stores/adapter.store');
    const { AutomationService } = await import('../../pages/content/src/services/automation.service');

    let shouldSucceed = false;
    const attachedBodies: { name: string; text: string }[] = [];
    const insertedTexts: string[] = [];

    vi.spyOn(useUIStore, 'getState').mockReturnValue({
      preferences: {
        autoExecute: true,
        autoInsert: true,
        autoSubmit: false,
        autoExecuteDelay: 0,
        autoInsertDelay: 0,
        autoSubmitDelay: 0,
        autoDiscovery: true,
      },
    } as any);
    vi.spyOn(useUIStore, 'subscribe').mockReturnValue(() => {});
    vi.spyOn(useAdapterStore, 'getState').mockReturnValue({
      lastAdapterError: null,
      getActiveAdapter: () => ({
        status: 'active',
        plugin: {
          name: 'TestAdapter',
          attachFile: async (file: File) => {
            if (!shouldSucceed) return false;
            const text =
              typeof file.text === 'function'
                ? await file.text()
                : await new Promise<string>((resolve, reject) => {
                    const reader = new FileReader();
                    reader.onload = () => resolve(String(reader.result ?? ''));
                    reader.onerror = () => reject(reader.error);
                    reader.readAsText(file);
                  });
            attachedBodies.push({ name: file.name, text });
            return true;
          },
          insertText: async (text: string) => {
            insertedTexts.push(text);
            return true;
          },
          submitForm: async () => true,
        },
      }),
    } as any);

    const service = AutomationService.getInstance();
    service.cleanup();
    (service as any).resultDedup = new ResultDedup();
    await service.initialize();
    const { armAutomationSession } = await import('../../pages/content/src/services/automation-batch');
    armAutomationSession();

    try {
      const uniqueLine = `unique-payload-${Date.now()}`;
      const longBody = Array.from({ length: 40 }, (_, i) => `${uniqueLine} line ${i} padding text for delta gate`).join(
        '\n',
      );

      // First attempt: attachFile fails -> falls back to insertText, must NOT record in dedup/delta
      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: { callId: '101', functionName: 'read_file', result: longBody },
        }),
      );
      await vi.advanceTimersByTimeAsync(500);
      expect(attachedBodies).toHaveLength(0);
      expect(insertedTexts.some(t => t.includes(uniqueLine))).toBe(true);

      // Second attempt with identical body: attachFile succeeds -> must receive FULL body, not a duplicate stub
      shouldSucceed = true;
      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: { callId: '102', functionName: 'read_file', result: longBody },
        }),
      );
      await vi.advanceTimersByTimeAsync(500);
      expect(attachedBodies).toHaveLength(1);
      expect(attachedBodies[0].text).toContain(uniqueLine);
      expect(attachedBodies[0].text).not.toContain('Duplicate of');
      expect(attachedBodies[0].text).not.toContain('Near-duplicate of');

      // Attachment alone does not establish that the host received the previous result.
      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: { callId: '103', functionName: 'read_file', result: longBody },
        }),
      );
      await vi.advanceTimersByTimeAsync(500);
      expect(attachedBodies).toHaveLength(2);
      expect(attachedBodies[1].text).toEqual(attachedBodies[0].text);
    } finally {
      service.cleanup();
    }
  });

  it('aborts auto-submit when a trusted beforeinput fires during the 800ms grace delay', async () => {
    vi.useFakeTimers();
    const { useUIStore } = await import('../../pages/content/src/stores/ui.store');
    const { useAdapterStore } = await import('../../pages/content/src/stores/adapter.store');
    const { AutomationService } = await import('../../pages/content/src/services/automation.service');

    const input = document.createElement('textarea');
    document.body.appendChild(input);

    let submitCount = 0;
    vi.spyOn(useUIStore, 'getState').mockReturnValue({
      preferences: {
        autoExecute: true,
        autoInsert: true,
        autoSubmit: true,
        autoExecuteDelay: 0,
        autoInsertDelay: 0,
        autoSubmitDelay: 0,
        autoDiscovery: true,
      },
    } as any);
    vi.spyOn(useUIStore, 'subscribe').mockReturnValue(() => {});
    vi.spyOn(useAdapterStore, 'getState').mockReturnValue({
      lastAdapterError: null,
      getActiveAdapter: () => ({
        status: 'active',
        plugin: {
          name: 'TestAdapter',
          insertText: async () => true,
          submitForm: async () => {
            submitCount++;
            return false;
          },
        },
      }),
    } as any);

    let capturedBeforeInput: ((ev: Event) => void) | undefined;
    const origAdd = document.addEventListener.bind(document);
    vi.spyOn(document, 'addEventListener').mockImplementation((type, listener, options) => {
      if (type === 'beforeinput' && typeof listener === 'function') capturedBeforeInput = listener;
      return origAdd(type, listener, options);
    });

    const service = AutomationService.getInstance();
    service.cleanup();
    await service.initialize();
    const { armAutomationSession } = await import('../../pages/content/src/services/automation-batch');
    armAutomationSession();

    try {
      expect(capturedBeforeInput).toBeDefined();
      await service.triggerTestAutomation({ callId: 'edit-1', result: 'ok' });
      await vi.advanceTimersByTimeAsync(1300);
      capturedBeforeInput!({ isTrusted: true, target: input } as unknown as Event);

      await vi.advanceTimersByTimeAsync(2500);
      expect(submitCount).toBe(0);
    } finally {
      service.cleanup();
    }
  });

  it('resets in-flight and queued state in cleanup()', async () => {
    const { AutomationService } = await import('../../pages/content/src/services/automation.service');
    const service = AutomationService.getInstance();
    (service as any).submitInFlight = true;
    (service as any).pendingCompletions = 3;
    (service as any).trailerDiagnosesSent.add('diag');

    service.cleanup();

    expect((service as any).submitInFlight).toBe(false);
    expect((service as any).attachInFlight).toBe(false);
    expect((service as any).pendingCompletions).toBe(0);
    expect((service as any).trailerDiagnosesSent.size).toBe(0);
  });
});

describe('renderer/components card button safety and JSON callId fallback', () => {
  it('uses ancestor .function-block data-block-id for JSON calls missing call_id and sets button a11y attributes', async () => {
    const { addExecuteButton, addRawXmlToggle } =
      await import('../../pages/content/src/render_prescript/src/renderer/components');

    const fnBlock = document.createElement('div');
    fnBlock.className = 'function-block';
    fnBlock.setAttribute('data-block-id', 'card-123');

    const buttons = document.createElement('div');
    buttons.className = 'function-buttons';
    fnBlock.appendChild(buttons);
    document.body.appendChild(fnBlock);

    const jsonCall = [
      '{"type":"function_call_start","name":"read_file"}',
      '{"type":"parameter","key":"path","value":"/tmp/a.txt"}',
      '{"type":"function_call_end"}',
    ].join('\n');

    let resolveCall!: (v: unknown) => void;
    (window as any).mcpClient = {
      isReady: () => true,
      callTool: () =>
        new Promise(resolve => {
          resolveCall = resolve;
        }),
    };

    addRawXmlToggle(buttons, jsonCall);
    addExecuteButton(buttons, jsonCall);

    const rawBtn = buttons.querySelector('.raw-toggle') as HTMLButtonElement;
    const execBtn = buttons.querySelector('.execute-button') as HTMLButtonElement;
    const resultsPanel = fnBlock.querySelector('.function-results-panel[data-call-id]') as HTMLElement;

    expect(rawBtn.getAttribute('type')).toBe('button');
    expect(rawBtn.getAttribute('aria-expanded')).toBe('false');
    rawBtn.click();
    expect(rawBtn.getAttribute('aria-expanded')).toBe('true');
    rawBtn.click();
    expect(rawBtn.getAttribute('aria-expanded')).toBe('false');

    expect(execBtn.getAttribute('type')).toBe('button');
    expect(resultsPanel.getAttribute('data-call-id')).toBe('card-123');

    const { armAutomationSession } = await import('../../pages/content/src/services/automation-batch');
    armAutomationSession();
    execBtn.click();
    await vi.waitFor(() => {
      expect(execBtn.getAttribute('aria-busy')).toBe('true');
    });

    resolveCall({ content: [{ type: 'text', text: 'done' }] });
    await vi.waitFor(() => {
      expect(execBtn.getAttribute('aria-busy')).toBeNull();
      expect(execBtn.disabled).toBe(false);
    });
  });
});

describe('normalizeHostname and isDeniedHostname', () => {
  it.each([
    ['https://mail.google.com/mail/u/0', 'mail.google.com'],
    ['http://Sub.Example.COM:8443/path?a=1#b', 'sub.example.com'],
    ['*.bank.example.com', 'bank.example.com'],
    ['*.*.corp.internal.', 'corp.internal'],
    ['.corp.internal.', 'corp.internal'],
    ['EXAMPLE.COM:8443/path', 'example.com'],
    ['exämple.com', 'xn--exmple-cua.com'],
    ['', ''],
    ['   ', ''],
    ['https://', ''],
    ['bad host', ''],
    ['foo*.bar.com', ''],
  ])('normalizes %j to %j', (input, expected) => {
    expect(normalizeHostname(input)).toBe(expected);
  });

  it('matches subdomains and normalized URL entries in isDeniedHostname', () => {
    const denylist = ['https://mail.google.com/mail', '*.corp.internal.', 'exämple.com'];
    expect(isDeniedHostname('mail.google.com', denylist)).toBe(true);
    expect(isDeniedHostname('inbox.mail.google.com', denylist)).toBe(true);
    expect(isDeniedHostname('notmail.google.com', denylist)).toBe(false);
    expect(isDeniedHostname('api.corp.internal', denylist)).toBe(true);
    expect(isDeniedHostname('xn--exmple-cua.com', denylist)).toBe(true);
    expect(isDeniedHostname('safe.org', denylist)).toBe(false);
  });
});

describe('Sidebar hook safety, polling removal, and Shadow DOM focus', () => {
  it('has no conditional hook inside catch, no 2s polling interval, and focuses via getRootNode()', () => {
    const src = readFileSync(resolve(process.cwd(), 'pages/content/src/components/sidebar/Sidebar.tsx'), 'utf8');
    expect(src).not.toMatch(/try\s*\{[\s\S]{0,120}useMcpCommunication/);
    expect(src).not.toMatch(/React\.useEffect\s*\(/);
    expect(src).not.toContain('checkActiveSidebarManager');
    expect(src).not.toMatch(/setInterval\s*\([^,]+,\s*2000\s*\)/);
    expect(src).toContain('<GlassTabs');
    expect(src).not.toContain('document.getElementById');
    expect(src).toContain('resizeTimerRef');
    expect(src).toMatch(/\[isPushMode,\s*resizeSidebar\]/);
  });

  it('moves focus inside a ShadowRoot where document.getElementById returns null', () => {
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    const tab1 = document.createElement('button');
    tab1.id = 'sidebar-tab-availableTools';
    const tab2 = document.createElement('button');
    tab2.id = 'sidebar-tab-instructions';
    shadow.append(tab1, tab2);
    document.body.appendChild(host);

    expect(document.getElementById('sidebar-tab-instructions')).toBeNull();
    const root = tab1.getRootNode() as Document | ShadowRoot;
    (root.getElementById?.('sidebar-tab-instructions') ?? document.getElementById('sidebar-tab-instructions'))?.focus();
    expect(shadow.activeElement).toBe(tab2);
  });
});
