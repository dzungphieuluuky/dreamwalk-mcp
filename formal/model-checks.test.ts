import { describe, expect, it } from 'vitest';
import { exploreStateSpace } from './model-checker';

describe('Exhaustive BFS finite-state model checking', () => {
  it('ExecutionLedger TOCTOU: buggy model admits double-dispatch counterexample; fixed model proves 0 violations', () => {
    type Caller = 'idle' | 'checked' | 'dispatched' | 'settled' | 'denied';
    type Ledger = 'none' | 'claimed' | 'dispatched' | 'succeeded' | 'unknown';
    interface S {
      c1: Caller;
      c2: Caller;
      ledger: Ledger;
      dispatches: number;
      readOnly: boolean;
    }

    const buildSpec = (fixed: boolean) => ({
      init: { c1: 'idle' as Caller, c2: 'idle' as Caller, ledger: 'none' as Ledger, dispatches: 0, readOnly: true },
      actions: (s: S) => {
        const acts: string[] = [];
        if (s.c1 === 'idle' && (s.ledger === 'none' || s.ledger === 'unknown')) acts.push('c1_check');
        if (s.c2 === 'idle' && (s.ledger === 'none' || s.ledger === 'unknown')) acts.push('c2_check');
        if (s.c1 === 'checked') acts.push('c1_claim_dispatch');
        if (s.c2 === 'checked') acts.push('c2_claim_dispatch');
        if (s.c1 === 'dispatched') acts.push('c1_settle');
        if (s.c2 === 'dispatched') acts.push('c2_settle');
        if (s.ledger === 'claimed' || s.ledger === 'dispatched') acts.push('worker_restart');
        return acts;
      },
      step: (s: S, a: string): S => {
        const n = { ...s };
        if (a === 'c1_check') n.c1 = 'checked';
        else if (a === 'c2_check') n.c2 = 'checked';
        else if (a === 'c1_claim_dispatch' || a === 'c2_claim_dispatch') {
          const who = a.startsWith('c1') ? 'c1' : 'c2';
          // Buggy code omits exact re-check after async storage/hints await when readOnly=true.
          const blocked = fixed
            ? n.ledger === 'claimed' || n.ledger === 'dispatched' || n.ledger === 'succeeded' || n.ledger === 'unknown'
            : !n.readOnly && (n.ledger === 'dispatched' || n.ledger === 'succeeded');
          if (blocked) {
            n[who] = 'denied';
          } else {
            n[who] = 'dispatched';
            n.ledger = 'dispatched';
            n.dispatches++;
          }
        } else if (a === 'c1_settle') {
          n.c1 = 'settled';
          n.ledger = 'succeeded';
        } else if (a === 'c2_settle') {
          n.c2 = 'settled';
          n.ledger = 'succeeded';
        } else if (a === 'worker_restart') {
          n.ledger = 'unknown';
        }
        return n;
      },
      encode: (s: S) => `${s.c1}|${s.c2}|${s.ledger}|${s.dispatches}`,
      invariants: [
        { name: 'AtMostOneDispatch', check: (s: S) => s.dispatches <= 1 },
        {
          name: 'SettledNeverDowngraded',
          check: (s: S) => !(s.ledger === 'unknown' && (s.c1 === 'settled' || s.c2 === 'settled')),
        },
      ],
    });

    const buggy = exploreStateSpace(buildSpec(false));
    expect(buggy.violation?.invariant).toBe('AtMostOneDispatch');
    expect(buggy.violation?.trace.length).toBeGreaterThanOrEqual(3);

    const fixed = exploreStateSpace(buildSpec(true));
    expect(fixed.violation).toBeUndefined();
    expect(fixed.truncated).toBe(false);
    expect(fixed.statesExplored).toBeGreaterThan(5);
  });

  it('AutomationStateMachine: buggy model allows reopening cancelled call; fixed model preserves active-turn guard & slot safety', () => {
    type Turn = 'none' | 'active' | 'cancelled';
    type Call = 'none' | 'detected' | 'skipped' | 'cancelled';
    interface S {
      turn: Turn;
      call: Call;
      attachActive: boolean;
      slotHeld: boolean;
    }

    const buildSpec = (fixed: boolean) => ({
      init: { turn: 'none' as Turn, call: 'none' as Call, attachActive: false, slotHeld: false },
      actions: (s: S) => {
        const acts = ['beginTurn', 'reset'];
        if (s.turn === 'active' && s.call === 'detected') acts.push('skip');
        if (s.call === 'skipped') acts.push('reopenSkipped');
        if (s.turn === 'active') acts.push('cancel');
        if (s.turn === 'active' && !s.attachActive && !s.slotHeld) acts.push('startAttach');
        if (s.attachActive) acts.push('timeoutAttach', 'finishAttach');
        return acts;
      },
      step: (s: S, a: string): S => {
        const n = { ...s };
        if (a === 'beginTurn') {
          n.turn = 'active';
          n.call = 'detected';
        } else if (a === 'skip') {
          n.call = 'skipped';
        } else if (a === 'reopenSkipped') {
          if (!fixed || n.turn === 'active') n.call = 'detected';
        } else if (a === 'cancel') {
          n.turn = 'cancelled';
          if (fixed) n.call = 'cancelled';
          else if (n.call !== 'skipped') n.call = 'cancelled';
        } else if (a === 'startAttach') {
          n.attachActive = true;
        } else if (a === 'timeoutAttach') {
          n.slotHeld = true;
        } else if (a === 'finishAttach') {
          n.attachActive = false;
          n.slotHeld = false;
        } else if (a === 'reset') {
          n.turn = 'none';
          n.call = 'none';
          // Preserve attachActive/slotHeld across reset() until unsettled DOM promise finishes.
        }
        return n;
      },
      encode: (s: S) => `${s.turn}|${s.call}|${s.attachActive ? 1 : 0}|${s.slotHeld ? 1 : 0}`,
      invariants: [
        { name: 'SlotHeldImpliesAttachmentActive', check: (s: S) => !s.slotHeld || s.attachActive },
        { name: 'NoPendingCallOnCancelledTurn', check: (s: S) => !(s.turn === 'cancelled' && s.call === 'detected') },
      ],
    });

    const buggy = exploreStateSpace(buildSpec(false));
    expect(buggy.violation?.invariant).toBe('NoPendingCallOnCancelledTurn');

    const fixed = exploreStateSpace(buildSpec(true));
    expect(fixed.violation).toBeUndefined();
    expect(fixed.truncated).toBe(false);
    expect(fixed.statesExplored).toBeGreaterThan(5);
  });

  it('McpSession lifecycle: buggy model catches connected=true with null transport; fixed model proves 0 violations', () => {
    interface S {
      activeEpoch: number;
      inFlightEpoch: number;
      hasTransport: boolean;
      connectedFlag: boolean;
    }

    const buildSpec = (fixed: boolean) => ({
      init: { activeEpoch: 0, inFlightEpoch: 0, hasTransport: false, connectedFlag: false },
      actions: (s: S) => {
        const acts: string[] = [];
        if (s.inFlightEpoch === 0) acts.push('startConnect');
        if (s.inFlightEpoch > 0) acts.push('finishConnect');
        if (s.hasTransport || s.connectedFlag || s.inFlightEpoch > 0) acts.push('disconnect');
        return acts;
      },
      step: (s: S, a: string): S => {
        const n = { ...s };
        if (a === 'startConnect') {
          const e = (n.activeEpoch + 1) % 4;
          n.activeEpoch = e;
          n.inFlightEpoch = e;
          n.hasTransport = true;
          n.connectedFlag = false;
        } else if (a === 'finishConnect') {
          if (!fixed || (n.inFlightEpoch === n.activeEpoch && n.hasTransport)) {
            n.connectedFlag = true;
          }
          n.inFlightEpoch = 0;
        } else if (a === 'disconnect') {
          n.activeEpoch = (n.activeEpoch + 1) % 4;
          n.hasTransport = false;
          n.connectedFlag = false;
        }
        return n;
      },
      encode: (s: S) => `${s.activeEpoch}|${s.inFlightEpoch}|${s.hasTransport ? 1 : 0}|${s.connectedFlag ? 1 : 0}`,
      invariants: [{ name: 'ConnectedFlagMatchesTransport', check: (s: S) => !s.connectedFlag || s.hasTransport }],
    });

    const buggy = exploreStateSpace(buildSpec(false));
    expect(buggy.violation?.invariant).toBe('ConnectedFlagMatchesTransport');
    expect(buggy.violation?.trace).toEqual(['startConnect', 'disconnect', 'finishConnect']);

    const fixed = exploreStateSpace(buildSpec(true));
    expect(fixed.violation).toBeUndefined();
    expect(fixed.truncated).toBe(false);
    expect(fixed.statesExplored).toBeGreaterThan(5);
  });

  it('chromeStateStorage 2-tab model: buggy model catches permanent deafness after failure; fixed model proves 0 violations', () => {
    // 0 = empty, 1 = tabA, 2 = tabB
    interface S {
      disk: number;
      memA: number;
      pendingA: boolean;
      timerA: boolean;
      failedA: boolean;
      extArrivedWhileFailed: boolean;
    }

    const buildSpec = (fixed: boolean) => ({
      init: { disk: 0, memA: 0, pendingA: false, timerA: false, failedA: false, extArrivedWhileFailed: false },
      actions: (s: S) => {
        const acts = ['tabASet', 'tabBWrite'];
        if (s.pendingA && s.timerA) acts.push('flushSuccess', 'flushFail');
        if (!s.pendingA && !s.timerA && s.memA !== s.disk) acts.push('reconcile');
        return acts;
      },
      step: (s: S, a: string): S => {
        const n = { ...s };
        if (a === 'tabASet') {
          n.memA = 1;
          n.pendingA = true;
          n.timerA = true;
          n.failedA = false;
          n.extArrivedWhileFailed = false;
        } else if (a === 'tabBWrite') {
          n.disk = 2;
          const wasFailed = n.failedA && !n.timerA;
          const canAdopt = !n.pendingA || (fixed && wasFailed);
          if (canAdopt) {
            n.memA = 2;
            n.pendingA = false;
            n.timerA = false;
            n.failedA = false;
            n.extArrivedWhileFailed = false;
          } else if (wasFailed) {
            n.extArrivedWhileFailed = true;
          }
        } else if (a === 'flushSuccess') {
          n.disk = n.memA;
          n.pendingA = false;
          n.timerA = false;
          n.failedA = false;
          n.extArrivedWhileFailed = false;
        } else if (a === 'flushFail') {
          n.failedA = true;
          n.timerA = false;
        } else if (a === 'reconcile') {
          n.memA = n.disk;
        }
        return n;
      },
      encode: (s: S) =>
        `${s.disk}|${s.memA}|${s.pendingA ? 1 : 0}|${s.timerA ? 1 : 0}|${s.failedA ? 1 : 0}|${s.extArrivedWhileFailed ? 1 : 0}`,
      invariants: [
        {
          name: 'NoPermanentDeafness',
          check: (s: S) => !s.extArrivedWhileFailed,
        },
      ],
    });

    const buggy = exploreStateSpace(buildSpec(false));
    expect(buggy.violation?.invariant).toBe('NoPermanentDeafness');
    expect(buggy.violation?.trace).toEqual(['tabASet', 'flushFail', 'tabBWrite']);

    const fixed = exploreStateSpace(buildSpec(true));
    expect(fixed.violation).toBeUndefined();
    expect(fixed.truncated).toBe(false);
    expect(fixed.statesExplored).toBeGreaterThanOrEqual(4);
  });

  it('httpSessions LRU/TTL eviction model proves ordered eviction & size bound', () => {
    interface Entry {
      id: number;
      lastSeen: number;
    }
    interface S {
      now: number;
      nextId: number;
      entries: Entry[]; // insertion-ordered
    }
    const MAX = 2;
    const TTL = 2;

    const prune = (entries: Entry[], now: number): Entry[] => {
      const out = [...entries];
      while (out.length > 0 && now - out[0]!.lastSeen > TTL) out.shift();
      return out;
    };

    const res = exploreStateSpace<S, string>({
      init: { now: 0, nextId: 1, entries: [] },
      actions: s => {
        const acts = ['create'];
        if (s.now < 5) acts.push('tick');
        for (const e of s.entries) acts.push(`touch_${e.id}`);
        return acts;
      },
      step: (s, a) => {
        if (a === 'tick') return { ...s, now: s.now + 1 };
        if (a === 'create') {
          const entries = prune(s.entries, s.now);
          while (entries.length >= MAX) entries.shift();
          entries.push({ id: s.nextId, lastSeen: s.now });
          return { ...s, nextId: s.nextId > 4 ? 1 : s.nextId + 1, entries };
        }
        const id = Number(a.split('_')[1]);
        const entries = prune(s.entries, s.now);
        const idx = entries.findIndex(e => e.id === id);
        if (idx >= 0) {
          entries.splice(idx, 1);
          entries.push({ id, lastSeen: s.now });
        }
        return { ...s, entries };
      },
      encode: s => `${s.now}|${s.nextId}|${s.entries.map(e => `${e.id}@${e.lastSeen}`).join(',')}`,
      invariants: [
        { name: 'SizeBound', check: s => s.entries.length <= MAX },
        {
          name: 'StrictlyNonDecreasingLastSeen',
          check: s => s.entries.every((e, i) => i === 0 || s.entries[i - 1]!.lastSeen <= e.lastSeen),
        },
      ],
      maxStates: 10_000,
    });

    expect(res.violation).toBeUndefined();
    expect(res.truncated).toBe(false);
    expect(res.statesExplored).toBeGreaterThan(20);
  });

  it('Gemini Send identification: buggy container fallback clicks model selector; fixed predicate only clicks Send', () => {
    type Btn = 'model' | 'mic' | 'add' | 'send';
    interface S {
      order: Btn[];
      sendDisabled: boolean;
      clicked: Btn | 'none' | null;
    }
    const meta: Record<Btn, { haspopup: boolean; icon: string; inContainer: boolean; primary: boolean }> = {
      model: { haspopup: true, icon: 'expand_more', inContainer: true, primary: false },
      mic: { haspopup: false, icon: 'mic', inContainer: true, primary: false },
      add: { haspopup: true, icon: 'add', inContainer: false, primary: false },
      send: { haspopup: false, icon: 'arrow_upward', inContainer: true, primary: true },
    };
    const isSend = (b: Btn, fixed: boolean): boolean => {
      const m = meta[b];
      if (m.icon === 'mic') return false;
      if (!fixed) return m.primary || m.inContainer;
      return !m.haspopup && (m.primary || (m.inContainer && m.icon === 'none'));
    };
    const find = (s: S, fixed: boolean): Btn | undefined =>
      s.order.find(b => isSend(b, fixed) && !(b === 'send' && s.sendDisabled));

    const buildSpec = (fixed: boolean) => ({
      init: { order: ['send', 'add', 'mic', 'model'] as Btn[], sendDisabled: false, clicked: null as S['clicked'] },
      actions: (s: S) => {
        const acts = ['swap0', 'swap1', 'swap2', 'toggleDisabled'];
        if (s.clicked === null) acts.push('submit');
        return acts;
      },
      step: (s: S, a: string): S => {
        if (a === 'toggleDisabled') return { ...s, sendDisabled: !s.sendDisabled, clicked: null };
        if (a === 'submit') return { ...s, clicked: find(s, fixed) ?? 'none' };
        const i = Number(a.slice(4));
        const order = [...s.order];
        [order[i], order[i + 1]] = [order[i + 1]!, order[i]!];
        return { ...s, order };
      },
      encode: (s: S) => `${s.order.join(',')}|${s.sendDisabled ? 1 : 0}|${s.clicked ?? '-'}`,
      invariants: [
        {
          name: 'ClickTargetIsSendOrNone',
          check: (s: S) => s.clicked === null || s.clicked === 'send' || s.clicked === 'none',
        },
        { name: 'SendFoundWhenEnabled', check: (s: S) => !(s.clicked === 'none' && !s.sendDisabled) },
      ],
    });

    const buggy = exploreStateSpace(buildSpec(false));
    expect(buggy.violation?.invariant).toBe('ClickTargetIsSendOrNone');

    const fixed = exploreStateSpace(buildSpec(true));
    expect(fixed.violation).toBeUndefined();
    expect(fixed.truncated).toBe(false);
    expect(fixed.statesExplored).toBeGreaterThan(20);
  });

  it('Inline delivery parity: buggy builder sends raw when uncapped; fixed builder always sends post-processed markdown', () => {
    type Delivery = 'inline' | 'attachment' | 'fallback';
    interface S {
      delivery: Delivery;
      capped: boolean;
      payload: 'none' | 'raw' | 'markdown';
      hinted: boolean;
    }
    const buildSpec = (fixed: boolean) => ({
      init: { delivery: 'inline' as Delivery, capped: false, payload: 'none' as S['payload'], hinted: false },
      actions: (s: S) => {
        const acts = ['setInline', 'setAttachment', 'setFallback', 'toggleCapped', 'deliver'];
        return acts;
      },
      step: (s: S, a: string): S => {
        if (a === 'setInline') return { ...s, delivery: 'inline', payload: 'none' as const, hinted: false };
        if (a === 'setAttachment') return { ...s, delivery: 'attachment', payload: 'none' as const, hinted: false };
        if (a === 'setFallback') return { ...s, delivery: 'fallback', payload: 'none' as const, hinted: false };
        if (a === 'toggleCapped') return { ...s, capped: !s.capped, payload: 'none' as const, hinted: false };
        // deliver: attachment always post-processed; inline/fallback only when capped (buggy) or always (fixed).
        const postProcessed = fixed || s.delivery === 'attachment' || s.capped;
        return { ...s, payload: postProcessed ? 'markdown' : 'raw', hinted: s.capped };
      },
      encode: (s: S) => `${s.delivery}|${s.capped ? 1 : 0}|${s.payload}|${s.hinted ? 1 : 0}`,
      invariants: [
        { name: 'PayloadPostProcessed', check: (s: S) => s.payload !== 'raw' },
        { name: 'HintIffCapped', check: (s: S) => s.payload === 'none' || s.hinted === s.capped },
      ],
    });

    const buggy = exploreStateSpace(buildSpec(false));
    expect(buggy.violation?.invariant).toBe('PayloadPostProcessed');
    expect(buggy.violation?.trace).toEqual(['deliver']);

    const fixed = exploreStateSpace(buildSpec(true));
    expect(fixed.violation).toBeUndefined();
    expect(fixed.truncated).toBe(false);
    expect(fixed.statesExplored).toBeGreaterThan(10);
  });
});
