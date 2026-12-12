import { submissionStep, CANCELLED, EXPIRED, RESET, type SubmissionState } from '../../../../packages/core-rust/src';
import { resultFile } from '../../../../packages/host-adapters/src/result-attachments';
import { attachResult } from './auto-attach';
import { onGemini } from './gemini-automation';
/**
 * Automation Service for MCP SuperAssistant
 *
 * This service handles the automation features (auto attach, auto submit, auto execute)
 * that were previously part of the legacy adapter system. It integrates with the new
 * Zustand architecture and plugin-based adapter system.
 *
 * Features:
 * - Auto Attach: Upload each tool result as a file
 * - Auto Submit: Automatically submit forms after upload confirmation
 *
 * The service listens for 'mcp:tool-execution-complete' events and performs actions
 * based on the current automation state from the user preferences store.
 */

import {
  automationBatch,
  cancelAutomation,
  composerReady,
  watchUserActions,
  type AutomationBatch,
} from './automation-batch';
import { createLogger } from '@extension/shared/lib/logger';

// Store references for accessing state outside React components

const logger = createLogger('AutomationService');

let storeRefs: {
  getUserPreferences: (() => Promise<any>) | null;
  getCurrentAdapterState: (() => Promise<any>) | null;
} = {
  getUserPreferences: null,
  getCurrentAdapterState: null,
};

// Initialize store access functions
async function initializeStoreAccess() {
  try {
    // Store the store access functions for later use
    storeRefs.getUserPreferences = async () => {
      // Import dynamically to avoid circular dependencies
      const { useUIStore } = await import('../stores/ui.store');
      return useUIStore.getState().preferences;
    };

    storeRefs.getCurrentAdapterState = async () => {
      // Import dynamically to avoid circular dependencies
      const { useAdapterStore } = await import('../stores/adapter.store');
      const adapterState = useAdapterStore.getState();
      const activeAdapterRegistration = adapterState.getActiveAdapter();

      const plugin = activeAdapterRegistration?.plugin;

      return {
        plugin,
        // Bind methods to maintain proper 'this' context
        submitForm: plugin?.submitForm ? plugin.submitForm.bind(plugin) : null,
        isReady: !!plugin && activeAdapterRegistration.status === 'active' && !adapterState.lastAdapterError,
      };
    };

    logger.debug('[AutomationService] Store access functions initialized');
  } catch (error) {
    logger.error('[AutomationService] Error initializing store access:', error);
  }
}

// Type definitions for automation events
export interface ToolExecutionCompleteDetail {
  result?: string;
  isFileAttachment?: boolean;
  file?: File;
  fileName?: string;
  confirmationText?: string;
  skipAutoInsertCheck?: boolean;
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
  autoDiscovery: boolean; // Auto-run discovery meta-tools (get_tool_schema/tool_lookup) even when autoExecute is off
}

/**
 * Automation Service Class
 * Handles all automation logic for MCP tool execution results
 */
export class AutomationService {
  private static instance: AutomationService | null = null;
  private isInitialized = false;
  private eventListener: ((event: Event) => void) | null = null;
  private unwatch?: () => void;

  private constructor() {}

  /**
   * Get the singleton instance of AutomationService
   */
  public static getInstance(): AutomationService {
    if (!AutomationService.instance) {
      AutomationService.instance = new AutomationService();
    }
    return AutomationService.instance;
  }

  /**
   * Initialize the automation service
   * Sets up event listeners and integrates with the store system
   */
  public async initialize(): Promise<void> {
    if (this.isInitialized) {
      logger.debug('[AutomationService] Already initialized, skipping');
      return;
    }

    logger.debug('[AutomationService] Initializing automation service');

    // Initialize store access functions
    await initializeStoreAccess();

    // Set up event listener for tool execution completion
    this.setupToolExecutionListener();

    if (!onGemini) this.unwatch = watchUserActions();

    // Expose initial automation state to window for render_prescript access
    await this.exposeAutomationStateToWindow();

    this.isInitialized = true;
    logger.debug('[AutomationService] Automation service initialized successfully');
  }

  /**
   * Clean up the automation service
   * Removes event listeners and cleans up resources
   */
  public cleanup(): void {
    if (!this.isInitialized) {
      return;
    }

    logger.debug('[AutomationService] Cleaning up automation service');

    // Remove DOM event listener
    if (this.eventListener) {
      document.removeEventListener('mcp:tool-execution-complete', this.eventListener);
      this.eventListener = null;
    }

    this.unwatch?.();
    this.isInitialized = false;
    logger.debug('[AutomationService] Automation service cleaned up');
  }

