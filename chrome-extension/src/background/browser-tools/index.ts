import type { BrowserToolName } from '../../../../packages/core-protocol/src/tool-identity';
import { normalizeConversationKey } from '../../../../packages/core-automation/src/conversation-scope';
import { browserBridgeStorage, isDeniedHostname, normalizeHostname } from '@extension/storage';
import { createLogger } from '@extension/shared/lib/logger';
import {
  doInteract, extractReadableContent, extractSelection, snapshotHash, snapshotInteractive, snapshotToTsv, waitInPage,
} from './extractor';

const logger = createLogger('BrowserTools');
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const DEFAULT_MAX_CHARS = 8000;
const MAX_ALLOWED_CHARS = 200_000;
const MAX_INTERACT_ACTIONS = 25;
const MAX_SNAPSHOT_HASHES = 100;
const lastSnapshotHashes = new Map<string, string>();
const NEED_PERMISSION_MSG =
  'Browser tools need browser access to read tabs. Ask the user to click "Allow access" under Browser access in the extension settings, then try again.';
const EXCLUDED_HOSTS = ['chromewebstore.google.com', 'chrome.google.com', 'addons.mozilla.org'];
const INTERACT_ACTIONS = ['click', 'fill', 'select', 'hover', 'check', 'uncheck', 'press', 'press_enter', 'scroll', 'get', 'wait'] as const;
const WAIT_KINDS = ['selector', 'text', 'url_substring', 'ms', 'load'];

function setLastSnapshotHash(cacheKey: string, hash: string): void {
  lastSnapshotHashes.delete(cacheKey);
  lastSnapshotHashes.set(cacheKey, hash);
  while (lastSnapshotHashes.size > MAX_SNAPSHOT_HASHES) {
    const oldest = lastSnapshotHashes.keys().next().value;
    if (oldest === undefined) break;
    lastSnapshotHashes.delete(oldest);
  }
}

export const clearSnapshotCacheForTests = () => { lastSnapshotHashes.clear(); };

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
): BrowserTool => ({ name, description, input_schema: inputSchema, schema: JSON.stringify(inputSchema), annotations });

const obj = (properties: Record<string, unknown>, required?: string[]) => ({
  type: 'object', properties, ...(required ? { required } : {}), additionalProperties: false,
});
const num = (description?: string) => (description ? { type: 'number', description } : { type: 'number' });
const str = (description?: string) => (description ? { type: 'string', description } : { type: 'string' });
const bool = (description?: string) => (description ? { type: 'boolean', description } : { type: 'boolean' });
const tabProp = (description = 'From browser_list_tabs.') => num(description);

