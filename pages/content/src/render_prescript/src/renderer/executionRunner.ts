import type { CallErrorCode } from '../../../../../../packages/core-protocol/src/call-error';
import { record, type Context } from '../../../services/diagnostics';
import { armAutomationSession, automationMachine } from '../../../services/automation-batch';

export type ManualApprovalMode = 'manual' | 'rerun';

export interface McpClientLike {
  isReady?: () => boolean;
  resolveToolName?: (name: string, trace?: Context) => string;
  prepareToolArgs?: (toolName: string, args: Record<string, unknown>) => Record<string, unknown>;
  callTool: (
    toolName: string,
    parameters: Record<string, any>,
    callId: string,
    options: Record<string, any>,
  ) => Promise<any>;
}

export function checkMcpClientReady(mcpClient: McpClientLike | null | undefined, trace?: Context): string | null {
  if (!mcpClient) {
    if (trace) record(trace, 'offline');
    return 'Error: mcpClient not found';
  }
  if (!mcpClient.isReady || !mcpClient.isReady()) {
    if (trace) record(trace, 'offline');
    return 'Error: MCP client not ready';
  }
  return null;
}

export function armManualInteraction(googleRequest?: { restored: boolean } | null, anchor?: Element | null): void {
  armAutomationSession(undefined, anchor);
  automationMachine.breaker.clearEditLoop();
  if (googleRequest) googleRequest.restored = false;
}

export async function mintManualApprovalToken(
  toolName: string,
  args: Record<string, any>,
  mode: ManualApprovalMode,
  confirmUnknown: boolean,
): Promise<string | undefined> {
  if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) return undefined;
  try {
    const minted = await chrome.runtime.sendMessage({
      type: 'mcp:mint-manual-approval',
      payload: {
        toolName,
        args,
        mode,
        ...(confirmUnknown ? { confirmUnknown: true } : {}),
      },
    });
    return minted?.ok && typeof minted.token === 'string' ? minted.token : undefined;
  } catch {
    return undefined;
  }
}

export type InvokeToolCallResult = { stale: true } | { stale: false; toolName: string; result: any };

export async function invokeToolCall(opts: {
  mcpClient: McpClientLike;
  functionName: string;
  parameters: Record<string, any>;
  callId: string;
  isAutomated: boolean;
  mode: ManualApprovalMode;
  confirmUnknown: boolean;
  trace?: Context;
  signal?: AbortSignal;
  isStale?: () => boolean;
  beforeCall?: () => boolean;
}): Promise<InvokeToolCallResult> {
  const { mcpClient, functionName, parameters, callId, isAutomated, mode, confirmUnknown, trace, isStale, beforeCall } =
    opts;
  const toolName = isAutomated ? functionName : (mcpClient.resolveToolName?.(functionName, trace) ?? functionName);
  const effectiveParams = mcpClient.prepareToolArgs?.(toolName, parameters) ?? parameters;
  const manualApprovalToken = !isAutomated
    ? await mintManualApprovalToken(toolName, effectiveParams, mode, confirmUnknown)
    : undefined;
  if (isStale?.()) return { stale: true };
  if (beforeCall && !beforeCall()) return { stale: true };
  const result = await mcpClient.callTool(toolName, effectiveParams, callId, {
    automated: isAutomated,
    signal: opts.signal,
    manualApprovalToken,
    executionMode: isAutomated ? 'automatic' : mode,
    ...(confirmUnknown ? { confirmUnknown: true } : {}),
    trace,
  });
  return { stale: false, toolName, result };
}

export interface DuplicateLedgerErrorOpts {
  fnBlock: HTMLElement | null;
  button: HTMLButtonElement;
  liveRegion?: HTMLElement | null;
  resultsPanel: HTMLElement;
  isAutomated: boolean;
  isDuplicateCompleted: (msg: string) => boolean;
  isDuplicateUnknown: (msg: string) => boolean;
  showBanner: (fnBlock: Element | null | undefined, kind: 'completed' | 'warning', text: string) => void;
  armConfirm: (btn: HTMLButtonElement, fnBlock: Element | null | undefined, liveRegion?: HTMLElement | null) => void;
  onCompleted?: () => void;
  onUnknown?: () => void;
}

export function handleDuplicateLedgerError(
  errInfo: { control: string; code?: CallErrorCode },
  opts: DuplicateLedgerErrorOpts,
): boolean {
  const { code, control } = errInfo;
  const {
    fnBlock,
    button,
    liveRegion,
    resultsPanel,
    isAutomated,
    isDuplicateCompleted,
    isDuplicateUnknown,
    showBanner,
    armConfirm,
    onCompleted,
    onUnknown,
  } = opts;

  if (code === 'duplicate_completed' || (!code && isDuplicateCompleted(control))) {
    if (fnBlock) {
      fnBlock.dataset.ledgerStatus = 'succeeded';
      fnBlock.classList.remove('exec-running');
    }
    onCompleted?.();
    showBanner(fnBlock, 'completed', 'Already executed — use Run again to rerun');
    return true;
  }

  if (code === 'duplicate_unknown' || (!code && isDuplicateUnknown(control))) {
    if (fnBlock) {
      fnBlock.dataset.ledgerStatus = 'unknown';
      fnBlock.classList.remove('exec-running');
    }
    onUnknown?.();
    resultsPanel.style.display = 'none';
    if (!isAutomated) {
      armConfirm(button, fnBlock, liveRegion);
    } else {
      showBanner(fnBlock, 'warning', 'Outcome unknown — check side effects before rerunning');
    }
    return true;
  }

  return false;
}
