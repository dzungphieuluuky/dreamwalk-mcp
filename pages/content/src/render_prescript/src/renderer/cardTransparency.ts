import { callEffect, type ToolHints } from '../../../../../../chrome-extension/src/background/processCommand';
import type {
  CallStage,
  TerminalOutcome,
  TurnSnapshot,
} from '../../../../../../packages/core-automation/src/automation-machine';
import { automationMachine } from '../../../services/automation-batch';
import { onDelegatedClick } from './delegatedEvents';
import { getAllCardHosts } from '../../../../../../packages/ui-cards/src/card-host';

export type CardRiskLevel = 'readonly' | 'mutating' | 'shell';
export interface CardRiskInfo {
  level: CardRiskLevel;
  label: string;
  title: string;
  icon: string;
}
export type CardLifecycleTone = 'neutral' | 'info' | 'success' | 'warning' | 'error';
export interface CardLifecycleDisplay {
  tone: CardLifecycleTone;
  label: string;
  detail?: string;
}
export interface CountdownOptions {
  phase: 'execute' | 'submit' | 'waiting';
  endsAt?: number;
  totalMs?: number;
  label?: string;
  onCancel: () => void;
}
export interface ActionStripAction {
  label: string;
  kind?: 'primary' | 'secondary';
  onClick: () => void;
}
export interface ActionStripOptions {
  tone: 'warning' | 'error' | 'info';
  message: string;
  actions: ActionStripAction[];
}

const mk = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] => {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
};

const insertAfterCardHeader = (card: HTMLElement, el: HTMLElement, afterCountdown = false): void => {
  const countdown = afterCountdown ? card.querySelector(':scope > .dw-countdown-bar') : null;
  const header = card.querySelector(':scope > .function-name');
  const anchor = countdown?.parentElement === card ? countdown : header?.parentElement === card ? header : null;
  if (anchor) anchor.after(el);
  else card.appendChild(el);
};

const RISK_INFO: Record<string, CardRiskInfo> = {
  readonly: { level: 'readonly', label: 'Read-only', title: 'Read-only tool call', icon: '✓' },
  shell: {
    level: 'shell',
    label: 'Shell command',
    title: 'Shell command may modify files or system state',
    icon: '>_',
  },
  mutating: {
    level: 'mutating',
    label: 'Modifies state',
    title: 'Tool may modify files, data, or external state',
    icon: '!',
  },
};
const DEFAULT_RISK: CardRiskInfo = { level: 'mutating', label: 'Action', title: 'External tool call', icon: '•' };

export const classifyCallRisk = (
  toolName: string,
  args?: Record<string, unknown>,
  toolMeta?: ToolHints,
): CardRiskInfo => RISK_INFO[callEffect(toolName, args, toolMeta)] ?? DEFAULT_RISK;

const CANCEL_DETAILS: Record<string, string> = {
  user_abort: 'Cancelled by user',
  navigation: 'Stopped on page navigation',
  user_edit: 'Paused — draft edited',
  turn_invalidated: 'Turn invalidated',
  superseded: 'Superseded by a newer turn',
};
const BLOCK_DETAILS: Record<string, string> = {
  guardrail_denied: 'Command Guardrail requires manual approval',
  auto_run_denied: 'Command Guardrail requires manual approval',
  invalid_jsonl: 'Invalid JSONL block',
};
const DELIVERY_DISPLAY: Record<string, CardLifecycleDisplay> = {
  attaching: { tone: 'info', label: 'Attaching result…' },
  verified: { tone: 'info', label: 'Preparing reply…' },
  submitting: { tone: 'info', label: 'Preparing reply…' },
  submitted: { tone: 'info', label: 'Confirming delivery…' },
  completed: { tone: 'success', label: 'Completed' },
};

