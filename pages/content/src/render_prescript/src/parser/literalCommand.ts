// Literal bodies must never reach the JSON object scanner, even while streaming.
export function hasLiteralCommand(text: string): boolean {
  if (!text.includes('parameter_start') && !text.includes('delimiter')) return false;
  return (
    /["']?type["']?\s*:\s*["']?parameter_start\b/.test(text) || /"key"\s*:\s*"command"\s*,\s*"delimiter"\s*:/.test(text)
  );
}

function metadata(line: string) {
  try {
    const row = JSON.parse(line);
    // Metadata is flat. JSON.parse alone silently accepts repeated fields.
    if (
      !row ||
      typeof row !== 'object' ||
      Array.isArray(row) ||
      Object.keys(row).length !== line.match(/"(?:[^"\\]|\\.)*"\s*:/g)?.length
    )
      return null;
    return row;
  } catch {
    return null;
  }
}

export function literalRows(content: string): {
  records: string[];
  error?: string;
  finalError?: boolean;
  call?: { id: string; tool: string };
  trailing?: { id: string; tool: string; repeated: boolean };
} {
  const records: string[] = [];
  const reject = (error: string, finalError = false) => ({ records: records.slice(0, 1), error, finalError });
  if (content.length > 1_048_576) return reject('Command block exceeds 1 Mi characters.');
  if (content.includes('\0')) return reject('Command contains a NUL character.');
  const lines = content.trim().split(/\r?\n/);
  const fence = /^(`{3,})jsonl$/.exec(lines[0] ?? '');
  // A stray word after the closing fence can leave that line in the rendered code.
  const closing = /^(`{3,})(?:[ \t]+\p{L}{1,32})?$/u.exec(lines.at(-1) ?? '');
  if (fence && closing?.[1] !== fence[1]) return reject('Missing closing code fence.');
  if (fence) lines.shift();
  if (closing) lines.pop();
  const first = lines[0] ?? '';
  const start = metadata(first);
  if (
    start?.type !== 'function_call_start' ||
    typeof start.name !== 'string' ||
    !start.name.trim() ||
    !Number.isSafeInteger(start.call_id) ||
    start.call_id < 1 ||
    Object.keys(start).length !== 3
  ) {
    return reject('Expected function_call_start with a name and positive integer call_id.');
  }
  records.push(first);
  const keys = new Set<string>();
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    // Ignore blank separators between metadata rows, never inside the literal body.
    if (!line.trim()) continue;
    const row = metadata(line);
    if (!row) return reject(`Invalid JSON metadata on line ${i + 1}.`);
    if (row.type === 'function_call_end') {
      if (!keys.has('command') || !keys.has('timeout_ms')) return reject('Missing command or timeout_ms.', true);
      if (Object.keys(row).length !== 2 || row.call_id !== start.call_id) {
        const expected = JSON.stringify({ type: 'function_call_end', call_id: start.call_id });
        return reject(`Mismatched or invalid closing call_id. Expected ${expected}.`, true);
      }
      const call = { id: String(start.call_id), tool: start.name };
      if (i !== lines.length - 1) {
        // Compare entire records and literal lines without parsing the trailing text as a second call.
        const repeated =
          lines.length === 2 * (i + 1) + 1 &&
          /^`{3,}[ \t]+[^{}`]+$/.test(lines[i + 1]!) &&
          lines.slice(0, i + 1).every((line, index) => line === lines[i + 2 + index]);
        return {
          ...reject('Expected only one call in this block.', true),
          trailing: { ...call, repeated },
        };
      }
      records.push(line);
      return { records, call };
    }
    if (keys.has(row.key)) return reject('Duplicate parameter.');
    if (Object.keys(row).length !== 3) return reject('Unexpected parameter fields.');
    if (row.type === 'parameter_start' && row.key === 'command') {
      const delimiter = row.delimiter;
      if (typeof delimiter !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(delimiter)) {
        return reject('Expected a delimiter identifier of 1 to 64 characters.');
      }
      const end = lines.indexOf(delimiter, i + 1);
      if (end < 0) return reject(`Missing exact delimiter line ${delimiter}.`);
      const value = lines.slice(i + 1, end).join('\n');
      if (!value.trim()) return reject('Empty command.');
      records.push(JSON.stringify({ type: 'parameter', key: 'command', value }));
      i = end;
    } else if (
      row.type === 'parameter' &&
      ((row.key === 'timeout_ms' && Number.isSafeInteger(row.value) && row.value > 0) ||
        (row.key === 'shell' && typeof row.value === 'string' && row.value.trim()))
    ) {
      records.push(line);
    } else return reject(`Invalid command parameter on line ${i + 1}.`);
    keys.add(row.key);
  }
  return reject('Missing function_call_end.');
}
