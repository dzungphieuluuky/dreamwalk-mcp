import browserSchemas from '../../../../packages/core-protocol/src/schemas/generated/browser-schemas.json';
import { normalizeConversationKey } from '../../../../packages/core-automation/src/conversation-scope';
import { browserBridgeStorage, isDeniedHostname, normalizeHostname } from '@extension/storage';
import { createLogger } from '@extension/shared/lib/logger';
import {
  doInteract,
  extractReadableContent,
  extractSelection,
  snapshotHash,
  snapshotInteractive,
  snapshotToTsv,
  waitInPage,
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
const INTERACT_ACTIONS = [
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
] as const;

function setLastSnapshotHash(cacheKey: string, hash: string): void {
  lastSnapshotHashes.delete(cacheKey);
  lastSnapshotHashes.set(cacheKey, hash);
  while (lastSnapshotHashes.size > MAX_SNAPSHOT_HASHES) {
    const oldest = lastSnapshotHashes.keys().next().value;
    if (oldest === undefined) break;
    lastSnapshotHashes.delete(oldest);
  }
}

export const clearSnapshotCacheForTests = () => {
  lastSnapshotHashes.clear();
};

interface BrowserTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  schema: string;
  outputSchema?: Record<string, unknown>;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean };
}

type RawBrowserToolSchema = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
};

const toBrowserTool = (def: RawBrowserToolSchema): BrowserTool => ({
  name: def.name,
  description: def.description,
  input_schema: def.inputSchema,
  schema: JSON.stringify(def.inputSchema),
  ...(def.outputSchema ? { outputSchema: def.outputSchema } : {}),
  annotations: {
    readOnlyHint: def.annotations?.readOnlyHint === true,
    destructiveHint: def.annotations?.destructiveHint === true,
  },
});

const READ_TOOLS: BrowserTool[] = (browserSchemas.read as RawBrowserToolSchema[]).map(toBrowserTool);
const ACT_TOOLS: BrowserTool[] = (browserSchemas.act as RawBrowserToolSchema[]).map(toBrowserTool);

const ACT_TOOL_NAMES = new Set(ACT_TOOLS.map(t => t.name));

export const getBrowserToolAnnotations = (toolName: string): { readOnly: boolean; destructive: boolean } | null => {
  const found = [...READ_TOOLS, ...ACT_TOOLS].find(t => t.name === toolName);
  return found
    ? { readOnly: found.annotations.readOnlyHint === true, destructive: found.annotations.destructiveHint === true }
    : null;
};

export async function getBrowserTools(): Promise<BrowserTool[]> {
  const settings = await browserBridgeStorage.get();
  if (!settings.browserToolsEnabled) return [];
  return settings.browserControlEnabled ? [...READ_TOOLS, ...ACT_TOOLS] : [...READ_TOOLS];
}

const textResult = (text: string, isError = false, structuredContent?: Record<string, unknown>) => ({
  isError,
  content: [{ type: 'text', text }],
  ...(structuredContent !== undefined ? { structuredContent } : {}),
});
const errorResult = (text: string) => textResult(text, true);
const isExcludedHost = (host: string) => EXCLUDED_HOSTS.some(h => host === h || host.endsWith(`.${h}`));
export const parseTabId = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
};
const hasAllUrls = () => chrome.permissions.contains({ origins: ['<all_urls>'] });

export const tabExclusionReason = (tab: chrome.tabs.Tab, denylist: string[]): string | null => {
  if (!tab.url) return 'That tab has no accessible URL.';
  let host: string;
  try {
    const u = new URL(tab.url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:')
      return 'That tab is a browser or extension page and cannot be accessed.';
    host = normalizeHostname(u.hostname);
  } catch {
    return 'That tab has an invalid URL.';
  }
  if (isExcludedHost(host)) return 'That tab is a browser store page and cannot be accessed.';
  return isDeniedHostname(host, denylist) ? 'That tab is on your denylist and cannot be accessed.' : null;
};

export const tabBlockedReason = (tab: chrome.tabs.Tab, denylist: string[]): string | null =>
  tabExclusionReason(tab, denylist) ??
  (tab.pendingUrl ? tabExclusionReason({ ...tab, url: tab.pendingUrl }, denylist) : null);

function validateHttpDestination(raw: string, denylist: string[], invalidMsg: string, protoMsg: string) {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false as const, error: invalidMsg };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false as const, error: protoMsg };
  const host = normalizeHostname(u.hostname);
  if (isExcludedHost(host)) return { ok: false as const, error: 'Browser store pages cannot be opened.' };
  if (isDeniedHostname(host, denylist)) return { ok: false as const, error: 'That destination is on your denylist.' };
  return { ok: true as const, url: raw };
}

