// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeclarativeHostAdapter } from '../../pages/content/src/plugins/adapters/declarative.adapter';
import {
  AIStudioAdapter,
  ChatGPTAdapter,
  ClaudeAdapter,
  DeepSeekAdapter,
  GitHubCopilotAdapter,
  GrokAdapter,
  KimiAdapter,
  MistralAdapter,
  OpenRouterAdapter,
  PerplexityAdapter,
  QwenAdapter,
  SITE_PROFILES,
  T3ChatAdapter,
  ZAdapter,
} from '../../pages/content/src/plugins/adapters/site-profiles';
import {
  clearAllStreamTimers,
  completedStreams,
  monitorNode,
  recordCompletedStream,
  streamingLastUpdated,
  streamingObservers,
  streamingTimers,
  updateQueue,
} from '../../pages/content/src/render_prescript/src/observer/streamObserver';
import {
  startDirectMonitoring,
  stopDirectMonitoring,
} from '../../pages/content/src/render_prescript/src/observer/mutationObserver';
import { resetDomHubForTests } from '../../pages/content/src/core/dom-hub';
import { CONFIG } from '../../pages/content/src/render_prescript/src/core/config';
import {
  armManualInteraction,
  checkMcpClientReady,
  handleDuplicateLedgerError,
} from '../../pages/content/src/render_prescript/src/renderer/executionRunner';
import { isAutomationArmed, automationMachine } from '../../pages/content/src/services/automation-batch';
import {
  CANCELLED,
  EXPIRED,
  RESET,
  isWasmLoaded,
  lcsTable,
  parseTurnCalls,
  stableHash,
  submissionStep,
} from '../../packages/core-rust/src';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  stopDirectMonitoring();
  clearAllStreamTimers();
  streamingObservers.forEach(observer => observer.disconnect());
  streamingObservers.clear();
  completedStreams.clear();
  streamingLastUpdated.clear();
  updateQueue.clear();
  document.body.innerHTML = '';
});

describe('Step 4A: site-profiles.ts adapter unification', () => {
  const ADAPTER_CLASSES = [
    ['chatgpt', ChatGPTAdapter],
    ['aistudio', AIStudioAdapter],
    ['perplexity', PerplexityAdapter],
    ['grok', GrokAdapter],
    ['qwen', QwenAdapter],
    ['deepseek', DeepSeekAdapter],
    ['openrouter', OpenRouterAdapter],
    ['kimi', KimiAdapter],
    ['claude', ClaudeAdapter],
    ['ghcopilot', GitHubCopilotAdapter],
    ['z', ZAdapter],
    ['mistral', MistralAdapter],
    ['t3chat', T3ChatAdapter],
  ] as const;

  it('exports all 14 declarative adapters (including gemini) with matching names, hostnames, and SITE_PROFILES parity', () => {
    expect(Object.keys(SITE_PROFILES)).toHaveLength(14);

    const names = new Set<string>();
    const allHostnames = new Set<string>();

    for (const [key, AdapterClass] of ADAPTER_CLASSES) {
      const profile = SITE_PROFILES[key];
      const instance = new AdapterClass();

      expect(instance).toBeInstanceOf(DeclarativeHostAdapter);
      expect(AdapterClass.name).toBe(profile.name);
      expect(instance.name).toBe(profile.name);
      expect(instance.version).toBe(profile.version);
      expect(instance.hostnames).toEqual(profile.hostnames);

      expect(names.has(instance.name)).toBe(false);
      names.add(instance.name);

      for (const h of instance.hostnames) {
        const keyStr = String(h);
        expect(allHostnames.has(keyStr)).toBe(false);
        allHostnames.add(keyStr);
      }
    }
  });
});

