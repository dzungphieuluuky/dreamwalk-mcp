// @vitest-environment jsdom
import * as fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMetricsCollector, estimateTokens } from '../../scripts/proxy/metrics.mjs';
import { buildChartSeries, selectWindow } from '../../scripts/proxy/dashboard/dashboard-model.mjs';
import * as ledgerMod from '../../pages/content/src/services/token-ledger';
import { MetricsObserver } from '../../pages/content/src/services/metrics-observer';
import type { DomHubEvent, DomHubOptions } from '../../pages/content/src/core/dom-hub';

const estimateTextTokens = (ledgerMod as unknown as { estimateTextTokens?: (s: string) => number }).estimateTextTokens;

describe('Token accounting hardening invariants (#1–#3, fast-check)', () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('#1 property: estimateTextTokens satisfies zero, bounds, monotonicity, sub-additivity, and content ordering', () => {
    expect(typeof estimateTextTokens).toBe('function');
    expect(estimateTextTokens!('')).toBe(0);
    fc.assert(
      fc.property(fc.string({ maxLength: 120 }), fc.string({ maxLength: 120 }), (a, b) => {
        const ta = estimateTextTokens!(a);
        const tb = estimateTextTokens!(b);
        const tab = estimateTextTokens!(a + b);
        if (a.length > 0) expect(ta).toBeGreaterThanOrEqual(1);
        expect(ta).toBeGreaterThanOrEqual(Math.ceil(a.length / 4));
        expect(ta).toBeLessThanOrEqual(Math.ceil(a.length / 1.5));
        expect(tab).toBeGreaterThanOrEqual(Math.max(ta, tb));
        expect(tab).toBeLessThanOrEqual(ta + tb);
      }),
      { numRuns: 150 },
    );
    const prose = 'hello world simple english words '.repeat(4);
    const code = '{"a":[1,2,3],"b":{"x":true,"y":null}};'.repeat(3).slice(0, prose.length);
    const cjk = '日本語のテキスト計算確認'.repeat(12).slice(0, prose.length);
    expect(estimateTextTokens!(prose)).toBeLessThan(estimateTextTokens!(code));
    expect(estimateTextTokens!(code)).toBeLessThan(estimateTextTokens!(cjk));
  });

  it('#1 TokenLedger.anchorContextTokens re-anchors capScale to host context and resets on path change', () => {
    const ledger = new ledgerMod.TokenLedger() as ledgerMod.TokenLedger & { anchorContextTokens?: (n: number) => void };
    expect(typeof ledger.anchorContextTokens).toBe('function');
    ledger.trackPath('/prompts/conv-1');
    ledger.anchorContextTokens!(150_000);
    expect(ledger.capScale()).toBe(0.25);
    ledger.trackPath('/prompts/conv-2');
    expect(ledger.capScale()).toBe(1);
  });

  it('keeps raw tool traffic out of every model total, even across bucket boundaries', () => {
    let now = 1_700_000_000_000;
    const collector = createMetricsCollector({ now: () => now, tickMs: 0 });
    try {
      collector.onRpcEnd({
        method: 'tools/call',
        name: 'dreamwalk.read',
        args: { path: 'private' },
        response: { result: { content: [{ type: 'text', text: 'x'.repeat(600) }] } },
      });
      const before = collector.snapshot();
      expect(before.totals.outputTokensEst).toBeGreaterThan(0);
      expect(before.totals.totalTokensEst).toBe(0);
      expect(selectWindow(before, '1m').current.totalTokensEst).toBe(0);

      now += 15_000;
      collector.onClientMetrics({
        kind: 'delivery',
        rawChars: 120,
        deliveredChars: 60,
        estInputTokens: 40,
        estRawTokens: 55,
      });
      collector.onClientMetrics({ kind: 'llm_turn', estOutputTokens: 8, ttftMs: 50 });
      const snap = collector.snapshot();
      expect(snap.totals.totalTokensEst).toBe(48);
      expect(snap.totals.tokensSavedEst).toBe(15);
      for (const range of ['session', '1m', '5m']) {
        const window = selectWindow(snap, range);
        expect(window.current.totalTokensEst).toBe(48);
        expect(
          buildChartSeries(window, 'tokens').points.reduce((n: number, point: { total: number }) => n + point.total, 0),
        ).toBe(48);
      }
    } finally {
      collector.close();
    }
  });

  it('uses content-aware estimates for known text in the conversation ledger', () => {
    const ledger = new ledgerMod.TokenLedger();
    ledger.addText('日本語'.repeat(20));
    expect(ledger.estimatedTokens).toBe(40);
    ledger.reset();
    ledger.addText('word'.repeat(20));
    expect(ledger.estimatedTokens).toBe(20);
  });

  it('#2 property: non-tool RPCs add 0 tokens, and delivered + llm never double-counts raw output or tool input args', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 30, max: 3000 }),
        fc.integer({ min: 0, max: 3000 }),
        fc.integer({ min: 0, max: 500 }),
        (rawChars, extraDelivered, llmOut) => {
          const deliveredChars = Math.min(rawChars, extraDelivered);
          const collector = createMetricsCollector({ now: () => 1_700_000_000_000, tickMs: 0 });
          try {
            // Non-tool RPC (tools/list) must contribute 0 tokens.
            collector.onRpcEnd({
              method: 'tools/list',
              name: 'tools/list',
              durationMs: 5,
              response: { result: { tools: 'x'.repeat(2000) } },
            });
            expect(collector.snapshot().totals.outputTokensEst).toBe(0);

            collector.onRpcEnd({
              method: 'tools/call',
              name: 'dreamwalk.read',
              durationMs: 4,
              args: { path: 'a'.repeat(300) },
              response: { result: { content: [{ type: 'text', text: 'r'.repeat(rawChars) }] } },
            });
            collector.onClientMetrics({ kind: 'delivery', site: 'gemini.google.com', rawChars, deliveredChars });
            collector.onClientMetrics({
              kind: 'llm_turn',
              site: 'gemini.google.com',
              ttftMs: 100,
              generationMs: 200,
              estOutputTokens: llmOut,
              tokensPerSec: 10,
            });

            const snap = collector.snapshot();
            const deliveredTok = estimateTokens(deliveredChars);
            const savedTok = Math.max(0, estimateTokens(rawChars) - deliveredTok);
            expect(snap.totals.deliveredTokensEst).toBe(deliveredTok);
            expect(snap.totals.tokensSavedEst).toBe(savedTok);
            expect(snap.totals.totalTokensEst).toBe(deliveredTok + llmOut);
            const series = buildChartSeries(selectWindow(snap, 'session'), 'tokens');
            expect(series.points[0].total).toBe(deliveredTok + llmOut);
          } finally {
            collector.close();
          }
        },
      ),
      { numRuns: 50 },
    );
  });

  it('#3 MetricsObserver strips .function-block/button noise, measures container deltas, and ignores AI Studio user turns', () => {
    vi.useFakeTimers();
    let now = 1000;
    const emitted: Array<Record<string, unknown>> = [];
    const subs: Array<(e: DomHubEvent) => void> = [];
    const obs = new MetricsObserver({
      now: () => now,
      emit: p => emitted.push(p),
      subscribeDom: (fn: (e: DomHubEvent) => void, _o?: DomHubOptions) => {
        subs.push(fn);
        return () => {
          const i = subs.indexOf(fn);
          if (i >= 0) subs.splice(i, 1);
        };
      },
      isHostBusy: () => false,
      settleDebounceMs: 100,
    });
    const fire = (target: Node, added: Node[] = []) => {
      for (const fn of [...subs])
        fn({
          addedNodes: added,
          changedTargets: [target],
          removedNodes: [],
          attributeNames: [],
        } as unknown as DomHubEvent);
    };

    // (a) Noise inside assistant turn must not inflate estOutputTokens.
    const turn = document.createElement('div');
    turn.dataset.messageAuthorRole = 'assistant';
    const realText = 'Clean model reply text.';
    turn.textContent = realText;
    const card = document.createElement('div');
    card.className = 'function-block';
    card.textContent = 'HUGE INJECTED TOOL CARD '.repeat(20);
    const btn = document.createElement('button');
    btn.textContent = 'Copy code';
    turn.append(card, btn);
    obs.markPromptSubmitted('manual');
    now += 100;
    document.body.appendChild(turn);
    fire(document.body, [turn]);
    vi.advanceTimersByTime(150);
    expect(emitted).toHaveLength(1);
    expect(emitted[0].estOutputTokens).toBe(estimateTextTokens!(realText));

    // (b) Reused container measures delta only (not pre-existing history) and updates tokenLedger.
    ledgerMod.tokenLedger.reset();
    const col = document.createElement('div');
    col.setAttribute('data-container-id', 'main-col');
    col.textContent = 'Old history.'.repeat(50);
    document.body.appendChild(col);
    obs.markPromptSubmitted('manual');
    now += 100;
    const deltaText = 'New turn answer.';
    col.textContent += deltaText;
    fire(col);
    // A fast follow-up can arrive before the previous reply settles.
    vi.advanceTimersByTime(50);
    obs.markPromptSubmitted('auto');
    expect(emitted).toHaveLength(2);
    expect(emitted[1].estOutputTokens).toBe(estimateTextTokens!(deltaText));
    expect(ledgerMod.tokenLedger.totalChars).toBe(deltaText.length);
    // (c) AI Studio User ms-chat-turn is ignored.
    const userTurn = document.createElement('ms-chat-turn');
    userTurn.innerHTML = '<div data-turn-role="User">User prompt text</div>';
    obs.markPromptSubmitted('manual');
    now += 100;
    document.body.appendChild(userTurn);
    fire(document.body, [userTurn]);
    vi.advanceTimersByTime(150);
    expect(emitted).toHaveLength(2);
    obs.dispose();
  });
});
