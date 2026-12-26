import { callEffect, type ToolHints } from '../../../../../../chrome-extension/src/background/processCommand';
import type {
  CallStage,
  TerminalOutcome,
  TurnSnapshot,
} from '../../../../../../packages/core-automation/src/automation-machine';
import { automationMachine } from '../../../services/automation-batch';
import { onDelegatedClick } from './delegatedEvents';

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

export function classifyCallRisk(toolName: string, args?: Record<string, unknown>, toolMeta?: ToolHints): CardRiskInfo {
  const effect = callEffect(toolName, args, toolMeta);
  if (effect === 'readonly') {
    return { level: 'readonly', label: 'Read-only', title: 'Read-only tool call', icon: '✓' };
  }
  if (effect === 'shell') {
    return {
      level: 'shell',
      label: 'Shell command',
      title: 'Shell command may modify files or system state',
      icon: '>_',
    };
  }
  if (effect === 'mutating') {
    return {
      level: 'mutating',
      label: 'Modifies state',
      title: 'Tool may modify files, data, or external state',
      icon: '!',
    };
  }
  return {
    level: 'mutating',
    label: 'Action',
    title: 'External tool call',
    icon: '•',
  };
}

function cancelledDetail(reason?: string): string {
  switch (reason) {
    case 'user_abort':
      return 'Cancelled by user';
    case 'navigation':
      return 'Stopped on page navigation';
    case 'user_edit':
      return 'Paused — draft edited';
    case 'turn_invalidated':
      return 'Turn invalidated';
    case 'superseded':
      return 'Superseded by a newer turn';
    default:
      return reason ? `Cancelled (${reason})` : 'Cancelled by user';
  }
}

function blockedDetail(reason?: string): string {
  switch (reason) {
    case 'guardrail_denied':
    case 'auto_run_denied':
      return 'Command Guardrail requires manual approval';
    case 'invalid_jsonl':
      return 'Invalid JSONL block';
    default:
      return reason ? `Blocked (${reason})` : 'Blocked by safety policy';
  }
}

function reviewDetail(reason?: string): string {
  switch (reason) {
    case 'receipt_unconfirmed':
    case 'composer_not_cleared':
      return 'Delivery unconfirmed. Check the conversation before sending again.';
    case 'attachment_unconfirmed':
      return 'Attachment unconfirmed — verify before sending';
    case 'host_restricted':
      return 'Host restricted — verify before sending';
    case 'selector_broken':
      return 'Page controls changed — verify before sending';
    case 'edit_retry_limit':
      return 'Paused after 3 consecutive failed edits on this file — re-read before retrying';
    default:
      return 'Attachment unconfirmed — verify before sending';
  }
}

export function formatLifecycleStatus(
  call?: { stage: CallStage; outcome?: TerminalOutcome; reason?: string },
  turn?: Pick<TurnSnapshot, 'deliveryStage' | 'outcome' | 'reason'>,
): CardLifecycleDisplay {
  // A call that was intentionally skipped (e.g. awaiting manual start) must never inherit a sibling turn's 'completed' pill.
  const outcome = call?.outcome === 'skipped' ? 'skipped' : (turn?.outcome ?? call?.outcome);
  const reason = call?.outcome === 'skipped' ? call.reason : (turn?.reason ?? call?.reason);

  if (outcome === 'cancelled') {
    return { tone: 'warning', label: 'Cancelled', detail: cancelledDetail(reason) };
  }
  if (outcome === 'blocked') {
    return { tone: 'warning', label: 'Blocked', detail: blockedDetail(call?.reason ?? turn?.reason) };
  }
  if (outcome === 'review_needed') {
    return { tone: 'warning', label: 'Review needed', detail: reviewDetail(reason) };
  }
  if (outcome === 'failed') {
    return { tone: 'error', label: 'Failed', detail: call?.reason ?? turn?.reason ?? 'Tool execution failed' };
  }
  if (outcome === 'completed') {
    return { tone: 'success', label: 'Completed' };
  }
  if (outcome === 'skipped') {
    if (reason === 'awaiting_manual_start') {
      return {
        tone: 'neutral',
        label: 'Paused · Click Run',
        detail: 'Auto-run paused on page open — click Run on any tool to start automation',
      };
    }
    return { tone: 'neutral', label: 'Ready' };
  }

  switch (turn?.deliveryStage) {
    case 'attaching':
      return { tone: 'info', label: 'Attaching result…' };
    case 'verified':
    case 'submitting':
      return { tone: 'info', label: 'Preparing reply…' };
    case 'submitted':
      return { tone: 'info', label: 'Confirming delivery…' };
    case 'completed':
      return { tone: 'success', label: 'Completed' };
    default:
      break;
  }

  if (call?.stage === 'approved' || call?.stage === 'executed') {
    return { tone: 'info', label: 'Running' };
  }
  if (call?.stage === 'processed') {
    return { tone: 'success', label: 'Completed' };
  }

  return { tone: 'neutral', label: 'Ready' };
}

