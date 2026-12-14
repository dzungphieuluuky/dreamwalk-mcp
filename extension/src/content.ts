import { detectPlatform } from './platforms/index.js';
import { RawParseResult, ServerMsg, WasmApi } from './types.js';
import { DreamwalkCard } from './ui/card.js';

const adapter = detectPlatform();
let wasmApi: WasmApi | null = null;
const cardsByRun = new Map<string, { card: DreamwalkCard; conversationKey: string }>();
const mountedFingerprints = new Set<string>();
const settledCodeNodes = new WeakSet<HTMLElement>();
const streamingCards = new WeakMap<HTMLElement, DreamwalkCard>();
const autoSubmitEnabled = false;

async function loadWasm(): Promise<WasmApi> {
  if (wasmApi) return wasmApi;
  const url = chrome.runtime.getURL('dist/wasm/dw_wasm.js');
  const mod = (await import(url)) as WasmApi & { default?: () => Promise<void> };
  if (typeof mod.default === 'function') {
    await mod.default();
  }
  wasmApi = mod;
  return mod;
}

function sendClientMsg(payload: Record<string, unknown>): void {
  chrome.runtime.sendMessage({ kind: 'dw_client_msg', payload }).catch(() => {});
}

async function fingerprint(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .slice(0, 8)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function wasExecuted(fp: string): Promise<boolean> {
  const res = await chrome.storage.session.get(fp);
  return Boolean(res[fp]);
}

async function markExecuted(fp: string): Promise<void> {
  await chrome.storage.session.set({ [fp]: true });
}

let attachButtonEl: HTMLButtonElement | null = null;

function isDarkTheme(): boolean {
  const root = document.documentElement;
  const body = document.body;
  if (
    root.classList.contains('dark') ||
    root.classList.contains('dark-theme') ||
    body?.classList.contains('dark-theme') ||
    root.getAttribute('data-theme') === 'dark' ||
    body?.getAttribute('data-theme') === 'dark'
  ) {
    return true;
  }
  const bg = body ? getComputedStyle(body).backgroundColor : '';
  const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  if (m) {
    const lum = 0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3]);
    return lum < 128;
  }
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false;
}

function applyTheme(): void {
  const dark = isDarkTheme();
  const theme = dark ? 'dark' : 'light';
  document.documentElement.dataset.dwTheme = theme;

  if (!document.getElementById('dw-code-theme-style')) {
    const style = document.createElement('style');
    style.id = 'dw-code-theme-style';
    style.textContent = `
      html[data-dw-theme="dark"] pre,
      html[data-dw-theme="dark"] pre code,
      html[data-dw-theme="dark"] code-block pre,
      html[data-dw-theme="dark"] code-block code {
        background-color: #0b0b0d !important;
        color: #ffffff !important;
      }
      html[data-dw-theme="light"] pre,
      html[data-dw-theme="light"] pre code,
      html[data-dw-theme="light"] code-block pre,
      html[data-dw-theme="light"] code-block code {
        background-color: #ffffff !important;
        color: #111827 !important;
      }
    `;
    (document.head ?? document.documentElement).appendChild(style);
  }

  for (const el of document.querySelectorAll<HTMLElement>('[data-dw-card]')) {
    el.dataset.theme = theme;
  }

  if (attachButtonEl) {
    attachButtonEl.style.background = dark ? '#0b0b0d' : '#ffffff';
    attachButtonEl.style.color = dark ? '#ffffff' : '#111827';
    attachButtonEl.style.borderColor = dark ? '#3b82f6' : '#2563eb';
  }
}

function mountAttachButton(): void {
  if (!adapter || document.querySelector('[data-dw-attach-host]')) return;
  const host = document.createElement('div');
  host.dataset.dwAttachHost = 'true';
  host.style.cssText = 'position:fixed;top:68px;right:20px;z-index:2147483647;';
  const shadow = host.attachShadow({ mode: 'open' });

  const btn = document.createElement('button');
  btn.dataset.dwAttach = 'true';
  btn.textContent = 'Attach MCP v2 Context';
  btn.style.cssText = [
    'all:initial',
    'display:inline-flex',
    'align-items:center',
    'gap:6px',
    'padding:8px 14px',
    'border-radius:999px',
    'background:#1f2937',
    'color:#93c5fd',
    'border:1px solid #3b82f6',
    'box-shadow:0 4px 14px rgba(0,0,0,0.45)',
    'cursor:pointer',
    'font:600 12px/1.2 ui-monospace,SFMono-Regular,Menlo,monospace',
  ].join(';');
  btn.onclick = () => sendClientMsg({ type: 'get_catalog', hot_limit: 12 });

  shadow.appendChild(btn);
  document.documentElement.appendChild(host);
  attachButtonEl = btn;
  applyTheme();
}