  /**
   * Set up the main event listener for tool execution completion
   */
  private setupToolExecutionListener(): void {
    // Remove existing listener if any
    if (this.eventListener) {
      document.removeEventListener('mcp:tool-execution-complete', this.eventListener);
    }

    // Create new event listener
    this.eventListener = (event: Event) => {
      this.handleToolExecutionComplete(event as CustomEvent<ToolExecutionCompleteDetail>);
    };

    // Add event listener to document
    document.addEventListener('mcp:tool-execution-complete', this.eventListener);
    logger.debug('[AutomationService] Tool execution event listener registered');
  }

  private handleToolExecutionComplete(event: CustomEvent<ToolExecutionCompleteDetail>): Promise<void> {
    const detail = event.detail;
    if (!detail || detail.skipAutoInsertCheck) return Promise.resolve();
    // Reserve the write before the first await. A prior submit timer may already be due.
    const batch = automationBatch();
    if (batch.interrupted) return Promise.resolve();
    batch.pending++;
    batch.revision++;
    clearTimeout(batch.timer);
    batch.writes = batch.writes
      .then(async () => {
        const settings = await this.getAutomationState();
        if (!batch.current || !settings?.autoInsert) return;
        if (settings.autoInsertDelay) await this.wait(settings.autoInsertDelay * 1000);
        const state = await this.waitForAdapter(batch);
        if (!state || !batch.current) return;
        const latest = await this.getAutomationState();
        if (!latest?.autoInsert || !batch.current || batch.interrupted) return;
        batch.adapter = state.plugin;
        const file = detail.file ?? (detail.result && resultFile(detail.result, detail.callId));
        if (!file) throw Error('Missing tool result');
        if (
          !(await attachResult(
            state.plugin,
            file,
            () => batch.current && !batch.interrupted && !batch.failed,
            undefined,
            onGemini,
          ))
        ) {
          throw Error('File attachment failed or was not confirmed');
        }
        batch.files.push(file.name);
        if (latest.autoSubmit) this.scheduleSubmit(batch, latest.autoSubmitDelay);
      })
      .catch(error => {
        batch.failed = true;
        logger.error('Automatic delivery stopped. Check the draft before sending.', error);
      })
      .finally(() => {
        batch.pending--;
      });
    return batch.writes;
  }

  private wait(ms: number) {
    return new Promise<void>(resolve => window.setTimeout(resolve, ms));
  }

  private async waitForAdapter(batch: AutomationBatch) {
    // Retry only readiness checks. Repeating an insert or send can duplicate it.
    const deadline = Date.now() + 15000;
    while (batch.current && !batch.interrupted && Date.now() < deadline) {
      const state = await storeRefs.getCurrentAdapterState?.();
      if (state?.isReady && state.plugin && (!state.plugin.getChipAnchors || state.plugin.getChipAnchors())) {
        if (batch.adapter && state.plugin !== batch.adapter) throw Error('Active adapter changed');
        return state;
      }
      await this.wait(250);
    }
    if (batch.current && !batch.interrupted) throw Error('Composer unavailable');
  }

  private scheduleSubmit(batch: AutomationBatch, delay: number) {
    clearTimeout(batch.timer);
    const revision = batch.revision;
    const current = () => batch.current && !batch.interrupted && !batch.failed && revision === batch.revision;
    const timer: SubmissionState = {};
    const schedule = (ms: number) => {
      batch.timer = window.setTimeout(() => {
        check().catch(error => {
          batch.failed = true;
          logger.error('Automatic submission stopped. Check the draft before sending.', error);
        });
      }, ms);
    };
    const check = async () => {
      if (!current()) return;
      const settings = await this.getAutomationState();
      const state = await storeRefs.getCurrentAdapterState?.();
      if (!current() || !settings || !state || state.plugin !== batch.adapter) return;
      const busy = batch.busy;
      const remaining = submissionStep(timer, {
        enabled: settings.autoSubmit && settings.autoInsert,
        interrupted: !!document.querySelector('#mcp-input-chips-host')?.shadowRoot?.querySelector('.chip'),
        busy,
        complete: batch.files.length > 0,
        ready: !busy && state.isReady && composerReady(state.plugin, batch.files),
        delayMs: delay * 1000,
      });
      if (remaining === CANCELLED) return;
      // Fail-open hard cap (original semantics): submit anyway once the wait
      // expires instead of abandoning a delivered result in the composer.
      if (remaining === RESET) return schedule(250);
      if (remaining > 0) return schedule(Math.min(250, remaining));
      // Claim the batch before invoking the adapter, even if the host later rejects the click.
      cancelAutomation();
      if (!(await state.submitForm?.())) throw Error('Host rejected submission');
    };
    schedule(1000);
  }