export function formatLifecycleStatus(
  call?: { stage: CallStage; outcome?: TerminalOutcome; reason?: string },
  turn?: Pick<TurnSnapshot, 'deliveryStage' | 'outcome' | 'reason'>,
): CardLifecycleDisplay {
  // Skipped calls (e.g. awaiting manual start) must never inherit a sibling turn's 'completed' pill.
  const outcome = call?.outcome === 'skipped' ? 'skipped' : (turn?.outcome ?? call?.outcome);
  const reason = call?.outcome === 'skipped' ? call.reason : (turn?.reason ?? call?.reason);

  if (outcome === 'cancelled') {
    return {
      tone: 'warning',
      label: 'Cancelled',
      detail: (reason && CANCEL_DETAILS[reason]) || (reason ? `Cancelled (${reason})` : 'Cancelled by user'),
    };
  }
  if (outcome === 'blocked') {
    const r = call?.reason ?? turn?.reason;
    return {
      tone: 'warning',
      label: 'Blocked',
      detail: (r && BLOCK_DETAILS[r]) || (r ? `Blocked (${r})` : 'Blocked by safety policy'),
    };
  }
  if (outcome === 'failed' && turn?.deliveryStage === 'submitting' && call?.stage === 'processed')
    return {
      tone: 'warning',
      label: 'Send failed',
      detail: 'The tool finished. Check the composer before sending manually.',
    };
  if (outcome === 'failed')
    return { tone: 'error', label: 'Failed', detail: call?.reason ?? turn?.reason ?? 'Tool execution failed' };
  if (outcome === 'completed') return { tone: 'success', label: 'Completed' };
  if (outcome === 'skipped') {
    return reason === 'awaiting_manual_start'
      ? {
          tone: 'neutral',
          label: 'Paused · Click Run',
          detail: 'Auto-run paused on page open — click Run on any tool to start automation',
        }
      : { tone: 'neutral', label: 'Ready' };
  }
  if (turn?.deliveryStage && DELIVERY_DISPLAY[turn.deliveryStage]) return DELIVERY_DISPLAY[turn.deliveryStage];
  if (call?.stage === 'approved' || call?.stage === 'executed') return { tone: 'info', label: 'Running' };
  if (call?.stage === 'processed') return { tone: 'success', label: 'Completed' };
  return { tone: 'neutral', label: 'Ready' };
}

export function renderRiskBadge(headerRow: HTMLElement, risk: CardRiskInfo): void {
  const badge =
    headerRow.querySelector<HTMLSpanElement>(':scope > .dw-risk-badge') ?? headerRow.appendChild(mk('span'));
  const nextClass = `dw-risk-badge dw-risk-badge--${risk.level}`;
  if (badge.className !== nextClass) badge.className = nextClass;
  if (badge.dataset.riskLevel !== risk.level) badge.dataset.riskLevel = risk.level;
  if (badge.title !== risk.title) badge.title = risk.title;

  let iconEl = badge.querySelector<HTMLSpanElement>('.dw-risk-icon');
  let labelEl = badge.querySelector<HTMLSpanElement>('.dw-risk-label');
  if (!iconEl || !labelEl) {
    badge.textContent = '';
    iconEl = mk('span', 'dw-risk-icon');
    iconEl.setAttribute('aria-hidden', 'true');
    labelEl = mk('span', 'dw-risk-label');
    badge.append(iconEl, labelEl);
  }
  if (iconEl.textContent !== risk.icon) iconEl.textContent = risk.icon;
  if (labelEl.textContent !== risk.label) labelEl.textContent = risk.label;
}

export function renderLifecyclePill(card: HTMLElement, display: CardLifecycleDisplay): void {
  if (display.tone === 'success' && display.label.startsWith('Completed') && card.hasAttribute('data-job-started')) {
    display = { tone: 'info', label: 'Job started' };
  }
  const container =
    card.querySelector<HTMLElement>('.function-name-left') ?? card.querySelector<HTMLElement>('.function-name') ?? card;
  const pill = container.querySelector<HTMLSpanElement>('.dw-lifecycle-pill') ?? container.appendChild(mk('span'));
  const nextClass = `dw-lifecycle-pill dw-lifecycle-pill--${display.tone}`;
  const nextTitle = display.detail ?? display.label;
  if (pill.className !== nextClass) pill.className = nextClass;
  if (pill.dataset.lifecycleTone !== display.tone) pill.dataset.lifecycleTone = display.tone;
  if (pill.textContent !== display.label) pill.textContent = display.label;
  if (pill.title !== nextTitle) pill.title = nextTitle;
}

const activeCountdowns = new WeakMap<HTMLElement, { cleanup: () => void; onCancel: () => void }>();

export function clearCardCountdown(card: HTMLElement): void {
  const active = activeCountdowns.get(card);
  if (active) {
    activeCountdowns.delete(card);
    active.cleanup();
  } else card.querySelector(':scope > .dw-countdown-bar')?.remove();
}