describe('Step 4B: consolidated streaming watchdog and MutationObserver', () => {
  const makePre = (text: string): HTMLPreElement => {
    const pre = document.createElement('pre');
    pre.textContent = text;
    document.body.appendChild(pre);
    return pre;
  };

  it('creates at most 1 shared 1s setInterval for multiple monitored blocks and clears it when all complete', () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');

    const pre1 = makePre('{"type":"function_call_start","name":"a"}');
    const pre2 = makePre('{"type":"function_call_start","name":"b"}');
    const pre3 = makePre('{"type":"function_call_start","name":"c"}');

    monitorNode(pre1, 'shared-1');
    monitorNode(pre2, 'shared-2');
    monitorNode(pre3, 'shared-3');

    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(streamingTimers.size).toBe(3);
    const sharedHandle = streamingTimers.get('shared-1');
    expect(streamingTimers.get('shared-2')).toBe(sharedHandle);
    expect(streamingTimers.get('shared-3')).toBe(sharedHandle);

    recordCompletedStream('shared-1');
    expect(clearIntervalSpy).toHaveBeenCalledTimes(0);
    expect(streamingTimers.size).toBe(2);

    recordCompletedStream('shared-2');
    expect(clearIntervalSpy).toHaveBeenCalledTimes(0);
    expect(streamingTimers.size).toBe(1);

    recordCompletedStream('shared-3');
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
    expect(streamingTimers.size).toBe(0);
  });

  it('creates 0 extra MutationObservers when direct monitoring is active and routes mutations via notifyMonitoredMutation', async () => {
    vi.useFakeTimers();
    resetDomHubForTests();
    const OriginalMutationObserver = globalThis.MutationObserver;
    let observerCount = 0;

    class CountingMutationObserver extends OriginalMutationObserver {
      constructor(cb: MutationCallback) {
        observerCount++;
        super(cb);
      }
    }

    const prevEnable = CONFIG.enableDirectMonitoring;
    const prevProcess = window._processUpdateQueue;
    CONFIG.enableDirectMonitoring = true;
    globalThis.MutationObserver = CountingMutationObserver;

    const queued: string[] = [];
    window._processUpdateQueue = vi.fn(() => {
      for (const id of updateQueue.keys()) queued.push(id);
      updateQueue.clear();
    });

    try {
      startDirectMonitoring();
      expect(observerCount).toBe(1);

      const pre = makePre('{"type":"function_call_start","name":"sample.echo","call_id":1}');
      monitorNode(pre, 'consolidated-block-1');

      // Zero additional MutationObserver instances created
      expect(observerCount).toBe(1);
      expect(streamingObservers.has('consolidated-block-1')).toBe(true);

      // Mutate node inside monitored subtree — document observer notifies streamObserver
      pre.textContent =
        '{"type":"function_call_start","name":"sample.echo","call_id":1}\n{"type":"parameter","key":"x","value":"1"}';
      await Promise.resolve();
      vi.advanceTimersByTime(50);

      expect(window._processUpdateQueue).toHaveBeenCalledTimes(1);
      expect(queued).toContain('consolidated-block-1');

      // Disconnect removes registration without throwing
      streamingObservers.get('consolidated-block-1')!.disconnect();
    } finally {
      stopDirectMonitoring();
      resetDomHubForTests();
      CONFIG.enableDirectMonitoring = prevEnable;
      globalThis.MutationObserver = OriginalMutationObserver;
      window._processUpdateQueue = prevProcess;
    }
  });
});

describe('Step 4C: executionRunner shared helpers', () => {
  it('checks mcpClient readiness accurately', () => {
    expect(checkMcpClientReady(null)).toBe('Error: mcpClient not found');
    expect(checkMcpClientReady({ isReady: () => false, callTool: async () => ({}) })).toBe(
      'Error: MCP client not ready',
    );
    expect(checkMcpClientReady({ isReady: () => true, callTool: async () => ({}) })).toBeNull();
  });

  it('arms manual interaction and clears googleRequest.restored flag', () => {
    const clearSpy = vi.spyOn(automationMachine.breaker, 'clearEditLoop');
    const request = { restored: true };
    armManualInteraction(request);

    expect(isAutomationArmed()).toBe(true);
    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(request.restored).toBe(false);
  });

  it('handles duplicate_completed, duplicate_unknown, and unrelated errors uniformly', () => {
    const fnBlock = document.createElement('div');
    fnBlock.className = 'function-block exec-running';
    const button = document.createElement('button');
    const liveRegion = document.createElement('div');
    const resultsPanel = document.createElement('div');
    const showBanner = vi.fn();
    const armConfirm = vi.fn();
    const onCompleted = vi.fn();
    const onUnknown = vi.fn();

    const baseOpts = {
      fnBlock,
      button,
      liveRegion,
      resultsPanel,
      isAutomated: false,
      isDuplicateCompleted: (m: string) => /Already executed:/i.test(m),
      isDuplicateUnknown: (m: string) => /Execution outcome unknown:/i.test(m),
      showBanner,
      armConfirm,
      onCompleted,
      onUnknown,
    };

    expect(handleDuplicateLedgerError({ control: 'other error' }, baseOpts)).toBe(false);

    expect(handleDuplicateLedgerError({ control: '', code: 'duplicate_completed' }, baseOpts)).toBe(true);
    expect(fnBlock.dataset.ledgerStatus).toBe('succeeded');
    expect(fnBlock.classList.contains('exec-running')).toBe(false);
    expect(onCompleted).toHaveBeenCalledTimes(1);
    expect(showBanner).toHaveBeenCalledWith(fnBlock, 'completed', 'Already executed — use Run again to rerun');

    fnBlock.classList.add('exec-running');
    expect(handleDuplicateLedgerError({ control: 'Execution outcome unknown: x' }, baseOpts)).toBe(true);
    expect(fnBlock.dataset.ledgerStatus).toBe('unknown');
    expect(fnBlock.classList.contains('exec-running')).toBe(false);
    expect(resultsPanel.style.display).toBe('none');
    expect(onUnknown).toHaveBeenCalledTimes(1);
    expect(armConfirm).toHaveBeenCalledWith(button, fnBlock, liveRegion);

    showBanner.mockClear();
    armConfirm.mockClear();
    expect(
      handleDuplicateLedgerError({ control: '', code: 'duplicate_unknown' }, { ...baseOpts, isAutomated: true }),
    ).toBe(true);
    expect(armConfirm).not.toHaveBeenCalled();
    expect(showBanner).toHaveBeenCalledWith(
      fnBlock,
      'warning',
      'Outcome unknown — check side effects before rerunning',
    );
  });
});