async function scanLatestMessages(): Promise<void> {
  if (!adapter) return;
  const wasm = await loadWasm().catch(() => null);
  if (!wasm) return;

  const allNodes = adapter.getAssistantMessageNodes();
  const startIdx = Math.max(0, allNodes.length - 2);
  const recentNodes = allNodes.slice(startIdx);
  const domInsertions: Array<{ preEl: HTMLElement; cardHost: HTMLElement }> = [];

  for (let i = 0; i < recentNodes.length; i++) {
    const msgIdx = startIdx + i;
    const node = recentNodes[i];
    const streaming = adapter.isMessageStreaming(node);
    const codeNodes = node.querySelectorAll<HTMLElement>('pre code');

    for (const codeEl of codeNodes) {
      if (settledCodeNodes.has(codeEl)) continue;

      const rawCode = codeEl.textContent ?? '';
      if (!rawCode.includes('"kind"')) continue;

      const preEl = codeEl.closest('pre') ?? codeEl;

      if (streaming) {
        if (!streamingCards.has(preEl)) {
          const card = new DreamwalkCard('streaming', {
            onApprove: () => {},
            onInspectHandle: () => {},
          });
          card.host.dataset.theme = isDarkTheme() ? 'dark' : 'light';
          card.setStreaming();
          streamingCards.set(preEl, card);
          domInsertions.push({ preEl, cardHost: card.host });
        }
        continue;
      }

      const parsed = JSON.parse(wasm.parse_raw_block(rawCode)) as RawParseResult;
      const convKey = adapter.getConversationKey();
      const fp = await fingerprint(`${convKey}:${msgIdx}:${rawCode}`);
      settledCodeNodes.add(codeEl);

      const priorStreamCard = streamingCards.get(preEl);
      if (priorStreamCard) {
        priorStreamCard.host.remove();
        streamingCards.delete(preEl);
      }

      if (mountedFingerprints.has(fp) || node.querySelector(`[data-dw-card="${fp}"]`)) {
        continue;
      }
      mountedFingerprints.add(fp);

      const card = new DreamwalkCard(fp, {
        onApprove: (runId, stepId, approved) =>
          sendClientMsg({ type: 'approve_step', run_id: runId, step_id: stepId, approved }),
        onInspectHandle: (handle) =>
          sendClientMsg({ type: 'inspect_handle', handle, offset: 0, limit: 2000 }),
      });
      card.host.dataset.theme = isDarkTheme() ? 'dark' : 'light';
      cardsByRun.set(fp, { card, conversationKey: convKey });
      domInsertions.push({ preEl, cardHost: card.host });

      if ('Err' in parsed) {
        card.setParseError(parsed.Err.message);
      } else if ('Ok' in parsed && !(await wasExecuted(fp))) {
        await markExecuted(fp);
        sendClientMsg({ type: 'run_block', run_id: fp, block: parsed.Ok });
      }
    }
  }

  if (domInsertions.length > 0) {
    requestAnimationFrame(() => {
      for (const { preEl, cardHost } of domInsertions) {
        preEl.insertAdjacentElement('afterend', cardHost);
      }
    });
  }
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.kind !== 'dw_server_msg' || !adapter) return;
  const payload = msg.payload as ServerMsg;

  if (payload.type === 'catalog') {
    if (attachButtonEl) {
      const rawK = (payload.raw_tokens_est / 1000).toFixed(1);
      const cmpK = (payload.compiled_tokens_est / 1000).toFixed(1);
      attachButtonEl.textContent = `MCP v2 Attached (${rawK}k → ${cmpK}k tok)`;
    }
    adapter.insertPrompt(payload.prompt);
    return;
  }

  if (payload.type === 'step_state') {
    cardsByRun.get(payload.run_id)?.card.updateStep(payload);
    return;
  }

  if (payload.type === 'handle_content') {
    for (const entry of cardsByRun.values()) {
      entry.card.showHandleContent(payload.handle, payload.content);
    }
    return;
  }

  if (payload.type === 'run_complete') {
    const entry = cardsByRun.get(payload.run_id);
    if (!entry) return;
    entry.card.setComplete(payload.handles, payload.elapsed_ms);

    if (entry.conversationKey !== adapter.getConversationKey()) return;

    const paste = `\`\`\`dw-out\n${payload.compact_result.trimEnd()}\n\`\`\``;
    adapter.insertPrompt(paste);
    if (autoSubmitEnabled) {
      adapter.clickSubmit();
    }
  }
});

if (adapter) {
  mountAttachButton();
  applyTheme();
  window.addEventListener('popstate', mountAttachButton);
  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);
  const themeObserver = new MutationObserver(applyTheme);
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme'] });
  if (document.body) {
    themeObserver.observe(document.body, { attributes: true, attributeFilter: ['class', 'data-theme'] });
  }

  let rafScheduled = false;
  let dirtyDuringFrame = false;

  const scheduleScan = (): void => {
    if (rafScheduled) {
      dirtyDuringFrame = true;
      return;
    }
    rafScheduled = true;
    requestAnimationFrame(() => {
      void scanLatestMessages().finally(() => {
        rafScheduled = false;
        if (dirtyDuringFrame) {
          dirtyDuringFrame = false;
          scheduleScan();
        }
      });
    });
  };

  const observer = new MutationObserver(scheduleScan);
  observer.observe(adapter.getTranscriptRoot(), { childList: true, subtree: true });
}
