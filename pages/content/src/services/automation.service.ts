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
  private userEditSeq = 0;
  private pendingSubmitTimer: number | null = null;
  private submitDeferStart = 0;
  private submitInFlight = false;
  private attachInFlight = false;
  private attachOpSeq = 0;
  private pendingCompletions = 0;
  private capRetryUsed = false;
  private resubmitPendingDetail: ToolExecutionCompleteDetail | null = null;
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
    this.attachInFlight = false;
    this.pendingCompletions = 0;
    this.resubmitPendingDetail = null;
    this.trailerDiagnosesSent.clear();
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
      this.pendingCompletions++;
      this.completionQueue = this.completionQueue
        .then(() => this.handleToolExecutionComplete(customEvent))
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
        this.userEditSeq++;
        if (this.pendingSubmitTimer !== null) {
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
    try {
      const state = this.getAutomationState();
      if (!state) return;
      await this.exposeAutomationStateToWindow();
      if (state.autoInsert && !detail.skipAutoInsertCheck) {
        const inserted = await this.handleAutoInsert(detail);
        if (inserted && state.autoSubmit) {
          this.scheduleCoalescedSubmit(detail, state.autoSubmitDelay);
        }
      }
    } catch (error) {
      logger.error('[AutomationService] Error handling tool execution complete:', error);
    }
  }

  private async handleAutoInsert(detail: ToolExecutionCompleteDetail): Promise<boolean> {
    const delay = useUIStore.getState().preferences?.autoInsertDelay || 0;
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay * 1000));
    if (detail.skipAutoInsertCheck) return false;

    try {
      const { plugin, insertText, attachFile, isReady } = this.getActiveAdapter();
      if (!isReady || !plugin) return false;

      if (detail.isFileAttachment && detail.file && attachFile) {
        const ok = await this.attachFileWithTimeout(attachFile, detail.file);
        if (ok && detail.confirmationText && insertText) {
          await new Promise(resolve => setTimeout(resolve, 100));
          await insertText(withResultTrailer(detail.confirmationText!, this.trailerDiagnosis(detail)), {
            source: 'tool-result',
          }).catch(err => logger.error('[AutomationService] Error inserting confirmation text:', err));
        }
        return ok;
      }

      if (detail.result && attachFile) {
        try {
          const callId = detail.callId ?? 'result';
          const fileName = detail.fileName && /^[a-zA-Z0-9_-]{1,60}\.txt$/.test(detail.fileName)
            ? detail.fileName
            : resultFilename(detail.functionName ?? 'mcp', callId);
          tokenLedger.trackPath(globalThis.location?.pathname ?? '');
          const markdown = toResultMarkdown(detail.result, { capScale: tokenLedger.capScale() });
          const stub = this.resultDedup.peekStubFor(callId, fileName, markdown);
          let body = stub ?? markdown;
          if (!stub) {
            const delta = this.resultDelta.deltaFor(callId, fileName, markdown);
            const full = toResultMarkdown(detail.result, { applyCaps: false });
            if (delta) {
              const stored = resultArtifacts.register(callId, fileName, full);
              body = `${delta.markdown}${fetchHintMarkdown(callId, fileName, stored, stored.length < full.length, full.length)}`;
            } else if (full.length > markdown.length) {
              const stored = resultArtifacts.register(callId, fileName, full);
              body = `${markdown}${fetchHintMarkdown(callId, fileName, stored, true, full.length)}`;
            }
          }
          const file = new File([body], fileName, { type: 'text/plain' });
          if (await this.attachFileWithTimeout(attachFile, file)) {
            if (!stub) {
              this.resultDedup.record(callId, fileName, markdown);
              this.resultDelta.record(callId, fileName, markdown);
            }
            tokenLedger.addChars(body.length);
            if (insertText) {
              await new Promise(resolve => setTimeout(resolve, 100));
              await insertText(withResultTrailer(`File attached successfully: ${file.name}`, this.trailerDiagnosis(detail)), {
                source: 'tool-result',
              }).catch(err => logger.error('[AutomationService] Error inserting confirmation text:', err));
            }
            return true;
          }
        } catch (err) {
          logger.error('[AutomationService] Error calling attachFile:', err);
        }
        if (insertText) {
          return await insertText(withResultTrailer(detail.result, this.trailerDiagnosis(detail)), {
            source: 'tool-result',
          });
        }
        return false;
      }

      if (detail.result && insertText) {
        return await insertText(withResultTrailer(detail.result, this.trailerDiagnosis(detail)), {
          source: 'tool-result',
        });
      }
      return false;
    } catch (error) {
      logger.error('[AutomationService] Error during auto insert:', error);
      return false;
    }
  }

  private scheduleCoalescedSubmit(
    detail: ToolExecutionCompleteDetail,
    autoSubmitDelay: number,
    preserveCapState = false,
  ): void {
    if (this.pendingSubmitTimer !== null) {
      clearTimeout(this.pendingSubmitTimer);
      this.pendingSubmitTimer = null;
    } else if (!preserveCapState) {
      this.submitDeferStart = Date.now();
      this.capRetryUsed = false;
    }

    const check = () => {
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
      const deferredTooLong = Date.now() - this.submitDeferStart > 60000;
      if ((running || pending || streaming || done < expected || hostBusy() || this.submitInFlight) && !deferredTooLong) {
        this.pendingSubmitTimer = window.setTimeout(check, 500);
        return;
      }
      this.pendingSubmitTimer = null;
      void this.handleAutoSubmit(detail, deferredTooLong);
    };

    this.pendingSubmitTimer = window.setTimeout(check, 1000 + (autoSubmitDelay || 0) * 1000);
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

  private async attachFileWithTimeout(
    attachFile: (file: File) => Promise<boolean>,
    file: File,
    timeoutMs = 15_000,
  ): Promise<boolean> {
    if (this.attachInFlight) return false;
    const opId = ++this.attachOpSeq;
    this.attachInFlight = true;
    const rawOp = Promise.resolve()
      .then(() => attachFile(file))
      .finally(() => {
        if (this.attachOpSeq === opId) this.attachInFlight = false;
      });
    try {
      return await this.runWithTimeout(() => rawOp, timeoutMs, false, `attachFile(${file.name})`);
    } finally {
      if (this.attachOpSeq === opId) this.attachInFlight = false;
    }
  }

  private async handleAutoSubmit(detail: ToolExecutionCompleteDetail, triggeredByCap = false): Promise<boolean> {
    if (this.submitInFlight) {
      this.resubmitPendingDetail = detail;
      return false;
    }
    const editSeqAtStart = this.userEditSeq;
    this.submitInFlight = true;
    let submitted = false;
    let abortedByUserEdit = false;
    try {
      this.trailerDiagnosesSent.clear();
      const { plugin, submitForm, isReady } = this.getActiveAdapter();
      if (!isReady || !plugin || !submitForm) return false;
      await new Promise(resolve => setTimeout(resolve, 800));
      if (this.userEditSeq !== editSeqAtStart) {
        abortedByUserEdit = true;
        return false;
      }
      if (
        !triggeredByCap &&
        (this.attachInFlight ||
          this.pendingCompletions > 0 ||
          (activeAutomationBatch()?.pending ?? 0) > 0 ||
          hostBusy())
      ) {
        this.resubmitPendingDetail = detail;
        return false;
      }
      submitted = await this.runWithTimeout(() => submitForm(), 15_000, false, 'submitForm');
      return submitted;
    } catch (error) {
      logger.error('[AutomationService] Error during auto submit:', error);
      return false;
    } finally {
      this.submitInFlight = false;
      const pending = this.resubmitPendingDetail;
      if (abortedByUserEdit) {
        this.resubmitPendingDetail = null;
      } else if (pending && this.isInitialized) {
        this.resubmitPendingDetail = null;
        this.scheduleCoalescedSubmit(pending, 0);
      } else if (triggeredByCap && !submitted && !this.capRetryUsed && this.isInitialized) {
        this.capRetryUsed = true;
        this.scheduleCoalescedSubmit(detail, 1, true);
      }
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