const READ_TOOLS: BrowserTool[] = [
  defineTool(
    'browser_list_tabs',
    'List the open browser tabs the user is willing to share (excludes browser/extension pages and denylisted sites). Returns a JSON array of {tabId, title, url, active, windowId, pinned}. Call this first to discover tabIds for the other browser tools.',
    obj({}),
  ),
  defineTool(
    'browser_read_tab',
    'Read the readable text content of an open browser tab. Pass the tabId from browser_list_tabs. Optional "mode": "article" (main readable content, default) or "full_text" (whole page text). Optional "maxChars" caps the returned length (default 8000); the result notes whether it was truncated. Optional "include_links" inlines hyperlink URLs as [text](url) (default true).',
    obj({
      tabId: tabProp('The tabId from browser_list_tabs.'),
      mode: { type: 'string', enum: ['article', 'full_text'], description: 'Extraction mode.' },
      maxChars: num('Maximum characters of content to return.'),
      include_links: bool('Inline hyperlink URLs as [text](url). Default true.'),
    }, ['tabId']),
  ),
  defineTool(
    'browser_snapshot_tab',
    'Snapshot the visible interactive elements (links, buttons, inputs, selects, etc.) of a tab and tag them with stable indices so browser_interact_tab can target them. Pass the tabId from browser_list_tabs. Optional "maxElements" caps how many are returned (default 60). Optional "query" returns only elements whose label matches the substring (case-insensitive); optional "scope" restricts to elements under a CSS selector — both cut token cost on large pages. Returns a JSON list of {index, tag, type, label} where type is the element\'s ARIA role when clearer than the tag.',
    obj({
      tabId: tabProp(),
      maxElements: num('Cap (default 60).'),
      query: str('Case-insensitive label substring filter.'),
      scope: str('CSS selector to restrict the snapshot root.'),
    }, ['tabId']),
  ),
  defineTool(
    'browser_get_selection',
    'Get the text the user currently has selected/highlighted in a tab, plus that tab title and url. Optional "tabId" (defaults to the active tab).',
    obj({ tabId: tabProp('Tab to read the selection from. Defaults to the active tab.') }),
  ),
  defineTool(
    'browser_wait',
    "Wait for a condition in a tab before reading or acting on it. `wait` = 'selector' | 'text' | 'url_substring' | 'ms' | 'load'; the target is passed in `value` (a CSS selector, page text, a URL substring, or milliseconds — 'load' needs no value). Optional `timeout` ms (default 6000, max 20000). Use before browser_read_tab / browser_snapshot_tab when a page loads content asynchronously. (Also available as a step inside browser_interact_tab.)",
    obj({
      tabId: tabProp(),
      wait: { type: 'string', enum: WAIT_KINDS, description: "What to wait for (default 'load')." },
      value: str('CSS selector / page text / url substring / ms (not needed for load).'),
      timeout: num('ms deadline (default 6000, max 20000).'),
    }, ['tabId']),
  ),
];

const ACT_TOOLS: BrowserTool[] = [
  defineTool(
    'browser_open_tab',
    'Open a new browser tab at an http/https URL. Optional "background": true opens it without switching to it. Returns {tabId, url}.',
    obj({ url: str('Absolute http(s) URL to open.'), background: bool('Open in the background without focusing it.') }, ['url']),
    { readOnlyHint: false, destructiveHint: false },
  ),
  defineTool(
    'browser_navigate',
    "Navigate a tab (by tabId): load a new http/https URL, or go back/forward/reload. Pass `url` to load, or `action` = 'back' | 'forward' | 'reload' (url then optional).",
    obj({
      tabId: tabProp('The tabId to navigate.'),
      url: str('Absolute http(s) URL to load.'),
      action: { type: 'string', enum: ['back', 'forward', 'reload'], description: 'History/reload action (url optional).' },
    }, ['tabId']),
    { readOnlyHint: false, destructiveHint: false },
  ),
  defineTool(
    'browser_focus_tab',
    'Bring a tab (by tabId) to the foreground and focus its window.',
    obj({ tabId: tabProp('The tabId to focus.') }, ['tabId']),
    { readOnlyHint: false, destructiveHint: false },
  ),
  defineTool(
    'browser_close_tab',
    'Close a tab by tabId.',
    obj({ tabId: tabProp('The tabId to close.') }, ['tabId']),
    { readOnlyHint: false, destructiveHint: true },
  ),
  defineTool(
    'browser_interact_tab',
    "Interact with a tab: run one action or a batched sequence of actions (click, fill, select, hover, check/uncheck, press a key, scroll, get an element's text/value/attr, or wait for a selector/text/url/load) in a single call. Provide `actions` as an array of step objects, or the legacy single-action params. Target elements by `index` (from browser_snapshot_tab) or CSS `selector`. Steps run in order and stop at the first failure; each step reports its result. Pass the tabId from browser_list_tabs.",
    obj({
      tabId: tabProp(),
      actions: {
        type: 'array',
        description: 'Steps run in order, stop on first failure. Preferred over the single-action params.',
        items: obj({
          action: { type: 'string', enum: [...INTERACT_ACTIONS] },
          index: num('Element index from browser_snapshot_tab.'),
          selector: str('CSS selector (alternative to index).'),
          value: str("fill: text; select: option value/label; scroll: px or 'top'/'bottom'; press: key name e.g. 'Enter','Tab','ArrowDown'."),
          modifiers: { type: 'array', items: { type: 'string', enum: ['ctrl', 'shift', 'alt', 'meta'] }, description: 'For press: modifier keys held with the key.' },
          get: { type: 'string', enum: ['text', 'value', 'attr', 'exists'], description: 'For action=get: what to read.' },
          attr: str('For get:attr — attribute name.'),
          wait: { type: 'string', enum: WAIT_KINDS, description: "For action=wait: what to wait for. arg comes from 'value'." },
          timeout: num('For action=wait: ms deadline (default 6000, max 20000).'),
        }, ['action']),
      },
      action: { type: 'string', enum: [...INTERACT_ACTIONS], description: "Legacy single action (use 'actions' for sequences)." },
      index: num(), selector: str(), value: str(),
      modifiers: { type: 'array', items: str() },
      get: str(), attr: str(), wait: str(), timeout: num(),
    }, ['tabId']),
    { readOnlyHint: false, destructiveHint: false },
  ),
];

