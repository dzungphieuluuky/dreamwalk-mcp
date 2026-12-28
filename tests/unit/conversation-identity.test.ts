// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AutomationStateMachine } from '../../packages/core-automation/src/automation-machine';
import * as diagnosticsMod from '../../packages/core-automation/src/diagnostics';
import * as executionLedgerMod from '../../chrome-extension/src/background/executionLedger';
import { ResultArtifactStore } from '../../pages/content/src/services/result-artifacts';
import { TokenLedger } from '../../pages/content/src/services/token-ledger';
import { inputChips } from '../../pages/content/src/services/input-chips';
import {
  automationBatch,
  automationMachine,
  cancelAutomation,
  retireAutomationBatch,
} from '../../pages/content/src/services/automation-batch';
import {
  getPreviousExecution,
  storeExecutedFunction,
} from '../../pages/content/src/render_prescript/src/mcpexecute/storage';
import { checkAndDisplayFunctionHistory } from '../../pages/content/src/render_prescript/src/renderer/functionHistory';
import type { AdapterPlugin } from '../../pages/content/src/plugins/adapter-controller';

function setHref(href: string): void {
  const next = new URL(href);
  vi.stubGlobal('location', {
    href: next.href,
    origin: next.origin,
    protocol: next.protocol,
    host: next.host,
    hostname: next.hostname,
    port: next.port,
    pathname: next.pathname,
    search: next.search,
    hash: next.hash,
  });
}

function createMemoryStorage(initial: Record<string, unknown> = {}) {
  const data: Record<string, unknown> = { ...initial };
  const get = vi.fn(async (key?: string | string[] | null) => {
    if (!key) return { ...data };
    if (typeof key === 'string') return { [key]: data[key] };
    const out: Record<string, unknown> = {};
    for (const k of key) out[k] = data[k];
    return out;
  });
  const set = vi.fn(async (items: Record<string, unknown>) => {
    Object.assign(data, items);
  });
  const remove = vi.fn(async (key: string | string[]) => {
    for (const k of Array.isArray(key) ? key : [key]) delete data[k];
  });
  return { data, get, set, remove };
}

function makeFakeAdapter(): AdapterPlugin {
  const input = document.createElement('textarea');
  const form = document.createElement('form');
  form.appendChild(input);
  document.body.appendChild(form);
  return {
    name: 'TestAdapter',
    hostnames: ['www.google.com', 'chatgpt.com'],
    match: () => true,
    isActive: () => true,
    activate: () => {},
    deactivate: () => {},
    getChipAnchors: () => ({ input, container: form, anchor: input }),
  } as unknown as AdapterPlugin;
}