async function waitForComplete(tabId: number, timeoutMs = 10000): Promise<chrome.tabs.Tab> {
  const initial = await chrome.tabs.get(tabId);
  if (initial.status === 'complete' && !initial.discarded) return initial;
  if (!chrome.tabs.onUpdated) {
    const start = Date.now();
    let tab = initial;
    while (Date.now() - start < timeoutMs && (tab.status !== 'complete' || tab.discarded)) {
      await sleep(200);
      tab = await chrome.tabs.get(tabId);
    }
    return tab;
  }
  return new Promise<chrome.tabs.Tab>(resolve => {
    let settled = false;
    const finish = (tab?: chrome.tabs.Tab) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved?.removeListener(onRemoved);
      if (tab) {
        resolve(tab);
      } else {
        chrome.tabs
          .get(tabId)
          .then(resolve)
          .catch(() => resolve(initial));
      }
    };
    const onUpdated = (updatedTabId: number, _info: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => {
      if (updatedTabId === tabId && tab.status === 'complete' && !tab.discarded) finish(tab);
    };
    const onRemoved = (removedTabId: number) => {
      if (removedTabId === tabId) finish();
    };
    const timer = setTimeout(() => finish(), timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved?.addListener(onRemoved);
    // Re-check once after attaching listener to eliminate the check-then-listen race.
    chrome.tabs
      .get(tabId)
      .then(cur => {
        if (cur.status === 'complete' && !cur.discarded) finish(cur);
      })
      .catch(() => finish());
  });
}

async function loadReadyTab(tabId: number, denylist: string[]) {
  let tab = await chrome.tabs.get(tabId);
  const reason = tabBlockedReason(tab, denylist);
  if (reason) return { ok: false as const, error: reason };
  if (tab.discarded) {
    await chrome.tabs.reload(tabId);
    tab = await waitForComplete(tabId);
  } else if (tab.status !== 'complete') tab = await waitForComplete(tabId);
  const postWait = tabBlockedReason(tab, denylist);
  return postWait ? { ok: false as const, error: postWait } : { ok: true as const, tab };
}

async function getAllowedTab(
  args: Record<string, unknown>,
  toolName: string,
  denylist: string[],
  callerTabId?: number,
  refuseMsg?: string,
) {
  const tabId = parseTabId(args.tabId);
  if (tabId === null) return { ok: false as const, error: `${toolName} requires a numeric tabId.` };
  if (refuseMsg && callerTabId != null && tabId === callerTabId) return { ok: false as const, error: refuseMsg };
  const tab = await chrome.tabs.get(tabId);
  const reason = tabBlockedReason(tab, denylist);
  return reason ? { ok: false as const, error: reason } : { ok: true as const, tabId, tab };
}

async function runWait(
  tabId: number,
  kind: string,
  arg: string,
  timeout: number,
  denylist: string[],
): Promise<{ note: string; matched: boolean; blocked?: string }> {
  const checkBlocked = async () => tabBlockedReason(await chrome.tabs.get(tabId), denylist);
  if (kind === 'ms') {
    await sleep(Math.min(Number(arg) || 1000, 20000));
    const blocked = await checkBlocked();
    return blocked
      ? { note: `wait ms: stopped (${blocked})`, matched: false, blocked }
      : { note: 'wait ms: done', matched: true };
  }
  if (kind === 'load') {
    const t = await waitForComplete(tabId, timeout);
    const blocked = tabBlockedReason(t, denylist);
    return blocked
      ? { note: `wait load: stopped (${blocked})`, matched: false, blocked }
      : { note: `wait load: status ${t.status}`, matched: t.status === 'complete' && !t.discarded };
  }
  if (kind === 'url_substring') {
    const deadline = Date.now() + timeout;
    let matched = false;
    while (Date.now() < deadline) {
      const cur = await chrome.tabs.get(tabId);
      const blocked = tabBlockedReason(cur, denylist);
      if (blocked) return { note: `wait url_substring: stopped (${blocked})`, matched: false, blocked };
      if ((cur.url || '').includes(arg)) {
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
  return { note: `wait ${kind}: ${inj?.result?.note ?? 'no result'}`, matched: Boolean(inj?.result?.matched) };
}

export async function executeBrowserTool(
  toolName: string,
  args: Record<string, unknown>,
  sender: chrome.runtime.MessageSender,
) {
  try {
    const settings = await browserBridgeStorage.get();
    if (!settings.browserToolsEnabled)
      return errorResult(
        'Browser tools are off. Ask the user to turn on "AI can read your tabs" in the extension settings.',
      );
    if (ACT_TOOL_NAMES.has(toolName) && !settings.browserControlEnabled) {
      return errorResult(
        'Tab control is off. Ask the user to turn on "AI can control tabs" in the extension settings to let the AI open, navigate, focus, or close tabs.',
      );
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

export interface TabInfo {
  tabId: number;
  title: string;
  url: string;
  favIconUrl?: string;
  active: boolean;
  windowId: number;
  pinned: boolean;
}

export async function listTabsRaw(denylist: string[]): Promise<TabInfo[]> {
  return (await chrome.tabs.query({ windowType: 'normal' }))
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

export async function readTabRaw(
  tabId: number,
  opts?: { mode?: 'article' | 'full_text'; maxChars?: number; includeLinks?: boolean },
): Promise<ReadTabResult> {
  if (!Number.isFinite(tabId)) return { ok: false, error: 'A numeric tabId is required.' };
  if (!(await hasAllUrls())) return { ok: false, error: NEED_PERMISSION_MSG, needsPermission: true };
  const settings = await browserBridgeStorage.get();
  if (!settings.browserToolsEnabled) return { ok: false, error: 'Browser tools are disabled in Dreamwalk settings.' };
  const ready = await loadReadyTab(tabId, settings.domainDenylist);
  if (!ready.ok) return ready;
  const mode = opts?.mode === 'full_text' || opts?.mode === 'article' ? opts.mode : settings.captureMode;
  const maxChars = Number.isFinite(opts?.maxChars)
    ? Math.max(1, Math.min(Math.floor(opts!.maxChars as number), MAX_ALLOWED_CHARS))
    : DEFAULT_MAX_CHARS;
  const [injection] = await chrome.scripting.executeScript({
    target: { tabId },
    func: extractReadableContent,
    args: [mode, maxChars, opts?.includeLinks !== false],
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
  const tabs = (await listTabsRaw(denylist)).map(({ favIconUrl: _f, ...r }) => r);
  return textResult(JSON.stringify(tabs, null, 2), false, { tabs });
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
    ? textResult(
        `Title: ${result.title}\nURL: ${result.url}\nTruncated: ${result.truncated}\n\n${result.content}`,
        false,
        {
          title: result.title,
          url: result.url,
          truncated: result.truncated,
          content: result.content,
        },
      )
    : errorResult(result.error);
}

async function snapshotTab(args: Record<string, unknown>, denylist: string[], sender?: chrome.runtime.MessageSender) {
  const tabId = parseTabId(args.tabId);
  if (tabId === null)
    return errorResult('browser_snapshot_tab requires a numeric tabId (get one from browser_list_tabs).');
  if (!(await hasAllUrls())) return errorResult(NEED_PERMISSION_MSG);
  const ready = await loadReadyTab(tabId, denylist);
  if (!ready.ok) return errorResult(ready.error);
  const [injection] = await chrome.scripting.executeScript({
    target: { tabId },
    func: snapshotInteractive,
    args: [
      parseTabId(args.maxElements) ?? 60,
      args.query != null ? String(args.query) : '',
      args.scope != null ? String(args.scope) : '',
    ],
  });
  const data = injection?.result;
  if (!data) return errorResult('Could not snapshot that tab (the page may block content extraction).');
  const header = `Title: ${data.title}\nURL: ${data.url}\nInteractive elements: ${data.elements.length}\n\n`;
  const cacheKey = `${sender?.tab?.id ?? 'none'}:${sender?.tab?.url ? normalizeConversationKey(sender.tab.url) : 'none'}:${tabId}`;
  const hash = snapshotHash(data.title, data.url, data.elements);
  if (lastSnapshotHashes.get(cacheKey) === hash) {
    return textResult(
      `${header}Snapshot unchanged since the last snapshot of this page (same elements, same indices) — act on the previous list.`,
      false,
      { title: data.title, url: data.url, elementCount: data.elements.length, unchanged: true, elements: [] },
    );
  }
  setLastSnapshotHash(cacheKey, hash);
  return textResult(header + snapshotToTsv(data.elements), false, {
    title: data.title,
    url: data.url,
    elementCount: data.elements.length,
    unchanged: false,
    elements: data.elements,
  });
}

async function interactTab(args: Record<string, unknown>, denylist: string[], callerTabId?: number) {
  const allowed = await getAllowedTab(
    args,
    'browser_interact_tab',
    denylist,
    callerTabId,
    'Refusing to interact with the AI chat tab.',
  );
  if (!allowed.ok) return errorResult(allowed.error);
  if (!(await hasAllUrls())) return errorResult(NEED_PERMISSION_MSG);
  const { tabId } = allowed;
  const steps: Record<string, unknown>[] = Array.isArray(args.actions) && args.actions.length ? args.actions : [args];
  if (steps.length > MAX_INTERACT_ACTIONS)
    return errorResult(`Too many actions (${steps.length}). Maximum is ${MAX_INTERACT_ACTIONS} per call.`);

  const results: string[] = [];
  let completed = 0;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const action = String(s.action ?? '');
    if (i > 0) {
      const now = tabBlockedReason(await chrome.tabs.get(tabId), denylist);
      if (now) {
        results.push(`step ${i + 1}: stopped. ${now}`);
        break;
      }
    }
    if (!(INTERACT_ACTIONS as readonly string[]).includes(action)) {
      results.push(`step ${i + 1} ${action || '(none)'}: invalid action`);
      break;
    }
    if (action === 'wait') {
      const w = await runWait(
        tabId,
        String(s.wait ?? 'ms'),
        s.value != null ? String(s.value) : '',
        Math.min(Number(s.timeout) || 6000, 20000),
        denylist,
      );
      results.push(`step ${i + 1} ${w.note}`);
      if (!w.matched) break;
      completed++;
      continue;
    }
    const [inj] = await chrome.scripting.executeScript({
      target: { tabId },
      func: doInteract,
      args: [
        action,
        s.index != null ? (parseTabId(s.index) ?? null) : null,
        s.selector != null ? String(s.selector) : null,
        s.value != null ? String(s.value) : null,
        Array.isArray(s.modifiers) ? s.modifiers.map(String) : [],
        s.get != null ? String(s.get) : null,
        s.attr != null ? String(s.attr) : null,
      ],
    });
    const r = inj?.result;
    if (!r) {
      results.push(`step ${i + 1} ${action}: page blocked extraction`);
      break;
    }
    results.push(
      `step ${i + 1} ${action}: ${r.note}${r.value != null ? ' => ' + r.value : ''}${r.urlChanged ? ' (url changed)' : ''}`,
    );
    if (r.urlChanged) await waitForComplete(tabId, 4000);
    if (!r.ok) break;
    completed++;
  }
  const finalTab = await chrome.tabs.get(tabId);
  const safeUrl = tabBlockedReason(finalTab, denylist) ? '(restricted)' : (finalTab.url ?? '');
  return textResult(`${results.join('\n')}\nFinal URL: ${safeUrl}`, completed !== steps.length, {
    results,
    completed,
    total: steps.length,
    finalUrl: safeUrl,
  });
}

async function waitTab(args: Record<string, unknown>, denylist: string[]) {
  if (!(await hasAllUrls())) return errorResult(NEED_PERMISSION_MSG);
  const allowed = await getAllowedTab(args, 'browser_wait', denylist);
  if (!allowed.ok) return errorResult(allowed.error);
  const w = await runWait(
    allowed.tabId,
    String(args.wait ?? 'load'),
    args.value != null ? String(args.value) : '',
    Math.min(Number(args.timeout) || 6000, 20000),
    denylist,
  );
  if (w.blocked) return errorResult(w.blocked);
  const finalTab = await chrome.tabs.get(allowed.tabId);
  const safeUrl = tabBlockedReason(finalTab, denylist) ? '(restricted)' : (finalTab.url ?? '');
  return textResult(`${w.note}\nURL: ${safeUrl}`, !w.matched, {
    matched: w.matched,
    note: w.note,
    url: safeUrl,
  });
}

async function getSelection(args: Record<string, unknown>, denylist: string[], callerTabId?: number) {
  let tabId = args.tabId != null ? parseTabId(args.tabId) : (callerTabId ?? null);
  const tab =
    tabId === null ? (await chrome.tabs.query({ active: true, currentWindow: true }))[0] : await chrome.tabs.get(tabId);
  tabId = tab?.id ?? null;
  if (!tab || tabId === null) return errorResult('No tab found to read a selection from.');
  const reason = tabBlockedReason(tab, denylist);
  if (reason) return errorResult(reason);
  if (!(await hasAllUrls())) return errorResult(NEED_PERMISSION_MSG);
  const [injection] = await chrome.scripting.executeScript({ target: { tabId }, func: extractSelection });
  const data = injection?.result;
  if (!data) return errorResult('Could not read the selection from that tab.');
  return data.selection
    ? textResult(`Selection from "${data.title}" (${data.url}):\n\n${data.selection}`, false, {
        title: data.title,
        url: data.url,
        selection: data.selection,
      })
    : textResult(`No text is currently selected in "${data.title}".`, false, {
        title: data.title,
        url: data.url,
        selection: '',
      });
}

async function openTab(args: Record<string, unknown>, denylist: string[]) {
  const dest = validateHttpDestination(
    String(args.url ?? ''),
    denylist,
    'browser_open_tab requires a valid absolute URL.',
    'Only http(s) URLs can be opened.',
  );
  if (!dest.ok) return errorResult(dest.error);
  const tab = await chrome.tabs.create({ url: dest.url, active: !args.background });
  return textResult(JSON.stringify({ tabId: tab.id, url: dest.url }, null, 2), false, {
    tabId: tab.id ?? null,
    url: dest.url,
  });
}

async function navigate(args: Record<string, unknown>, denylist: string[], callerTabId?: number) {
  const allowed = await getAllowedTab(
    args,
    'browser_navigate',
    denylist,
    callerTabId,
    'Refusing to navigate the AI chat tab.',
  );
  if (!allowed.ok) return errorResult(allowed.error);
  const { tabId } = allowed;
  const navAction = args.action != null ? String(args.action) : '';
  if (navAction === 'back' || navAction === 'forward' || navAction === 'reload') {
    if (navAction === 'reload') await chrome.tabs.reload(tabId);
    else
      await chrome.scripting.executeScript({
        target: { tabId },
        func: (dir: string) => (dir === 'forward' ? history.forward() : history.back()),
        args: [navAction],
      });
    return textResult(`Tab ${tabId}: ${navAction}.`, false, { tabId, action: navAction });
  }
  const dest = validateHttpDestination(
    String(args.url ?? ''),
    denylist,
    'browser_navigate requires a valid absolute URL (or action: back/forward/reload).',
    'Only http(s) URLs are allowed.',
  );
  if (!dest.ok) return errorResult(dest.error);
  await chrome.tabs.update(tabId, { url: dest.url });
  return textResult(`Navigated tab ${tabId} to ${dest.url}.`, false, { tabId, url: dest.url });
}

async function focusTab(args: Record<string, unknown>, denylist: string[]) {
  const allowed = await getAllowedTab(args, 'browser_focus_tab', denylist);
  if (!allowed.ok) return errorResult(allowed.error);
  await chrome.tabs.update(allowed.tabId, { active: true });
  if (allowed.tab.windowId != null) await chrome.windows.update(allowed.tab.windowId, { focused: true });
  return textResult(`Focused tab ${allowed.tabId}.`, false, { tabId: allowed.tabId });
}

async function closeTab(args: Record<string, unknown>, denylist: string[], callerTabId?: number) {
  const allowed = await getAllowedTab(
    args,
    'browser_close_tab',
    denylist,
    callerTabId,
    'Refusing to close the AI chat tab.',
  );
  if (!allowed.ok) return errorResult(allowed.error);
  await chrome.tabs.remove(allowed.tabId);
  return textResult(`Closed tab ${allowed.tabId}.`, false, { tabId: allowed.tabId });
}