  /**
   * Get current automation state from user preferences store
   */
  private async getAutomationState(): Promise<AutomationState | null> {
    try {
      // Access the user preferences using the store reference
      if (!storeRefs.getUserPreferences) {
        logger.error('[AutomationService] Store access not initialized');
        return null;
      }

      const preferences = await storeRefs.getUserPreferences();

      // Extract automation settings from preferences
      return {
        autoInsert: preferences.autoInsert || false,
        autoSubmit: preferences.autoSubmit || false,
        autoExecute: preferences.autoExecute || false,
        autoInsertDelay: preferences.autoInsertDelay || 0,
        autoSubmitDelay: preferences.autoSubmitDelay || 0,
        autoExecuteDelay: preferences.autoExecuteDelay || 0,
        autoDiscovery: preferences.autoDiscovery !== false, // Default true when unset
      };
    } catch (error) {
      logger.error('[AutomationService] Error getting automation state:', error);
      return null;
    }
  }

  /**
   * Check if automation service is initialized
   */
  public isServiceInitialized(): boolean {
    return this.isInitialized;
  }

  /**
   * Get current automation state (public method for external access)
   */
  public async getCurrentAutomationState(): Promise<AutomationState | null> {
    return await this.getAutomationState();
  }

  /**
   * Force trigger automation for testing/debugging purposes
   */
  public async triggerTestAutomation(detail: ToolExecutionCompleteDetail): Promise<void> {
    logger.debug('[AutomationService] Triggering test automation');
    await this.handleToolExecutionComplete(new CustomEvent('mcp:tool-execution-complete', { detail }));
  }

  /**
   * Expose current automation state to window object for access by render_prescript
   */
  private async exposeAutomationStateToWindow(): Promise<void> {
    try {
      const automationState = await this.getAutomationState();
      if (automationState) {
        (window as any).__mcpAutomationState = automationState;
        logger.debug('[AutomationService] Exposed automation state to window:', automationState);
      }
    } catch (error) {
      logger.error('[AutomationService] Error exposing automation state to window:', error);
    }
  }

  /**
   * Update automation state on window object when preferences change
   */
  public async updateAutomationStateOnWindow(): Promise<void> {
    await this.exposeAutomationStateToWindow();
  }
}

// Export singleton instance
export const automationService = AutomationService.getInstance();

// Export initialization function for easy setup
export async function initializeAutomationService(): Promise<void> {
  await automationService.initialize();
}

// Export cleanup function
export function cleanupAutomationService(): void {
  automationService.cleanup();
}

// Default export for convenience
export default automationService;

// Development utilities
if (typeof window !== 'undefined' && process.env.NODE_ENV === 'development') {
  // Expose automation service for debugging
  (window as any).__automationService = {
    service: automationService,
    getState: async () => await automationService.getCurrentAutomationState(),
    testAutoInsert: async (text: string) => {
      return automationService.triggerTestAutomation({
        result: text,
        isFileAttachment: false,
        skipAutoInsertCheck: false,
      });
    },
    testAutoSubmit: async () => {
      return automationService.triggerTestAutomation({
        result: 'Test result for auto submit',
        isFileAttachment: false,
        skipAutoInsertCheck: true, // Force insert so submit can run
      });
    },
    testFileAttachment: async (fileName: string = 'test.txt', content: string = 'Test file content') => {
      const file = new File([content], fileName, { type: 'text/plain' });
      return automationService.triggerTestAutomation({
        isFileAttachment: true,
        file,
        fileName,
        confirmationText: `File ${fileName} attached successfully`,
        skipAutoInsertCheck: false,
      });
    },
  };

  logger.debug('[AutomationService] Debug utilities exposed on window.__automationService');
}
