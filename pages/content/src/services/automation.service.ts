import { deliveries, previews, record, type Context } from './diagnostics';
import { resultFilename } from './result-filename';
import { createLogger } from '@extension/shared/lib/logger';
import { useUIStore } from '../stores/ui.store';
import { useAdapterStore } from '../stores/adapter.store';
import { ResultDedup, toResultMarkdown } from './result-markdown';
import { fetchHintMarkdown, resultArtifacts } from './result-artifacts';
import { ResultDeltaTracker } from './result-delta';
import { tokenLedger } from './token-ledger';
import { withResultTrailer } from './result-trailer';
import { activeAutomationBatch, hostBusy } from './automation-batch';

const logger = createLogger('AutomationService');

type AttachmentOutcome = 'attached' | 'failed' | 'unknown';

export interface ToolExecutionCompleteDetail {
  result?: string;
  isFileAttachment?: boolean;
  file?: File;
  fileName?: string;
  confirmationText?: string;
  skipAutoInsertCheck?: boolean;
  diagnosis?: string;
  callId?: string;
  functionName?: string;
}

export interface AutomationState {
  autoInsert: boolean;
  autoSubmit: boolean;
  autoExecute: boolean;
  autoInsertDelay: number;
  autoSubmitDelay: number;
  autoExecuteDelay: number;
  autoDiscovery: boolean;
}

export class AutomationService {
  private static instance: AutomationService | null = null;
  private isInitialized = false;
  private eventListener: ((event: Event) => void) | null = null;
  private userEditListener: ((event: Event) => void) | null = null;
  private pendingSubmitTimer: number | null = null;
  private submission?: Context;
  private submitDeferStart = 0;
  private submitInFlight = false;
  private attachInFlight = false;
  private pendingCompletions = 0;
  private completionQueue: Promise<void> = Promise.resolve();
  private trailerDiagnosesSent = new Set<string>();
  private resultDedup = new ResultDedup();
  private resultDelta = new ResultDeltaTracker();
  private unsubscribePreferences: (() => void) | null = null;

  private constructor() {}

  public static getInstance(): AutomationService {
    return (AutomationService.instance ??= new AutomationService());
  }

  public async initialize(): Promise<void> {
    if (this.isInitialized) return;
    this.setupListeners();
    await this.exposeAutomationStateToWindow();

    let lastPreferences = useUIStore.getState().preferences;
    this.unsubscribePreferences?.();
    this.unsubscribePreferences = useUIStore.subscribe(state => {
      if (state.preferences !== lastPreferences) {
        lastPreferences = state.preferences;
        void this.exposeAutomationStateToWindow();
      }
    });
    this.isInitialized = true;
  }

  public cleanup(): void {
    this.unsubscribePreferences?.();
    this.unsubscribePreferences = null;
    this.submitInFlight = false;
    this.pendingCompletions = 0;
    this.trailerDiagnosesSent.clear();
    this.resultDedup = new ResultDedup();
    this.resultDelta = new ResultDeltaTracker();
    resultArtifacts.clear();
    if (!this.isInitialized) return;
    if (this.pendingSubmitTimer !== null) {
      clearTimeout(this.pendingSubmitTimer);
      this.pendingSubmitTimer = null;
    }
    if (this.eventListener) {
      document.removeEventListener('mcp:tool-execution-complete', this.eventListener);
      this.eventListener = null;
    }
    if (this.userEditListener) {
      document.removeEventListener('beforeinput', this.userEditListener, true);
      this.userEditListener = null;
    }
    this.isInitialized = false;
  }

  public isServiceInitialized(): boolean {
    return this.isInitialized;
  }

  public async getCurrentAutomationState(): Promise<AutomationState | null> {
    return this.getAutomationState();
  }

  public async triggerTestAutomation(detail: ToolExecutionCompleteDetail): Promise<void> {
    await this.handleToolExecutionComplete(new CustomEvent('mcp:tool-execution-complete', { detail }));
  }

  public async updateAutomationStateOnWindow(): Promise<void> {
    await this.exposeAutomationStateToWindow();
  }