const ACT_TOOL_NAMES = new Set(ACT_TOOLS.map(t => t.name));

export const getBrowserToolAnnotations = (toolName: string): { readOnly: boolean; destructive: boolean } | null => {
  const found = [...READ_TOOLS, ...ACT_TOOLS].find(t => t.name === toolName);
  return found ? { readOnly: found.annotations.readOnlyHint === true, destructive: found.annotations.destructiveHint === true } : null;
};

export async function getBrowserTools(): Promise<BrowserTool[]> {
  const settings = await browserBridgeStorage.get();
  if (!settings.browserToolsEnabled) return [];
  return settings.browserControlEnabled ? [...READ_TOOLS, ...ACT_TOOLS] : [...READ_TOOLS];
}

const textResult = (text: string, isError = false) => ({ isError, content: [{ type: 'text', text }] });
const errorResult = (text: string) => textResult(text, true);
const isExcludedHost = (host: string) => EXCLUDED_HOSTS.some(h => host === h || host.endsWith(`.${h}`));
const parseTabId = (value: unknown): number | null => (Number.isFinite(Number(value)) ? Number(value) : null);
const hasAllUrls = () => chrome.permissions.contains({ origins: ['<all_urls>'] });

export const tabExclusionReason = (tab: chrome.tabs.Tab, denylist: string[]): string | null => {
  if (!tab.url) return 'That tab has no accessible URL.';
  let host: string;
  try {
    const u = new URL(tab.url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'That tab is a browser or extension page and cannot be accessed.';
    host = normalizeHostname(u.hostname);
  } catch { return 'That tab has an invalid URL.'; }
  if (isExcludedHost(host)) return 'That tab is a browser store page and cannot be accessed.';
  return isDeniedHostname(host, denylist) ? 'That tab is on your denylist and cannot be accessed.' : null;
};

export const tabBlockedReason = (tab: chrome.tabs.Tab, denylist: string[]): string | null =>
  tabExclusionReason(tab, denylist) ?? (tab.pendingUrl ? tabExclusionReason({ ...tab, url: tab.pendingUrl }, denylist) : null);

function validateHttpDestination(raw: string, denylist: string[], invalidMsg: string, protoMsg: string) {
  let u: URL;
  try { u = new URL(raw); } catch { return { ok: false as const, error: invalidMsg }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false as const, error: protoMsg };
  const host = normalizeHostname(u.hostname);
  if (isExcludedHost(host)) return { ok: false as const, error: 'Browser store pages cannot be opened.' };
  if (isDeniedHostname(host, denylist)) return { ok: false as const, error: 'That destination is on your denylist.' };
  return { ok: true as const, url: raw };
}

async function waitForComplete(tabId: number, timeoutMs = 10000): Promise<chrome.tabs.Tab> {
  const start = Date.now();
  let tab = await chrome.tabs.get(tabId);
  while (Date.now() - start < timeoutMs && (tab.status !== 'complete' || tab.discarded)) {
    await sleep(200);
    tab = await chrome.tabs.get(tabId);
  }
  return tab;
}

async function loadReadyTab(tabId: number, denylist: string[]) {
  let tab = await chrome.tabs.get(tabId);
  const reason = tabBlockedReason(tab, denylist);
  if (reason) return { ok: false as const, error: reason };
  if (tab.discarded) { await chrome.tabs.reload(tabId); tab = await waitForComplete(tabId); }
  else if (tab.status !== 'complete') tab = await waitForComplete(tabId);
  const postWait = tabBlockedReason(tab, denylist);
  return postWait ? { ok: false as const, error: postWait } : { ok: true as const, tab };
}

async function getAllowedTab(args: Record<string, unknown>, toolName: string, denylist: string[], callerTabId?: number, refuseMsg?: string) {
  const tabId = parseTabId(args.tabId);
  if (tabId === null) return { ok: false as const, error: `${toolName} requires a numeric tabId.` };
  if (refuseMsg && callerTabId != null && tabId === callerTabId) return { ok: false as const, error: refuseMsg };
  const tab = await chrome.tabs.get(tabId);
  const reason = tabBlockedReason(tab, denylist);
  return reason ? { ok: false as const, error: reason } : { ok: true as const, tabId, tab };
}

async function runWait(tabId: number, kind: string, arg: string, timeout: number, denylist: string[]): Promise<{ note: string; matched: boolean; blocked?: string }> {
  const checkBlocked = async () => tabBlockedReason(await chrome.tabs.get(tabId), denylist);
  if (kind === 'ms') {
    await sleep(Math.min(Number(arg) || 1000, 20000));
    const blocked = await checkBlocked();
    return blocked ? { note: `wait ms: stopped (${blocked})`, matched: false, blocked } : { note: 'wait ms: done', matched: true };
  }
  if (kind === 'load') {
    const t = await waitForComplete(tabId, timeout);
    const blocked = tabBlockedReason(t, denylist);
    return blocked ? { note: `wait load: stopped (${blocked})`, matched: false, blocked } : { note: `wait load: status ${t.status}`, matched: t.status === 'complete' && !t.discarded };
  }
  if (kind === 'url_substring') {
    const deadline = Date.now() + timeout;
    let matched = false;
    while (Date.now() < deadline) {
      const cur = await chrome.tabs.get(tabId);
      const blocked = tabBlockedReason(cur, denylist);
      if (blocked) return { note: `wait url_substring: stopped (${blocked})`, matched: false, blocked };
      if ((cur.url || '').includes(arg)) { matched = true; break; }
      await sleep(150);
    }
    return { note: `wait url_substring: ${matched ? 'matched' : 'timeout'}`, matched };
  }
  const blockedBefore = await checkBlocked();
  if (blockedBefore) return { note: `wait ${kind}: stopped (${blockedBefore})`, matched: false, blocked: blockedBefore };
  const [inj] = await chrome.scripting.executeScript({ target: { tabId }, func: waitInPage, args: [kind, arg, timeout] });
  const blockedAfter = await checkBlocked();
  if (blockedAfter) return { note: `wait ${kind}: stopped (${blockedAfter})`, matched: false, blocked: blockedAfter };
  return { note: `wait ${kind}: ${inj?.result?.note ?? 'no result'}`, matched: Boolean(inj?.result?.matched) };
}

export async function executeBrowserTool(toolName: string, args: Record<string, unknown>, sender: chrome.runtime.MessageSender) {
  try {
    const settings = await browserBridgeStorage.get();
    if (!settings.browserToolsEnabled) return errorResult('Browser tools are off. Ask the user to turn on "AI can read your tabs" in the extension settings.');
    if (ACT_TOOL_NAMES.has(toolName) && !settings.browserControlEnabled) {
      return errorResult('Tab control is off. Ask the user to turn on "AI can control tabs" in the extension settings to let the AI open, navigate, focus, or close tabs.');
    }
    const { domainDenylist: denylist } = settings;
    const callerTabId = sender.tab?.id;
    const dispatch: Record<string, () => Promise<ReturnType<typeof textResult>>> = {
      browser_list_tabs: () => listTabs(denylist),
      browser_read_tab: () => readTab(args),
      browser_snapshot_tab: () => snapshotTab(args, denylist, sender),
      browser_get_selection: () => getSelection(args, denylist, callerTabId),
      browser_wait: () => waitTab(args, denylist),
      browser_interact_tab: () => interactTab(args, denylist, callerTabId),
      browser_open_tab: () => openTab(args, denylist),
      browser_navigate: () => navigate(args, denylist, callerTabId),
      browser_focus_tab: () => focusTab(args, denylist),
      browser_close_tab: () => closeTab(args, denylist, callerTabId),
    };
    return dispatch[toolName] ? await dispatch[toolName]() : errorResult(`Unknown browser tool: ${toolName}`);
  } catch (error) {
    logger.error(`[BrowserTools] ${toolName} failed:`, error);
    return errorResult(`Error running ${toolName}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export interface TabInfo { tabId: number; title: string; url: string; favIconUrl?: string; active: boolean; windowId: number; pinned: boolean; }

export async function listTabsRaw(denylist: string[]): Promise<TabInfo[]> {
  return (await chrome.tabs.query({ windowType: 'normal' }))
    .filter(t => !tabExclusionReason(t, denylist))
    .map(t => ({ tabId: t.id as number, title: t.title || '', url: t.url as string, favIconUrl: t.favIconUrl, active: !!t.active, windowId: t.windowId, pinned: !!t.pinned }));
}

export type ReadTabResult =
  | { ok: true; title: string; url: string; content: string; truncated: boolean }
  | { ok: false; error: string; needsPermission?: boolean };

export async function readTabRaw(tabId: number, opts?: { mode?: 'article' | 'full_text'; maxChars?: number; includeLinks?: boolean }): Promise<ReadTabResult> {
  if (!Number.isFinite(tabId)) return { ok: false, error: 'A numeric tabId is required.' };
  if (!(await hasAllUrls())) return { ok: false, error: NEED_PERMISSION_MSG, needsPermission: true };
  const settings = await browserBridgeStorage.get();
  if (!settings.browserToolsEnabled) return { ok: false, error: 'Browser tools are disabled in Dreamwalk settings.' };
  const ready = await loadReadyTab(tabId, settings.domainDenylist);
  if (!ready.ok) return ready;
  const mode = opts?.mode === 'full_text' || opts?.mode === 'article' ? opts.mode : settings.captureMode;
  const maxChars = Number.isFinite(opts?.maxChars) ? Math.max(1, Math.min(Math.floor(opts!.maxChars as number), MAX_ALLOWED_CHARS)) : DEFAULT_MAX_CHARS;
  const [injection] = await chrome.scripting.executeScript({ target: { tabId }, func: extractReadableContent, args: [mode, maxChars, opts?.includeLinks !== false] });
  const data = injection?.result;
  if (!data) return { ok: false, error: 'Could not read that tab (the page may block content extraction).' };
  return { ok: true, title: data.title, url: data.url, content: data.content || '(no readable text found on this page)', truncated: data.truncated };
}

async function listTabs(denylist: string[]) {
  return textResult(JSON.stringify((await listTabsRaw(denylist)).map(({ favIconUrl: _f, ...r }) => r), null, 2));
}

async function readTab(args: Record<string, unknown>) {
  const tabId = parseTabId(args.tabId);
  if (tabId === null) return errorResult('browser_read_tab requires a numeric tabId (get one from browser_list_tabs).');
  const result = await readTabRaw(tabId, {
    mode: args.mode === 'full_text' || args.mode === 'article' ? args.mode : undefined,
    maxChars: parseTabId(args.maxChars) ?? undefined,
    includeLinks: args.include_links !== false,
  });
  return result.ok
    ? textResult(`Title: ${result.title}\nURL: ${result.url}\nTruncated: ${result.truncated}\n\n${result.content}`)
    : errorResult(result.error);
}

async function snapshotTab(args: Record<string, unknown>, denylist: string[], sender?: chrome.runtime.MessageSender) {
  const tabId = parseTabId(args.tabId);
  if (tabId === null) return errorResult('browser_snapshot_tab requires a numeric tabId (get one from browser_list_tabs).');
  if (!(await hasAllUrls())) return errorResult(NEED_PERMISSION_MSG);
  const ready = await loadReadyTab(tabId, denylist);
  if (!ready.ok) return errorResult(ready.error);
  const [injection] = await chrome.scripting.executeScript({
    target: { tabId }, func: snapshotInteractive,
    args: [parseTabId(args.maxElements) ?? 60, args.query != null ? String(args.query) : '', args.scope != null ? String(args.scope) : ''],
  });
  const data = injection?.result;
  if (!data) return errorResult('Could not snapshot that tab (the page may block content extraction).');
  const header = `Title: ${data.title}\nURL: ${data.url}\nInteractive elements: ${data.elements.length}\n\n`;
  const cacheKey = `${sender?.tab?.id ?? 'none'}:${sender?.tab?.url ? normalizeConversationKey(sender.tab.url) : 'none'}:${tabId}`;
  const hash = snapshotHash(data.title, data.url, data.elements);
  if (lastSnapshotHashes.get(cacheKey) === hash) {
    return textResult(`${header}Snapshot unchanged since the last snapshot of this page (same elements, same indices) — act on the previous list.`);
  }
  setLastSnapshotHash(cacheKey, hash);
  return textResult(header + snapshotToTsv(data.elements));
}

async function interactTab(args: Record<string, unknown>, denylist: string[], callerTabId?: number) {
  const allowed = await getAllowedTab(args, 'browser_interact_tab', denylist, callerTabId, 'Refusing to interact with the AI chat tab.');
  if (!allowed.ok) return errorResult(allowed.error);
  if (!(await hasAllUrls())) return errorResult(NEED_PERMISSION_MSG);
  const { tabId } = allowed;
  const steps: Record<string, unknown>[] = Array.isArray(args.actions) && args.actions.length ? args.actions : [args];
  if (steps.length > MAX_INTERACT_ACTIONS) return errorResult(`Too many actions (${steps.length}). Maximum is ${MAX_INTERACT_ACTIONS} per call.`);

  const results: string[] = [];
  let completed = 0;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const action = String(s.action ?? '');
    if (i > 0) {
      const now = tabBlockedReason(await chrome.tabs.get(tabId), denylist);
      if (now) { results.push(`step ${i + 1}: stopped. ${now}`); break; }
    }
    if (!(INTERACT_ACTIONS as readonly string[]).includes(action)) { results.push(`step ${i + 1} ${action || '(none)'}: invalid action`); break; }
    if (action === 'wait') {
      const w = await runWait(tabId, String(s.wait ?? 'ms'), s.value != null ? String(s.value) : '', Math.min(Number(s.timeout) || 6000, 20000), denylist);
      results.push(`step ${i + 1} ${w.note}`);
      if (!w.matched) break;
      completed++;
      continue;
    }
    const [inj] = await chrome.scripting.executeScript({
      target: { tabId }, func: doInteract,
      args: [
        action, s.index != null ? (parseTabId(s.index) ?? null) : null,
        s.selector != null ? String(s.selector) : null, s.value != null ? String(s.value) : null,
        Array.isArray(s.modifiers) ? s.modifiers.map(String) : [],
        s.get != null ? String(s.get) : null, s.attr != null ? String(s.attr) : null,
      ],
    });
    const r = inj?.result;
    if (!r) { results.push(`step ${i + 1} ${action}: page blocked extraction`); break; }
    results.push(`step ${i + 1} ${action}: ${r.note}${r.value != null ? ' => ' + r.value : ''}${r.urlChanged ? ' (url changed)' : ''}`);
    if (r.urlChanged) await waitForComplete(tabId, 4000);
    if (!r.ok) break;
    completed++;
  }
  const finalTab = await chrome.tabs.get(tabId);
  return textResult(`${results.join('\n')}\nFinal URL: ${tabBlockedReason(finalTab, denylist) ? '(restricted)' : finalTab.url}`, completed !== steps.length);
}

async function waitTab(args: Record<string, unknown>, denylist: string[]) {
  if (!(await hasAllUrls())) return errorResult(NEED_PERMISSION_MSG);
  const allowed = await getAllowedTab(args, 'browser_wait', denylist);
  if (!allowed.ok) return errorResult(allowed.error);
  const w = await runWait(allowed.tabId, String(args.wait ?? 'load'), args.value != null ? String(args.value) : '', Math.min(Number(args.timeout) || 6000, 20000), denylist);
  if (w.blocked) return errorResult(w.blocked);
  const finalTab = await chrome.tabs.get(allowed.tabId);
  return textResult(`${w.note}\nURL: ${tabBlockedReason(finalTab, denylist) ? '(restricted)' : finalTab.url}`, !w.matched);
}

async function getSelection(args: Record<string, unknown>, denylist: string[], callerTabId?: number) {
  let tabId = args.tabId != null ? parseTabId(args.tabId) : (callerTabId ?? null);
  const tab = tabId === null ? (await chrome.tabs.query({ active: true, currentWindow: true }))[0] : await chrome.tabs.get(tabId);
  tabId = tab?.id ?? null;
  if (!tab || tabId === null) return errorResult('No tab found to read a selection from.');
  const reason = tabBlockedReason(tab, denylist);
  if (reason) return errorResult(reason);
  if (!(await hasAllUrls())) return errorResult(NEED_PERMISSION_MSG);
  const [injection] = await chrome.scripting.executeScript({ target: { tabId }, func: extractSelection });
  const data = injection?.result;
  if (!data) return errorResult('Could not read the selection from that tab.');
  return data.selection ? textResult(`Selection from "${data.title}" (${data.url}):\n\n${data.selection}`) : textResult(`No text is currently selected in "${data.title}".`);
}

async function openTab(args: Record<string, unknown>, denylist: string[]) {
  const dest = validateHttpDestination(String(args.url ?? ''), denylist, 'browser_open_tab requires a valid absolute URL.', 'Only http(s) URLs can be opened.');
  if (!dest.ok) return errorResult(dest.error);
  const tab = await chrome.tabs.create({ url: dest.url, active: !args.background });
  return textResult(JSON.stringify({ tabId: tab.id, url: dest.url }, null, 2));
}

async function navigate(args: Record<string, unknown>, denylist: string[], callerTabId?: number) {
  const allowed = await getAllowedTab(args, 'browser_navigate', denylist, callerTabId, 'Refusing to navigate the AI chat tab.');
  if (!allowed.ok) return errorResult(allowed.error);
  const { tabId } = allowed;
  const navAction = args.action != null ? String(args.action) : '';
  if (navAction === 'back' || navAction === 'forward' || navAction === 'reload') {
    if (navAction === 'reload') await chrome.tabs.reload(tabId);
    else await chrome.scripting.executeScript({ target: { tabId }, func: (dir: string) => (dir === 'forward' ? history.forward() : history.back()), args: [navAction] });
    return textResult(`Tab ${tabId}: ${navAction}.`);
  }
  const dest = validateHttpDestination(String(args.url ?? ''), denylist, 'browser_navigate requires a valid absolute URL (or action: back/forward/reload).', 'Only http(s) URLs are allowed.');
  if (!dest.ok) return errorResult(dest.error);
  await chrome.tabs.update(tabId, { url: dest.url });
  return textResult(`Navigated tab ${tabId} to ${dest.url}.`);
}

async function focusTab(args: Record<string, unknown>, denylist: string[]) {
  const allowed = await getAllowedTab(args, 'browser_focus_tab', denylist);
  if (!allowed.ok) return errorResult(allowed.error);
  await chrome.tabs.update(allowed.tabId, { active: true });
  if (allowed.tab.windowId != null) await chrome.windows.update(allowed.tab.windowId, { focused: true });
  return textResult(`Focused tab ${allowed.tabId}.`);
}

async function closeTab(args: Record<string, unknown>, denylist: string[], callerTabId?: number) {
  const allowed = await getAllowedTab(args, 'browser_close_tab', denylist, callerTabId, 'Refusing to close the AI chat tab.');
  if (!allowed.ok) return errorResult(allowed.error);
  await chrome.tabs.remove(allowed.tabId);
  return textResult(`Closed tab ${allowed.tabId}.`);
}
