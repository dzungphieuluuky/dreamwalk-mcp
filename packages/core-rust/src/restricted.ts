// Brave can apply a page's script policy to WASM in isolated content scripts.
export function parameterScanner(text: string, inInvoke: boolean) {
  return (start: number) => {
    let depth = 1;
    let firstClose = -1;
    for (let i = text.indexOf('<', start); i >= 0; i = text.indexOf('<', i + 1)) {
      if (text.startsWith('</parameter>', i)) {
        if (--depth === 0) return i;
        if (firstClose < 0) firstClose = i;
      } else if (text.startsWith('<parameter', i)) {
        const next = text[i + 10];
        if (next === ' ' || next === '>' || (inInvoke && (next === '\t' || next === '\n' || next === '\r'))) depth++;
      } else if (inInvoke && text.startsWith('</invoke>', i)) {
        const rest = text.slice(i + 9).trimStart();
        if (!rest || rest.startsWith('<invoke') || rest.startsWith('</function_calls>')) break;
      }
    }
    return firstClose;
  };
}

export function toolHash(text: string) {
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < text.length; i++) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(text.charCodeAt(i))) * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, '0');
}

export function jsonObjects(text: string, partial: boolean) {
  const objects: string[] = [];
  for (let i = 0; i < text.length;) {
    const start = i;
    const open = text[i++];
    if (open !== '{' && open !== '[') continue;
    const close = open === '{' ? '}' : ']';
    let depth = 1;
    let quoted = false;
    while (depth && i < text.length) {
      const c = text[i++];
      if (quoted && c === '\\') i++;
      else if (c === '"') quoted = !quoted;
      else if (!quoted && c === open) depth++;
      else if (!quoted && c === close) depth--;
    }
    if (!depth || partial) objects.push(text.slice(start, i));
  }
  return objects;
}

export function groups(rows: Uint16Array) {
  const spans: number[] = [];
  let start = -1;
  for (let i = 0; i < rows.length; i++) {
    if (rows[i] === 1) {
      if (start >= 0) spans.push(start, i, 0);
      start = i;
    } else if (rows[i] === 2 && start >= 0) {
      spans.push(start, i + 1, 1);
      start = -1;
    }
  }
  if (start >= 0) spans.push(start, rows.length, 0);
  return spans;
}

export function autoRun(execute: boolean, discovery: boolean, meta: boolean): boolean {
  return execute || (discovery && meta);
}

export function approve(trusted: boolean, allowlisted: boolean, readOnly: boolean, destructive: boolean): boolean {
  return allowlisted || (trusted && readOnly && !destructive);
}
