// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { McpCallError } from '../../packages/core-protocol/src/call-error';
import { ToolResultError } from '../../pages/content/src/types/mcp';
import { armAutomationSession, disarmAutomationSession } from '../../pages/content/src/services/automation-batch';
import { updateHistoryPanel } from '../../pages/content/src/render_prescript/src/renderer/functionHistory';
import type { ExecutedFunction } from '../../pages/content/src/render_prescript/src/mcpexecute/storage';

const flushAsync = async () => {
  await Promise.resolve();
  await new Promise(resolve => setTimeout(resolve, 20));
};

function mountHistoryCard(overrides: Partial<ExecutedFunction> = {}) {
  const fnBlock = document.createElement('div');
  fnBlock.className = 'function-block';
  const historyPanel = document.createElement('div');
  historyPanel.className = 'function-history-panel';
  fnBlock.append(historyPanel);
  document.body.append(fnBlock);

  const executionData: ExecutedFunction = {
    functionName: 'sample.fail',
    callId: 'rerun-1',
    params: { path: '/tmp/foo.ts' },
    contentSignature: 'sig-1',
    executedAt: Date.now() - 1000,
    ...overrides,
  };

  return { fnBlock, historyPanel, executionData };
}

function clickRunAgain(historyPanel: HTMLElement) {
  const btn = historyPanel.querySelector<HTMLButtonElement>('.function-reexecute-button');
  if (!btn) throw new Error('Run again button not found');
  btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  return btn;
}

describe('updateHistoryPanel Run again failure completion', () => {
  let events: CustomEvent<Record<string, any>>[];
  let listener: (ev: Event) => void;

  beforeEach(() => {
    document.body.innerHTML = '';
    events = [];
    listener = (ev: Event) => events.push(ev as CustomEvent<Record<string, any>>);
    document.addEventListener('mcp:tool-execution-complete', listener);
    armAutomationSession();
  });

  afterEach(() => {
    document.removeEventListener('mcp:tool-execution-complete', listener);
    disarmAutomationSession();
    vi.restoreAllMocks();
  });

  it('dispatches mcp:tool-execution-complete with filePath for ToolResultError', async () => {
    const { historyPanel, executionData } = mountHistoryCard({
      functionName: 'dreamwalk.edit',
      callId: 'edit-42',
      params: { path: '/tmp/foo.ts' },
    });
    const mcpClient = {
      isReady: () => true,
      callTool: vi.fn().mockRejectedValue(new ToolResultError('target not found')),
    };

    updateHistoryPanel(historyPanel, executionData, mcpClient);
    clickRunAgain(historyPanel);
    await flushAsync();

    expect(mcpClient.callTool).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(1);
    const detail = events[0].detail;
    expect(detail.isError).toBe(true);
    expect(detail.callId).toBe('edit-42');
    expect(detail.functionName).toBe('dreamwalk.edit');
    expect(detail.fileName).toContain('-FAILED-');
    expect(detail.result).toContain('<function_result call_id="edit-42">');
    expect(detail.result).toContain('ERROR:');
    expect(detail.filePath).toBe('/tmp/foo.ts');
  });

  it('dispatches mcp:tool-execution-complete for generic errors (e.g., disabled tool)', async () => {
    const { historyPanel, executionData } = mountHistoryCard({
      functionName: 'sample.echo',
      callId: 'echo-111',
      params: { message: 'hello' },
    });
    const mcpClient = {
      isReady: () => true,
      callTool: vi.fn().mockRejectedValue(new Error('Tool "sample.echo" is disabled.')),
    };

    updateHistoryPanel(historyPanel, executionData, mcpClient);
    clickRunAgain(historyPanel);
    await flushAsync();

    expect(events).toHaveLength(1);
    const detail = events[0].detail;
    expect(detail.isError).toBe(true);
    expect(detail.fileName).toContain('-FAILED-');
    expect(detail.result).toContain('ERROR:');
    expect(detail.result).toContain('disabled');
  });

  it.each(['approval_required', 'policy_denied'] as const)(
    'omits filePath on %s McpCallError completion',
    async code => {
      const { historyPanel, executionData } = mountHistoryCard({
        functionName: 'dreamwalk.sh',
        callId: `guard-${code}`,
        params: { path: '/tmp/secret.ts' },
      });
      const mcpClient = {
        isReady: () => true,
        callTool: vi.fn().mockRejectedValue(new McpCallError(code, 'Blocked by guardrail')),
      };

      updateHistoryPanel(historyPanel, executionData, mcpClient);
      clickRunAgain(historyPanel);
      await flushAsync();

      expect(events).toHaveLength(1);
      const detail = events[0].detail;
      expect(detail.isError).toBe(true);
      expect(detail.filePath).toBeUndefined();
    },
  );

  it.each(['duplicate_completed', 'duplicate_unknown'] as const)(
    'does not dispatch completion on %s McpCallError',
    async code => {
      const { historyPanel, executionData } = mountHistoryCard({
        callId: `dup-${code}`,
      });
      const mcpClient = {
        isReady: () => true,
        callTool: vi.fn().mockRejectedValue(new McpCallError(code, 'Duplicate ledger entry')),
      };

      updateHistoryPanel(historyPanel, executionData, mcpClient);
      clickRunAgain(historyPanel);
      await flushAsync();

      expect(mcpClient.callTool).toHaveBeenCalledTimes(1);
      expect(events).toHaveLength(0);
    },
  );

  it('does not dispatch completion if resultsPanel is disconnected before rejection resolves', async () => {
    const { fnBlock, historyPanel, executionData } = mountHistoryCard({
      callId: 'detached-1',
    });
    let rejectCall!: (err: unknown) => void;
    const mcpClient = {
      isReady: () => true,
      callTool: vi.fn(
        () =>
          new Promise((_, reject) => {
            rejectCall = reject;
          }),
      ),
    };

    updateHistoryPanel(historyPanel, executionData, mcpClient);
    clickRunAgain(historyPanel);
    await Promise.resolve();

    const resultsPanel = fnBlock.querySelector('.function-results-panel');
    expect(resultsPanel).not.toBeNull();
    resultsPanel!.remove();

    rejectCall(new ToolResultError('failed after detach'));
    await flushAsync();

    expect(events).toHaveLength(0);
  });
});
