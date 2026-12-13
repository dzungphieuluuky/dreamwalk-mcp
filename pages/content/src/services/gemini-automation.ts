import { autoRun, EXPIRED, submissionStep } from '../../../../packages/core-rust/src';
import { resultFile } from '../../../../packages/host-adapters/src/result-attachments';
import { GeminiAdapter } from '../../../../packages/host-adapters/src/gemini-adapter';
import { attachResult } from './auto-attach';
import { geminiTurnHost as host } from '../plugins/adapters/gemini-turn';

type Call = {
  signature: string;
  button: HTMLButtonElement;
  started: boolean;
  fileName?: string;
  text?: string;
  availableAt: number;
};
const geminiAdapter = new GeminiAdapter();
type Turn = {
  path: string;
  draft: string;
  prompts: number;
  calls: Map<string, Call>;
  busy: number;
  edited: boolean;
  inventoryComplete?: boolean;
  quietSince: number;
  startedAt: number;
  readySince?: number;
  wasDone: boolean;
  timer?: ReturnType<typeof setTimeout>;
  writes: Promise<void>;
  deadlineTimer?: ReturnType<typeof setTimeout>;
  expired?: boolean;
  oldResponse?: Element | null;
  oldText?: string;
  observer: MutationObserver;
};
type Settings = {
  autoSubmit?: boolean;
  autoInsert?: boolean;
  autoExecute?: boolean;
  autoDiscovery?: boolean;
  autoInsertDelay?: number;
  autoSubmitDelay?: number;
  autoExecuteDelay?: number;
};
const settings = (): Settings => (window as any).__mcpAutomationState || {};
export const onGemini = location.hostname === 'gemini.google.com';
let active: Turn | undefined;
let flushParser: ((turn: Element) => boolean) | undefined;
const owned = new WeakMap<Element, { turn: Turn; call: Call }>();

