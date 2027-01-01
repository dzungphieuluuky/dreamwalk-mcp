const browserTools = [
  'browser_list_tabs',
  'browser_read_tab',
  'browser_snapshot_tab',
  'browser_get_selection',
  'browser_wait',
  'browser_open_tab',
  'browser_navigate',
  'browser_focus_tab',
  'browser_close_tab',
  'browser_interact_tab',
] as const;

export type BrowserToolName = (typeof browserTools)[number];
const BROWSER_TOOL_SET: ReadonlySet<string> = new Set(browserTools);
export const isLocalBrowserTool = (name: string): name is BrowserToolName => BROWSER_TOOL_SET.has(name);

export interface ToolIdentity {
  name: string;
  providerId?: string;
}

// Older proxies have no owner metadata. Keep their first-dot convention.
export function toolParts({ name, providerId }: ToolIdentity) {
  const dot = providerId && name.startsWith(providerId + '.') ? providerId.length : name.indexOf('.');
  return dot > 0 ? { provider: name.slice(0, dot), member: name.slice(dot + 1) } : { provider: '', member: name };
}

export function toolCapability(name: string, providerId?: string) {
  let member: string;
  if (providerId) {
    member = toolParts({ name, providerId }).member;
  } else {
    const dot = name.lastIndexOf('.');
    member = dot === -1 ? name : name.slice(dot + 1);
  }
  switch (member) {
    case 'read':
    case 'edit':
    case 'search':
    case 'sh':
    case 'job':
    case 'start_process':
      return member;
  }
  // Legacy flattened names such as mcp__desktop__start_process and server-start_process.
  if (!providerId && member.endsWith('start_process')) {
    const p = member.length - 13;
    if (
      p >= 1 &&
      (member.charCodeAt(p - 1) === 45 ||
        (p >= 2 && member.charCodeAt(p - 1) === 95 && member.charCodeAt(p - 2) === 95))
    ) {
      return 'start_process';
    }
  }
  return undefined;
}

export function isProcessTool(name: string, providerId?: string) {
  const capability = toolCapability(name, providerId);
  return capability === 'sh' || capability === 'start_process';
}

const isBoundary = (code: number) => code === 46 || code === 95 || code === 45; // . _ -

// Retain command validation for old aliases without granting a shell policy exception.
export function needsCommandGuard(name: string): boolean {
  const len = name.length;
  if (len >= 2) {
    const c1 = name.charCodeAt(len - 2) | 32;
    const c2 = name.charCodeAt(len - 1) | 32;
    if (c1 === 115 && c2 === 104 && (len === 2 || isBoundary(name.charCodeAt(len - 3)))) return true;
  }
  if (len >= 13 && (len === 13 || isBoundary(name.charCodeAt(len - 14)))) {
    const tail = 'start_process';
    for (let i = 0; i < 13; i++) {
      const ch = name.charCodeAt(len - 13 + i);
      const t = tail.charCodeAt(i);
      if (ch !== t && (ch | 32) !== t) return false;
    }
    return true;
  }
  return false;
}

export function hasCommandInput(schema: unknown): boolean | undefined {
  if (schema === undefined) return undefined;
  if (typeof schema === 'string') {
    try {
      schema = JSON.parse(schema);
    } catch {
      return false;
    }
  }
  if (!schema || typeof schema !== 'object' || ('type' in schema && schema.type !== 'object')) return false;
  if (!('properties' in schema)) return undefined;
  const props = schema.properties;
  if (!props || typeof props !== 'object' || !('command' in props)) return false;
  const command = props.command;
  return Boolean(command && typeof command === 'object' && (!('type' in command) || command.type === 'string'));
}

export function hasQueryInput(schema: unknown): boolean | undefined {
  if (schema === undefined) return undefined;
  if (typeof schema === 'string') {
    try {
      schema = JSON.parse(schema);
    } catch {
      return false;
    }
  }
  if (!schema || typeof schema !== 'object' || ('type' in schema && schema.type !== 'object')) return false;
  if (!('properties' in schema)) return undefined;
  const props = schema.properties;
  if (!props || typeof props !== 'object' || !('query' in props)) return false;
  const query = props.query;
  return Boolean(query && typeof query === 'object' && (!('type' in query) || query.type === 'string'));
}
