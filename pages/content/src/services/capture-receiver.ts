/**
 * Receives captures pushed from the background (capture shortcut) and inserts
 * them into the active AI adapter's chat input. If no adapter is active yet the
 * payload is buffered and flushed when one activates.
 */
import { getComposerInput, isComposerClear } from './automation-delivery';
import { inputChips } from './input-chips';
import { useAppState } from '../stores/appState';
import { createLogger } from '@extension/shared/lib/logger';

const logger = createLogger('CaptureReceiver');

export interface CapturePayload {
  text: string;
  autoSubmit: boolean;
}

const AUTO_SUBMIT_DELAY = 1500;
const MAX_BUFFERED_CAPTURES = 10;

export type CaptureReceipt = 'inserted' | 'buffered' | 'failed';

let bufferedQueue: CapturePayload[] = [];
let flushListenerUnsubscribe: (() => void) | null = null;
let flushing = false;

/** Reset module-level queue and listener state for tests. */
export function resetCaptureReceiverForTests(): void {
  bufferedQueue = [];
  flushing = false;
  if (flushListenerUnsubscribe) {
    flushListenerUnsubscribe();
    flushListenerUnsubscribe = null;
  }
}

/** Handle an incoming capture (from a targeted message or the pending queue). */
export async function receiveCapture(payload: CapturePayload): Promise<CaptureReceipt> {
  const plugin = useAppState.getState().getActiveAdapter()?.plugin;
  if (!plugin?.insertText) {
    bufferedQueue.push(payload);
    if (bufferedQueue.length > MAX_BUFFERED_CAPTURES) {
      bufferedQueue = bufferedQueue.slice(bufferedQueue.length - MAX_BUFFERED_CAPTURES);
    }
    attachFlushListener();
    logger.debug('[CaptureReceiver] No active adapter yet, buffering capture');
    return 'buffered';
  }
  return insertCapture(payload);
}

function attachFlushListener(): void {
  if (flushListenerUnsubscribe) return;
  flushListenerUnsubscribe = useAppState.subscribe(
    s => s.activeAdapterName,
    name => {
      if (!name || flushing || bufferedQueue.length === 0) return;
      const plugin = useAppState.getState().getActiveAdapter()?.plugin;
      if (!plugin?.insertText) return;
      void flushBufferedCaptures();
    },
  );
}

async function flushBufferedCaptures(): Promise<void> {
  flushing = true;
  try {
    while (bufferedQueue.length > 0) {
      const plugin = useAppState.getState().getActiveAdapter()?.plugin;
      if (!plugin?.insertText) break;
      const next = bufferedQueue.shift()!;
      await insertCapture(next);
    }
  } finally {
    flushing = false;
  }
}

const INSERT_RETRIES = 15;
const INSERT_RETRY_DELAY = 1000;

async function insertCapture(payload: CapturePayload): Promise<'inserted' | 'failed'> {
  const url = location.href;
  // On a freshly-opened AI tab the adapter activates before the site's SPA has
  // rendered its chat input, so insertText can fail at first — retry briefly.
  for (let attempt = 0; attempt < INSERT_RETRIES; attempt++) {
    const plugin = useAppState.getState().getActiveAdapter()?.plugin;
    if (location.href !== url) return 'failed';
    try {
      const input = payload.autoSubmit && plugin?.submitForm && getComposerInput(plugin);
      const clear = input && isComposerClear(plugin) && !inputChips.hasPendingChips();
      if (plugin?.insertText && (await plugin.insertText(payload.text, { source: 'capture' })) !== false) {
        logger.debug('[CaptureReceiver] Capture inserted');
        if (clear && input && plugin.submitForm) {
          const current = () =>
            location.href === url &&
            useAppState.getState().getActiveAdapter()?.plugin === plugin &&
            getComposerInput(plugin) === input;
          const submit = async () => {
            if (!current() || !payload.text.trim()) return;
            if (inputChips.hasPendingChips()) {
              if (!(await inputChips.flushBeforeSubmit(plugin, payload.text)) || !current()) return;
            } else if (!isComposerClear(plugin, payload.text)) return;
            await plugin.submitForm?.({ automatic: true });
          };
          const cancel = () => clearTimeout(timer);
          const timer = setTimeout(() => {
            input.removeEventListener('input', cancel);
            void submit().catch(err => logger.error('[CaptureReceiver] Auto-submit failed:', err));
          }, AUTO_SUBMIT_DELAY);
          input.addEventListener('input', cancel, { once: true });
        }
        return 'inserted';
      }
    } catch (err) {
      logger.debug(`[CaptureReceiver] Insert attempt ${attempt + 1} failed:`, err);
    }
    await new Promise(r => setTimeout(r, INSERT_RETRY_DELAY));
  }
  logger.error('[CaptureReceiver] Failed to insert capture after retries (chat input never appeared?)');
  return 'failed';
}
