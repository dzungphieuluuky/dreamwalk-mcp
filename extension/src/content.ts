import { detectPlatform } from './platforms/index.js';
import { ParsedBlock, ServerMsg, WasmApi } from './types.js';
import { DreamwalkCard } from './ui/card.js';

const adapter = detectPlatform();
let wasmApi: WasmApi | null = null;
const cardsByRun = new Map<string, { card: DreamwalkCard; conversationKey: string }>();
const mountedFingerprints = new Set<string>();
let autoSubmitEnabled = false;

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

function mountAttachButton(): void {
  if (!adapter || document.querySelector('[data-dw-attach]')) return;
  const btn = document.createElement('button');
  btn.dataset.dwAttach = 'true';
  btn.textContent = 'Attach MCP v2 Context';
  btn.style.cssText =
    'position:fixed;bottom:16px;right:16px;z-index:99999;padding:8px 12px;border-radius:8px;background:#11161d;color:#8ab4f8;border:1px solid #2b3544;cursor:pointer;font:12px monospace;';
  btn.onclick = () => sendClientMsg({ type: 'get_catalog', hot_limit: 12 });
  document.body.appendChild(btn);
}

async function scanLatestMessages(): Promise<void> {
  if (!adapter) return;
  const wasm = await loadWasm().catch(() => null);
  if (!wasm) return;

  const nodes = adapter.getAssistantMessageNodes();
  for (let msgIdx = 0; msgIdx < nodes.length; msgIdx++) {
    const node = nodes[msgIdx];
    const codeNodes = node.querySelectorAll<HTMLElement>('pre code');
    for (const codeEl of codeNodes) {
      // Read code.textContent strictly to avoid Copy-code UI chrome.
      const rawCode = codeEl.textContent ?? '';
      if (!rawCode.includes('"kind"') && !rawCode.includes('mcp-v2')) continue;

      const wrapped = `\`\`\`mcp-v2\n${rawCode}\n\`\`\``;
      const blocks: ParsedBlock[] = wasm.parse_markdown_blocks(wrapped);
      if (blocks.length === 0) continue;

      const convKey = adapter.getConversationKey();
      const fp = await fingerprint(`${convKey}:${msgIdx}:${rawCode}`);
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
      cardsByRun.set(fp, { card, conversationKey: convKey });
      codeEl.parentElement?.insertAdjacentElement('afterend', card.host);

      const first = blocks[0];
      if ('Streaming' in first) {
        card.setStreaming();
      } else if ('Err' in first.Complete) {
        card.setParseError(first.Complete.Err.message);
      } else if ('Ok' in first.Complete && !(await wasExecuted(fp))) {
        await markExecuted(fp);
        sendClientMsg({ type: 'run_block', run_id: fp, block: first.Complete.Ok });
      }
    }
  }
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.kind !== 'dw_server_msg' || !adapter) return;
  const payload = msg.payload as ServerMsg;

  if (payload.type === 'catalog') {
    const btn = document.querySelector<HTMLButtonElement>('[data-dw-attach]');
    if (btn) {
      const rawK = (payload.raw_tokens_est / 1000).toFixed(1);
      const cmpK = (payload.compiled_tokens_est / 1000).toFixed(1);
      btn.textContent = `MCP v2 Attached (${rawK}k → ${cmpK}k tok)`;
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

    // Cross-chat paste isolation: never paste Chat A's result into Chat B.
    if (entry.conversationKey !== adapter.getConversationKey()) return;

    const paste = wasmApi
      ? wasmApi.build_result_paste(JSON.stringify(payload))
      : `\`\`\`mcp-v2-result\n${payload.compact_result}\n\`\`\``;
    adapter.insertPrompt(paste);
    if (autoSubmitEnabled) {
      adapter.clickSubmit();
    }
  }
});

if (adapter) {
  mountAttachButton();
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  const observer = new MutationObserver(() => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      void scanLatestMessages();
    }, 120);
  });
  observer.observe(document.body, { childList: true, subtree: true });
}
