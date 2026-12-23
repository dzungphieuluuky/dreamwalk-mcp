// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  classifyCallRisk,
  clearActionStrip,
  clearCardCountdown,
  formatLifecycleStatus,
  openTraceViewer,
  renderLifecyclePill,
  renderRiskBadge,
  showActionStrip,
  showCardCountdown,
} from '../../pages/content/src/render_prescript/src/renderer/cardTransparency';
import { onDelegatedClick } from '../../pages/content/src/render_prescript/src/renderer/delegatedEvents';

function makeCard(): { card: HTMLDivElement; header: HTMLDivElement; left: HTMLDivElement } {
  const card = document.createElement('div');
  card.className = 'function-block';
  const header = document.createElement('div');
  header.className = 'function-name';
  const left = document.createElement('div');
  left.className = 'function-name-left';
  header.appendChild(left);
  card.appendChild(header);
  document.body.appendChild(card);
  return { card, header, left };
}

beforeEach(() => {
  document.body.innerHTML = '';
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('classifyCallRisk', () => {
  it('classifies read-only start_process commands as readonly', () => {
    for (const command of ['ls -la', 'git status']) {
      const risk = classifyCallRisk('start_process', { command });
      expect(risk.level).toBe('readonly');
      expect(risk.label).toBe('Read-only');
      expect(risk.icon.length).toBeGreaterThan(0);
    }
  });

  it('classifies mutating or chained start_process commands as shell', () => {
    for (const command of ['rm -rf tmp', 'echo hi > out.txt']) {
      const risk = classifyCallRisk('start_process', { command });
      expect(risk.level).toBe('shell');
      expect(risk.label).toBe('Shell command');
      expect(risk.icon.length).toBeGreaterThan(0);
    }
  });

  it('uses the declared effect for read-like tool names', () => {
    for (const name of ['sample.echo', 'read_file', 'list_files']) {
      expect(classifyCallRisk(name).label).toBe('Action');
      const risk = classifyCallRisk(name, undefined, { readOnly: true });
      expect(risk.level).toBe('readonly');
      expect(risk.label).toBe('Read-only');
    }
  });

  it('shows the declared mutating effect', () => {
    for (const name of ['delete_file', 'write_file', 'install_pkg']) {
      const risk = classifyCallRisk(name, undefined, { destructive: true });
      expect(risk.level).toBe('mutating');
      expect(risk.label).toBe('Modifies state');
    }
  });

  it('honors metadata regardless of the name', () => {
    const overridden = classifyCallRisk('read_record', undefined, { destructive: true });
    expect(overridden.level).toBe('mutating');
    expect(overridden.label).toBe('Modifies state');

    const safe = classifyCallRisk('custom_probe', undefined, { readOnly: true });
    expect(safe.level).toBe('readonly');
    expect(safe.label).toBe('Read-only');
  });
});

describe('formatLifecycleStatus', () => {
  it('formats manual/default and skipped states as Ready', () => {
    expect(formatLifecycleStatus()).toMatchObject({ tone: 'neutral', label: 'Ready' });
    expect(formatLifecycleStatus({ stage: 'detected', outcome: 'skipped' })).toMatchObject({
      tone: 'neutral',
      label: 'Ready',
    });
  });

  it('formats active execution and delivery stages', () => {
    expect(formatLifecycleStatus({ stage: 'approved' })).toMatchObject({ tone: 'info', label: 'Running' });
    expect(formatLifecycleStatus({ stage: 'executed' })).toMatchObject({ tone: 'info', label: 'Running' });
    expect(formatLifecycleStatus(undefined, { deliveryStage: 'attaching' })).toMatchObject({
      tone: 'info',
      label: 'Attaching result…',
    });
    expect(formatLifecycleStatus(undefined, { deliveryStage: 'verified' })).toMatchObject({
      tone: 'info',
      label: 'Preparing reply…',
    });
    expect(formatLifecycleStatus(undefined, { deliveryStage: 'submitting' })).toMatchObject({
      tone: 'info',
      label: 'Preparing reply…',
    });
  });

  it('distinguishes pending confirmation from confirmed delivery', () => {
    expect(formatLifecycleStatus(undefined, { deliveryStage: 'submitted' })).toMatchObject({
      tone: 'info',
      label: 'Confirming delivery…',
    });
    for (const reason of ['receipt_unconfirmed', 'composer_not_cleared']) {
      expect(
        formatLifecycleStatus(undefined, { deliveryStage: 'submitted', outcome: 'review_needed', reason }),
      ).toMatchObject({ tone: 'warning', label: 'Review needed', detail: expect.stringContaining('conversation') });
    }
    expect(formatLifecycleStatus(undefined, { deliveryStage: 'completed', outcome: 'completed' })).toMatchObject({
      tone: 'success',
      label: 'Completed',
    });
    expect(formatLifecycleStatus({ stage: 'processed', outcome: 'completed' })).toMatchObject({
      tone: 'success',
      label: 'Completed',
    });
  });

  it('formats Cancelled reasons with contextual details', () => {
    const userAbort = formatLifecycleStatus({ stage: 'approved', outcome: 'cancelled', reason: 'user_abort' });
    expect(userAbort).toMatchObject({ tone: 'warning', label: 'Cancelled' });
    expect(userAbort.detail).toMatch(/user/i);

    const nav = formatLifecycleStatus(undefined, {
      deliveryStage: 'submitting',
      outcome: 'cancelled',
      reason: 'navigation',
    });
    expect(nav).toMatchObject({ tone: 'warning', label: 'Cancelled' });
    expect(nav.detail).toMatch(/navigation/i);

    const edit = formatLifecycleStatus(undefined, {
      deliveryStage: 'verified',
      outcome: 'cancelled',
      reason: 'user_edit',
    });
    expect(edit).toMatchObject({ tone: 'warning', label: 'Cancelled' });
    expect(edit.detail).toMatch(/draft|edit/i);
  });

  it('formats Blocked, Review needed, and Failed states', () => {
    const blocked = formatLifecycleStatus({ stage: 'validated', outcome: 'blocked', reason: 'guardrail_denied' });
    expect(blocked).toMatchObject({ tone: 'warning', label: 'Blocked' });
    expect(blocked.detail).toBeTruthy();

    const review = formatLifecycleStatus(undefined, { deliveryStage: 'attaching', outcome: 'review_needed' });
    expect(review).toMatchObject({ tone: 'warning', label: 'Review needed' });
    expect(review.detail).toMatch(/unconfirmed|attachment|verify/i);

    const failed = formatLifecycleStatus({ stage: 'executed', outcome: 'failed', reason: 'RPC timeout' });
    expect(failed).toMatchObject({ tone: 'error', label: 'Failed' });
    expect(failed.detail).toMatch(/RPC timeout/i);
  });
});

describe('DOM helpers & delegated events', () => {
  it('renderRiskBadge inserts icon + label and updates idempotently without duplicates', () => {
    const { header } = makeCard();
    const readonlyRisk = classifyCallRisk('sample.echo', undefined, { readOnly: true });
    renderRiskBadge(header, readonlyRisk);

    let badges = header.querySelectorAll<HTMLSpanElement>('.dw-risk-badge');
    expect(badges).toHaveLength(1);
    expect(badges[0]!.tagName).toBe('SPAN');
    expect(badges[0]!.dataset.riskLevel).toBe('readonly');
    expect(badges[0]!.textContent).toContain(readonlyRisk.icon);
    expect(badges[0]!.textContent).toContain(readonlyRisk.label);

    const shellRisk = classifyCallRisk('start_process', { command: 'rm -rf tmp' });
    renderRiskBadge(header, shellRisk);

    badges = header.querySelectorAll<HTMLSpanElement>('.dw-risk-badge');
    expect(badges).toHaveLength(1);
    expect(badges[0]!.dataset.riskLevel).toBe('shell');
    expect(badges[0]!.textContent).toContain(shellRisk.icon);
    expect(badges[0]!.textContent).toContain(shellRisk.label);
  });

  it('renderLifecyclePill updates inside .function-name-left and never sets role="status"', () => {
    const { card, left } = makeCard();
    renderLifecyclePill(card, { tone: 'neutral', label: 'Ready' });

    let pills = left.querySelectorAll<HTMLElement>('.dw-lifecycle-pill');
    expect(pills).toHaveLength(1);
    expect(pills[0]!.textContent).toContain('Ready');
    expect(pills[0]!.getAttribute('role')).not.toBe('status');
    expect(card.querySelectorAll('[role="status"]')).toHaveLength(0);

    renderLifecyclePill(card, { tone: 'success', label: 'Completed (0.4s)' });
    pills = left.querySelectorAll<HTMLElement>('.dw-lifecycle-pill');
    expect(pills).toHaveLength(1);
    expect(pills[0]!.textContent).toContain('Completed (0.4s)');
    expect(card.querySelectorAll('[role="status"]')).toHaveLength(0);
  });

  it('showCardCountdown renders determinate/indeterminate native progress and delegated Cancel', () => {
    vi.useFakeTimers();
    const { card } = makeCard();
    const parentClick = vi.fn();
    onDelegatedClick(card, parentClick);

    const onCancel = vi.fn();
    const cleanup = showCardCountdown(card, {
      phase: 'execute',
      endsAt: Date.now() + 3000,
      totalMs: 3000,
      onCancel,
    });

    const bar = card.querySelector<HTMLElement>('.dw-countdown-bar');
    expect(bar).not.toBeNull();
    const progress = bar!.querySelector<HTMLProgressElement>('progress.dw-countdown-progress');
    expect(progress).not.toBeNull();
    expect(progress!.getAttribute('aria-label')).toBeTruthy();
    expect(progress!.hasAttribute('value')).toBe(true);
    expect(progress!.hasAttribute('tabindex')).toBe(false);
    expect(progress!.textContent).toBe('');

    const cancelBtn = bar!.querySelector<HTMLButtonElement>('button.dw-cancel-button');
    expect(cancelBtn).not.toBeNull();
    expect(cancelBtn!.textContent?.trim()).toBe('Cancel');
    expect(cancelBtn!.onclick).toBeNull();

    cancelBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(parentClick).not.toHaveBeenCalled();

    cleanup();
    expect(card.querySelector('.dw-countdown-bar')).toBeNull();

    // Waiting (indeterminate) mode omits value attribute
    showCardCountdown(card, {
      phase: 'waiting',
      onCancel: vi.fn(),
    });
    const waitingProgress = card.querySelector<HTMLProgressElement>('progress.dw-countdown-progress');
    expect(waitingProgress).not.toBeNull();
    expect(waitingProgress!.getAttribute('aria-label')).toBeTruthy();
    expect(waitingProgress!.hasAttribute('value')).toBe(false);
    expect(waitingProgress!.hasAttribute('tabindex')).toBe(false);
    expect(waitingProgress!.textContent).toBe('');

    clearCardCountdown(card);
    expect(card.querySelector('.dw-countdown-bar')).toBeNull();
  });

  it('showActionStrip renders role="note" with delegated buttons and clearActionStrip removes it', () => {
    const { card } = makeCard();
    const parentClick = vi.fn();
    onDelegatedClick(card, parentClick);

    const onOpenTrace = vi.fn();
    const onRecheck = vi.fn();
    showActionStrip(card, {
      tone: 'warning',
      message: 'Attachment unconfirmed. Review before sending.',
      actions: [
        { label: 'Re-check page controls', kind: 'primary', onClick: onRecheck },
        { label: 'Open Trace', kind: 'secondary', onClick: onOpenTrace },
      ],
    });

    const strips = card.querySelectorAll<HTMLElement>('.dw-action-strip');
    expect(strips).toHaveLength(1);
    expect(strips[0]!.getAttribute('role')).toBe('note');
    expect(strips[0]!.textContent).toContain('Attachment unconfirmed. Review before sending.');

    const buttons = strips[0]!.querySelectorAll<HTMLButtonElement>('.dw-action-btn');
    expect(buttons).toHaveLength(2);
    for (const btn of buttons) {
      expect(btn.onclick).toBeNull();
    }

    buttons[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(onRecheck).toHaveBeenCalledTimes(1);
    expect(parentClick).not.toHaveBeenCalled();

    buttons[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(onOpenTrace).toHaveBeenCalledTimes(1);
    expect(parentClick).not.toHaveBeenCalled();

    // Replacing strip does not duplicate
    showActionStrip(card, { tone: 'info', message: 'Updated note', actions: [] });
    expect(card.querySelectorAll('.dw-action-strip')).toHaveLength(1);

    clearActionStrip(card);
    expect(card.querySelector('.dw-action-strip')).toBeNull();
  });

  it('openTraceViewer sends { type: "mcp:open-trace" } via chrome.runtime.sendMessage', async () => {
    const sendMessage = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('chrome', { runtime: { sendMessage } });

    const ok = await openTraceViewer();
    expect(ok).toBe(true);
    expect(sendMessage).toHaveBeenCalledWith({ type: 'mcp:open-trace' });
  });
});

describe('styles.ts token & progress-bar compliance', () => {
  it('defines all Step 4A selectors using --ma-* tokens, split progress pseudo-elements, and no legacy hexes', () => {
    const stylesSrc = readFileSync(
      resolve(process.cwd(), 'pages/content/src/render_prescript/src/renderer/styles.ts'),
      'utf8',
    );

    for (const selector of [
      '.dw-risk-badge',
      '.dw-lifecycle-pill',
      '.dw-countdown-bar',
      '.dw-countdown-progress',
      '.dw-cancel-button',
      '.dw-action-strip',
      '.dw-action-btn',
    ]) {
      expect(stylesSrc, `missing rule for ${selector}`).toContain(selector);
    }

    // Progress pseudo-elements must be separate rules (not grouped in one selector list)
    expect(stylesSrc).toContain('::-webkit-progress-value');
    expect(stylesSrc).toContain('::-moz-progress-bar');
    expect(stylesSrc).not.toMatch(/::-webkit-progress-value\s*,\s*[^\{]*::-moz-progress-bar/);
    expect(stylesSrc).not.toMatch(/::-moz-progress-bar\s*,\s*[^\{]*::-webkit-progress-value/);

    // Uses semantic --ma-* tokens
    expect(stylesSrc).toMatch(/\.dw-risk-badge[\s\S]*?var\(--ma-/);
    expect(stylesSrc).toMatch(/\.dw-countdown-progress[\s\S]*?var\(--ma-/);
    expect(stylesSrc).toMatch(/\.dw-action-strip[\s\S]*?var\(--ma-/);

    // No legacy hexes anywhere in styles.ts
    for (const legacyHex of ['#1a73e8', '#34a853', '#fbbc04']) {
      expect(stylesSrc.toLowerCase()).not.toContain(legacyHex);
    }
  });
});