  private setupListeners(): void {
    if (this.eventListener) document.removeEventListener('mcp:tool-execution-complete', this.eventListener);
    this.eventListener = (event: Event) => {
      const customEvent = event as CustomEvent<ToolExecutionCompleteDetail>;
      const batch = activeAutomationBatch();
      if (location.hostname === 'www.google.com' && !batch?.validTurn) return;
      this.pendingCompletions++;
      this.completionQueue = this.completionQueue
        .then(() => (batch?.validTurn && !batch.current ? undefined : this.handleToolExecutionComplete(customEvent)))
        .catch(err => logger.error('[AutomationService] Completion queue error:', err))
        .finally(() => {
          this.pendingCompletions = Math.max(0, this.pendingCompletions - 1);
        });
    };
    document.addEventListener('mcp:tool-execution-complete', this.eventListener);

    if (this.userEditListener) document.removeEventListener('beforeinput', this.userEditListener, true);
    this.userEditListener = (event: Event) => {
      if (
        event.isTrusted &&
        event.target instanceof Element &&
        event.target.closest('textarea, [contenteditable="true"], [role="textbox"]')
      ) {
        if (this.pendingSubmitTimer !== null) {
          record(this.submission, 'draft');
          clearTimeout(this.pendingSubmitTimer);
          this.pendingSubmitTimer = null;
        }
      }
    };
    document.addEventListener('beforeinput', this.userEditListener, true);
  }

  private getAutomationState(): AutomationState | null {
    try {
      const p = useUIStore.getState().preferences;
      return {
        autoInsert: p.autoInsert || false,
        autoSubmit: p.autoSubmit || false,
        autoExecute: p.autoExecute || false,
        autoInsertDelay: p.autoInsertDelay || 0,
        autoSubmitDelay: p.autoSubmitDelay || 0,
        autoExecuteDelay: p.autoExecuteDelay || 0,
        autoDiscovery: p.autoDiscovery !== false,
      };
    } catch (error) {
      logger.error('[AutomationService] Error getting automation state:', error);
      return null;
    }
  }

  private getActiveAdapter() {
    const adapterState = useAdapterStore.getState();
    const reg = adapterState.getActiveAdapter();
    const plugin = reg?.plugin;
    return {
      plugin,
      insertText: plugin?.insertText ? plugin.insertText.bind(plugin) : null,
      attachFile: plugin?.attachFile ? plugin.attachFile.bind(plugin) : null,
      submitForm: plugin?.submitForm ? plugin.submitForm.bind(plugin) : null,
      isReady: !!plugin && reg.status === 'active' && !adapterState.lastAdapterError,
    };
  }

  private async exposeAutomationStateToWindow(): Promise<void> {
    const state = this.getAutomationState();
    if (state) (window as any).__mcpAutomationState = state;
  }

  private async handleToolExecutionComplete(event: CustomEvent<ToolExecutionCompleteDetail>): Promise<void> {
    const detail = event.detail;
    if (!detail) return;
    const trace = deliveries.get(detail);
    try {
      const state = this.getAutomationState();
      if (!state) return;
      await this.exposeAutomationStateToWindow();
      if (state.autoInsert && !detail.skipAutoInsertCheck) {
        const inserted = await this.handleAutoInsert(detail);
        if (inserted && state.autoSubmit) {
          this.submission = trace && { ...trace, attemptId: undefined };
          record(this.submission, 'pending');
          this.scheduleCoalescedSubmit(state.autoSubmitDelay);
        } else {
          record(trace, 'noSubmit');
        }
      } else record(trace, 'noInsert');
    } catch (error) {
      record(trace, 'processingError');
      logger.error('[AutomationService] Error handling tool execution complete:', error);
    }
  }

