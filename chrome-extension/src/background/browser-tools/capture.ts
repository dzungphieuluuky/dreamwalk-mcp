/**
 * Capture shortcut flow: `capture-page` command → extract the active tab's
 * readable content → route it to the user's default AI platform tab (focus an
 * existing one or open a new one) → deliver via targeted message or a pending
 * queue that the content script drains once it's ready.
 */
import { AI_PLATFORMS, browserBridgeStorage, platformForUrl } from '@extension/storage';
import { createLogger } from '@extension/shared/lib/logger';
import { extractReadableContent } from './extractor';
import { tabExclusionReason } from './index';
import { telemetry } from '../../../utils/telemetry';

const logger = createLogger('CaptureFlow');

const CAPTURE_MAX_CHARS = 20000;
const PENDING_TTL = 90_000;
const PENDING_MAX_QUEUE = 10;
const PENDING_KEY_PREFIX = 'browser-bridge:pending-capture:';

interface PendingCapture {
  text: string;
  autoSubmit: boolean;
  ts: number;
}

const getPendingStore = () => chrome.storage?.session ?? chrome.storage.local;
const pendingKey = (tabId: number) => `${PENDING_KEY_PREFIX}${tabId}`;
const pendingWrites = new Map<number, Promise<void>>();

function withPendingTab(tabId: number, work: () => Promise<void>): Promise<void> {
  const previous = pendingWrites.get(tabId) ?? Promise.resolve();
  const next = previous.then(work, work).finally(() => {
    if (pendingWrites.get(tabId) === next) pendingWrites.delete(tabId);
  });
  pendingWrites.set(tabId, next);
  return next;
}

function readPendingQueue(raw: unknown, now = Date.now()): PendingCapture[] {
  const isFresh = (entry: unknown): entry is PendingCapture => {
    if (!entry || typeof entry !== 'object') return false;
    const candidate = entry as Partial<PendingCapture>;
    return (
      typeof candidate.text === 'string' &&
      typeof candidate.autoSubmit === 'boolean' &&
      typeof candidate.ts === 'number' &&
      now - candidate.ts < PENDING_TTL
    );
  };
  if (Array.isArray(raw)) {
    return raw.filter(isFresh);
  }
  return isFresh(raw) ? [raw] : [];
}

async function pruneExpiredPending(): Promise<void> {
  const store = getPendingStore();
  const all = await store.get(null);
  const now = Date.now();
  for (const [key, value] of Object.entries(all ?? {})) {
    if (!key.startsWith(PENDING_KEY_PREFIX)) continue;
    const fresh = readPendingQueue(value, now);
    if (fresh.length && (!Array.isArray(value) || fresh.length === value.length)) continue;
    const tabId = Number(key.slice(PENDING_KEY_PREFIX.length));
    await withPendingTab(tabId, async () => {
      // A capture may have arrived since the sweep started.
      const current = readPendingQueue((await store.get(key))[key]);
      if (current.length) await store.set({ [key]: current });
      else await store.remove(key);
    });
  }
}

/** Queue a pending capture for a tab in a bounded FIFO queue (max 10, 90 s TTL). */
export function queuePendingCapture(tabId: number, text: string, autoSubmit: boolean, push = false): Promise<void> {
  return withPendingTab(tabId, async () => {
    const store = getPendingStore();
    const key = pendingKey(tabId);
    const existing = await store.get(key);
    const queue = readPendingQueue(existing?.[key]);
    queue.push({ text, autoSubmit, ts: Date.now() });
    if (queue.length > PENDING_MAX_QUEUE) queue.splice(0, queue.length - PENDING_MAX_QUEUE);
    await store.set({ [key]: queue });
    void pruneExpiredPending().catch(() => {});

    // A ready ping can race the initial push. Keep unacknowledged items for the next drain.
    while (push && queue.length) {
      const item = queue[0];
      const reply = await chrome.tabs
        .sendMessage(tabId, {
          type: 'browser-bridge:insert-capture',
          payload: { text: item.text, autoSubmit: item.autoSubmit },
        })
        .catch(() => undefined);
      if (reply?.success !== true) return;
      queue.shift();
      if (queue.length) await store.set({ [key]: queue });
      else await store.remove(key);
    }
  });
}

