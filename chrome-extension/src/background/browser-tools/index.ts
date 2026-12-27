import type { BrowserToolName } from '../../../../packages/core-protocol/src/tool-identity';
import { normalizeConversationKey } from '../../../../packages/core-automation/src/conversation-scope';
/**
 * Virtual "browser" tool server. Exposes browser_* tools that appear in the
 * sidebar / instruction prompt like real MCP tools but execute locally in the
 * background service worker. All permission enforcement lives here — never trust
 * the prompt.
 */
import { browserBridgeStorage, isDeniedHostname, normalizeHostname } from '@extension/storage';
import { createLogger } from '@extension/shared/lib/logger';
import {
  extractReadableContent,
  extractSelection,
  snapshotInteractive,
  snapshotHash,
  snapshotToTsv,
  doInteract,
  waitInPage,
} from './extractor';

const logger = createLogger('BrowserTools');

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

const DEFAULT_MAX_CHARS = 8000;
const MAX_ALLOWED_CHARS = 200_000;
const MAX_INTERACT_ACTIONS = 25;

// Per-caller-scope + target-tab last snapshot identity (bounded worker-lifetime LRU): unchanged pages dedup to a stub.
const MAX_SNAPSHOT_HASHES = 100;
const lastSnapshotHashes = new Map<string, string>();

function setLastSnapshotHash(cacheKey: string, hash: string): void {
  lastSnapshotHashes.delete(cacheKey);
  lastSnapshotHashes.set(cacheKey, hash);
  while (lastSnapshotHashes.size > MAX_SNAPSHOT_HASHES) {
    const oldest = lastSnapshotHashes.keys().next().value;
    if (oldest === undefined) break;
    lastSnapshotHashes.delete(oldest);
  }
}

/** Clear cached snapshot hashes for tests. */
export function clearSnapshotCacheForTests(): void {
  lastSnapshotHashes.clear();
}
const NEED_PERMISSION_MSG =
  'Browser tools need browser access to read tabs. Ask the user to click "Allow access" under Browser access in the extension settings, then try again.';

// Hostnames that block content-script injection or should never be touched.
const EXCLUDED_HOSTS = ['chromewebstore.google.com', 'chrome.google.com', 'addons.mozilla.org'];

/** Normalized tool shape the rest of the app expects. */
interface BrowserTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  schema: string;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean };
}

const defineTool = (
  name: BrowserToolName,
  description: string,
  inputSchema: Record<string, unknown>,
  annotations: { readOnlyHint: boolean; destructiveHint: boolean } = { readOnlyHint: true, destructiveHint: false },
): BrowserTool => ({
  name,
  description,
  input_schema: inputSchema,
  schema: JSON.stringify(inputSchema),
  annotations,
});

const noArgs = { type: 'object', properties: {}, additionalProperties: false } as const;

