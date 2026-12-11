export interface ParsedCall {
  id: string;
  tool: string;
  status: 'streaming' | 'complete' | 'malformed';
  args?: Record<string, unknown>;
}

function attributes(source: string) {
  const values = new Map<string, string>();
  const attr = /\s+([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/y;
  let end = 0;
  while (end < source.trimEnd().length) {
    attr.lastIndex = end;
    const match = attr.exec(source);
    if (!match || values.has(match[1]!)) return null;
    values.set(match[1]!, match[2] ?? match[3]!);
    end = attr.lastIndex;
  }
  return values;
}

function argsEnd(text: string, offset: number) {
  let quoted = false;
  for (let i = offset; i < text.length; i++) {
    const c = text[i];
    if (quoted && c === '\\') { i++; continue; }
    if (c === '"') quoted = !quoted;
    if (!quoted && text.startsWith('</args>', i)) return i;
  }
  return -1;
}

export function parseTurnCalls(text: string, options: { includeFenced?: boolean } = {}): ParsedCall[] {
  const calls: ParsedCall[] = [];
  const tokens = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)|<mcp_call(?=[\s>])([^<>]*)>/gm;
  let fence = '';
  let match: RegExpExecArray | null;
  while ((match = tokens.exec(text))) {
    const marker = match[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length && !match[2]?.trim()) fence = '';
      continue;
    }
    if (fence && !options.includeFenced) continue;
    const attrs = attributes(match[3] || '');
    const call: ParsedCall = { id: attrs?.get('id') || '', tool: attrs?.get('tool') || '', status: 'streaming' };
    calls.push(call);
    if (!call.id || !call.tool) { call.status = 'malformed'; continue; }
    const tail = text.slice(tokens.lastIndex);
    const opening = /^\s*<args>\s*/.exec(tail);
    if (!opening) {
      if (tail.trim() && !'<args>'.startsWith(tail.trim())) call.status = 'malformed';
      continue;
    }
    let start = tokens.lastIndex + opening[0].length;
    let end: number;
    if (text.startsWith('<![CDATA[', start)) {
      start += 9;
      end = text.indexOf(']]>', start);
      if (end < 0) break;
      tokens.lastIndex = end + 3;
    } else {
      end = argsEnd(text, start);
      if (end < 0) break;
      tokens.lastIndex = end;
    }
    const closing = /^\s*<\/args>\s*<\/mcp_call>/.exec(text.slice(tokens.lastIndex));
    if (!closing) {
      if (text.indexOf('</mcp_call>', tokens.lastIndex) >= 0) call.status = 'malformed';
      continue;
    }
    tokens.lastIndex += closing[0].length;
    try {
      const args: unknown = JSON.parse(text.slice(start, end));
      if (args === null || typeof args !== 'object' || Array.isArray(args)) throw Error();
      call.args = args as Record<string, unknown>;
      call.status = 'complete';
    } catch { call.status = 'malformed'; }
  }
  return calls;
}