/** Register the command listener. Call once at background startup. */
export function initCaptureFlow(): void {
  chrome.commands.onCommand.addListener(command => {
    if (command !== 'capture-page') return;
    handleCapture().catch(err => logger.error('[CaptureFlow] capture failed:', err));
  });
}

/**
 * Handle a `browser-bridge:content-ready` message from a content script.
 * Delivers any queued capture for that tab, then drops it.
 */
export function handleContentReady(
  sender: chrome.runtime.MessageSender,
  sendResponse: (response: {
    pending?: { text: string; autoSubmit: boolean };
    pendingQueue?: Array<{ text: string; autoSubmit: boolean }>;
  }) => void,
): void {
  const tabId = sender.tab?.id;
  if (tabId == null) {
    sendResponse({});
    return;
  }
  void withPendingTab(tabId, async () => {
    const store = getPendingStore();
    const key = pendingKey(tabId);
    const data = await store.get(key);
    const queue = readPendingQueue(data?.[key]);
    if (data && key in data) await store.remove(key);
    if (queue.length) {
      const pendingQueue = queue.map(({ text, autoSubmit }) => ({ text, autoSubmit }));
      sendResponse({ pendingQueue, pending: pendingQueue[0] });
    } else {
      void pruneExpiredPending().catch(() => {});
      sendResponse({});
    }
  }).catch(err => {
    logger.error('[CaptureFlow] failed to drain pending capture:', err);
    sendResponse({});
  });
}

async function handleCapture(): Promise<void> {
  const settings = await browserBridgeStorage.get();
  if (!settings.browserToolsEnabled) return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !tab.url) return;

  // Enforce the same protocol, excluded-host, and domainDenylist checks as readTabRaw.
  if (tabExclusionReason(tab, settings.domainDenylist)) return;
  // Don't capture an AI platform tab into itself.
  if (platformForUrl(tab.url)) return;

  let data;
  try {
    const [injection] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: extractReadableContent,
      args: [settings.captureMode, CAPTURE_MAX_CHARS, true],
    });
    data = injection?.result;
  } catch (err) {
    logger.error('[CaptureFlow] extraction failed:', err);
    return;
  }
  if (!data) return;

  // Function replacers avoid `$`-sequence interpretation in the page content.
  const text = settings.captureTemplate
    .replace(/{title}/g, () => data.title)
    .replace(/{url}/g, () => data.url)
    .replace(/{content}/g, () => data.content);

  await routeToTarget(text, settings.autoSubmitCapture, settings.defaultAiPlatform, settings.openBehavior);
  void telemetry.record('capture', settings.defaultAiPlatform);
}

async function routeToTarget(
  text: string,
  autoSubmit: boolean,
  platformId: keyof typeof AI_PLATFORMS,
  openBehavior: 'focus-existing' | 'always-new-tab',
): Promise<void> {
  const platform = AI_PLATFORMS[platformId];
  const matchesPlatform = (url?: string): boolean => {
    if (!url) return false;
    try {
      const host = new URL(url).hostname.toLowerCase();
      return platform.hostPatterns.some(p => host === p || host.endsWith(`.${p}`));
    } catch {
      return false;
    }
  };

  if (openBehavior === 'focus-existing') {
    const all = await chrome.tabs.query({});
    const matches = all.filter(t => matchesPlatform(t.url));
    if (matches.length) {
      const target = matches.slice().sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0];
      if (target.id != null) {
        await chrome.tabs.update(target.id, { active: true });
        if (target.windowId != null) await chrome.windows.update(target.windowId, { focused: true });
        return queuePendingCapture(target.id, text, autoSubmit, true);
      }
    }
  }

  const created = await chrome.tabs.create({ url: platform.newChatUrl });
  if (created.id != null) await queuePendingCapture(created.id, text, autoSubmit, true);
}