export function showCardCountdown(card: HTMLElement, opts: CountdownOptions): () => void {
  const targetLabel = opts.label ?? 'Waiting for reply…';
  if (opts.phase === 'waiting') {
    const existingBar = card.querySelector<HTMLElement>(':scope > .dw-countdown-bar[data-phase="waiting"]');
    if (existingBar && existingBar.querySelector('.dw-countdown-label')?.textContent === targetLabel) {
      const existing = activeCountdowns.get(card);
      if (existing) {
        existing.onCancel = opts.onCancel;
        return existing.cleanup;
      }
      return () => existingBar.remove();
    }
  }

  clearCardCountdown(card);
  const bar = mk('div', 'dw-countdown-bar');
  bar.dataset.phase = opts.phase;
  const row = mk('div', 'dw-countdown-row');
  const labelEl = mk('span', 'dw-countdown-label');
  const cancelBtn = mk('button', 'dw-cancel-button', 'Cancel');
  cancelBtn.type = 'button';
  row.append(labelEl, cancelBtn);

  const progress = mk('progress', 'dw-countdown-progress');
  progress.max = 100;
  progress.setAttribute(
    'aria-label',
    opts.phase === 'submit'
      ? 'Countdown before sending reply'
      : opts.phase === 'waiting'
        ? 'Waiting for host reply to finish'
        : 'Countdown before auto-running tool',
  );
  bar.append(row, progress);
  insertAfterCardHeader(card, bar);

  let timer: number | undefined;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (timer !== undefined) {
      window.clearInterval(timer);
      timer = undefined;
    }
    bar.remove();
    if (activeCountdowns.get(card) === entry) activeCountdowns.delete(card);
  };
  const entry = { cleanup, onCancel: opts.onCancel };
  activeCountdowns.set(card, entry);
  onDelegatedClick(cancelBtn, ev => {
    ev.stopPropagation();
    const cancel = entry.onCancel;
    cleanup();
    cancel();
  });

  if (
    opts.phase === 'waiting' ||
    typeof opts.endsAt !== 'number' ||
    typeof opts.totalMs !== 'number' ||
    opts.totalMs <= 0
  ) {
    progress.removeAttribute('value');
    labelEl.textContent = targetLabel;
    return cleanup;
  }

  const { endsAt, totalMs } = opts;
  const prefix = opts.phase === 'submit' ? 'Sending' : 'Auto-run';
  const update = () => {
    const remainingMs = Math.max(0, endsAt - Date.now());
    const nextLabel = opts.label ?? `${prefix} in ${(remainingMs / 1000).toFixed(1)}s`;
    const pct = Math.round(Math.max(0, Math.min(100, (1 - remainingMs / totalMs) * 100)));
    if (labelEl.textContent !== nextLabel) labelEl.textContent = nextLabel;
    if (progress.getAttribute('value') !== String(pct)) progress.setAttribute('value', String(pct));
  };
  update();
  timer = window.setInterval(update, 250);
  return cleanup;
}

export const clearActionStrip = (card: HTMLElement): void => {
  card.querySelector(':scope > .dw-action-strip')?.remove();
};

export function showActionStrip(card: HTMLElement, opts: ActionStripOptions): void {
  clearActionStrip(card);
  const strip = mk('div', `dw-action-strip dw-action-strip--${opts.tone}`);
  strip.dataset.tone = opts.tone;
  strip.setAttribute('role', 'note');
  strip.appendChild(mk('span', 'dw-action-message', opts.message));
  if (opts.actions.length > 0) {
    const wrap = mk('div', 'dw-action-buttons');
    for (const action of opts.actions) {
      const btn = mk('button', `dw-action-btn dw-action-btn--${action.kind ?? 'secondary'}`, action.label);
      btn.type = 'button';
      onDelegatedClick(btn, ev => {
        ev.stopPropagation();
        action.onClick();
      });
      wrap.appendChild(btn);
    }
    strip.appendChild(wrap);
  }
  insertAfterCardHeader(card, strip, true);
}

export async function openTraceViewer(): Promise<boolean> {
  if (typeof chrome === 'undefined' || typeof chrome.runtime?.sendMessage !== 'function') return false;
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'mcp:open-trace' });
    return Boolean(resp?.ok || resp?.success || resp?.payload?.ok);
  } catch {
    return false;
  }
}

export const isAdapterControlError = (message: string): boolean =>
  /\b(adapter|insert|attach|composer|selector|controls?)\b/i.test(message);

export const registerCardCallKey = (card: HTMLElement, callKey: string): void => {
  if (card.dataset.callKey !== callKey) card.dataset.callKey = callKey;
};

let lifecycleSyncAttached = false;
export function ensureLifecycleCardSync(): void {
  if (lifecycleSyncAttached) return;
  lifecycleSyncAttached = true;
  automationMachine.subscribe(snapshot => {
    if (!snapshot || typeof document === 'undefined') return;
    for (const call of snapshot.calls) {
      const cards = new Set<HTMLElement>([
        ...getAllCardHosts()
          .map(h => h.card)
          .filter(c => c.dataset.callKey === call.callKey),
        ...document.querySelectorAll<HTMLElement>(`.function-block[data-call-key="${call.callKey}"]`),
      ]);
      if (cards.size === 0) continue;
      const display = formatLifecycleStatus(call, snapshot);
      for (const card of cards) {
        if (card.classList.contains('exec-error')) continue;
        const currentPill = card.querySelector<HTMLElement>('.dw-lifecycle-pill');
        const hasTimedCompletion =
          card.classList.contains('exec-success') &&
          Boolean(currentPill?.textContent?.startsWith('Completed (')) &&
          (!snapshot.outcome || snapshot.outcome === 'completed') &&
          (snapshot.deliveryStage === 'idle' || snapshot.deliveryStage === 'completed');
        if (!hasTimedCompletion) renderLifecyclePill(card, display);
      }
    }
  });
}
