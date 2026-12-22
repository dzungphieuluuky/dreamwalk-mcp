const SESSION_SENTINEL_RE = /^DW_END_[A-Z0-9]{4,16}(?:_[A-Z0-9]{1,8})?$/;

export function isSessionSentinel(delimiter: string): boolean {
  return SESSION_SENTINEL_RE.test(delimiter);
}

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
  missingDelimiter?: string;
  call?: { id: string; tool: string };
  trailing?: { id: string; tool: string; repeated: boolean };
} {
  const records: string[] = [];
  const reject = (error: string, finalError = false) => ({ records: records.slice(0, 1), error, finalError });
  if (content.length > 1_048_576) return reject('Command block exceeds 1 Mi characters.');
  if (content.includes('\0')) return reject('Command contains a NUL character.');
  const lines = content.trim().split(/\r?\n/);
  const fence = /^(`{3,})(?:[ \t]*[A-Za-z0-9_+-]{1,24})?[ \t]*$/.exec(lines[0] ?? '');
  // A stray word after the closing fence can leave that line in the rendered code.
  const closing =
    lines.length > (fence ? 1 : 0) ? /^(`{3,})(?:[ \t]+\p{L}{1,32})?[ \t]*$/u.exec(lines.at(-1) ?? '') : null;
  if (fence && (!closing || closing[1].length < fence[1].length)) {
    return reject('Missing closing code fence.');
  }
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
      const end = isSessionSentinel(delimiter)
        ? lines.findIndex((candidate, idx) => idx > i && candidate.trim() === delimiter)
        : lines.indexOf(delimiter, i + 1);
      if (end < 0) return { ...reject(`Missing exact delimiter line ${delimiter}.`), missingDelimiter: delimiter };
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

const ASSISTANT_TURN_SELECTOR = [
  '[data-message-author-role="assistant"]',
  '[data-content-search-unit-key$=":assistant"]',
  '[data-turn-role="Model"]',
  'ms-chat-turn',
  'model-response',
  '[data-role="assistant"]',
  '[data-container-id="main-col"]',
  '.assistant-message',
  '.ai-message',
].join(', ');

function textWithoutButtons(el: Element): string {
  if (!el.querySelector('button, [role="button"]')) return el.textContent ?? '';
  const clone = el.cloneNode(true) as Element;
  for (const btn of clone.querySelectorAll('button, [role="button"]')) btn.remove();
  return clone.textContent ?? '';
}

function extractCommandDelimiter(content: string): string | undefined {
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.includes('parameter_start')) continue;
    const row = metadata(trimmed);
    if (
      row?.type === 'parameter_start' &&
      row.key === 'command' &&
      typeof row.delimiter === 'string' &&
      /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(row.delimiter)
    ) {
      return row.delimiter;
    }
  }
  return undefined;
}

export function detectSplitLiteralBlock(
  block: HTMLElement,
  content: string,
): { reason: 'tail-match' | 'sibling-content'; delimiter?: string } | null {
  if (!hasLiteralCommand(content)) return null;
  const parsed = literalRows(content);
  if (!parsed.error || parsed.finalError) return null;
  if (!parsed.missingDelimiter && parsed.error !== 'Missing closing code fence.') return null;

  const delimiter = parsed.missingDelimiter ?? extractCommandDelimiter(content);
  const container = block.closest(ASSISTANT_TURN_SELECTOR) ?? block.parentElement;
  if (!container || container === document.body || container === document.documentElement) return null;

  let hasSiblingContent = false;
  for (const el of container.querySelectorAll('*')) {
    if (block.contains(el) || el.contains(block)) continue;
    if ((block.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) === 0) continue;
    if (el.closest('.function-block')) continue;
    if (el.shadowRoot !== null) continue;
    if (el.closest('button, [role="button"], [role="toolbar"]')) continue;
    if (el.closest('script, style, svg')) continue;

    const text = textWithoutButtons(el);
    if (!text.trim()) continue;

    const enclosingCode = el.closest('pre, div[data-code-block="true"]');
    const inSeparateCall = enclosingCode !== null && textWithoutButtons(enclosingCode).includes('function_call_start');

    if (!inSeparateCall) {
      if (delimiter && text.split(/\r?\n/).some(line => line.trim() === delimiter)) {
        return { reason: 'tail-match', delimiter };
      }
      if (text.includes('function_call_end') && !text.includes('function_call_start')) {
        return delimiter ? { reason: 'tail-match', delimiter } : { reason: 'tail-match' };
      }
    }

    if (!hasSiblingContent) {
      const isCodeBlock = el.matches('pre, div[data-code-block="true"]') && !text.includes('function_call_start');
      const isProseBlock = el.matches('p, h1, h2, h3, h4, h5, h6, blockquote, ul, ol');
      if (isCodeBlock || isProseBlock) hasSiblingContent = true;
    }
  }

  if (hasSiblingContent) {
    return delimiter ? { reason: 'sibling-content', delimiter } : { reason: 'sibling-content' };
  }
  return null;
}
