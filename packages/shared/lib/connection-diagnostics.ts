/**
 * Shared MCP connection-error classifier — one plain-language diagnosis used
 * by the SSE/streamable plugins (thrown messages), the sidebar status card,
 * and the options page, replacing three duplicated substring tables.
 *
 * Order matters: fetch rejects only on network failure (never on HTTP
 * status), so network causes are probed before status-code buckets.
 * Raw text in the diagnosis has URL query strings redacted.
 */

export type ConnectionErrorCode =
  | 'invalid_url'
  | 'unreachable'
  | 'timeout'
  | 'not_found'
  | 'auth'
  | 'protocol'
  | 'other';

export interface ConnectionDiagnosis {
  code: ConnectionErrorCode;
  title: string;
  cause: string;
  fixes: string[];
  raw: string;
}

const DIAGNOSES: Record<Exclude<ConnectionErrorCode, 'invalid_url'>, Omit<ConnectionDiagnosis, 'code' | 'raw'>> = {
  unreachable: {
    title: "Can't reach your tools server",
    cause: 'The connection was refused or never answered — usually the server is not running yet, or the address/port does not match it.',
    fixes: [
      'Start the local proxy (see the setup steps) and wait a few seconds',
      'Confirm the address and port match the running server',
      'Try 127.0.0.1 instead of localhost',
    ],
  },
  timeout: {
    title: "Server didn't answer in time",
    cause: 'The server is probably busy with a long-running tool call or still starting up.',
    fixes: ['Wait a few seconds, then reconnect', 'Check whether a long tool call is still running'],
  },
  not_found: {
    title: 'No MCP endpoint at that path',
    cause: 'The server answered, but nothing MCP lives at this URL — common when the path and transport disagree (/sse vs /mcp).',
    fixes: ['Use the preset URL for the selected transport', 'Check the server is started with the matching transport flag'],
  },
  auth: {
    title: 'Server refused the connection',
    cause: 'The server rejected the request (401/403) — it may require auth or an allowed origin.',
    fixes: ['Check the server auth/origin settings', 'For remote servers, confirm the endpoint allows this extension origin'],
  },
  protocol: {
    title: 'Server answered in a different dialect',
    cause: 'The handshake failed — client and server transports do not match (e.g. SSE client against a streamable-HTTP server).',
    fixes: ['Switch the transport to match how the server was started'],
  },
  other: {
    title: 'Connection failed',
    cause: 'The server could not be reached for an unexpected reason.',
    fixes: ['Reconnect', 'Open the raw error below for details'],
  },
};

/** Strip query strings from URLs so tokens/session ids never reach the UI. */
export function redactUrlQuery(text: string): string {
  return text.replace(/((?:https?|wss?):\/\/[^\s?'"<>\]]+)\?[^\s'"<>\]]*/g, '$1');
}

function isUsableUri(uri: string): boolean {
  try {
    const url = new URL(uri);
    return ['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) && !!url.host;
  } catch {
    return false;
  }
}

export function classifyConnectionError(
  error: unknown,
  context?: { uri?: string; transport?: string },
): ConnectionDiagnosis {
  const raw = redactUrlQuery(error instanceof Error ? error.message : String(error ?? ''));
  const m = raw.toLowerCase();

  if ((context?.uri && !isUsableUri(context.uri)) || /invalid url|failed to construct/.test(m)) {
    return {
      code: 'invalid_url',
      title: "That address doesn't look valid",
      cause: 'The server address could not be parsed — check for typos or a missing http(s):// prefix.',
      fixes: ['Make sure the address starts with http:// or https:// (or ws:// for websocket)'],
      raw,
    };
  }

  let code: ConnectionErrorCode = 'other';
  if (/timed?\s?out|etimedout|deadline/.test(m)) code = 'timeout';
  else if (/\b401\b|\b403\b|unauthorized|forbidden/.test(m)) code = 'auth';
  else if (/\b404\b|not found/.test(m)) code = 'not_found';
  else if (/protocol|handshake|unsupported|mcp version/.test(m)) code = 'protocol';
  else if (
    /failed to fetch|fetch failed|econnrefused|enotfound|connection (refused|failed|closed)|network|unreachable|err_connection|sse error|server unavailable|could not connect/.test(
      m,
    )
  ) {
    code = 'unreachable';
  }

  const base = DIAGNOSES[code as Exclude<ConnectionErrorCode, 'invalid_url'>];
  return { code, title: base.title, cause: base.cause, fixes: base.fixes, raw };
}
