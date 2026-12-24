import { normalizeConversationKey } from '../../../../../packages/core-automation/src/conversation-scope';

export type Limits = { trigger: number; target: number; recent: number };

export function parseTokenCount(text: string, locale: string) {
  const raw = text.trim().replace(/\s+tokens?$/i, '');
  try {
    const format = new Intl.NumberFormat(locale);
    const group = format.formatToParts(1234567).find(part => part.type === 'group')?.value;
    let digits = group ? raw.replaceAll(group, '') : raw;
    for (let n = 0; n < 10; n++) digits = digits.replaceAll(format.format(n), String(n));
    const value = Number(digits);
    if (/^\d+$/.test(digits) && Number.isSafeInteger(value) && (format.format(value) === raw || String(value) === raw))
      return value;
    return undefined;
  } catch {
    return undefined;
  }
}

export const positive = (n: number) => Number.isSafeInteger(n) && n > 0;

export function shouldClean(count: number, { trigger, target }: Pick<Limits, 'trigger' | 'target'>, running: boolean) {
  return (
    positive(count) &&
    positive(trigger) &&
    positive(target) &&
    target < trigger &&
    (running ? count > target : count >= trigger)
  );
}

type Group = { id: string; turnIds: string[]; pinned: boolean; complete: boolean };

function unique(ids: string[]) {
  return ids.every(id => id.trim()) && new Set(ids).size === ids.length;
}

export function cleanupCandidates(groups: Group[], recent: number) {
  const candidates = [];
  if (!positive(recent) || !unique(groups.map(g => g.id)) || !unique(groups.flatMap(g => g.turnIds))) return [];
  for (const group of groups.slice(1, -recent)) {
    if (group.pinned) continue;
    if (!group.complete || group.turnIds.length < 2) break;
    candidates.push({ id: group.id, turnIds: [...group.turnIds].reverse() });
    if (candidates.length === 3) break;
  }
  return candidates;
}

const session = '.chat-session-content';
const counter = '.token-count-container .v3-token-count-value';
const excluded = 'ms-chat-turn, ms-prompt-chunk, pre, code, blockquote, .function-block, #mcp-popover-portal';

export function visibleHost(selector: string) {
  const matches = [...document.querySelectorAll<HTMLElement>(selector)].filter(
    el =>
      !el.closest(excluded) &&
      el.getClientRects().length &&
      el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }),
  );
  if (matches.length === 1) return matches[0];
  return undefined;
}

export function usage() {
  const el = visibleHost(counter);
  if (el && !el.closest('ms-file-chunk, [aria-busy=true]'))
    return parseTokenCount(el.innerText, document.documentElement.lang || navigator.language);
  return undefined;
}

export function inventory() {
  const root = visibleHost(session);
  if (!root || !/^\/prompts\/[^/]+\/?$/.test(location.pathname) || /\/new_chat\/?$/.test(location.pathname))
    throw Error('Open a saved conversation to preview cleanup.');
  const rows = [...root.querySelectorAll<HTMLElement>(':scope > .chat-turn-exchange')];
  if (
    !rows[0]?.matches('.first-exchange') ||
    rows.slice(1).some(el => el.matches('.first-exchange')) ||
    root.querySelector(':scope > :is([aria-busy=true], .loading, .placeholder, ms-chat-turn)')
  )
    throw Error('Cannot verify the beginning of this conversation.');
  const groups = rows.map(row => {
    const turns = [...row.querySelectorAll<HTMLElement>(':scope > ms-chat-turn')];
    return {
      id: row.dataset.exchangeId || '',
      turnIds: turns.map(turn => (turn.id.startsWith('turn-') ? turn.id : '')),
      pinned:
        row.matches('.has-pinned-prompt, .is-pinned, [data-pinned=true]') ||
        !!row.querySelector(
          '.is-pinned, .has-pinned-prompt, [data-pinned=true], [data-turn-role="System" i], .system-instructions',
        ),
      complete:
        turns.length >= 2 &&
        turns[0].matches('.user-turn') &&
        turns.at(-1)!.matches('.agent-turn:not(.thought-activity-host)') &&
        !row.querySelector('.has-model-error, [aria-busy=true], .function-block, [data-is-streaming=true]'),
    };
  });
  if (!unique(groups.map(g => g.id)) || !unique(groups.flatMap(g => g.turnIds)) || groups.some(g => !g.turnIds.length))
    throw Error('Conversation identifiers are missing or duplicated.');
  return { root, groups, url: location.href, conversationKey: normalizeConversationKey(location.href) };
}

