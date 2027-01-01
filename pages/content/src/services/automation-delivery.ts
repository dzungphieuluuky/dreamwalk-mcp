import { toolCapability } from '../../../../packages/core-protocol/src/tool-identity';
import type { RecoveryFailureKind } from '../../../../packages/core-parser/src/self-reflection';
import type { Nudge } from './result-trailer';
import type { HashlineEditSummaryBoundary } from './result-markdown';

export type AttachmentOutcome = 'attached' | 'failed' | 'unknown';

export interface ToolExecutionCompleteDetail {
  result?: string;
  isError?: boolean;
  isFileAttachment?: boolean;
  file?: File;
  fileName?: string;
  confirmationText?: string;
  skipAutoInsertCheck?: boolean;
  forceManualInsert?: boolean;
  diagnosis?: string;
  nudge?: Nudge;
  callId?: string;
  functionName?: string;
  filePath?: string;
  errorCode?: string;
  isAutomated?: boolean;
  recoveryEligible?: boolean;
  recoveryKind?: RecoveryFailureKind;
  editSummaryBoundary?: HashlineEditSummaryBoundary;
  shellSummaryBoundary?: { headerEnd: number; exitCode: 0 };
  onDeliveryResult?: (inserted: boolean) => void;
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

export function isEditToolName(name?: string): boolean {
  return Boolean(name) && (toolCapability(name!) === 'edit' || /(?:^|\.)edit_file$/.test(name!));
}

export function isReadToolName(name?: string): boolean {
  return Boolean(name) && (toolCapability(name!) === 'read' || /(?:^|\.)read_file$/.test(name!));
}

export const USER_TURN_SELECTOR = [
  '[data-message-author-role="user"]',
  '[data-content-search-unit-key$=":user"]',
  '[data-turn-role="User"]',
  '[data-testid="user-message"]',
  'user-query',
].join(',');

export function countUserTurns(): number {
  try {
    return document.querySelectorAll(USER_TURN_SELECTOR).length;
  } catch {
    return 0;
  }
}

export function getComposerInput(plugin?: {
  getChipAnchors?: () => { input?: HTMLElement | null } | null;
}): HTMLElement | null {
  try {
    const anchored = plugin?.getChipAnchors?.()?.input;
    if (anchored) return anchored;
  } catch {
    // fallback below
  }
  return document.querySelector<HTMLElement>(
    '#prompt-textarea, textarea[placeholder], form textarea, [contenteditable="true"], [role="textbox"]',
  );
}

export function isComposerClear(
  plugin?: { getChipAnchors?: () => { input?: HTMLElement | null } | null },
  expectedText = '',
): boolean {
  const input = getComposerInput(plugin);
  if (!input?.isConnected) return false;
  const text =
    input instanceof HTMLTextAreaElement || input instanceof HTMLInputElement ? input.value : input.textContent;
  if (expectedText ? text !== expectedText : text?.trim()) return false;
  const form = input.closest('form');
  if (form) {
    const fileInput = form.querySelector<HTMLInputElement>('input[type="file"]');
    if (fileInput && (fileInput.value || (fileInput.files && fileInput.files.length > 0))) return false;
    if (form.querySelector('.chip')) return false;
  }
  return true;
}
