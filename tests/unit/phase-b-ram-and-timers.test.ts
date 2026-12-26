// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ResultDedup } from '../../pages/content/src/services/result-markdown';
import * as functionBlockMod from '../../pages/content/src/render_prescript/src/renderer/functionBlock';
import * as streamObserverMod from '../../pages/content/src/render_prescript/src/observer/streamObserver';
import * as mutationObserverMod from '../../pages/content/src/render_prescript/src/observer/mutationObserver';
import { inputChips } from '../../pages/content/src/services/input-chips';
import { AutomationService } from '../../pages/content/src/services/automation.service';

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (window as any).navigation;
  functionBlockMod.renderedFunctionBlocks.clear();
  streamObserverMod.clearAllStreamTimers();
  streamObserverMod.streamingObservers.forEach(observer => observer.disconnect());
  streamObserverMod.streamingObservers.clear();
  streamObserverMod.completedStreams.clear();
  streamObserverMod.streamingLastUpdated.clear();
  document.body.innerHTML = '';
  try {
    await inputChips.clearPersistedForTests();
  } catch {
    // ignore teardown issues if DOM was already cleared
  }
});

describe('Phase B: RAM bounds, detached DOM pruning, idle timers, and lazy WASM', () => {
  describe('Hash-only ResultDedup', () => {
    it('deduplicates 50 distinct 10 KB bodies, ignores isError, and keeps serialized store < 8 KB', () => {
      const dedup = new ResultDedup();
      const bodies: string[] = [];

      for (let i = 0; i < 50; i++) {
        const prefix = `result-${String(i).padStart(3, '0')}:`;
        const body = prefix + 'a'.repeat(10_240 - prefix.length);
        bodies.push(body);
        expect(dedup.stubFor(`call-${i}`, `out-${i}.md`, body)).toBeNull();
      }

      // Duplicate detection via peekStubFor (non-mutating) and stubFor
      const targetBody = bodies[12]!;
      const expectedStub =
        '# Tool result\n\nDuplicate of `out-12.md` (call_id call-12) — ' +
        'identical content delivered earlier in this chat; refer to that attachment.\n';

      expect(dedup.peekStubFor('call-99', 'out-99.md', targetBody)).toBe(expectedStub);
      expect(dedup.stubFor('call-100', 'out-100.md', targetBody)).toBe(expectedStub);

      // Same filename returns null (not treated as a duplicate of itself)
      expect(dedup.peekStubFor('call-12', 'out-12.md', targetBody)).toBeNull();

      // Error results are always exempt from duplicate stubbing and recording
      expect(dedup.peekStubFor('call-err-1', 'err-1.md', targetBody, true)).toBeNull();
      expect(dedup.stubFor('call-err-2', 'err-2.md', targetBody, true)).toBeNull();
      const errorBody = 'fatal: unique error payload ' + 'e'.repeat(1024);
      dedup.record('call-err-3', 'err-3.md', errorBody, true);
      expect(dedup.peekStubFor('call-err-4', 'err-4.md', errorBody, false)).toBeNull();

      // Internal store must not retain raw body strings (50 * 10 KB would be > 500 KB)
      const serialized = JSON.stringify([...(dedup as any).seen.values()]);
      expect(serialized.length).toBeLessThan(8192);
    });
  });

  describe('Detached DOM pruning & bounded stream Maps', () => {
    it('pruneDetachedFunctionBlocks removes disconnected entries, clears _mcpSource, and keeps connected ones', () => {
      const pruneDetachedFunctionBlocks = (functionBlockMod as Record<string, any>).pruneDetachedFunctionBlocks;
      expect(typeof pruneDetachedFunctionBlocks).toBe('function');

      const connected = document.createElement('div') as HTMLDivElement & { _mcpSource?: HTMLElement };
      const connectedSource = document.createElement('pre');
      connected._mcpSource = connectedSource;
      document.body.appendChild(connected);

      const detached1 = document.createElement('div') as HTMLDivElement & { _mcpSource?: HTMLElement };
      detached1._mcpSource = document.createElement('pre');

      const detached2 = document.createElement('div') as HTMLDivElement & { _mcpSource?: HTMLElement };
      detached2._mcpSource = document.createElement('pre');

      functionBlockMod.renderedFunctionBlocks.set('connected-1', connected);
      functionBlockMod.renderedFunctionBlocks.set('detached-1', detached1);
      functionBlockMod.renderedFunctionBlocks.set('detached-2', detached2);

      const prunedCount = pruneDetachedFunctionBlocks();

      expect(prunedCount).toBe(2);
      expect(functionBlockMod.renderedFunctionBlocks.has('connected-1')).toBe(true);
      expect(functionBlockMod.renderedFunctionBlocks.has('detached-1')).toBe(false);
      expect(functionBlockMod.renderedFunctionBlocks.has('detached-2')).toBe(false);
      expect(detached1._mcpSource).toBeUndefined();
      expect(detached2._mcpSource).toBeUndefined();
      expect(connected._mcpSource).toBe(connectedSource);

      connected.remove();
    });

    it('caps completedStreams and streamingLastUpdated at <= 200 and evicts oldest entries first', () => {
      const mod = streamObserverMod as Record<string, any>;
      expect(typeof mod.recordCompletedStream).toBe('function');
      expect(typeof mod.touchStreamUpdated).toBe('function');

      const total = 260;
      for (let i = 0; i < total; i++) {
        const blockId = `block-${i}`;
        mod.recordCompletedStream(blockId);
        mod.touchStreamUpdated(blockId, 1000 + i);
      }

      expect(streamObserverMod.completedStreams.size).toBeLessThanOrEqual(200);
      expect(streamObserverMod.streamingLastUpdated.size).toBeLessThanOrEqual(200);

      // Oldest entries must be evicted; newest entries must remain
      expect(streamObserverMod.completedStreams.has('block-0')).toBe(false);
      expect(streamObserverMod.completedStreams.has('block-59')).toBe(false);
      expect(streamObserverMod.completedStreams.has(`block-${total - 1}`)).toBe(true);

      expect(streamObserverMod.streamingLastUpdated.has('block-0')).toBe(false);
      expect(streamObserverMod.streamingLastUpdated.has('block-59')).toBe(false);
      expect(streamObserverMod.streamingLastUpdated.has(`block-${total - 1}`)).toBe(true);
    });
  });

  describe('Per-block streaming timer tracking and cleanup', () => {
    const makeAssistantPre = (text: string): HTMLPreElement => {
      const assistant = document.createElement('div');
      assistant.setAttribute('data-message-author-role', 'assistant');
      const pre = document.createElement('pre');
      pre.textContent = text;
      assistant.appendChild(pre);
      document.body.appendChild(assistant);
      return pre;
    };

    const INCOMPLETE_JSONL = [
      '{"type":"function_call_start","name":"sample.echo","call_id":1}',
      '{"type":"parameter","key":"message","value":"hello"}',
    ].join('\n');
    const COMPLETE_JSONL = `${INCOMPLETE_JSONL}\n{"type":"function_call_end","call_id":1}`;

    it('registers timer while streaming and clears timer + observer upon completion', () => {
      vi.useFakeTimers();
      const pre = makeAssistantPre(INCOMPLETE_JSONL);

      expect(functionBlockMod.renderFunctionCall(pre, { current: false })).toBe(true);
      const blockId = pre.getAttribute('data-block-id')!;

      streamObserverMod.monitorNode(pre, blockId);
      expect(streamObserverMod.streamingTimers.has(blockId)).toBe(true);
      expect(streamObserverMod.streamingObservers.has(blockId)).toBe(true);
      const observer = streamObserverMod.streamingObservers.get(blockId)!;
      const disconnectSpy = vi.spyOn(observer, 'disconnect');

      pre.textContent = COMPLETE_JSONL;
      expect(functionBlockMod.renderFunctionCall(pre, { current: false })).toBe(true);

      expect(streamObserverMod.completedStreams.has(blockId)).toBe(true);
      expect(streamObserverMod.streamingTimers.has(blockId)).toBe(false);
      expect(streamObserverMod.streamingObservers.has(blockId)).toBe(false);
      expect(disconnectSpy).toHaveBeenCalledTimes(1);
    });

    it('does not create timer or observer for an already-complete block', () => {
      vi.useFakeTimers();
      const pre = makeAssistantPre(COMPLETE_JSONL);

      expect(functionBlockMod.renderFunctionCall(pre, { current: false })).toBe(true);
      const blockId = pre.getAttribute('data-block-id')!;

      expect(streamObserverMod.completedStreams.has(blockId)).toBe(true);
      streamObserverMod.monitorNode(pre, blockId);
      expect(streamObserverMod.streamingTimers.size).toBe(0);
      expect(streamObserverMod.streamingObservers.size).toBe(0);
    });

    it('stopDirectMonitoring clears all active streaming timers', () => {
      vi.useFakeTimers();
      const pre1 = makeAssistantPre(INCOMPLETE_JSONL);
      const pre2 = makeAssistantPre(INCOMPLETE_JSONL);
      streamObserverMod.monitorNode(pre1, 'block-timer-1');
      streamObserverMod.monitorNode(pre2, 'block-timer-2');
      expect(streamObserverMod.streamingTimers.size).toBe(2);

      mutationObserverMod.stopDirectMonitoring();
      expect(streamObserverMod.streamingTimers.size).toBe(0);
      expect(streamObserverMod.streamingObservers.size).toBe(0);
    });

    it('clears and deletes timer on next 1s tick when monitored node is removed from DOM', () => {
      vi.useFakeTimers();
      const pre = makeAssistantPre(INCOMPLETE_JSONL);
      streamObserverMod.monitorNode(pre, 'block-removed-1');
      expect(streamObserverMod.streamingTimers.has('block-removed-1')).toBe(true);

      pre.remove();
      vi.advanceTimersByTime(1000);
      expect(streamObserverMod.streamingTimers.has('block-removed-1')).toBe(false);
    });

    it('does not mark multi-call block complete until all segments complete', () => {
      vi.useFakeTimers();
      const seg0Complete = [
        '{"type":"function_call_start","name":"sample.one","call_id":1}',
        '{"type":"parameter","key":"a","value":"1"}',
        '{"type":"function_call_end","call_id":1}',
      ].join('\n');
      const seg1Incomplete = [
        '{"type":"function_call_start","name":"sample.two","call_id":2}',
        '{"type":"parameter","key":"b","value":"2"}',
      ].join('\n');
      const seg1End = '{"type":"function_call_end","call_id":2}';

      const pre = makeAssistantPre(`${seg0Complete}\n${seg1Incomplete}`);
      expect(functionBlockMod.renderFunctionCall(pre, { current: false })).toBe(true);
      const blockId = pre.getAttribute('data-block-id')!;

      streamObserverMod.monitorNode(pre, blockId);
      expect(streamObserverMod.completedStreams.has(blockId)).toBe(false);
      expect(streamObserverMod.streamingTimers.has(blockId)).toBe(true);

      pre.textContent = `${seg0Complete}\n${seg1Incomplete}\n${seg1End}`;
      expect(functionBlockMod.renderFunctionCall(pre, { current: false })).toBe(true);
      expect(streamObserverMod.completedStreams.has(blockId)).toBe(true);
      expect(streamObserverMod.streamingTimers.has(blockId)).toBe(false);
      expect(streamObserverMod.streamingObservers.has(blockId)).toBe(false);
    });

    it('removes dead resync exports/globals and still queues streaming updates', async () => {
      vi.useFakeTimers();
      expect('resyncWithOriginalContent' in streamObserverMod).toBe(false);
      expect('resyncingBlocks' in streamObserverMod).toBe(false);
      expect((window as any).resyncingBlocks).toBeUndefined();

      const blockId = 'block-queue-1';
      const pre = makeAssistantPre(INCOMPLETE_JSONL);
      const originalProcess = window._processUpdateQueue;
      const queued: Array<[string, HTMLElement]> = [];
      window._processUpdateQueue = vi.fn(() => {
        for (const entry of streamObserverMod.updateQueue.entries()) {
          queued.push(entry);
        }
        streamObserverMod.updateQueue.clear();
      });

      try {
        streamObserverMod.monitorNode(pre, blockId);

        // Mutate monitored <pre>; MutationObserver delivers in a microtask and scheduleWork uses setTimeout(cb, 16)
        pre.textContent = `${INCOMPLETE_JSONL}\n{"type":"parameter","key":"extra","value":"world"}`;
        await Promise.resolve();
        vi.advanceTimersByTime(50);

        expect(window._processUpdateQueue).toHaveBeenCalledTimes(1);
        expect(queued).toContainEqual([blockId, pre]);
      } finally {
        window._processUpdateQueue = originalProcess;
        streamObserverMod.updateQueue.delete(blockId);
      }
    });
  });

  describe('Idle watchdog & Navigation API zero-polling', () => {
    it('stops InputChipManager watchdog interval after chips are cleared', () => {
      vi.useFakeTimers();
      vi.stubGlobal('CSS', { supports: () => false });
      const mgr = inputChips as any;

      const input = document.createElement('textarea');
      const container = document.createElement('div');
      container.appendChild(input);
      document.body.appendChild(container);

      const adapter = {
        getChipAnchors: () => ({ input, container }),
        insertText: async () => true,
      };

      const captured = inputChips.tryCapture(adapter as any, 'hello chip', { source: 'capture' });
      expect(captured).toBe(true);
      expect(mgr.watchdog).not.toBeNull();

      // Clear all chips and advance one watchdog tick (800ms+)
      mgr.chips = [];
      vi.advanceTimersByTime(850);

      expect(mgr.watchdog).toBeNull();
      container.remove();
    });

    it('uses currententrychange listener instead of setInterval when window.navigation is available', () => {
      vi.useFakeTimers();
      const addEventListener = vi.fn();
      const removeEventListener = vi.fn();
      (window as any).navigation = { addEventListener, removeEventListener };

      const service = AutomationService.getInstance() as any;
      service.stopNavPoll();
      service.startNavPoll();

      expect(addEventListener).toHaveBeenCalledWith('currententrychange', expect.any(Function));
      expect(service.navPollTimer).toBeNull();

      service.stopNavPoll();
      expect(removeEventListener).toHaveBeenCalledWith('currententrychange', expect.any(Function));
    });

    it('falls back to navPollTimer setInterval when window.navigation is absent', () => {
      vi.useFakeTimers();
      delete (window as any).navigation;

      const service = AutomationService.getInstance() as any;
      service.stopNavPoll();
      service.startNavPoll();

      expect(service.navPollTimer).not.toBeNull();

      service.stopNavPoll();
      expect(service.navPollTimer).toBeNull();
    });
  });

  describe('Lazy WASM threshold', () => {
    it('does not load WASM for small inputs, then loads it above the 16 KB threshold', async () => {
      vi.resetModules();
      const coreRust = await import('../../packages/core-rust/src/index');
      const isWasmLoaded = (coreRust as Record<string, any>).isWasmLoaded;
      expect(typeof isWasmLoaded).toBe('function');

      const { jsonObjects, callGroups, parameterScanner, toolHash } = coreRust;

      expect(jsonObjects('{"a":1}')).toEqual(['{"a":1}']);
      expect(
        callGroups([
          { parsed: { type: 'function_call_start', call_id: 1 } },
          { parsed: { type: 'function_call_end', call_id: 1 } },
        ]),
      ).toHaveLength(1);
      expect(parameterScanner('<parameter name="x">hi</parameter>', true)(0)).toBeGreaterThan(0);
      expect(toolHash('{"name":"demo"}')).toMatch(/^[0-9a-f]{16}$/);

      expect(isWasmLoaded()).toBe(false);

      const largePayload = '{"a":"' + 'x'.repeat(20_000) + '"}';
      expect(jsonObjects(largePayload)).toEqual([largePayload]);
      expect(isWasmLoaded()).toBe(true);
    });
  });
});
