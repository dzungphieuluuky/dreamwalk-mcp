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
export const isLocalBrowserTool = (name: string): name is BrowserToolName =>
  browserTools.includes(name as BrowserToolName);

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
  const member = providerId ? toolParts({ name, providerId }).member : name.slice(name.lastIndexOf('.') + 1);
  switch (member) {
    case 'read':
    case 'edit':
    case 'search':
    case 'sh':
    case 'start_process':
      return member;
  }
  // Legacy flattened names such as mcp__desktop__start_process and server-start_process.
  if (!providerId && /(?:__|-)start_process$/.test(member)) return 'start_process';
  return undefined;
}

export function isProcessTool(name: string, providerId?: string) {
  const capability = toolCapability(name, providerId);
  return capability === 'sh' || capability === 'start_process';
}

// Retain command validation for old aliases without granting a shell policy exception.
export const needsCommandGuard = (name: string) => /(?:^|[._-])(?:start_process|sh)$/i.test(name);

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
