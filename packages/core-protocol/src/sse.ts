export interface ParsedSseEvent {
  event: string;
  data: string;
}

const FRAME_SEPARATOR = /\r?\n\r?\n/;
export const DEFAULT_MAX_SSE_BUFFER_CHARS = 8 * 1024 * 1024;

function parseSseFrame(rawFrame: string): ParsedSseEvent | null {
  let event = 'message';
  const dataLines: string[] = [];
  for (const line of rawFrame.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue;
    const colonIdx = line.indexOf(':');
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    const rawValue = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
    const value = rawValue.startsWith(' ') ? rawValue.slice(1) : rawValue;
    if (field === 'event' && value) event = value;
    else if (field === 'data') dataLines.push(value);
  }
  if (dataLines.length === 0) return null;
  return { event, data: dataLines.join('\n') };
}

/**
 * Incrementally parse SSE frames from a rolling buffer + newly decoded chunk.
 * Returns the remaining incomplete frame suffix.
 */
export function consumeSseChunk(
  buffer: string,
  chunk: string,
  onEvent: (ev: ParsedSseEvent) => boolean | void,
  maxBufferChars = DEFAULT_MAX_SSE_BUFFER_CHARS,
): { rest: string; stopped: boolean } {
  let rest = buffer + chunk;
  for (;;) {
    const match = FRAME_SEPARATOR.exec(rest);
    if (!match) break;
    const frame = rest.slice(0, match.index);
    rest = rest.slice(match.index + match[0].length);
    const parsed = parseSseFrame(frame);
    if (parsed && onEvent(parsed) === false) {
      return { rest, stopped: true };
    }
  }
  if (rest.length > maxBufferChars) {
    throw new Error('SSE response buffer exceeded limit');
  }
  return { rest, stopped: false };
}

export async function readSseStream(
  response: Response,
  onEvent: (ev: ParsedSseEvent) => boolean | void,
  options: { signal?: AbortSignal; maxBufferChars?: number } = {},
): Promise<boolean> {
  const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader();
  if (!reader) throw new Error('Missing SSE response stream');
  const maxBufferChars = options.maxBufferChars ?? DEFAULT_MAX_SSE_BUFFER_CHARS;
  let buffer = '';
  try {
    while (!options.signal?.aborted) {
      const { value, done } = await reader.read();
      if (done) return false;
      const { rest, stopped } = consumeSseChunk(buffer, value, onEvent, maxBufferChars);
      buffer = rest;
      if (stopped) return true;
    }
    return false;
  } finally {
    await reader.cancel().catch(() => {});
  }
}