describe('Step 4D: pure TypeScript core-rust parity', () => {
  it('never loads WebAssembly', () => {
    expect(isWasmLoaded()).toBe(false);
  });

  it('matches scan.rs parseTurnCalls behavior for fences, CDATA, duplicate attributes, and streaming truncation', () => {
    // Fences ignored unless includeFenced is true
    const fenced =
      '~~~xml\n<mcp_call id="a" tool="b"><args>{"x":1}</args></mcp_call>\n~~~\n<mcp_call id="c" id="d" tool="x">';
    expect(parseTurnCalls(fenced)).toEqual([{ id: '', tool: '', status: 'malformed' }]);
    expect(parseTurnCalls(fenced, { includeFenced: true })).toEqual([
      { id: 'a', tool: 'b', status: 'complete', args: { x: 1 } },
      { id: '', tool: '', status: 'malformed' },
    ]);

    // Escaped quotes & CDATA never complete prematurely while streaming
    for (const body of ['{"x":"\\"</args>🦀"}', '<![CDATA[{"x":"</args>"}]]>']) {
      const full = `<mcp_call id='a' tool="t"><args>${body}</args></mcp_call>`;
      for (let end = 0; end <= full.length; end++) {
        const parsed = parseTurnCalls(full.slice(0, end));
        expect(parsed.some(c => c.status === 'complete')).toBe(end === full.length);
      }
    }
  });

  it('computes exact LCS DP table matching lib.rs', () => {
    const table = lcsTable(['a', 'b', 'c'], ['b', 'a', 'c']);
    // 4 x 4 table:
    // (0,0)=2 (ac or bc), (1,0)=2 (bc), (2,2)=1 (c), (3,3)=0
    expect(table).toBeInstanceOf(Uint32Array);
    expect(table.length).toBe(16);
    expect(table[0]).toBe(2);
    expect(table[1 * 4 + 0]).toBe(2);
    expect(table[2 * 4 + 2]).toBe(1);
    expect(table[3 * 4 + 3]).toBe(0);
  });

  it('computes stableHash and submissionStep consistently', () => {
    expect(stableHash('')).toBe('cbf29ce484222325');
    expect(
      submissionStep(
        {},
        { enabled: false, interrupted: false, busy: false, complete: true, ready: true, delayMs: 0 },
        0,
      ),
    ).toBe(CANCELLED);
    expect(
      submissionStep({}, { enabled: true, interrupted: false, busy: true, complete: true, ready: true, delayMs: 0 }, 0),
    ).toBe(RESET);
    expect(
      submissionStep(
        { waitingSince: 0 },
        { enabled: true, interrupted: false, busy: false, complete: true, ready: false, delayMs: 0 },
        60_000,
      ),
    ).toBe(EXPIRED);
    expect(
      submissionStep(
        {},
        {
          enabled: true,
          interrupted: false,
          busy: false,
          complete: true,
          ready: true,
          quietRemaining: 250,
          delayMs: 100,
        },
        0,
      ),
    ).toBe(250);
  });
});