describe('Phase 4 conversation, call, and attempt identity', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    setHref('https://chatgpt.com/c/initial');
    retireAutomationBatch();
    if (automationMachine.activeTurn && !automationMachine.activeTurn.outcome) {
      automationMachine.cancelTurn('user_abort');
    }
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-24T06:00:00.000Z'));
  });

  afterEach(async () => {
    await inputChips.clearPersistedForTests();
    (inputChips as unknown as { chips: unknown[] }).chips = [];
    retireAutomationBatch();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('#12 Conversation key parity', () => {
    it('TokenLedger treats ?utm=1#top as same conversation and Google AI Mode q changes as different conversations', () => {
      const ledger = new TokenLedger();
      ledger.trackPath('https://chatgpt.com/c/one');
      ledger.addText('abcdef');
      ledger.trackPath('https://chatgpt.com/c/one?utm=1#top');
      expect(ledger.totalChars).toBe(6);

      ledger.trackPath('https://www.google.com/search?q=one&udm=50');
      ledger.addText('123456');
      ledger.trackPath('https://www.google.com/search?q=one&udm=50&utm=1#top');
      expect(ledger.totalChars).toBe(6);

      ledger.trackPath('https://www.google.com/search?q=two&udm=50');
      expect(ledger.totalChars).toBe(0);
    });

    it('ResultArtifactStore treats ?utm=1#top as same conversation and Google AI Mode q changes as different conversations', () => {
      const store = new ResultArtifactStore();
      setHref('https://chatgpt.com/c/one');
      store.register('1', 'mcp-1.md', 'chat one');
      setHref('https://chatgpt.com/c/one?utm=1#top');
      expect(store.has('1')).toBe(true);

      setHref('https://www.google.com/search?q=one&udm=50');
      store.register('2', 'mcp-2.md', 'search one');
      setHref('https://www.google.com/search?q=one&udm=50&utm=1#top');
      expect(store.has('2')).toBe(true);

      setHref('https://www.google.com/search?q=two&udm=50');
      expect(store.has('2')).toBe(false);
    });

    it('mcpexecute storage treats ?utm=1#top as same conversation and Google AI Mode q changes as different conversations', () => {
      setHref('https://chatgpt.com/c/one');
      storeExecutedFunction('sample.echo', 'c1', { message: 'hello' }, 'sig-1');
      setHref('https://chatgpt.com/c/one?utm=1#top');
      expect(getPreviousExecution('sample.echo', 'c1', 'sig-1')?.functionName).toBe('sample.echo');

      setHref('https://www.google.com/search?q=one&udm=50');
      storeExecutedFunction('sample.echo', 'c2', { message: 'one' }, 'sig-2');
      setHref('https://www.google.com/search?q=one&udm=50&utm=1#top');
      expect(getPreviousExecution('sample.echo', 'c2', 'sig-2')?.functionName).toBe('sample.echo');

      setHref('https://www.google.com/search?q=two&udm=50');
      expect(getPreviousExecution('sample.echo', 'c2', 'sig-2')).toBeNull();
    });

    it('InputChipManager keeps tool-result chips across ?utm=1#top and discards them on Google AI Mode q switch', () => {
      vi.stubGlobal('CSS', { supports: () => false });
      const adapter = makeFakeAdapter();
      setHref('https://www.google.com/search?q=one&udm=50');
      const captured = inputChips.tryCapture(adapter, '<function_result call_id="1">ok</function_result>', {
        source: 'tool-result',
      });
      expect(captured).toBe(true);
      expect((inputChips as unknown as { chips: unknown[] }).chips).toHaveLength(1);

      setHref('https://www.google.com/search?q=one&udm=50&utm=1#top');
      (inputChips as unknown as { discardStaleResults: () => void }).discardStaleResults();
      expect((inputChips as unknown as { chips: unknown[] }).chips).toHaveLength(1);

      setHref('https://www.google.com/search?q=two&udm=50');
      (inputChips as unknown as { discardStaleResults: () => void }).discardStaleResults();
      expect((inputChips as unknown as { chips: unknown[] }).chips).toHaveLength(0);
    });
  });

  describe('#13 Unified ephemeral promotion (/new -> /c/chat-1)', () => {
    it('AutomationStateMachine promotes /new -> /c/chat-1 without cancelling, and cancels on real switches', () => {
      const machine = new AutomationStateMachine();
      const turn = machine.beginTurn('https://chatgpt.com/new');
      expect(machine.onConversationChange('https://chatgpt.com/c/chat-1')).toBe(false);
      expect(machine.activeTurn?.turnId).toBe(turn.turnId);
      expect(machine.activeTurn?.conversationKey).toBe('https://chatgpt.com/c/chat-1');
      expect(machine.activeTurn?.outcome).toBeUndefined();

      expect(machine.onConversationChange('https://chatgpt.com/c/chat-2')).toBe(true);
      expect(machine.activeTurn?.outcome).toBe('cancelled');
      expect(machine.activeTurn?.reason).toBe('navigation');

      machine.beginTurn('https://chatgpt.com/c/chat-1');
      expect(machine.onConversationChange('https://chatgpt.com/new')).toBe(true);
      expect(machine.activeTurn?.reason).toBe('navigation');

      machine.beginTurn('https://chatgpt.com/new');
      expect(machine.onConversationChange('https://gemini.google.com/app/chat-1')).toBe(true);
      expect(machine.activeTurn?.reason).toBe('navigation');
    });

    it('ResultArtifactStore preserves artifacts across /new -> /c/chat-1 and clears on /c/chat-1 -> /c/chat-2', () => {
      const store = new ResultArtifactStore();
      setHref('https://chatgpt.com/new');
      store.register('10', 'mcp-10.md', 'promoted artifact');

      setHref('https://chatgpt.com/c/chat-1');
      expect(store.has('10')).toBe(true);
      expect(store.getRange('10')?.text).toBe('promoted artifact');

      setHref('https://chatgpt.com/c/chat-2');
      expect(store.has('10')).toBe(false);
      expect(store.size).toBe(0);
    });

    it('TokenLedger preserves chars across /new -> /c/chat-1 and resets on /c/chat-1 -> /c/chat-2 or AI Mode query switch', () => {
      const ledger = new TokenLedger();
      ledger.trackPath('https://chatgpt.com/new');
      ledger.addText('abcdefghij');

      ledger.trackPath('https://chatgpt.com/c/chat-1');
      expect(ledger.totalChars).toBe(10);

      ledger.trackPath('https://chatgpt.com/c/chat-2');
      expect(ledger.totalChars).toBe(0);

      ledger.trackPath('https://www.google.com/search?q=alpha&udm=50');
      ledger.addText('1234');
      ledger.trackPath('https://www.google.com/search?q=beta&udm=50');
      expect(ledger.totalChars).toBe(0);
    });

    it('AutomationBatch stays current across /new -> /c/chat-1 and ignores #hash-only changes for navigation reason', () => {
      setHref('https://chatgpt.com/new');
      const batch = automationBatch();
      expect(batch.current).toBe(true);

      setHref('https://chatgpt.com/c/chat-1');
      expect(batch.current).toBe(true);

      setHref('https://chatgpt.com/c/chat-1#section-2');
      cancelAutomation();
      expect(batch.session?.reason).not.toBe('navigation');
    });
  });

  describe('#15 Call & history identity', () => {
    it('checkAndDisplayFunctionHistory does not match an earlier execution with a different functionName', () => {
      setHref('https://chatgpt.com/c/history-test');
      storeExecutedFunction('sample.alpha', '42', { message: 'same' }, 'shared-sig');

      const blockDiv = document.createElement('div');
      checkAndDisplayFunctionHistory(blockDiv, 'sample.beta', '42', 'shared-sig');
      expect(blockDiv.querySelector('.function-history-panel')).toBeNull();
    });
  });

  describe('#16 Provider-scoped ledger keys & shared dedupe', () => {
    it('computeExecutionKeys scopes fingerprint, callKey, and semanticKey by providerKey', async () => {
      const base = {
        scopeUrl: 'https://chatgpt.com/c/provider-test',
        callId: 'call-1',
        toolName: 'sample.write',
        args: { message: 'hello' },
      };
      const k1 = await executionLedgerMod.computeExecutionKeys({
        ...base,
        providerKey: 'sse:http://127.0.0.1:3006/sse',
      } as Parameters<typeof executionLedgerMod.computeExecutionKeys>[0]);
      const k2 = await executionLedgerMod.computeExecutionKeys({
        ...base,
        providerKey: 'sse:http://127.0.0.1:4000/sse',
      } as Parameters<typeof executionLedgerMod.computeExecutionKeys>[0]);
      const kOmitA = await executionLedgerMod.computeExecutionKeys(base);
      const kOmitB = await executionLedgerMod.computeExecutionKeys(base);

      expect(kOmitA).toEqual(kOmitB);
      expect(k1.fingerprint).not.toBe(k2.fingerprint);
      expect(k1.callKey).not.toBe(k2.callKey);
      expect(k1.semanticKey).not.toBe(k2.semanticKey);
    });

    it('checkExecutionDuplicate returns consistent verdicts and enforces durable unknown protection on manual clicks', async () => {
      const checkExecutionDuplicate = (
        executionLedgerMod as unknown as {
          checkExecutionDuplicate?: (
            ledger: executionLedgerMod.ExecutionLedger,
            keys: executionLedgerMod.ExecutionKeys,
            opts: { mutating: boolean; mode: 'automatic' | 'manual' | 'rerun'; confirmUnknown?: boolean },
          ) => string;
        }
      ).checkExecutionDuplicate;
      expect(typeof checkExecutionDuplicate).toBe('function');

      const storage = createMemoryStorage();
      const ledger = new executionLedgerMod.ExecutionLedger(storage);
      await ledger.ready;

      const kDone = await executionLedgerMod.computeExecutionKeys({
        scopeUrl: 'https://chatgpt.com/c/dedupe',
        callId: 'done-1',
        toolName: 'sample.write',
        args: { message: 'done' },
      });
      const kDoneRepeat = await executionLedgerMod.computeExecutionKeys({
        scopeUrl: 'https://chatgpt.com/c/dedupe',
        callId: 'done-2',
        toolName: 'sample.write',
        args: { message: 'done' },
      });
      const rDone = ledger.claim({ ...kDone, mutating: true, mode: 'automatic', tabId: 1, callId: 'done-1' });
      await ledger.markDispatched(rDone.recordId);
      await ledger.markSettled(rDone.recordId, 'succeeded');

      expect(checkExecutionDuplicate!(ledger, kDone, { mutating: true, mode: 'automatic' })).toBe(
        'duplicate_completed',
      );
      expect(checkExecutionDuplicate!(ledger, kDoneRepeat, { mutating: true, mode: 'automatic' })).toBe(
        'duplicate_repeat',
      );

      const kUnk = await executionLedgerMod.computeExecutionKeys({
        scopeUrl: 'https://chatgpt.com/c/dedupe',
        callId: 'unk-1',
        toolName: 'sample.write',
        args: { message: 'unk' },
      });
      const rUnk = ledger.claim({ ...kUnk, mutating: true, mode: 'automatic', tabId: 1, callId: 'unk-1' });
      await ledger.markDispatched(rUnk.recordId);
      await ledger.markUnknown(rUnk.recordId, 'timeout');

      expect(checkExecutionDuplicate!(ledger, kUnk, { mutating: true, mode: 'automatic' })).toBe('duplicate_unknown');
      expect(checkExecutionDuplicate!(ledger, kUnk, { mutating: true, mode: 'manual', confirmUnknown: false })).toBe(
        'duplicate_unknown',
      );
      expect(checkExecutionDuplicate!(ledger, kUnk, { mutating: true, mode: 'manual', confirmUnknown: true })).toBe(
        'allow',
      );

      const kFresh = await executionLedgerMod.computeExecutionKeys({
        scopeUrl: 'https://chatgpt.com/c/dedupe',
        callId: 'fresh-1',
        toolName: 'sample.write',
        args: { message: 'fresh' },
      });
      expect(checkExecutionDuplicate!(ledger, kFresh, { mutating: true, mode: 'automatic' })).toBe('allow');
    });
  });

  describe('#18 Attempt-bound diagnostics', () => {
    it('renders retries sharing (turnId, callId) as Call 1 · Attempt 1 and Call 1 · Attempt 2 without leaking UUIDs', () => {
      const callLabel = (
        diagnosticsMod as unknown as {
          callLabel?: (turn: diagnosticsMod.Turn, row: diagnosticsMod.StoredTrace) => string;
        }
      ).callLabel;
      expect(typeof callLabel).toBe('function');

      const turnId = crypto.randomUUID();
      const batchId = crypto.randomUUID();
      const callId = crypto.randomUUID();
      const attempt1 = crypto.randomUUID();
      const attempt2 = crypto.randomUUID();
      const otherCallId = crypto.randomUUID();
      const otherAttempt = crypto.randomUUID();

      const baseCtx = {
        turnId,
        batchId,
        adapter: 'ChatGPT' as const,
        connection: 'connected' as const,
        autoExecute: true,
        autoInsert: true,
        autoSubmit: true,
      };
      const mkEvent = (
        seq: number,
        ctx: diagnosticsMod.Context,
        reason: diagnosticsMod.Reason,
      ): diagnosticsMod.StoredTrace => ({
        ...diagnosticsMod.diagnostic(ctx, reason),
        tabId: 1,
        sequence: seq,
        time: Date.now() + seq * 10,
      });

      const events = [
        mkEvent(1, { ...baseCtx, callId, attemptId: attempt1 } as diagnosticsMod.Context, 'candidate'),
        mkEvent(2, { ...baseCtx, callId, attemptId: attempt1 } as diagnosticsMod.Context, 'dispatch'),
        mkEvent(3, { ...baseCtx, callId, attemptId: attempt1 } as diagnosticsMod.Context, 'toolError'),
        mkEvent(4, { ...baseCtx, callId, attemptId: attempt2 } as diagnosticsMod.Context, 'candidate'),
        mkEvent(5, { ...baseCtx, callId, attemptId: attempt2 } as diagnosticsMod.Context, 'dispatch'),
        mkEvent(6, { ...baseCtx, callId, attemptId: attempt2 } as diagnosticsMod.Context, 'response'),
        mkEvent(7, { ...baseCtx, callId: otherCallId, attemptId: otherAttempt } as diagnosticsMod.Context, 'candidate'),
      ];

      const [turn] = diagnosticsMod.turns(events);
      expect(callLabel!(turn, events[0])).toBe('Call 1 · Attempt 1');
      expect(callLabel!(turn, events[3])).toBe('Call 1 · Attempt 2');
      expect(callLabel!(turn, events[6])).toBe('Call 2');

      const out = diagnosticsMod.report(turn, '1.0');
      expect(out).toContain('Call 1 · Attempt 1');
      expect(out).toContain('Call 1 · Attempt 2');
      expect(out).toContain('Call 2');
      expect(out).not.toContain(turnId);
      expect(out).not.toContain(callId);
      expect(out).not.toContain(attempt1);
      expect(out).not.toContain(attempt2);
      expect(out).not.toContain(otherCallId);
      expect(out).not.toContain(otherAttempt);
    });

    it('validate() rejects non-UUID callId and rejects callId on RPC events', () => {
      const turnId = crypto.randomUUID();
      const batchId = crypto.randomUUID();
      const attemptId = crypto.randomUUID();
      const bad = {
        ...diagnosticsMod.diagnostic(
          {
            turnId,
            batchId,
            attemptId,
            adapter: 'ChatGPT',
            connection: 'connected',
            autoExecute: true,
            autoInsert: true,
            autoSubmit: true,
          },
          'candidate',
        ),
        callId: 'not-a-uuid',
      };
      expect(diagnosticsMod.validate(bad)).toBeUndefined();

      const rpcWithCallId = {
        ...diagnosticsMod.diagnostic(
          {
            turnId,
            adapter: 'RPC',
            connection: 'connected',
            autoExecute: null,
            autoInsert: null,
            autoSubmit: null,
          },
          'request',
        ),
        callId: crypto.randomUUID(),
      };
      expect(diagnosticsMod.validate(rpcWithCallId)).toBeUndefined();
    });
  });
});