export function renderRiskBadge(headerRow: HTMLElement, risk: CardRiskInfo): void {
  let badge = headerRow.querySelector<HTMLSpanElement>(':scope > .dw-risk-badge');
  if (!badge) {
    badge = document.createElement('span');
    headerRow.appendChild(badge);
  }
  const nextClass = `dw-risk-badge dw-risk-badge--${risk.level}`;
  if (badge.className !== nextClass) badge.className = nextClass;
  if (badge.dataset.riskLevel !== risk.level) badge.dataset.riskLevel = risk.level;
  if (badge.title !== risk.title) badge.title = risk.title;

  let iconEl = badge.querySelector<HTMLSpanElement>('.dw-risk-icon');
  let labelEl = badge.querySelector<HTMLSpanElement>('.dw-risk-label');
  if (!iconEl || !labelEl) {
    badge.textContent = '';
    iconEl = document.createElement('span');
    iconEl.className = 'dw-risk-icon';
    iconEl.setAttribute('aria-hidden', 'true');
    labelEl = document.createElement('span');
    labelEl.className = 'dw-risk-label';
    badge.append(iconEl, labelEl);
  }
  if (iconEl.textContent !== risk.icon) iconEl.textContent = risk.icon;
  if (labelEl.textContent !== risk.label) labelEl.textContent = risk.label;
}

export function renderLifecyclePill(card: HTMLElement, display: CardLifecycleDisplay): void {
  const container =
    card.querySelector<HTMLElement>('.function-name-left') ?? card.querySelector<HTMLElement>('.function-name') ?? card;
  let pill = container.querySelector<HTMLSpanElement>('.dw-lifecycle-pill');
  if (!pill) {
    pill = document.createElement('span');
    container.appendChild(pill);
  }
  const nextClass = `dw-lifecycle-pill dw-lifecycle-pill--${display.tone}`;
  const nextTitle = display.detail ?? display.label;
  if (pill.className !== nextClass) pill.className = nextClass;
  if (pill.dataset.lifecycleTone !== display.tone) pill.dataset.lifecycleTone = display.tone;
  if (pill.textContent !== display.label) pill.textContent = display.label;
  if (pill.title !== nextTitle) pill.title = nextTitle;
}

interface ActiveCountdownEntry {
  cleanup: () => void;
  onCancel: () => void;
}

const activeCountdowns = new WeakMap<HTMLElement, ActiveCountdownEntry>();

export function clearCardCountdown(card: HTMLElement): void {
  const active = activeCountdowns.get(card);
  if (active) {
    activeCountdowns.delete(card);
    active.cleanup();
  } else {
    card.querySelector(':scope > .dw-countdown-bar')?.remove();
  }
}

export function showCardCountdown(card: HTMLElement, opts: CountdownOptions): () => void {
  const targetLabel = opts.label ?? 'Waiting for reply…';
  if (opts.phase === 'waiting') {
    const existingBar = card.querySelector<HTMLElement>(':scope > .dw-countdown-bar[data-phase="waiting"]');
    const existingLabel = existingBar?.querySelector<HTMLElement>('.dw-countdown-label');
    if (existingBar && existingLabel?.textContent === targetLabel) {
      const existing = activeCountdowns.get(card);
      if (existing) {
        existing.onCancel = opts.onCancel;
        return existing.cleanup;
      }
      return () => {
        existingBar.remove();
      };
    }
  }

  clearCardCountdown(card);

  const bar = document.createElement('div');
  bar.className = 'dw-countdown-bar';
  bar.dataset.phase = opts.phase;

  const row = document.createElement('div');
  row.className = 'dw-countdown-row';

  const labelEl = document.createElement('span');
  labelEl.className = 'dw-countdown-label';

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'dw-cancel-button';
  cancelBtn.textContent = 'Cancel';

  row.append(labelEl, cancelBtn);

  const progress = document.createElement('progress');
  progress.className = 'dw-countdown-progress';
  progress.max = 100;

  const ariaLabel =
    opts.phase === 'submit'
      ? 'Countdown before sending reply'
      : opts.phase === 'waiting'
        ? 'Waiting for host reply to finish'
        : 'Countdown before auto-running tool';
  progress.setAttribute('aria-label', ariaLabel);

  bar.append(row, progress);

  const header = card.querySelector(':scope > .function-name');
  if (header && header.parentElement === card) {
    header.after(bar);
  } else {
    card.appendChild(bar);
  }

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
    if (activeCountdowns.get(card) === entry) {
      activeCountdowns.delete(card);
    }
  };

  const entry: ActiveCountdownEntry = { cleanup, onCancel: opts.onCancel };
  activeCountdowns.set(card, entry);

  onDelegatedClick(cancelBtn, ev => {
    ev.stopPropagation();
    const cancel = entry.onCancel;
    cleanup();
    cancel();
  });

  const isIndeterminate =
    opts.phase === 'waiting' ||
    typeof opts.endsAt !== 'number' ||
    typeof opts.totalMs !== 'number' ||
    opts.totalMs <= 0;

  if (isIndeterminate) {
    progress.removeAttribute('value');
    labelEl.textContent = opts.label ?? 'Waiting for reply…';
    return cleanup;
  }

  const endsAt = opts.endsAt!;
  const totalMs = opts.totalMs!;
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