function end() {
  active?.observer.disconnect();
  clearTimeout(active?.timer);
  clearTimeout(active?.deadlineTimer);
  active = undefined;
}
function pause() {
  if (!active) return;
  active.expired = true;
  active.observer.disconnect();
  clearTimeout(active.timer);
  clearTimeout(active.deadlineTimer);
}
function arm(regenerate = false) {
  end();
  const count = host.promptCount();
  const oldResponse = regenerate ? host.getTurnId(count) : null;
  const observer = new MutationObserver(records => {
    const t = active;
    const turn = t && current(t);
    if (
      t &&
      turn &&
      records.some(record => {
        const el = record.target instanceof Element ? record.target : record.target.parentElement;
        return (
          record.type !== 'attributes' &&
          el &&
          turn.contains(el) &&
          !el.closest('.function-block') &&
          (el.closest('pre,code') ||
            Array.from(record.addedNodes).some(
              n => n instanceof Element && (n.matches('pre,code') || n.querySelector('pre,code')),
            ))
        );
      })
    ) {
      t.quietSince = Date.now();
      t.readySince = undefined;
      if (host.isTurnStreaming(turn) === false) t.inventoryComplete = flushParser?.(turn);
    }
    evaluate();
  });
  active = {
    path: location.pathname,
    draft: host.draftText(),
    prompts: count + Number(!regenerate),
    calls: new Map(),
    busy: 0,
    writes: Promise.resolve(),
    edited: false,
    quietSince: Date.now(),
    startedAt: Date.now(),
    wasDone: false,
    oldResponse,
    oldText: oldResponse?.textContent || '',
    observer,
  };

  observer.observe(document.documentElement, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['class', 'disabled', 'aria-disabled', 'aria-busy', 'aria-label'],
  });
  evaluate();
}
function current(t: Turn) {
  if (active !== t || t.expired) return null;
  if (t.path !== location.pathname) {
    if (t.path === '/app' && /^\/app\/[^/]+$/.test(location.pathname) && t.prompts === 1 && t.draft) {
      if (!host.promptCount()) return null;
      if (!host.latestPromptContains(t.draft)) {
        end();
        return null;
      }
      t.path = location.pathname;
    } else {
      end();
      return null;
    }
  }
  const el = host.getTurnId(t.prompts);
  if (t.oldResponse) {
    // Wait for replacement of the previous generation, including its tool cards.
    if (!el || el.textContent === t.oldText || (el === t.oldResponse && el.querySelector('.function-block')))
      return null;
  }
  if (el) t.oldResponse = null;
  return el;
}
function wake(t: Turn, ms: number) {
  clearTimeout(t.timer);
  t.timer = setTimeout(evaluate, Math.max(1, ms));
}
function evaluate() {
  const t = active;
  if (!t || t.expired) return;
  const turn = current(t);
  if (!turn) return;
  const done = host.isTurnStreaming(turn) === false;
  if (done !== t.wasDone) {
    t.wasDone = done;
    t.quietSince = Date.now();
    t.readySince = undefined;
    if (done) t.inventoryComplete = flushParser?.(turn);
  }
  if (active !== t || t.expired) return;
  // Only time out idle waiting. A long generation, configured delay or tool run is progress.
  if (!done || t.busy) {
    clearTimeout(t.deadlineTimer);
    t.deadlineTimer = undefined;
  }
  const prefs = settings();
  for (const call of t.calls.values()) {
    if (call.started || !turn.contains(call.button) || call.button.disabled) continue;
    const name = call.button.closest('.function-block')?.querySelector<HTMLElement>('[data-function-name]')
      ?.dataset.functionName;
    if (!autoRun(name, prefs.autoExecute, prefs.autoDiscovery)) continue;
    if (t.busy || t.expired) break;
    const left = call.availableAt - Date.now();
    if (left > 0) {
      clearTimeout(t.deadlineTimer);
      t.deadlineTimer = undefined;
      wake(t, left);
      return;
    }
    if (!(window as any).mcpClient?.isReady?.()) {
      if (done) t.deadlineTimer ??= setTimeout(pause, 60000);
      wake(t, 250);
      return;
    }
    call.started = true;
    call.button.click();
    return;
  }
  const composer = host.composer();
  const button = host.sendButton();
  const delivered = [...t.calls.values()].map(call => call.fileName || call.text);
  // Original fail-open done signal: our own tool-card classes, not host
  // streaming sniffing. Panels counted like the original resultsPending.
  let expected = 0;
  let doneResults = 0;
  turn.querySelectorAll('.function-results-panel[data-call-id]').forEach(p => {
    const hasBody = !!p.querySelector('.function-result-success, .function-result-error');
    const block = p.closest('.function-block');
    const activePanel = !!block && (block.classList.contains('exec-running') || block.classList.contains('exec-success') || block.classList.contains('exec-error') || block.classList.contains('function-loading'));
    if (hasBody) doneResults++;
    if (activePanel || hasBody) expected++;
  });
  const cardRunning = !!turn.querySelector('.function-block.exec-running, .function-block.function-loading');
  const allDelivered = delivered.length > 0 && delivered.every(Boolean);
  const complete =
    allDelivered &&
    !t.busy &&
    !cardRunning &&
    doneResults >= expected &&
    [...t.calls.values()].every(call => turn.contains(call.button));
  const remaining = submissionStep(t, {
    enabled: !!prefs.autoSubmit && !!prefs.autoInsert,
    interrupted: t.edited || !!document.querySelector('#mcp-input-chips-host')?.shadowRoot?.querySelector('.chip'),
    busy: !!t.busy,
    complete,
    // Fail-open: a dispatched attachment / inserted text is "ready" — do not
    // block on preview-confirmation markup (original attachFile semantics).
    // But never submit mid-stream: more calls may still follow. The 60s
    // cap below still submits if stream-end is never detected.
    ready: complete && done && !!button && !!composer,
    quietRemaining: t.quietSince + 200 - Date.now(),
    delayMs: (prefs.autoSubmitDelay || 0) * 1000,
  });
  // Fail-open hard cap: once the wait expires, submit a delivered result
  // anyway (original semantics) instead of abandoning the turn.
  const capReached = remaining === EXPIRED || Date.now() - t.startedAt > 60000;
  if ((remaining < 0 || !button) && capReached) {
    const interrupted = t.edited || !!document.querySelector('#mcp-input-chips-host')?.shadowRoot?.querySelector('.chip');
    if (!interrupted && button && composer && allDelivered) {
      arm();
      button.click();
    } else if (done && !t.busy) {
      wake(t, 500);
    }
    return;
  }
  if (remaining < 0 || !button) {
    if (done && !t.busy) t.deadlineTimer ??= setTimeout(() => wake(t, 250), 60000);
    return;
  }
  clearTimeout(t.deadlineTimer);
  t.deadlineTimer = undefined;
  if (remaining > 0) {
    wake(t, remaining);
    return;
  }
  arm();
  button.click();
}
export function registerGeminiCall(
  source: HTMLElement,
  card: HTMLElement,
  signature: string,
  segment: number,
  parse: (turn: Element) => boolean,
  targets: string,
) {
  flushParser = parse;
  const t = active;
  const turn = t && current(t);
  if (!t || t.expired || !turn || !turn.contains(source)) return;
  const sources = Array.from(turn.querySelectorAll(targets)).filter(
    el => !el.closest('.function-block') && !el.parentElement?.closest(targets),
  );
  const index = sources.indexOf(source);
  const button = card.querySelector<HTMLButtonElement>('.execute-button');
  const panel = card.querySelector('.function-results-panel[data-call-id]');
  if (index < 0 || !button || !panel) return;
  const key = index + '/' + segment;
  let call = t.calls.get(key);
  if (call && call.signature !== signature) {
    end();
    return;
  }
  if (!call) {
    call = { signature, button, started: false, availableAt: Date.now() + (settings().autoExecuteDelay || 0) * 1000 };
    t.calls.set(key, call);
    t.quietSince = Date.now();
    t.readySince = undefined;
  }
  call.button = button;
  owned.set(panel, { turn: t, call });
  if (t.inventoryComplete === undefined && t.wasDone) t.wasDone = false;
}
export function startedGeminiCall(panel: Element) {
  const ref = owned.get(panel);
  if (ref && ref.turn === active) {
    ref.call.started = true;
    ref.turn.busy++;
  }
}
export const ownsGeminiCall = (panel: Element) => owned.has(panel);

