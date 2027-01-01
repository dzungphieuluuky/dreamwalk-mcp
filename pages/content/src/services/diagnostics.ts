import {
  diagnostic,
  type Context,
  type DiagnosticMeta,
  type Reason,
} from '../../../../packages/core-automation/src/diagnostics';
export type { Context, DiagnosticMeta };
const hosts: Record<string, Context['adapter']> = {
  'chatgpt.com': 'ChatGPT',
  'gemini.google.com': 'Gemini',
  'aistudio.google.com': 'AI Studio',
  'www.google.com': 'Google AI Mode',
  'claude.ai': 'Claude',
  'chat.deepseek.com': 'DeepSeek',
  'grok.com': 'Grok',
  'github.com': 'Copilot',
  'www.kimi.com': 'Kimi',
  'chat.mistral.ai': 'Mistral',
  'openrouter.ai': 'OpenRouter',
  'www.perplexity.ai': 'Perplexity',
  'chat.qwen.ai': 'Qwen',
  't3.chat': 'T3 Chat',
  'chat.z.ai': 'Z',
};
const replies = new WeakMap<Element, Context>();
const cards = new WeakMap<Element, Context>();
const started = new WeakSet<Context>();
const rejected = new WeakSet<Context>();
// Keep correlation out of page-visible CustomEvent details.
export const deliveries = new WeakMap<object, Context>();
export const previews = new WeakSet<File>();
function snapshot(context: Context): Context {
  const state = (window as any).__mcpAutomationState;
  const status = window.mcpClient?.getConnectionStatus?.();
  return {
    ...context,
    autoExecute: state?.autoExecute ?? null,
    autoInsert: state?.autoInsert ?? null,
    autoSubmit: state?.autoSubmit ?? null,
    connection: status === 'connected' || status === 'disconnected' ? status : 'unknown',
  };
}
export function record(context: Context | undefined, reason: Reason, start?: number, meta?: DiagnosticMeta) {
  if (!context) return;
  try {
    if (reason === 'invalid') {
      if (rejected.has(context)) return;
      rejected.add(context);
    }
    const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
    const enrichedMeta: DiagnosticMeta | undefined =
      meta || hidden ? { ...meta, ...(hidden && !meta?.visibility ? { visibility: 'hidden' } : {}) } : undefined;
    const event = diagnostic(
      snapshot(context),
      reason,
      start === undefined ? undefined : Math.round(performance.now() - start),
      enrichedMeta,
    );
    void chrome.runtime.sendMessage({ type: 'mcp:trace', event }).catch(() => {});
    return event;
  } catch {
    return;
  }
}
export function cardTrace(card: Element | null, run?: 'automatic' | 'manual' | 'rerun') {
  if (!card) return;
  try {
    const anchor = card.getRootNode() instanceof ShadowRoot ? (card.getRootNode() as ShadowRoot).host : card;
    const reply =
      anchor.closest(
        '[data-message-author-role="assistant"], [data-turn-role="Model"], ms-chat-turn, model-response, [data-role="assistant"], [data-container-id="main-col"]',
      ) ??
      anchor.parentElement ??
      anchor;
    let context = cards.get(card);
    if (!context || (run && started.has(context))) {
      if (context) record(context, 'superseded');
      const previousCard = cards.get(card);
      const previous = previousCard ?? replies.get(reply);
      context = snapshot({
        turnId: previous?.turnId ?? crypto.randomUUID(),
        callId: previousCard?.callId ?? crypto.randomUUID(),
        attemptId: crypto.randomUUID(),
        batchId: previousCard ? crypto.randomUUID() : (previous?.batchId ?? crypto.randomUUID()),
        adapter: hosts[location.hostname] ?? 'Other',
        connection: 'unknown',
        autoExecute: null,
        autoInsert: null,
        autoSubmit: null,
      });
      if (!previous) replies.set(reply, context);
      cards.set(card, context);
      record(context, 'candidate');
      if (run) record(context, 'parsed');
    }
    if (run) {
      started.add(context);
      record(context, run);
    }
    return context;
  } catch {
    return;
  }
}
export function completion(detail: object, context?: Context) {
  if (context) deliveries.set(detail, context);
  document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail }));
}
