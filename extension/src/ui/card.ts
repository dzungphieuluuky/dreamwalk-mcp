import { RiskTier, ServerMsg, StepStatus } from '../types.js';

export interface CardCallbacks {
  onApprove: (runId: string, stepId: string, approved: boolean) => void;
  onInspectHandle: (handle: string) => void;
}

const BADGE_LABEL: Record<RiskTier, string> = {
  read: '[R]',
  write: '[W]',
  destructive: '[D]',
};

export class DreamwalkCard {
  readonly host: HTMLElement;
  private readonly shadow: ShadowRoot;
  private readonly listEl: HTMLElement;
  private readonly footerEl: HTMLElement;
  private readonly drawerEl: HTMLElement;
  private readonly steps = new Map<string, HTMLElement>();

  constructor(
    private readonly runId: string,
    private readonly callbacks: CardCallbacks,
  ) {
    this.host = document.createElement('div');
    this.host.dataset.dwCard = runId;
    this.shadow = this.host.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      :host { all:initial; display:block; margin:8px 0; font:12px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; }
      .card { background:#ffffff; color:#111827; border:1px solid #d1d5db; border-radius:8px; padding:10px 12px; box-shadow:0 2px 8px rgba(0,0,0,0.08); }
      .hdr { display:flex; justify-content:space-between; align-items:center; margin-bottom:6px; font-weight:600; color:#1d4ed8; }
      .step { display:flex; align-items:center; gap:8px; padding:4px 0; border-top:1px solid #e5e7eb; color:#111827; }
      .badge { padding:1px 5px; border-radius:4px; font-weight:700; }
      .read { background:#dcfce7; color:#166534; }
      .write { background:#fef3c7; color:#92400e; }
      .destructive { background:#fee2e2; color:#991b1b; }
      .actions { margin-left:auto; display:flex; gap:6px; }
      button { cursor:pointer; border:1px solid #d1d5db; background:#f9fafb; color:#111827; border-radius:4px; padding:3px 9px; font:inherit; }
      button:hover { background:#f3f4f6; }
      button.ok { border-color:#16a34a; color:#15803d; }
      button.deny { border-color:#dc2626; color:#b91c1c; }
      .pill { display:inline-block; margin:4px 6px 0 0; padding:2px 7px; border-radius:10px; background:#eff6ff; color:#1d4ed8; cursor:pointer; }
      .drawer { margin-top:8px; padding:8px; background:#f9fafb; color:#111827; border:1px solid #d1d5db; border-radius:6px; max-height:220px; overflow:auto; white-space:pre-wrap; display:none; }
      .err { color:#dc2626; }

      :host([data-theme="dark"]) .card { background:#0b0b0d; color:#ffffff; border-color:#2d2d35; box-shadow:0 2px 10px rgba(0,0,0,0.55); }
      :host([data-theme="dark"]) .hdr { color:#93c5fd; }
      :host([data-theme="dark"]) .step { border-top-color:#22222a; color:#ffffff; }
      :host([data-theme="dark"]) .read { background:#163826; color:#56d364; }
      :host([data-theme="dark"]) .write { background:#3a2b12; color:#e3b341; }
      :host([data-theme="dark"]) .destructive { background:#3f181c; color:#f85149; }
      :host([data-theme="dark"]) button { border-color:#394659; background:#18181f; color:#ffffff; }
      :host([data-theme="dark"]) button:hover { background:#24242e; }
      :host([data-theme="dark"]) button.ok { border-color:#2ea043; color:#56d364; }
      :host([data-theme="dark"]) button.deny { border-color:#f85149; color:#f85149; }
      :host([data-theme="dark"]) .pill { background:#1f2a38; color:#79c0ff; }
      :host([data-theme="dark"]) .drawer { background:#000000; color:#ffffff; border-color:#2d2d35; }
      :host([data-theme="dark"]) .err { color:#f85149; }
    `;

    const card = document.createElement('div');
    card.className = 'card';
    card.innerHTML = `<div class="hdr"><span>Dreamwalk MCP v2</span><span>${runId}</span></div>`;

    this.listEl = document.createElement('div');
    this.footerEl = document.createElement('div');
    this.drawerEl = document.createElement('pre');
    this.drawerEl.className = 'drawer';

    card.append(this.listEl, this.footerEl, this.drawerEl);
    this.shadow.append(style, card);
  }

  setStreaming(): void {
    this.footerEl.textContent = 'Streaming mcp-v2 block…';
  }

  setParseError(msg: string): void {
    this.footerEl.innerHTML = '';
    const span = document.createElement('span');
    span.className = 'err';
    span.textContent = `Parse error: ${msg}`;
    this.footerEl.appendChild(span);
  }

  updateStep(msg: Extract<ServerMsg, { type: 'step_state' }>): void {
    let row = this.steps.get(msg.step_id);
    if (!row) {
      row = document.createElement('div');
      row.className = 'step';
      this.steps.set(msg.step_id, row);
      this.listEl.appendChild(row);
    }
    row.innerHTML = '';

    const badge = document.createElement('span');
    badge.className = `badge ${msg.tier}`;
    badge.textContent = BADGE_LABEL[msg.tier];

    const label = document.createElement('span');
    label.textContent = `${msg.op} (${msg.status})`;
    row.append(badge, label);

    if (msg.status === 'awaiting_approval') {
      const actions = document.createElement('div');
      actions.className = 'actions';
      const approveBtn = document.createElement('button');
      approveBtn.className = 'ok';
      approveBtn.textContent = 'Approve';
      approveBtn.onclick = () => this.callbacks.onApprove(this.runId, msg.step_id, true);

      const denyBtn = document.createElement('button');
      denyBtn.className = 'deny';
      denyBtn.textContent = 'Deny';
      denyBtn.onclick = () => this.callbacks.onApprove(this.runId, msg.step_id, false);

      actions.append(approveBtn, denyBtn);
      row.appendChild(actions);
    } else if (msg.error) {
      const err = document.createElement('span');
      err.className = 'err';
      err.textContent = msg.error;
      row.appendChild(err);
    }
  }

  setComplete(handles: string[], elapsedMs: number): void {
    this.footerEl.textContent = `Completed in ${elapsedMs}ms `;
    for (const h of handles) {
      const pill = document.createElement('span');
      pill.className = 'pill';
      pill.textContent = h;
      pill.onclick = () => this.callbacks.onInspectHandle(h);
      this.footerEl.appendChild(pill);
    }
  }

  showHandleContent(handle: string, content: string): void {
    this.drawerEl.style.display = 'block';
    this.drawerEl.textContent = `${handle}\n${content}`;
  }

  static statusColor(status: StepStatus): string {
    return status === 'completed' ? '#56d364' : '#8ab4f8';
  }
}