export function clearActionStrip(card: HTMLElement): void {
  card.querySelector(':scope > .dw-action-strip')?.remove();
}

export function showActionStrip(card: HTMLElement, opts: ActionStripOptions): void {
  clearActionStrip(card);

  const strip = document.createElement('div');
  strip.className = `dw-action-strip dw-action-strip--${opts.tone}`;
  strip.dataset.tone = opts.tone;
  strip.setAttribute('role', 'note');

  const msg = document.createElement('span');
  msg.className = 'dw-action-message';
  msg.textContent = opts.message;
  strip.appendChild(msg);

  if (opts.actions.length > 0) {
    const actionsWrap = document.createElement('div');
    actionsWrap.className = 'dw-action-buttons';
    for (const action of opts.actions) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `dw-action-btn dw-action-btn--${action.kind ?? 'secondary'}`;
      btn.textContent = action.label;
      onDelegatedClick(btn, ev => {
        ev.stopPropagation();
        action.onClick();
      });
      actionsWrap.appendChild(btn);
    }
    strip.appendChild(actionsWrap);
  }

  const countdown = card.querySelector(':scope > .dw-countdown-bar');
  const header = card.querySelector(':scope > .function-name');
  if (countdown && countdown.parentElement === card) {
    countdown.after(strip);
  } else if (header && header.parentElement === card) {
    header.after(strip);
  } else {
    card.appendChild(strip);
  }
}

export async function openTraceViewer(): Promise<boolean> {
  if (typeof chrome === 'undefined' || typeof chrome.runtime?.sendMessage !== 'function') {
    return false;
  }
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'mcp:open-trace' });
    return Boolean(resp?.ok || resp?.success || resp?.payload?.ok);
  } catch {
    return false;
  }
}

export function isAdapterControlError(message: string): boolean {
  return /\b(adapter|insert|attach|composer|selector|controls?)\b/i.test(message);
}

export function registerCardCallKey(card: HTMLElement, callKey: string): void {
  if (card.dataset.callKey !== callKey) {
    card.dataset.callKey = callKey;
  }
}

let lifecycleSyncAttached = false;

export function ensureLifecycleCardSync(): void {
  if (lifecycleSyncAttached) return;
  lifecycleSyncAttached = true;

  automationMachine.subscribe(snapshot => {
    if (!snapshot || typeof document === 'undefined') return;
    for (const call of snapshot.calls) {
      const cards = document.querySelectorAll<HTMLElement>(`.function-block[data-call-key="${call.callKey}"]`);
      if (cards.length === 0) continue;
      const display = formatLifecycleStatus(call, snapshot);
      for (const card of cards) {
        // A turn can complete after a call was blocked or failed. The next attempt clears exec-error.
        if (card.classList.contains('exec-error')) continue;
        const currentPill = card.querySelector<HTMLElement>('.dw-lifecycle-pill');
        const hasTimedCompletion =
          card.classList.contains('exec-success') &&
          Boolean(currentPill?.textContent?.startsWith('Completed (')) &&
          (!snapshot.outcome || snapshot.outcome === 'completed') &&
          (snapshot.deliveryStage === 'idle' || snapshot.deliveryStage === 'completed');
        if (hasTimedCompletion) continue;
        renderLifecyclePill(card, display);
      }
    }
  });
}