export type Snapshot = ReturnType<typeof inventory>;

export function sameHistory(snapshot: Snapshot) {
  if (!snapshot.root.isConnected) return false;
  const next = inventory();
  return (
    next.root === snapshot.root &&
    next.url === snapshot.url &&
    next.conversationKey === snapshot.conversationKey &&
    JSON.stringify(next.groups) === JSON.stringify(snapshot.groups)
  );
}

export function owner(root: HTMLElement, id: string) {
  const turn = document.getElementById(id);
  if (!turn?.matches('ms-chat-turn') || turn.parentElement?.parentElement !== root)
    throw Error('Turn ownership changed.');
  return turn;
}

function kind(turn: HTMLElement) {
  const body = turn.querySelector(':scope > .chat-turn-container');
  if (
    !body ||
    body.querySelector('ms-chat-turn, .function-block') ||
    turn.matches('.user-turn') === turn.matches('.agent-turn')
  )
    return;
  if (turn.matches('.agent-turn')) {
    if (turn.matches('.thought-activity-host') || body.matches('.activity-trace-turn')) return 'thinking';
    if (body.querySelector('[data-turn-role="Model"] ms-text-chunk')) return 'reply';
  } else {
    if (!body.querySelector('[data-turn-role="User"]')) return;
    const files = body.querySelectorAll('ms-file-chunk').length;
    const text = body.querySelector('ms-text-chunk');
    if (files === 1 && !text) return 'file';
    if (!files && text) return 'text';
  }
  return undefined;
}

export const settle = (ms = 160) => new Promise<void>(resolve => window.setTimeout(resolve, ms));

export async function review(recent: number, signal: AbortSignal) {
  const snapshot = inventory();
  const { root, groups } = snapshot;
  const count = usage();
  if (count === undefined) throw Error('Cannot verify the conversation token count.');
  const candidates = cleanupCandidates(groups, recent);
  if (!candidates.length) throw Error('No eligible exchange. Check protected history and incomplete turns.');
  let scroller = root;
  while (scroller.parentElement && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY))
    scroller = scroller.parentElement;
  const top = scroller.scrollTop;
  const pageTop = window.scrollY;
  const check = () => {
    signal.throwIfAborted();
    if (count !== usage() || !sameHistory(snapshot)) throw Error('Conversation changed. Preview again.');
  };
  try {
    await settle();
    check();
    for (const group of candidates) {
      const parts = [];
      for (const id of [...group.turnIds].reverse()) {
        const turn = owner(root, id);
        if (!kind(turn)) {
          turn.scrollIntoView({ block: 'center', behavior: 'instant' });
          for (let attempt = 0; attempt < 10; attempt++) {
            await settle(80);
            signal.throwIfAborted();
            if (kind(owner(root, id))) break;
          }
          check();
        }
        parts.push(kind(owner(root, id)) ?? '?');
      }
      if (
        !/^(file,)*(text,)?(thinking,)?reply$/.test(parts.join(',')) ||
        !parts.some(p => p === 'text' || p === 'file')
      )
        throw Error('Cannot verify all parts of the exchange. Check the oldest prompt.');
    }
    check();
    return { snapshot, candidates, count };
  } finally {
    if (root.isConnected && location.href === snapshot.url && signal.reason !== 'moved') {
      scroller.scrollTop = top;
      if (window.scrollY !== pageTop) window.scrollTo({ top: pageTop, behavior: 'instant' });
    }
  }
}

export type Preview = Awaited<ReturnType<typeof review>>;
