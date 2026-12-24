/**
 * Receives captures pushed from the background (capture shortcut) and inserts
 * them into the active AI adapter's chat input. If no adapter is active yet the
 * payload is buffered and flushed when one activates.
 */
import { eventBus } from '../events/event-bus';
import { useAdapterStore } from '../stores/adapter.store';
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
  const plugin = useAdapterStore.getState().getActiveAdapter()?.plugin;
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
  flushListenerUnsubscribe = eventBus.on('adapter:activated', () => {
    if (flushing || bufferedQueue.length === 0) return;
    const plugin = useAdapterStore.getState().getActiveAdapter()?.plugin;
    if (!plugin?.insertText) return;
    void flushBufferedCaptures();
  });
}

async function flushBufferedCaptures(): Promise<void> {
  flushing = true;
  try {
    while (bufferedQueue.length > 0) {
      const plugin = useAdapterStore.getState().getActiveAdapter()?.plugin;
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
  // On a freshly-opened AI tab the adapter activates before the site's SPA has
  // rendered its chat input, so insertText can fail at first — retry briefly.
  for (let attempt = 0; attempt < INSERT_RETRIES; attempt++) {
    const plugin = useAdapterStore.getState().getActiveAdapter()?.plugin;
    try {
      if (plugin?.insertText && (await plugin.insertText(payload.text, { source: 'capture' })) !== false) {
        logger.debug('[CaptureReceiver] Capture inserted');
        if (payload.autoSubmit && plugin.submitForm) {
          setTimeout(() => {
            plugin.submitForm?.().catch(err => logger.error('[CaptureReceiver] Auto-submit failed:', err));
          }, AUTO_SUBMIT_DELAY);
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