export function finishGeminiCall(panel: Element, result: string): boolean {
  const ref = owned.get(panel);
  if (!ref) return false;
  const { turn, call } = ref;
  const delay = (settings().autoInsertDelay || 0) * 1000;
  turn.writes = turn.writes
    .then(async () => {
      if (!settings().autoInsert || call.fileName || call.text || turn.edited || !current(turn)) return;
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
      if (!current(turn) || !settings().autoInsert) return;
      const deadline = Date.now() + 15000;
      while (!host.composer() && current(turn) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      const composer = host.composer();
      if (!composer || !current(turn) || !settings().autoInsert) return;
      const file = resultFile(result, panel.getAttribute('data-call-id') || undefined);
      const adapter = window.pluginRegistry?.getActivePlugin?.() ?? window.mcpAdapter;
      const valid = () => !!current(turn) && !turn.edited && !!settings().autoInsert;
      const insertComposerText = async (text: string) => {
        const inserted = await geminiAdapter.insertResultText(text).catch(() => false);
        if (inserted && current(turn)) {
          turn.draft = host.draftText();
          turn.quietSince = Date.now();
          turn.readySince = undefined;
        }
        return inserted;
      };
      // Optimistic dispatch (original semantics): a dispatched upload counts
      // as attached; confirmation text makes the send button appear/enable.
      let attached = false;
      try {
        attached = await attachResult(adapter, file, valid, composer, true);
      } catch {
        attached = false;
      }
      if (attached) {
        call.fileName = file.name;
        await insertComposerText(`File attached successfully: ${file.name}`);
      } else if (await insertComposerText(result)) {
        // Attach dispatch failed: fall back to the full result as text
        // (the original default payload) instead of cancelling the turn.
        call.text = result;
      } else {
        turn.edited = true;
      }
    })
    .catch(() => {
      turn.edited = true;
    })
    .finally(() => {
      turn.busy = Math.max(0, turn.busy - 1);
      evaluate();
    });
  return true;
}
// Owned Gemini pipeline: arm a turn on trusted send/Enter/retry so
// register/finish helpers own execution + delivery for this host. The
// generic event path does not execute on live Gemini (fixture red while
// this was disabled); pages/content/tests/gemini-automation.mjs guards it.
document.addEventListener(
  'click',
  e => {
    if (!e.isTrusted || !(e.target instanceof Element)) return;
    if (e.target.closest(host.stop)) pause();
    else if (e.target.closest(host.retry) && host.getTurnId(host.promptCount())?.contains(e.target)) arm(true);
    else if (e.target.closest(host.send)) arm();
  },
  true,
);
document.addEventListener(
  'keydown',
  e => {
    if (
      e.isTrusted &&
      !e.isComposing &&
      e.key === 'Enter' &&
      !e.shiftKey &&
      e.target instanceof Element &&
      e.target.closest(host.editor)
    )
      arm();
  },
  true,
);
document.addEventListener(
  'input',
  e => {
    if (active && e.isTrusted && e.target instanceof Element && e.target.closest(host.editor)) active.edited = true;
  },
  true,
);
window.addEventListener('popstate', end);
