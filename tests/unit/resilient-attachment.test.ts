// @vitest-environment jsdom
import { File as NodeFile } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NUDGES } from '../../pages/content/src/services/result-trailer';
import {
  attachmentOutcomes,
  attachmentsReady,
  countVisiblePreviews,
  hasVisibleUploadBusy,
  hasVisibleUploadError,
  inputHasFile,
  matchesFilenameText,
  recordAttachmentOutcome,
  uploadToInput,
  waitForAttachmentResult,
  type AttachmentWaitResult,
} from '../../packages/host-adapters/src/result-attachments';
import { ResultDedup } from '../../pages/content/src/services/result-markdown';

vi.mock('../../pages/content/src/render_prescript/src/mcpexecute/storage', () => ({
  isExecutionHistoryHydrated: () => true,
  getPreviousExecution: () => null,
  getExecutedFunctionsForCurrentUrl: () => [],
  generateContentSignature: (name: string, params: Record<string, unknown>) => `${name}:${JSON.stringify(params)}`,
  storeExecutedFunction: () => ({ callId: 'stored', executions: [] }),
}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('File', NodeFile);
  vi.stubGlobal(
    'DataTransfer',
    class {
      files: File[] = [];
      items = { add: (file: File) => this.files.push(file) };
    },
  );
  vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue(Object.assign([new DOMRect()], { item: () => null }));
  document.body.innerHTML = '';
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('matchesFilenameText and attachmentsReady', () => {
  const fullName = 'dw-result-009-sample-echo.txt';

  it('matches localized aria-labels in Google AI Mode (.esoFne) once progressbar is removed', () => {
    for (const label of [`Xóa ${fullName}`, `削除 ${fullName}`, `Supprimer ${fullName}`, `Remove ${fullName}`]) {
      expect(matchesFilenameText(label, fullName)).toBe(true);
      document.body.innerHTML = `
        <div class="esoFne">
          <div class="iLxK4c">
            <div role="progressbar" aria-label="Uploading file"></div>
            <div role="button" aria-label="${label}">×</div>
          </div>
        </div>`;
      const composer = document.querySelector<HTMLElement>('.esoFne')!;
      expect(attachmentsReady([fullName], composer)).toBe(false);
      composer.querySelector('[role="progressbar"]')!.remove();
      expect(attachmentsReady([fullName], composer)).toBe(true);
    }
  });

  it('matches ellipsis-truncated filenames in .zrI2ad and <gem-attachment>', () => {
    for (const truncated of ['dw-result-009-sample…', 'dw-result-009…echo.txt', 'dw-result-009-sam...txt']) {
      expect(matchesFilenameText(truncated, fullName)).toBe(true);
      document.body.innerHTML = `
        <div class="esoFne">
          <div class="iLxK4c">
            <div class="zrI2ad">${truncated}</div>
          </div>
        </div>`;
      const composer = document.querySelector<HTMLElement>('.esoFne')!;
      expect(attachmentsReady([fullName], composer)).toBe(true);
    }

    document.body.innerHTML = `
      <form>
        <gem-attachment>
          <span class="gem-attachment-extension-label">TXT</span>
          <span class="gem-attachment-text">dw-result-009-sample…</span>
        </gem-attachment>
      </form>`;
    expect(attachmentsReady([fullName])).toBe(true);
  });

  it('rejects suffix mutations, extra stem chars, mismatched extensions, short stems, and history nodes', () => {
    expect(matchesFilenameText(`Remove ${fullName}.bak`, fullName)).toBe(false);
    expect(matchesFilenameText('dw-result-005-batch-extra', 'dw-result-005-batch.txt')).toBe(false);
    expect(matchesFilenameText('dw-result-005-batch-extra.txt', 'dw-result-005-batch.txt')).toBe(false);
    expect(matchesFilenameText('a…', fullName)).toBe(false);
    expect(matchesFilenameText('a…', 'a-short.txt')).toBe(false);

    document.body.innerHTML = `
      <form>
        <gem-attachment>
          <span class="gem-attachment-extension-label">PDF</span>
          <span class="gem-attachment-text">dw-result-009-sample…</span>
        </gem-attachment>
      </form>`;
    expect(attachmentsReady([fullName])).toBe(false);

    document.body.innerHTML = `
      <user-query><div class="file-preview" title="${fullName}"></div></user-query>
      <div class="function-block"><div class="file-preview" title="${fullName}"></div></div>`;
    expect(attachmentsReady([fullName])).toBe(false);
  });
});

describe('attachment inspection helpers', () => {
  it('counts wrapper preview lists containing one child preview as 1', () => {
    document.body.innerHTML = `
      <form>
        <div class="prompt-input-file-list">
          <div class="file-preview">Uploaded document</div>
        </div>
      </form>`;
    expect(countVisiblePreviews(document.querySelector('form'))).toBe(1);
  });

  it('detects visible upload error and busy states and tracks input files and outcomes', () => {
    document.body.innerHTML = `
      <form>
        <input type="file" multiple>
        <div class="file-preview" data-state="failed">bad.txt</div>
        <div role="progressbar" aria-label="Uploading"></div>
      </form>`;
    const form = document.querySelector<HTMLElement>('form')!;
    const input = form.querySelector<HTMLInputElement>('input')!;
    Object.defineProperty(input, 'files', { writable: true, value: [] });

    expect(hasVisibleUploadError(form)).toBe(true);
    expect(hasVisibleUploadBusy(form)).toBe(true);
    form.querySelector('[data-state="failed"]')!.remove();
    expect(hasVisibleUploadError(form)).toBe(false);
    form.querySelector('[role="progressbar"]')!.remove();
    expect(hasVisibleUploadBusy(form)).toBe(false);

    const file = new File(['hello'], 'dw-check.txt', { type: 'text/plain' });
    expect(inputHasFile(input, 'dw-check.txt')).toBe(false);
    uploadToInput(input, file);
    expect(inputHasFile(input, 'dw-check.txt')).toBe(true);

    const outcome: AttachmentWaitResult = { status: 'failed', reason: 'upload_error' };
    recordAttachmentOutcome(file, outcome);
    expect(attachmentOutcomes.get(file)).toEqual(outcome);
  });
});

describe('waitForAttachmentResult confirmation and failure matrix', () => {
  const fileName = 'dw-result-101-echo.txt';

  it('waits past noChipTimeoutMs while busy indicator is visible and confirms by name when removed', async () => {
    document.body.innerHTML = `
      <div class="esoFne">
        <div class="iLxK4c">
          <div role="progressbar" aria-label="Uploading file"></div>
          <div class="zrI2ad">${fileName}</div>
        </div>
      </div>`;
    const composer = document.querySelector<HTMLElement>('.esoFne')!;
    let settled: AttachmentWaitResult | undefined;
    const promise = waitForAttachmentResult(fileName, () => true, {
      container: composer,
      noChipTimeoutMs: 6_000,
      busyTimeoutMs: 30_000,
      pollMs: 200,
    }).then(r => {
      settled = r;
      return r;
    });

    await vi.advanceTimersByTimeAsync(8_000);
    expect(settled).toBeUndefined();

    composer.querySelector('[role="progressbar"]')!.remove();
    await vi.advanceTimersByTimeAsync(400);
    expect(await promise).toEqual({ status: 'attached', confirmedBy: 'name', reason: 'name_match' });
  });

  it('confirms by chip_count_increased when an opaque preview chip appears above baselineCount', async () => {
    document.body.innerHTML = '<form></form>';
    const form = document.querySelector<HTMLElement>('form')!;
    const promise = waitForAttachmentResult(fileName, () => true, {
      container: form,
      baselineCount: 0,
      noChipTimeoutMs: 6_000,
      busyTimeoutMs: 30_000,
      pollMs: 200,
    });

    await vi.advanceTimersByTimeAsync(400);
    const chip = document.createElement('div');
    chip.className = 'file-preview';
    chip.textContent = 'Uploaded document';
    form.append(chip);

    await vi.advanceTimersByTimeAsync(400);
    expect(await promise).toEqual({
      status: 'attached',
      confirmedBy: 'count',
      reason: 'chip_count_increased',
    });
  });

  it('confirms by input_files_ready only after Send stays enabled for inputSettleMs and resets on busy', async () => {
    document.body.innerHTML =
      '<form><input type="file" multiple><button type="button" class="send-button" disabled>Send</button></form>';
    const form = document.querySelector<HTMLElement>('form')!;
    const input = form.querySelector<HTMLInputElement>('input')!;
    const send = form.querySelector<HTMLButtonElement>('button')!;
    Object.defineProperty(input, 'files', { writable: true, value: [] });
    uploadToInput(input, new File(['data'], fileName, { type: 'text/plain' }));

    let settled: AttachmentWaitResult | undefined;
    const promise = waitForAttachmentResult(fileName, () => true, {
      container: form,
      fileInput: input,
      baselineCount: 0,
      findSubmitButton: () => send,
      inputSettleMs: 600,
      noChipTimeoutMs: 6_000,
      busyTimeoutMs: 30_000,
      pollMs: 200,
    }).then(r => {
      settled = r;
      return r;
    });

    // Disabled Send never confirms
    await vi.advanceTimersByTimeAsync(1_000);
    expect(settled).toBeUndefined();

    // Enable Send -> not settled at 400ms
    send.disabled = false;
    await vi.advanceTimersByTimeAsync(400);
    expect(settled).toBeUndefined();

    // Busy indicator at 400ms resets the 600ms settle timer
    const busy = document.createElement('div');
    busy.setAttribute('aria-busy', 'true');
    form.append(busy);
    await vi.advanceTimersByTimeAsync(400);
    expect(settled).toBeUndefined();
    busy.remove();

    await vi.advanceTimersByTimeAsync(400);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(400);
    expect(await promise).toEqual({
      status: 'attached',
      confirmedBy: 'input',
      reason: 'input_files_ready',
    });
  });

  it.each(['[data-state="failed"]', '.upload-error', '[data-upload-status="failed"]'])(
    'fails immediately on visible upload error selector %s',
    async selector => {
      document.body.innerHTML = '<form></form>';
      const form = document.querySelector<HTMLElement>('form')!;
      const err = document.createElement('div');
      if (selector.startsWith('.')) err.className = selector.slice(1);
      else {
        const [, attr, val] = selector.match(/^\[([^=]+)="([^"]+)"\]$/)!;
        err.setAttribute(attr, val);
      }
      form.append(err);

      const promise = waitForAttachmentResult(fileName, () => true, {
        container: form,
        noChipTimeoutMs: 6_000,
        busyTimeoutMs: 30_000,
        pollMs: 200,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(await promise).toEqual({ status: 'failed', reason: 'upload_error' });
    },
  );

  it('returns failed no_chip_timeout after 6_000ms when no chip, no busy indicator, and no settled input', async () => {
    document.body.innerHTML = '<form><input type="file"><button type="button" disabled>Send</button></form>';
    const form = document.querySelector<HTMLElement>('form')!;
    const input = form.querySelector<HTMLInputElement>('input')!;
    const send = form.querySelector<HTMLButtonElement>('button')!;
    Object.defineProperty(input, 'files', { writable: true, value: [] });

    let settled: AttachmentWaitResult | undefined;
    const promise = waitForAttachmentResult(fileName, () => true, {
      container: form,
      fileInput: input,
      baselineCount: 0,
      findSubmitButton: () => send,
      noChipTimeoutMs: 6_000,
      busyTimeoutMs: 30_000,
      pollMs: 200,
    }).then(r => {
      settled = r;
      return r;
    });

    await vi.advanceTimersByTimeAsync(5_600);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(600);
    expect(await promise).toEqual({ status: 'failed', reason: 'no_chip_timeout' });
  });

  it('returns unknown busy_timeout when busy indicator stays visible past busyTimeoutMs', async () => {
    document.body.innerHTML = '<form><div role="progressbar" aria-label="Uploading"></div></form>';
    const form = document.querySelector<HTMLElement>('form')!;
    const promise = waitForAttachmentResult(fileName, () => true, {
      container: form,
      noChipTimeoutMs: 6_000,
      busyTimeoutMs: 10_000,
      pollMs: 200,
    });
    await vi.advanceTimersByTimeAsync(10_200);
    expect(await promise).toEqual({ status: 'unknown', reason: 'busy_timeout' });
  });

  it('returns unknown aborted when current() becomes false', async () => {
    const res = await waitForAttachmentResult(fileName, () => false, { pollMs: 200 });
    expect(res).toEqual({ status: 'unknown', reason: 'aborted' });
  });
});

describe('AutomationService resilient fallback and recovery action strip', () => {
  function mountCard(callId: string) {
    document.body.innerHTML = `
      <form><textarea id="prompt-textarea"></textarea></form>
      <div class="function-block exec-success">
        <div class="function-name"><div class="function-name-left"><span class="dw-lifecycle-pill">Completed</span></div></div>
        <div class="function-results-panel" data-call-id="${callId}">
          <span class="result-label">Result</span>
          <div class="function-result-success"></div>
        </div>
      </div>`;
    return document.querySelector<HTMLElement>('.function-block')!;
  }

  async function setupService(options?: {
    autoSubmit?: boolean;
    attachFile?: (file: File) => Promise<boolean>;
    insertText?: (text: string) => Promise<boolean>;
    submitForm?: (opts?: { automatic?: boolean }) => Promise<boolean>;
  }) {
    const { useUIStore } = await import('../../pages/content/src/stores/ui.store');
    const { useAdapterStore } = await import('../../pages/content/src/stores/adapter.store');
    const { AutomationService } = await import('../../pages/content/src/services/automation.service');
    const { armAutomationSession } = await import('../../pages/content/src/services/automation-batch');

    const attachFile = vi.fn(options?.attachFile ?? (async () => false));
    const insertText = vi.fn(options?.insertText ?? (async () => true));
    const submitForm = vi.fn(options?.submitForm ?? (async () => true));
    const addNotification = vi.fn();

    vi.spyOn(useUIStore, 'getState').mockReturnValue({
      preferences: {
        autoExecute: true,
        autoInsert: true,
        autoSubmit: options?.autoSubmit ?? true,
        autoExecuteDelay: 0,
        autoInsertDelay: 0,
        autoSubmitDelay: 0,
        autoDiscovery: true,
      },
      addNotification,
    } as any);
    vi.spyOn(useUIStore, 'subscribe').mockReturnValue(() => {});
    vi.spyOn(useAdapterStore, 'getState').mockReturnValue({
      lastAdapterError: null,
      getActiveAdapter: () => ({
        status: 'active',
        plugin: {
          name: 'TestAdapter',
          attachFile,
          insertText,
          submitForm,
        },
      }),
    } as any);

    const service = AutomationService.getInstance();
    service.cleanup();
    (service as any).resultDedup = new ResultDedup();
    await service.initialize();
    armAutomationSession();

    const deliver = (detail: Record<string, unknown>) =>
      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail }));

    return { service, deliver, attachFile, insertText, submitForm, addNotification };
  }

  it('falls back to insertText and auto-submits on Gemini when outcome is failed without poisoning ResultDedup', async () => {
    const origLocation = window.location;
    vi.stubGlobal('location', {
      ...origLocation,
      hostname: 'gemini.google.com',
      href: 'https://gemini.google.com/app/resilient',
      origin: 'https://gemini.google.com',
      pathname: '/app/resilient',
    });
    const card = mountCard('g-fail-1');
    let shouldFail = true;
    const attachedTexts: string[] = [];
    const { service, deliver, insertText, submitForm } = await setupService({
      autoSubmit: true,
      attachFile: async file => {
        if (shouldFail) {
          recordAttachmentOutcome(file, { status: 'failed', reason: 'upload_error' });
          return false;
        }
        attachedTexts.push(await file.text());
        return true;
      },
      submitForm: async () => {
        document.body.insertAdjacentHTML('beforeend', '<user-query></user-query>');
        return true;
      },
    });

    try {
      const payload = 'alpha-line '.repeat(20) + 'unique-gemini-body';
      deliver({ callId: 'g-fail-1', result: payload, nudge: 'verification' });
      await vi.advanceTimersByTimeAsync(4_000);

      expect(insertText).toHaveBeenCalledTimes(1);
      expect(insertText.mock.calls[0][0]).toContain('unique-gemini-body');
      expect(insertText.mock.calls[0][0]).toContain(NUDGES.verification);
      expect(submitForm).toHaveBeenCalledTimes(1);
      expect(card.querySelector('.dw-action-strip')).toBeNull();
      expect(card.textContent).not.toContain('Attachment unconfirmed');

      // Second identical call attaches full body (dedup was not poisoned by failed attachment)
      shouldFail = false;
      deliver({ callId: 'g-fail-2', result: payload });
      await vi.advanceTimersByTimeAsync(4_000);
      expect(attachedTexts).toHaveLength(1);
      expect(attachedTexts[0]).toContain('unique-gemini-body');
      expect(attachedTexts[0]).not.toContain('Duplicate of');
    } finally {
      service.cleanup();
    }
  });

  it('falls back to insertText and auto-submits during an active Google AI Mode batch on clear failed outcome', async () => {
    const card = mountCard('ai-fail-1');
    const { automationBatch } = await import('../../pages/content/src/services/automation-batch');
    const { service, deliver, insertText, submitForm } = await setupService({
      autoSubmit: true,
      attachFile: async file => {
        recordAttachmentOutcome(file, { status: 'failed', reason: 'no_chip_timeout' });
        return false;
      },
    });
    const batch = automationBatch();
    batch.validTurn = () => true;

    try {
      deliver({ callId: 'ai-fail-1', result: 'google-ai-inline-fallback' });
      await vi.advanceTimersByTimeAsync(4_000);

      expect(insertText).toHaveBeenCalledTimes(1);
      expect(insertText.mock.calls[0][0]).toContain('google-ai-inline-fallback');
      expect(submitForm).toHaveBeenCalledTimes(1);
      expect(card.querySelector('.dw-action-strip')).toBeNull();
      expect(card.textContent).not.toContain('Attachment unconfirmed');
    } finally {
      service.cleanup();
    }
  });

  it('falls back for failed text File attachment and pauses for binary File or failed insertText', async () => {
    mountCard('file-text-1');
    const { service, deliver, insertText, submitForm } = await setupService({
      autoSubmit: true,
      attachFile: async file => {
        recordAttachmentOutcome(file, { status: 'failed', reason: 'upload_error' });
        return false;
      },
    });

    try {
      // Text file -> inline fallback + auto-submit
      const textFile = new File(['text-file-contents'], 'notes.txt', { type: 'text/plain' });
      deliver({ callId: 'file-text-1', isFileAttachment: true, file: textFile });
      await vi.advanceTimersByTimeAsync(4_000);
      expect(insertText).toHaveBeenCalledTimes(1);
      expect(insertText.mock.calls[0][0]).toContain('text-file-contents');
      expect(submitForm).toHaveBeenCalledTimes(1);

      // Binary file -> reviewAttachment warning strip, no insertText, no submit
      insertText.mockClear();
      submitForm.mockClear();
      const binCard = mountCard('file-bin-1');
      const binFile = new File([new Uint8Array([0, 1, 2, 3])], 'blob.bin', { type: 'application/octet-stream' });
      deliver({ callId: 'file-bin-1', isFileAttachment: true, file: binFile });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(insertText).not.toHaveBeenCalled();
      expect(submitForm).not.toHaveBeenCalled();
      expect(binCard.querySelector('.dw-action-strip')?.textContent).toContain(
        'Attachment unconfirmed. Review before sending.',
      );

      // Text file when insertText returns false -> reviewAttachment warning strip, no submit
      submitForm.mockClear();
      insertText.mockResolvedValueOnce(false);
      const failInsertCard = mountCard('file-text-fail-insert');
      const textFile2 = new File(['cannot-paste'], 'notes2.md', { type: 'text/markdown' });
      deliver({ callId: 'file-text-fail-insert', isFileAttachment: true, file: textFile2 });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(submitForm).not.toHaveBeenCalled();
      expect(failInsertCard.querySelector('.dw-action-strip')?.textContent).toContain(
        'Attachment unconfirmed. Review before sending.',
      );
    } finally {
      service.cleanup();
    }
  });

  it('shows 4 recovery actions on stuck unknown outcome and supports idempotent Paste as text', async () => {
    const card = mountCard('unk-paste-1');
    const textarea = document.querySelector<HTMLTextAreaElement>('#prompt-textarea')!;
    textarea.value = 'Keep my draft';

    const { service, deliver, insertText, submitForm } = await setupService({
      autoSubmit: true,
      attachFile: async file => {
        recordAttachmentOutcome(file, { status: 'unknown', reason: 'busy_timeout' });
        return false;
      },
    });

    try {
      deliver({ callId: 'unk-paste-1', result: 'recovered-result-body', nudge: 'edit' });
      await vi.advanceTimersByTimeAsync(4_000);

      expect(submitForm).not.toHaveBeenCalled();
      expect(service.machine.activeTurn?.outcome).toBe('review_needed');
      expect(service.machine.activeTurn?.reason).toBe('attachment_unconfirmed');

      const strip = card.querySelector('.dw-action-strip')!;
      expect(strip).not.toBeNull();
      expect(strip.textContent).toContain('Attachment unconfirmed. Review before sending.');
      const buttons = Array.from(strip.querySelectorAll('button'));
      expect(buttons.map(b => b.textContent)).toEqual([
        'Paste as text',
        'Send anyway',
        'Re-check page controls',
        'Open Trace',
      ]);
      expect(buttons[0].className).toContain('primary');

      // Double-click Paste as text -> inserts once, preserves draft, no submit, updates UI
      buttons[0].click();
      buttons[0].click();
      await vi.advanceTimersByTimeAsync(100);

      expect(insertText).toHaveBeenCalledTimes(1);
      expect(insertText.mock.calls[0][0]).toContain('recovered-result-body');
      expect(insertText.mock.calls[0][0]).toContain(NUDGES.edit);
      expect(submitForm).not.toHaveBeenCalled();
      expect(textarea.value).toBe('Keep my draft');
      expect(card.querySelector('.dw-action-strip')).toBeNull();
      expect(card.querySelector('.result-label')?.textContent).toBe('Result pasted');
      expect(card.querySelector('.dw-lifecycle-pill')?.textContent).toBe('Pasted · Ready to send');
    } finally {
      service.cleanup();
    }
  });

  it('ignores Paste as text and Send anyway when conversation URL changed', async () => {
    const startHref = window.location.href;
    const card = mountCard('unk-nav-1');
    const { service, deliver, insertText, submitForm } = await setupService({
      autoSubmit: true,
      attachFile: async file => {
        recordAttachmentOutcome(file, { status: 'unknown', reason: 'busy_timeout' });
        return false;
      },
    });

    try {
      deliver({ callId: 'unk-nav-1', result: 'stale-turn-body' });
      await vi.advanceTimersByTimeAsync(1_000);
      const buttons = Array.from(card.querySelectorAll<HTMLButtonElement>('.dw-action-strip button'));
      expect(buttons.length).toBe(4);

      history.pushState({}, '', '/different-conversation');
      buttons[0].click();
      buttons[1].click();
      await vi.advanceTimersByTimeAsync(100);

      expect(insertText).not.toHaveBeenCalled();
      expect(submitForm).not.toHaveBeenCalled();
    } finally {
      history.pushState({}, '', startHref);
      service.cleanup();
    }
  });

  it('handles Send anyway idempotently and keeps strip visible when submitForm returns false', async () => {
    const card = mountCard('unk-send-1');
    const { service, deliver, submitForm } = await setupService({
      autoSubmit: true,
      attachFile: async file => {
        recordAttachmentOutcome(file, { status: 'unknown', reason: 'busy_timeout' });
        return false;
      },
    });

    try {
      deliver({ callId: 'unk-send-1', result: 'manual-send-body' });
      await vi.advanceTimersByTimeAsync(1_000);

      const getSendBtn = () =>
        Array.from(card.querySelectorAll<HTMLButtonElement>('.dw-action-strip button')).find(
          b => b.textContent === 'Send anyway',
        )!;

      // First attempt returns false -> strip remains visible for retry
      submitForm.mockResolvedValueOnce(false);
      getSendBtn().click();
      await vi.advanceTimersByTimeAsync(100);
      expect(submitForm).toHaveBeenCalledTimes(1);
      expect(submitForm).toHaveBeenCalledWith({ automatic: false });
      expect(card.querySelector('.dw-action-strip')).not.toBeNull();

      // Second attempt: rapid double-click submits only once, clears strip, sets pill
      let resolveSubmit!: (ok: boolean) => void;
      submitForm.mockImplementationOnce(
        () =>
          new Promise<boolean>(resolve => {
            resolveSubmit = resolve;
          }),
      );
      const btn = getSendBtn();
      btn.click();
      btn.click();
      await vi.advanceTimersByTimeAsync(50);
      expect(submitForm).toHaveBeenCalledTimes(2);
      resolveSubmit(true);
      await vi.advanceTimersByTimeAsync(100);

      expect(card.querySelector('.dw-action-strip')).toBeNull();
      expect(card.querySelector('.dw-lifecycle-pill')?.textContent).toBe('Sent manually');
    } finally {
      service.cleanup();
    }
  });
});