const READ_TOOLS: BrowserTool[] = [
  defineTool(
    'browser_list_tabs',
    'List the open browser tabs the user is willing to share (excludes browser/extension pages and denylisted sites). Returns a JSON array of {tabId, title, url, active, windowId, pinned}. Call this first to discover tabIds for the other browser tools.',
    noArgs,
  ),
  defineTool(
    'browser_read_tab',
    'Read the readable text content of an open browser tab. Pass the tabId from browser_list_tabs. Optional "mode": "article" (main readable content, default) or "full_text" (whole page text). Optional "maxChars" caps the returned length (default 8000); the result notes whether it was truncated. Optional "include_links" inlines hyperlink URLs as [text](url) (default true).',
    {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: 'The tabId from browser_list_tabs.' },
        mode: { type: 'string', enum: ['article', 'full_text'], description: 'Extraction mode.' },
        maxChars: { type: 'number', description: 'Maximum characters of content to return.' },
        include_links: { type: 'boolean', description: 'Inline hyperlink URLs as [text](url). Default true.' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
  ),
  defineTool(
    'browser_snapshot_tab',
    'Snapshot the visible interactive elements (links, buttons, inputs, selects, etc.) of a tab and tag them with stable indices so browser_interact_tab can target them. Pass the tabId from browser_list_tabs. Optional "maxElements" caps how many are returned (default 60). Optional "query" returns only elements whose label matches the substring (case-insensitive); optional "scope" restricts to elements under a CSS selector — both cut token cost on large pages. Returns a JSON list of {index, tag, type, label} where type is the element\'s ARIA role when clearer than the tag.',
    {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: 'From browser_list_tabs.' },
        maxElements: { type: 'number', description: 'Cap (default 60).' },
        query: { type: 'string', description: 'Case-insensitive label substring filter.' },
        scope: { type: 'string', description: 'CSS selector to restrict the snapshot root.' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
  ),
  defineTool(
    'browser_get_selection',
    'Get the text the user currently has selected/highlighted in a tab, plus that tab title and url. Optional "tabId" (defaults to the active tab).',
    {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: 'Tab to read the selection from. Defaults to the active tab.' },
      },
      additionalProperties: false,
    },
  ),
  defineTool(
    'browser_wait',
    "Wait for a condition in a tab before reading or acting on it. `wait` = 'selector' | 'text' | 'url_substring' | 'ms' | 'load'; the target is passed in `value` (a CSS selector, page text, a URL substring, or milliseconds — 'load' needs no value). Optional `timeout` ms (default 6000, max 20000). Use before browser_read_tab / browser_snapshot_tab when a page loads content asynchronously. (Also available as a step inside browser_interact_tab.)",
    {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: 'From browser_list_tabs.' },
        wait: {
          type: 'string',
          enum: ['selector', 'text', 'url_substring', 'ms', 'load'],
          description: "What to wait for (default 'load').",
        },
        value: { type: 'string', description: 'CSS selector / page text / url substring / ms (not needed for load).' },
        timeout: { type: 'number', description: 'ms deadline (default 6000, max 20000).' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
  ),
];

const ACT_TOOLS: BrowserTool[] = [
  defineTool(
    'browser_open_tab',
    'Open a new browser tab at an http/https URL. Optional "background": true opens it without switching to it. Returns {tabId, url}.',
    {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Absolute http(s) URL to open.' },
        background: { type: 'boolean', description: 'Open in the background without focusing it.' },
      },
      required: ['url'],
      additionalProperties: false,
    },
    { readOnlyHint: false, destructiveHint: false },
  ),
  defineTool(
    'browser_navigate',
    "Navigate a tab (by tabId): load a new http/https URL, or go back/forward/reload. Pass `url` to load, or `action` = 'back' | 'forward' | 'reload' (url then optional).",
    {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: 'The tabId to navigate.' },
        url: { type: 'string', description: 'Absolute http(s) URL to load.' },
        action: {
          type: 'string',
          enum: ['back', 'forward', 'reload'],
          description: 'History/reload action (url optional).',
        },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
    { readOnlyHint: false, destructiveHint: false },
  ),
  defineTool(
    'browser_focus_tab',
    'Bring a tab (by tabId) to the foreground and focus its window.',
    {
      type: 'object',
      properties: { tabId: { type: 'number', description: 'The tabId to focus.' } },
      required: ['tabId'],
      additionalProperties: false,
    },
    { readOnlyHint: false, destructiveHint: false },
  ),
  defineTool(
    'browser_close_tab',
    'Close a tab by tabId.',
    {
      type: 'object',
      properties: { tabId: { type: 'number', description: 'The tabId to close.' } },
      required: ['tabId'],
      additionalProperties: false,
    },
    { readOnlyHint: false, destructiveHint: true },
  ),
  defineTool(
    'browser_interact_tab',
    "Interact with a tab: run one action or a batched sequence of actions (click, fill, select, hover, check/uncheck, press a key, scroll, get an element's text/value/attr, or wait for a selector/text/url/load) in a single call. Provide `actions` as an array of step objects, or the legacy single-action params. Target elements by `index` (from browser_snapshot_tab) or CSS `selector`. Steps run in order and stop at the first failure; each step reports its result. Pass the tabId from browser_list_tabs.",
    {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: 'From browser_list_tabs.' },
        actions: {
          type: 'array',
          description: 'Steps run in order, stop on first failure. Preferred over the single-action params.',
          items: {
            type: 'object',
            properties: {
              action: {
                type: 'string',
                enum: [
                  'click',
                  'fill',
                  'select',
                  'hover',
                  'check',
                  'uncheck',
                  'press',
                  'press_enter',
                  'scroll',
                  'get',
                  'wait',
                ],
              },
              index: { type: 'number', description: 'Element index from browser_snapshot_tab.' },
              selector: { type: 'string', description: 'CSS selector (alternative to index).' },
              value: {
                type: 'string',
                description:
                  "fill: text; select: option value/label; scroll: px or 'top'/'bottom'; press: key name e.g. 'Enter','Tab','ArrowDown'.",
              },
              modifiers: {
                type: 'array',
                items: { type: 'string', enum: ['ctrl', 'shift', 'alt', 'meta'] },
                description: 'For press: modifier keys held with the key.',
              },
              get: {
                type: 'string',
                enum: ['text', 'value', 'attr', 'exists'],
                description: 'For action=get: what to read.',
              },
              attr: { type: 'string', description: 'For get:attr — attribute name.' },
              wait: {
                type: 'string',
                enum: ['selector', 'text', 'url_substring', 'ms', 'load'],
                description: "For action=wait: what to wait for. arg comes from 'value'.",
              },
              timeout: { type: 'number', description: 'For action=wait: ms deadline (default 6000, max 20000).' },
            },
            required: ['action'],
            additionalProperties: false,
          },
        },
        action: {
          type: 'string',
          enum: [
            'click',
            'fill',
            'select',
            'hover',
            'check',
            'uncheck',
            'press',
            'press_enter',
            'scroll',
            'get',
            'wait',
          ],
          description: "Legacy single action (use 'actions' for sequences).",
        },
        index: { type: 'number' },
        selector: { type: 'string' },
        value: { type: 'string' },
        modifiers: { type: 'array', items: { type: 'string' } },
        get: { type: 'string' },
        attr: { type: 'string' },
        wait: { type: 'string' },
        timeout: { type: 'number' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
    { readOnlyHint: false, destructiveHint: false },
  ),
];

const ACT_TOOL_NAMES = new Set(ACT_TOOLS.map(t => t.name));

/** Tools to advertise given the current settings (read gated on browserToolsEnabled, act on browserControlEnabled). */
export const getBrowserToolAnnotations = (toolName: string): { readOnly: boolean; destructive: boolean } | null => {
  const found = [...READ_TOOLS, ...ACT_TOOLS].find(t => t.name === toolName);
  if (!found) return null;
  return {
    readOnly: found.annotations.readOnlyHint === true,
    destructive: found.annotations.destructiveHint === true,
  };
};

export async function getBrowserTools(): Promise<BrowserTool[]> {
  const settings = await browserBridgeStorage.get();
  if (!settings.browserToolsEnabled) return [];
  return settings.browserControlEnabled ? [...READ_TOOLS, ...ACT_TOOLS] : [...READ_TOOLS];
}

/** MCP-style text result — matches what real tools return so the renderer + auto-insert work unchanged. */
const textResult = (text: string, isError = false) => ({ isError, content: [{ type: 'text', text }] });
const errorResult = (text: string) => textResult(text, true);

/** Returns a human-readable reason the tab can't be accessed, or null if it's fine. */
export const tabExclusionReason = (tab: chrome.tabs.Tab, denylist: string[]): string | null => {
  if (!tab.url) return 'That tab has no accessible URL.';
  let host: string;
  try {
    const u = new URL(tab.url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      return 'That tab is a browser or extension page and cannot be accessed.';
    }
    host = normalizeHostname(u.hostname);
  } catch {
    return 'That tab has an invalid URL.';
  }
  if (EXCLUDED_HOSTS.some(h => host === h || host.endsWith(`.${h}`))) {
    return 'That tab is a browser store page and cannot be accessed.';
  }
  if (isDeniedHostname(host, denylist)) return 'That tab is on your denylist and cannot be accessed.';
  return null;
};

/** Checks both committed tab.url and in-flight tab.pendingUrl against exclusion + denylist rules. */
export const tabBlockedReason = (tab: chrome.tabs.Tab, denylist: string[]): string | null =>
  tabExclusionReason(tab, denylist) ??
  (tab.pendingUrl ? tabExclusionReason({ ...tab, url: tab.pendingUrl }, denylist) : null);

const parseTabId = (value: unknown): number | null => {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

const hasAllUrls = () => chrome.permissions.contains({ origins: ['<all_urls>'] });

/** Wait until a tab finishes loading (or timeout). */
async function waitForComplete(tabId: number, timeoutMs = 10000): Promise<chrome.tabs.Tab> {
  const start = Date.now();
  let tab = await chrome.tabs.get(tabId);
  while (Date.now() - start < timeoutMs && (tab.status !== 'complete' || tab.discarded)) {
    await new Promise(r => setTimeout(r, 200));
    tab = await chrome.tabs.get(tabId);
  }
  return tab;
}

/**
 * Wait for a condition on a tab. Shared by browser_wait and the interact_tab
 * batch loop. ms = sleep, load = tab status, url_substring = SW poll of tab.url,
 * selector/text = in-page poll via waitInPage.
 */
async function runWait(
  tabId: number,
  kind: string,
  arg: string,
  timeout: number,
  denylist: string[],
): Promise<{ note: string; matched: boolean; blocked?: string }> {
  const checkBlocked = async () => {
    const t = await chrome.tabs.get(tabId);
    return tabBlockedReason(t, denylist);
  };
  if (kind === 'ms') {
    await sleep(Math.min(Number(arg) || 1000, 20000));
    const blocked = await checkBlocked();
    if (blocked) return { note: `wait ms: stopped (${blocked})`, matched: false, blocked };
    return { note: 'wait ms: done', matched: true };
  }
  if (kind === 'load') {
    const t = await waitForComplete(tabId, timeout);
    const blocked = tabBlockedReason(t, denylist);
    if (blocked) return { note: `wait load: stopped (${blocked})`, matched: false, blocked };
    return { note: `wait load: status ${t.status}`, matched: t.status === 'complete' && !t.discarded };
  }
  if (kind === 'url_substring') {
    const deadline = Date.now() + timeout;
    let matched = false;
    while (Date.now() < deadline) {
      const cur = await chrome.tabs.get(tabId);
      const blocked = tabBlockedReason(cur, denylist);
      if (blocked) return { note: `wait url_substring: stopped (${blocked})`, matched: false, blocked };
      if ((cur.url || '').indexOf(arg) >= 0) {
        matched = true;
        break;
      }
      await sleep(150);
    }
    return { note: `wait url_substring: ${matched ? 'matched' : 'timeout'}`, matched };
  }
  const blockedBefore = await checkBlocked();
  if (blockedBefore)
    return { note: `wait ${kind}: stopped (${blockedBefore})`, matched: false, blocked: blockedBefore };
  const [inj] = await chrome.scripting.executeScript({
    target: { tabId },
    func: waitInPage,
    args: [kind, arg, timeout],
  });
  const blockedAfter = await checkBlocked();
  if (blockedAfter) return { note: `wait ${kind}: stopped (${blockedAfter})`, matched: false, blocked: blockedAfter };
  const r = inj?.result;
  return { note: `wait ${kind}: ${r?.note ?? 'no result'}`, matched: !!(r && r.matched) };
}

/**
 * Execute a browser_* tool. Returns an MCP-style text result (errors included) —
 * never throws, so a tool failure doesn't flip connection state.
 */
export async function executeBrowserTool(
  toolName: string,
  args: Record<string, unknown>,
  sender: chrome.runtime.MessageSender,
) {
  try {
    const settings = await browserBridgeStorage.get();
    if (!settings.browserToolsEnabled) {
      return errorResult(
        'Browser tools are off. Ask the user to turn on "AI can read your tabs" in the extension settings.',
      );
    }
    if (ACT_TOOL_NAMES.has(toolName) && !settings.browserControlEnabled) {
      return errorResult(
        'Tab control is off. Ask the user to turn on "AI can control tabs" in the extension settings to let the AI open, navigate, focus, or close tabs.',
      );
    }

    const denylist = settings.domainDenylist;
    const callerTabId = sender.tab?.id;

    switch (toolName) {
      case 'browser_list_tabs':
        return await listTabs(denylist);
      case 'browser_read_tab':
        return await readTab(args);
      case 'browser_snapshot_tab':
        return await snapshotTab(args, denylist, sender);
      case 'browser_get_selection':
        return await getSelection(args, denylist, callerTabId);
      case 'browser_wait':
        return await waitTab(args, denylist);
      case 'browser_interact_tab':
        return await interactTab(args, denylist, callerTabId);
      case 'browser_open_tab':
        return await openTab(args, denylist);
      case 'browser_navigate':
        return await navigate(args, denylist, callerTabId);
      case 'browser_focus_tab':
        return await focusTab(args, denylist);
      case 'browser_close_tab':
        return await closeTab(args, denylist, callerTabId);
      default:
        return errorResult(`Unknown browser tool: ${toolName}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error(`[BrowserTools] ${toolName} failed:`, error);
    return errorResult(`Error running ${toolName}: ${message}`);
  }
}

/** Tab shape returned to internal callers (UI tab picker). Includes favIconUrl. */
export interface TabInfo {
  tabId: number;
  title: string;
  url: string;
  favIconUrl?: string;
  active: boolean;
  windowId: number;
  pinned: boolean;
}

/** List shareable tabs (excludes browser/extension pages and denylisted sites). */
export async function listTabsRaw(denylist: string[]): Promise<TabInfo[]> {
  const tabs = await chrome.tabs.query({ windowType: 'normal' });
  return tabs
    .filter(t => !tabExclusionReason(t, denylist))
    .map(t => ({
      tabId: t.id as number,
      title: t.title || '',
      url: t.url as string,
      favIconUrl: t.favIconUrl,
      active: !!t.active,
      windowId: t.windowId,
      pinned: !!t.pinned,
    }));
}

export type ReadTabResult =
  | { ok: true; title: string; url: string; content: string; truncated: boolean }
  | { ok: false; error: string; needsPermission?: boolean };

/** Read readable content of a tab. Loads settings internally for denylist + default mode. */
export async function readTabRaw(
  tabId: number,
  opts?: { mode?: 'article' | 'full_text'; maxChars?: number; includeLinks?: boolean },
): Promise<ReadTabResult> {
  if (!Number.isFinite(tabId)) return { ok: false, error: 'A numeric tabId is required.' };
  if (!(await hasAllUrls())) return { ok: false, error: NEED_PERMISSION_MSG, needsPermission: true };

  const settings = await browserBridgeStorage.get();
  if (!settings.browserToolsEnabled) {
    return { ok: false, error: 'Browser tools are disabled in Dreamwalk settings.' };
  }
  let tab = await chrome.tabs.get(tabId);
  const reason = tabBlockedReason(tab, settings.domainDenylist);
  if (reason) return { ok: false, error: reason };

  if (tab.discarded) {
    await chrome.tabs.reload(tabId);
    tab = await waitForComplete(tabId);
  } else if (tab.status !== 'complete') {
    tab = await waitForComplete(tabId);
  }

  const postWaitReason = tabBlockedReason(tab, settings.domainDenylist);
  if (postWaitReason) return { ok: false, error: postWaitReason };

  const mode = opts?.mode === 'full_text' || opts?.mode === 'article' ? opts.mode : settings.captureMode;
  const maxChars = Number.isFinite(opts?.maxChars)
    ? Math.max(1, Math.min(Math.floor(opts!.maxChars as number), MAX_ALLOWED_CHARS))
    : DEFAULT_MAX_CHARS;
  const includeLinks = opts?.includeLinks !== false;

  const [injection] = await chrome.scripting.executeScript({
    target: { tabId },
    func: extractReadableContent,
    args: [mode, maxChars, includeLinks],
  });
  const data = injection?.result;
  if (!data) return { ok: false, error: 'Could not read that tab (the page may block content extraction).' };

  return {
    ok: true,
    title: data.title,
    url: data.url,
    content: data.content || '(no readable text found on this page)',
    truncated: data.truncated,
  };
}

async function listTabs(denylist: string[]) {
  // Strip favIconUrl so the MCP tool output stays byte-compatible with before.
  const rows = (await listTabsRaw(denylist)).map(({ favIconUrl, ...r }) => r);
  return textResult(JSON.stringify(rows, null, 2));
}

async function readTab(args: Record<string, unknown>) {
  const tabId = parseTabId(args.tabId);
  if (tabId === null) return errorResult('browser_read_tab requires a numeric tabId (get one from browser_list_tabs).');

  const mode = args.mode === 'full_text' || args.mode === 'article' ? args.mode : undefined;
  const maxChars = parseTabId(args.maxChars) ?? undefined;
  const includeLinks = args.include_links !== false;

  const result = await readTabRaw(tabId, { mode, maxChars, includeLinks });
  if (!result.ok) return errorResult(result.error);

  const header = `Title: ${result.title}\nURL: ${result.url}\nTruncated: ${result.truncated}\n\n`;
  return textResult(header + result.content);
}

async function snapshotTab(args: Record<string, unknown>, denylist: string[], sender?: chrome.runtime.MessageSender) {
  const tabId = parseTabId(args.tabId);
  if (tabId === null) {
    return errorResult('browser_snapshot_tab requires a numeric tabId (get one from browser_list_tabs).');
  }
  if (!(await hasAllUrls())) return errorResult(NEED_PERMISSION_MSG);

  let tab = await chrome.tabs.get(tabId);
  const reason = tabBlockedReason(tab, denylist);
  if (reason) return errorResult(reason);

  if (tab.discarded) {
    await chrome.tabs.reload(tabId);
    tab = await waitForComplete(tabId);
  } else if (tab.status !== 'complete') {
    tab = await waitForComplete(tabId);
  }

  const postWaitReason = tabBlockedReason(tab, denylist);
  if (postWaitReason) return errorResult(postWaitReason);

  const maxElements = parseTabId(args.maxElements) ?? 60;
  const query = args.query != null ? String(args.query) : '';
  const scope = args.scope != null ? String(args.scope) : '';

  const [injection] = await chrome.scripting.executeScript({
    target: { tabId },
    func: snapshotInteractive,
    args: [maxElements, query, scope],
  });
  const data = injection?.result;
  if (!data) return errorResult('Could not snapshot that tab (the page may block content extraction).');

  const header = `Title: ${data.title}\nURL: ${data.url}\nInteractive elements: ${data.elements.length}\n\n`;
  const callerTabId = sender?.tab?.id ?? 'none';
  const callerConversationKey = sender?.tab?.url ? normalizeConversationKey(sender.tab.url) : 'none';
  const cacheKey = `${callerTabId}:${callerConversationKey}:${tabId}`;
  const hash = snapshotHash(data.title, data.url, data.elements);
  if (lastSnapshotHashes.get(cacheKey) === hash) {
    return textResult(
      `${header}Snapshot unchanged since the last snapshot of this page (same elements, same indices) — act on the previous list.`,
    );
  }
  setLastSnapshotHash(cacheKey, hash);
  return textResult(header + snapshotToTsv(data.elements));
}

// One step of a browser_interact_tab batch (also used to wrap a legacy single-action call).
interface InteractStep {
  action?: unknown;
  index?: unknown;
  selector?: unknown;
  value?: unknown;
  modifiers?: unknown;
  get?: unknown;
  attr?: unknown;
  wait?: unknown;
  timeout?: unknown;
}

async function interactTab(args: Record<string, unknown>, denylist: string[], callerTabId?: number) {
  const tabId = parseTabId(args.tabId);
  if (tabId === null) return errorResult('browser_interact_tab requires a numeric tabId.');
  if (callerTabId != null && tabId === callerTabId) return errorResult('Refusing to interact with the AI chat tab.');

  if (!(await hasAllUrls())) return errorResult(NEED_PERMISSION_MSG);

  // Re-checked before every step: a click or Enter can navigate the tab onto a blocked site.
  // Also checks pendingUrl, so a navigation still in flight to a blocked site stops the batch.
  const blocked = async () => {
    const t = await chrome.tabs.get(tabId);
    return tabBlockedReason(t, denylist);
  };
  const reason = await blocked();
  if (reason) return errorResult(reason);

  const steps: InteractStep[] =
    Array.isArray(args.actions) && args.actions.length
      ? (args.actions as InteractStep[])
      : [
          {
            action: args.action,
            index: args.index,
            selector: args.selector,
            value: args.value,
            modifiers: args.modifiers,
            get: args.get,
            attr: args.attr,
            wait: args.wait,
            timeout: args.timeout,
          },
        ];

  if (steps.length > MAX_INTERACT_ACTIONS) {
    return errorResult(`Too many actions (${steps.length}). Maximum is ${MAX_INTERACT_ACTIONS} per call.`);
  }

  const VALID = [
    'click',
    'fill',
    'select',
    'hover',
    'check',
    'uncheck',
    'press',
    'press_enter',
    'scroll',
    'get',
    'wait',
  ];
  const results: string[] = [];
  let completed = 0;

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const action = String(s.action ?? '');
    if (i > 0) {
      const now = await blocked();
      if (now) {
        results.push(`step ${i + 1}: stopped. ${now}`);
        break;
      }
    }
    if (!VALID.includes(action)) {
      results.push(`step ${i + 1} ${action || '(none)'}: invalid action`);
      break;
    }

    if (action === 'wait') {
      const kind = String(s.wait ?? 'ms');
      const arg = s.value != null ? String(s.value) : '';
      const timeout = Math.min(Number(s.timeout) || 6000, 20000);
      const w = await runWait(tabId, kind, arg, timeout, denylist);
      results.push(`step ${i + 1} ${w.note}`);
      if (!w.matched) break;
      completed++;
      continue;
    }

    const index = s.index != null ? (parseTabId(s.index) ?? null) : null;
    const selector = s.selector != null ? String(s.selector) : null;
    const value = s.value != null ? String(s.value) : null;
    const modifiers = Array.isArray(s.modifiers) ? s.modifiers.map(String) : [];
    const getKind = s.get != null ? String(s.get) : null;
    const attr = s.attr != null ? String(s.attr) : null;

    const [inj] = await chrome.scripting.executeScript({
      target: { tabId },
      func: doInteract,
      args: [action, index, selector, value, modifiers, getKind, attr],
    });
    const r = inj?.result;
    if (!r) {
      results.push(`step ${i + 1} ${action}: page blocked extraction`);
      break;
    }
    results.push(
      `step ${i + 1} ${action}: ${r.note}${r.value != null ? ' => ' + r.value : ''}${r.urlChanged ? ' (url changed)' : ''}`,
    );
    // A click/Enter may navigate — settle before the next step so re-injection hits the new context.
    if (r.urlChanged) await waitForComplete(tabId, 4000);
    if (!r.ok) break;
    completed++;
  }

  const finalTab = await chrome.tabs.get(tabId);
  const finalUrl = tabBlockedReason(finalTab, denylist) ? '(restricted)' : finalTab.url;
  return textResult(results.join('\n') + `\nFinal URL: ${finalUrl}`, completed !== steps.length);
}

async function waitTab(args: Record<string, unknown>, denylist: string[]) {
  const tabId = parseTabId(args.tabId);
  if (tabId === null) return errorResult('browser_wait requires a numeric tabId.');
  if (!(await hasAllUrls())) return errorResult(NEED_PERMISSION_MSG);

  const tab = await chrome.tabs.get(tabId);
  const reason = tabBlockedReason(tab, denylist);
  if (reason) return errorResult(reason);

  const kind = String(args.wait ?? 'load');
  const arg = args.value != null ? String(args.value) : '';
  const timeout = Math.min(Number(args.timeout) || 6000, 20000);
  const w = await runWait(tabId, kind, arg, timeout, denylist);
  if (w.blocked) return errorResult(w.blocked);
  const finalTab = await chrome.tabs.get(tabId);
  const finalUrl = tabBlockedReason(finalTab, denylist) ? '(restricted)' : finalTab.url;
  return textResult(`${w.note}\nURL: ${finalUrl}`, !w.matched);
}

async function getSelection(args: Record<string, unknown>, denylist: string[], callerTabId?: number) {
  let tabId = args.tabId != null ? parseTabId(args.tabId) : (callerTabId ?? null);
  let tab: chrome.tabs.Tab | undefined;
  if (tabId === null) {
    [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    tabId = tab?.id ?? null;
  } else {
    tab = await chrome.tabs.get(tabId);
  }
  if (!tab || tabId === null) return errorResult('No tab found to read a selection from.');

  const reason = tabBlockedReason(tab, denylist);
  if (reason) return errorResult(reason);
  if (!(await hasAllUrls())) return errorResult(NEED_PERMISSION_MSG);

  const [injection] = await chrome.scripting.executeScript({ target: { tabId }, func: extractSelection });
  const data = injection?.result;
  if (!data) return errorResult('Could not read the selection from that tab.');
  if (!data.selection) return textResult(`No text is currently selected in "${data.title}".`);
  return textResult(`Selection from "${data.title}" (${data.url}):\n\n${data.selection}`);
}

async function openTab(args: Record<string, unknown>, denylist: string[]) {
  const raw = String(args.url ?? '');
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return errorResult('browser_open_tab requires a valid absolute URL.');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return errorResult('Only http(s) URLs can be opened.');
  const host = normalizeHostname(u.hostname);
  if (EXCLUDED_HOSTS.some(h => host === h || host.endsWith(`.${h}`)))
    return errorResult('Browser store pages cannot be opened.');
  if (isDeniedHostname(host, denylist)) return errorResult('That destination is on your denylist.');
  const tab = await chrome.tabs.create({ url: raw, active: !args.background });
  return textResult(JSON.stringify({ tabId: tab.id, url: raw }, null, 2));
}

async function navigate(args: Record<string, unknown>, denylist: string[], callerTabId?: number) {
  const tabId = parseTabId(args.tabId);
  if (tabId === null) return errorResult('browser_navigate requires a numeric tabId.');
  if (callerTabId != null && tabId === callerTabId) return errorResult('Refusing to navigate the AI chat tab.');

  const tab = await chrome.tabs.get(tabId);
  const reason = tabBlockedReason(tab, denylist);
  if (reason) return errorResult(reason);

  const navAction = args.action != null ? String(args.action) : '';
  if (navAction === 'back' || navAction === 'forward' || navAction === 'reload') {
    if (navAction === 'reload') {
      await chrome.tabs.reload(tabId);
    } else {
      // chrome.tabs.goBack/goForward misfire ("Cannot find a next page in history")
      // even with valid history; drive the page's own history API instead.
      await chrome.scripting.executeScript({
        target: { tabId },
        func: (dir: string) => {
          if (dir === 'forward') history.forward();
          else history.back();
        },
        args: [navAction],
      });
    }
    return textResult(`Tab ${tabId}: ${navAction}.`);
  }

  const raw = String(args.url ?? '');
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return errorResult('browser_navigate requires a valid absolute URL (or action: back/forward/reload).');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return errorResult('Only http(s) URLs are allowed.');
  const host = normalizeHostname(u.hostname);
  if (EXCLUDED_HOSTS.some(h => host === h || host.endsWith(`.${h}`)))
    return errorResult('Browser store pages cannot be opened.');
  if (isDeniedHostname(host, denylist)) return errorResult('That destination is on your denylist.');

  await chrome.tabs.update(tabId, { url: raw });
  return textResult(`Navigated tab ${tabId} to ${raw}.`);
}

async function focusTab(args: Record<string, unknown>, denylist: string[]) {
  const tabId = parseTabId(args.tabId);
  if (tabId === null) return errorResult('browser_focus_tab requires a numeric tabId.');
  const tab = await chrome.tabs.get(tabId);
  const reason = tabBlockedReason(tab, denylist);
  if (reason) return errorResult(reason);
  await chrome.tabs.update(tabId, { active: true });
  if (tab.windowId != null) await chrome.windows.update(tab.windowId, { focused: true });
  return textResult(`Focused tab ${tabId}.`);
}

async function closeTab(args: Record<string, unknown>, denylist: string[], callerTabId?: number) {
  const tabId = parseTabId(args.tabId);
  if (tabId === null) return errorResult('browser_close_tab requires a numeric tabId.');
  if (callerTabId != null && tabId === callerTabId) return errorResult('Refusing to close the AI chat tab.');
  const tab = await chrome.tabs.get(tabId);
  const reason = tabBlockedReason(tab, denylist);
  if (reason) return errorResult(reason);
  await chrome.tabs.remove(tabId);
  return textResult(`Closed tab ${tabId}.`);
}
