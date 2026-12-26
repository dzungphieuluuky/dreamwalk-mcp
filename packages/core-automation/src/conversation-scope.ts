export const EPHEMERAL_SCOPE_PATHS = new Set([
  '/',
  '/new',
  '/new/',
  '/app',
  '/app/',
  '/webhp',
  '/webhp/',
  '/prompts/new_chat',
  '/prompts/new_chat/',
]);

export function normalizeConversationKey(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    const base = `${parsed.origin}${parsed.pathname}`;
    if (parsed.hostname === 'www.google.com' && parsed.pathname === '/search') {
      const kept = new URLSearchParams();
      for (const key of ['q', 'udm'] as const) {
        const val = parsed.searchParams.get(key);
        if (val !== null) kept.set(key, val);
      }
      const query = kept.toString();
      return query ? `${base}?${query}` : base;
    }
    return base;
  } catch {
    return String(url || '')
      .split('#')[0]
      .split('?')[0];
  }
}

export function isEphemeralConversation(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (EPHEMERAL_SCOPE_PATHS.has(parsed.pathname)) return true;
    if (
      parsed.hostname === 'www.google.com' &&
      parsed.pathname === '/search' &&
      !parsed.searchParams.get('q')?.trim()
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function isConcreteConversation(url: string): boolean {
  try {
    if (isEphemeralConversation(url)) return false;
    const parsed = new URL(url);
    if (parsed.hostname === 'www.google.com') {
      return parsed.pathname === '/search' && Boolean(parsed.searchParams.get('q')?.trim());
    }
    const { pathname } = parsed;
    return /^\/(?:c|app|prompts|chat|conversation)\/[^/]+/.test(pathname) || pathname.length > 1;
  } catch {
    return false;
  }
}

export function canPromoteConversation(fromUrl: string, toUrl: string): boolean {
  if (!isEphemeralConversation(fromUrl) || !isConcreteConversation(toUrl)) return false;
  try {
    return new URL(fromUrl).origin === new URL(toUrl).origin;
  } catch {
    return false;
  }
}
