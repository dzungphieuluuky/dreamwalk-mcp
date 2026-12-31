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
    resultDelivery?: 'adaptive' | 'inline' | 'attachment';
    attachFile?: (file: File) => Promise<boolean>;
    insertText?: (text: string) => Promise<boolean>;
    submitForm?: (opts?: { automatic?: boolean }) => Promise<boolean>;
  }) {
    const { useAppState } = await import('../../pages/content/src/stores/appState');
    const { AutomationService } = await import('../../pages/content/src/services/automation.service');
    const { armAutomationSession } = await import('../../pages/content/src/services/automation-batch');

    const attachFile = vi.fn(options?.attachFile ?? (async () => false));
    const insertText = vi.fn(options?.insertText ?? (async () => true));
    const submitForm = vi.fn(options?.submitForm ?? (async () => true));
    const addNotification = vi.fn();

    vi.spyOn(useAppState, 'subscribe').mockReturnValue(() => {});
    vi.spyOn(useAppState, 'getState').mockReturnValue({
      preferences: {
        autoExecute: true,
        autoInsert: true,
        autoSubmit: options?.autoSubmit ?? true,
        resultDelivery: options?.resultDelivery,
        autoExecuteDelay: 0,
        autoInsertDelay: 0,
        autoSubmitDelay: 0,
        autoDiscovery: true,
      },
      addNotification,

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

  it('stops without uploading or submitting when preferred inline insertion fails', async () => {
    mountCard('blocked');
    const { service, deliver, attachFile, insertText, submitForm, addNotification } = await setupService({
      resultDelivery: 'adaptive',
      insertText: async () => false,
    });
    try {
      deliver({ callId: 'blocked', result: 'short result' });
      await vi.advanceTimersByTimeAsync(4_000);
      expect(insertText).toHaveBeenCalledTimes(1);
      expect(attachFile).not.toHaveBeenCalled();
      expect(submitForm).not.toHaveBeenCalled();
      expect(addNotification).toHaveBeenCalledWith(expect.objectContaining({ title: 'Inline delivery blocked' }));
    } finally {
      service.cleanup();
    }
  });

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

      // Binary file -> fails cleanly without review strip, no insertText, no submit
      insertText.mockClear();
      submitForm.mockClear();
      const binCard = mountCard('file-bin-1');
      const binFile = new File([new Uint8Array([0, 1, 2, 3])], 'blob.bin', { type: 'application/octet-stream' });
      deliver({ callId: 'file-bin-1', isFileAttachment: true, file: binFile });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(insertText).not.toHaveBeenCalled();
      expect(submitForm).not.toHaveBeenCalled();
      expect(binCard.querySelector('.dw-action-strip')).toBeNull();
      expect(service.machine.activeTurn?.outcome).toBe('failed');

      // Text file when insertText returns false -> fails cleanly without review strip, no submit
      submitForm.mockClear();
      insertText.mockResolvedValueOnce(false);
      const failInsertCard = mountCard('file-text-fail-insert');
      const textFile2 = new File(['cannot-paste'], 'notes2.md', { type: 'text/markdown' });
      deliver({ callId: 'file-text-fail-insert', isFileAttachment: true, file: textFile2 });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(submitForm).not.toHaveBeenCalled();
      expect(failInsertCard.querySelector('.dw-action-strip')).toBeNull();
      expect(service.machine.activeTurn?.outcome).toBe('failed');
    } finally {
      service.cleanup();
    }
  });

  it('falls back to inline text and auto-submits on unknown attachment outcome without showing a review strip', async () => {
    const card = mountCard('unk-fallback-1');

    const { service, deliver, insertText, submitForm } = await setupService({
      autoSubmit: true,
      attachFile: async file => {
        recordAttachmentOutcome(file, { status: 'unknown', reason: 'busy_timeout' });
        return false;
      },
    });

    try {
      deliver({ callId: 'unk-fallback-1', result: 'recovered-result-body', nudge: 'edit' });
      await vi.advanceTimersByTimeAsync(4_000);

      expect(insertText).toHaveBeenCalledTimes(1);
      expect(insertText.mock.calls[0][0]).toContain('recovered-result-body');
      expect(insertText.mock.calls[0][0]).toContain(NUDGES.edit);
      expect(submitForm).toHaveBeenCalledTimes(1);
      expect(submitForm).toHaveBeenCalledWith({ automatic: true });
      expect(card.querySelector('.dw-action-strip')).toBeNull();
      expect(service.machine.activeTurn?.outcome).not.toBe('review_needed');
    } finally {
      service.cleanup();
    }
  });

  it('skips inline fallback and auto-submit when conversation URL changes during attachment', async () => {
    const startHref = window.location.href;
    history.pushState({}, '', '/c/conv-a');
    mountCard('unk-nav-1');
    let resolveAttach!: (ok: boolean) => void;
    const { service, deliver, insertText, submitForm } = await setupService({
      autoSubmit: true,
      attachFile: async file =>
        new Promise<boolean>(resolve => {
          resolveAttach = ok => {
            recordAttachmentOutcome(file, { status: 'unknown', reason: 'busy_timeout' });
            resolve(ok);
          };
        }),
    });

    try {
      deliver({ callId: 'unk-nav-1', result: 'stale-turn-body' });
      await vi.advanceTimersByTimeAsync(100);
      history.pushState({}, '', '/c/conv-b');
      resolveAttach(false);
      await vi.advanceTimersByTimeAsync(4_000);

      expect(insertText).not.toHaveBeenCalled();
      expect(submitForm).not.toHaveBeenCalled();
    } finally {
      history.pushState({}, '', startHref);
      service.cleanup();
    }
  });
});