  private async handleAutoInsert(detail: ToolExecutionCompleteDetail): Promise<boolean> {
    const batch = activeAutomationBatch();
    const trace = deliveries.get(detail);
    const delay = useUIStore.getState().preferences?.autoInsertDelay || 0;
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay * 1000));
    if (detail.skipAutoInsertCheck || (batch?.validTurn && (!batch.current || batch.interrupted))) {
      record(trace, batch && !batch.current ? 'navigation' : 'cancelled');
      return false;
    }

    try {
      const { plugin, insertText, attachFile, isReady } = this.getActiveAdapter();
      if (!isReady || !plugin) {
        record(trace, 'insertError');
        return false;
      }

      if (detail.isFileAttachment && detail.file && attachFile) {
        const outcome = await this.attachFileWithTimeout(attachFile, detail.file, trace);
        if (outcome === 'unknown') return this.reviewAttachment(detail);
        const ok = outcome === 'attached';
        if (ok && detail.confirmationText && insertText) {
          await new Promise(resolve => setTimeout(resolve, 100));
          await insertText(withResultTrailer(detail.confirmationText!, this.trailerDiagnosis(detail)), {
            source: 'tool-result',
          }).catch(err => logger.error('[AutomationService] Error inserting confirmation text:', err));
        }
        return ok;
      }

      if (detail.result && attachFile) {
        const callId = detail.callId ?? 'result';
        const fileName =
          detail.fileName && /^[a-zA-Z0-9_-]{1,60}\.txt$/.test(detail.fileName)
            ? detail.fileName
            : resultFilename(detail.functionName ?? 'mcp', callId);
        tokenLedger.trackPath(globalThis.location?.pathname ?? '');
        const markdown = toResultMarkdown(detail.result, { capScale: tokenLedger.capScale() });
        const full = toResultMarkdown(detail.result, { applyCaps: false });
        const capped = full !== markdown;
        const stub = capped ? null : this.resultDedup.peekStubFor(callId, fileName, markdown);
        let body = stub ?? markdown;
        if (!stub) {
          const delta = this.resultDelta.deltaFor(callId, fileName, markdown);
          if (delta || capped) {
            const stored = resultArtifacts.register(callId, fileName, full);
            body = (delta?.markdown ?? markdown) + fetchHintMarkdown(callId, fileName, stored, capped, full.length);
          }
        }
        const file = new File([body], fileName, { type: 'text/plain' });
        const outcome = await this.attachFileWithTimeout(attachFile, file, trace);
        if (batch?.validTurn && (!batch.current || batch.interrupted)) {
          record(trace, !batch.current ? 'navigation' : 'cancelled');
          return false;
        }
        if (outcome === 'unknown' || (batch?.validTurn && outcome !== 'attached')) {
          if (batch?.validTurn) batch.failed = true;
          return this.reviewAttachment(detail);
        }
        if (outcome === 'attached') {
          if (!stub) {
            if (!capped) this.resultDedup.record(callId, fileName, markdown);
            this.resultDelta.record(callId, fileName, markdown);
          }
          tokenLedger.addChars(body.length);
          if (insertText) {
            await new Promise(resolve => setTimeout(resolve, 100));
            if (batch?.validTurn && !batch.current) return false;
            const inserted = await insertText(
              withResultTrailer(`File attached successfully: ${file.name}`, this.trailerDiagnosis(detail)),
              {
                source: 'tool-result',
              },
            ).catch(err => logger.error('[AutomationService] Error inserting confirmation text:', err));
            record(trace, inserted ? 'inserted' : 'insertError');
            if (batch?.validTurn && !inserted) {
              batch.failed = true;
              return false;
            }
          }
          return true;
        }
      }

      if (detail.result && insertText) {
        const inserted = await insertText(withResultTrailer(detail.result, this.trailerDiagnosis(detail)), {
          source: 'tool-result',
        });
        record(trace, inserted ? 'inserted' : 'insertError');
        return inserted;
      }
      record(trace, 'insertError');
      return false;
    } catch (error) {
      record(trace, 'insertError');
      logger.error('[AutomationService] Error during auto insert:', error);
      return false;
    }
  }

  private scheduleCoalescedSubmit(autoSubmitDelay: number): void {
    if (this.pendingSubmitTimer !== null) {
      clearTimeout(this.pendingSubmitTimer);
      this.pendingSubmitTimer = null;
    } else {
      this.submitDeferStart = Date.now();
    }

    const batch = activeAutomationBatch();
    const trace = this.submission;
    let reportedBusy = false;
    const deadline = this.submitDeferStart + 60_000;
    const check = (graceMs = 800) => {
      if (batch?.validTurn && !batch.current) {
        record(trace, 'navigation');
        return;
      }
      const running = !!document.querySelector('.function-block.exec-running');
      const pending =
        (activeAutomationBatch()?.pending ?? 0) > 0 ||
        ((window as any).__mcpExecPending || 0) > 0 ||
        this.attachInFlight ||
        this.pendingCompletions > 0;
      const streaming = !!document.querySelector('.function-block.function-loading');
      let expected = 0;
      let done = 0;
      document.querySelectorAll('.function-results-panel[data-call-id]').forEach(p => {
        const hasBody = !!p.querySelector('.function-result-success, .function-result-error');
        const block = p.closest('.function-block');
        const active =
          !!block &&
          (block.classList.contains('exec-running') ||
            block.classList.contains('exec-success') ||
            block.classList.contains('exec-error') ||
            block.classList.contains('function-loading'));
        if (hasBody) done++;
        if (active || hasBody) expected++;
      });
      this.pendingSubmitTimer = null;
      const remaining = deadline - Date.now();
      const waiting = running || pending || streaming || done < expected;
      const busy = !waiting && hostBusy();
      if (waiting || busy || this.submitInFlight) {
        if (!reportedBusy && busy) {
          record(trace, 'busy');
          reportedBusy = true;
        }
        if (remaining <= 0) record(trace, 'noSubmit');
        if (remaining > 0) this.pendingSubmitTimer = window.setTimeout(check, Math.min(500, remaining));
        return;
      }
      if (graceMs > 0) {
        // Check at the deadline even when it falls inside the grace period.
        const wait = remaining > 0 ? Math.min(graceMs, remaining) : graceMs;
        this.pendingSubmitTimer = window.setTimeout(() => check(graceMs - wait), wait);
        return;
      }
      if (this.getAutomationState()?.autoSubmit) void this.handleAutoSubmit(trace);
      else record(trace, 'noSubmit');
    };

    const delay = 1000 + autoSubmitDelay * 1000;
    const firstCheck = Math.min(delay, Math.max(0, deadline - Date.now()));
    const delayLeft = delay - firstCheck;
    this.pendingSubmitTimer = window.setTimeout(() => check(delayLeft + 800), firstCheck);
  }

  private trailerDiagnosis(detail: ToolExecutionCompleteDetail): string | undefined {
    const diagnosis = detail.diagnosis?.trim();
    if (!diagnosis || this.trailerDiagnosesSent.has(diagnosis)) return undefined;
    this.trailerDiagnosesSent.add(diagnosis);
    return diagnosis;
  }

  private async runWithTimeout<T>(op: () => Promise<T>, timeoutMs: number, fallback: T, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        op(),
        new Promise<T>(resolve => {
          timer = setTimeout(() => {
            logger.warn(`[AutomationService] ${label} timed out after ${timeoutMs}ms`);
            resolve(fallback);
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private reviewAttachment(detail: ToolExecutionCompleteDetail): false {
    // A previous coalesced send could otherwise include a late attachment.
    if (this.pendingSubmitTimer !== null) {
      clearTimeout(this.pendingSubmitTimer);
      record(this.submission, 'noSubmit');
    }
    this.pendingSubmitTimer = null;
    const message = 'Attachment unconfirmed. Review before sending.';
    const panel = Array.from(document.querySelectorAll('.function-results-panel')).find(
      el => el.getAttribute('data-call-id') === detail.callId,
    );
    const label = panel?.querySelector('.result-label');
    if (label) label.textContent = message;
    else useUIStore.getState().addNotification({ type: 'warning', title: 'Manual review needed', message });
    return false;
  }

  private async attachFileWithTimeout(
    attachFile: (file: File) => Promise<boolean>,
    file: File,
    trace?: Context,
  ): Promise<AttachmentOutcome> {
    const timeoutMs = 15_000;
    if (this.attachInFlight) {
      record(trace, 'unconfirmed');
      return 'unknown';
    }
    const start = performance.now();
    record(trace, 'attachment');
    this.attachInFlight = true;
    const rawOp = Promise.resolve()
      .then(() => attachFile(file))
      .then<AttachmentOutcome>(ok => (ok ? 'attached' : 'failed'))
      .catch((error): AttachmentOutcome => {
        logger.error('[AutomationService] Error calling attachFile:', error);
        return 'failed';
      })
      .finally(() => {
        this.attachInFlight = false;
      });
    const outcome = await this.runWithTimeout(() => rawOp, timeoutMs, 'unknown' as const, `attachFile(${file.name})`);
    record(trace, previews.has(file) ? 'preview' : 'unconfirmed', start);
    return outcome;
  }

  private async handleAutoSubmit(trace?: Context): Promise<void> {
    this.submitInFlight = true;
    try {
      const { plugin, submitForm, isReady } = this.getActiveAdapter();
      if (!isReady || !submitForm) {
        record(trace, 'noSubmit');
        return;
      }
      // Chip-based adapters stage results outside the composer until submit. Text already there belongs to the user.
      const input = plugin?.getChipAnchors?.()?.input;
      if (input && (input instanceof HTMLTextAreaElement ? input.value : input.textContent)?.trim()) {
        record(trace, 'draft');
        return;
      }
      this.trailerDiagnosesSent.clear();
      const start = performance.now();
      const path = location.pathname;
      record(trace, 'submit');
      await this.runWithTimeout(() => submitForm(), 15_000, false, 'submitForm');
      record(trace, path !== location.pathname ? 'navigation' : 'unchecked', start);
    } catch (error) {
      record(trace, 'unchecked');
      logger.error('[AutomationService] Error during auto submit:', error);
    } finally {
      this.submitInFlight = false;
    }
  }
}

export const automationService = AutomationService.getInstance();
export async function initializeAutomationService(): Promise<void> {
  await automationService.initialize();
}
export function cleanupAutomationService(): void {
  automationService.cleanup();
}
export default automationService;
