// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  analyzeJSONSegment,
  containsJSONFunctionCalls,
  detectSplitLiteralBlock,
  extractJSONParameters,
  isJSONFunctionStreaming,
  jsonBlockText,
  reassembleSplitEnvelopeBlock,
  splitJSONFunctionSegments,
  literalError,
} from '../../pages/content/src/render_prescript/src/parser/jsonFunctionParser';
import { diagnoseDrift } from '../../packages/core-parser/src/drift-detector';
import { isSessionSentinel, literalRows } from '../../pages/content/src/render_prescript/src/parser/literalCommand';
import * as stalledHandler from '../../pages/content/src/render_prescript/src/observer/stalledStreamHandler';
import {
  abruptlyEndedStreams,
  completedStreams,
  monitorNode,
  streamingLastUpdated,
  streamingObservers,
} from '../../pages/content/src/render_prescript/src/observer/streamObserver';
import { getCardHost } from '../../packages/ui-cards/src/card-host';
const findCardById = (blockId: string): HTMLDivElement =>
  (getCardHost(blockId)?.card ??
    document.querySelector(`.function-block[data-block-id="${blockId}"]`)) as HTMLDivElement;
import {
  performanceCleanup,
  renderFunctionCall,
} from '../../pages/content/src/render_prescript/src/renderer/functionBlock';
import {
  filterPromptTools,
  generateInstructionsCompact,
  generateInstructionsJson,
  generateSessionDelimiter,
  getSessionDelimiter,
  resetSessionDelimiterForTests,
} from '../../pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact';

import { incident, literal } from '../google-literal';

const pre = document.createElement('pre');
function complete(text: string) {
  pre.textContent = text;
  return containsJSONFunctionCalls(pre).isComplete;
}

it.each([literal, literal.replace('script.sh', 'other.sh')])('rejects a repeated fenced call %#', repeat => {
  const text = incident(repeat);
  expect(complete(text)).toBe(false);
  expect(literalError(text)).toMatch(/duplicate|conflicting/i);
  expect(extractJSONParameters(text)).toEqual({});
  expect(isJSONFunctionStreaming(text)).toBe(false);
});

describe('per-session sentinel delimiter', () => {
  const tools = [{ name: 'desktop.start_process', schema: '{}', description: 'Run a command' }];
  const extractDelimiter = (prompt: string) => {
    const example = prompt.match(/^~~~text\n[\s\S]*?\n~~~$/m)![0];
    const headerLine = example.split('\n').find(line => line.startsWith('@@DW_CALL '))!;
    const match = /^@@DW_CALL ([A-HJ-NP-Z2-9]{6}) /.exec(headerLine);
    expect(match?.[1]).toBeTruthy();
    return `DW_END_${match![1]!}`;
  };

  beforeEach(() => {
    resetSessionDelimiterForTests();
  });

  afterEach(() => {
    resetSessionDelimiterForTests();
  });

  it('re-exports isSessionSentinel and validates sentinel format strictly', () => {
    expect(isSessionSentinel('DW_END_7K2M9Q')).toBe(true);
    expect(isSessionSentinel('DW_END_7K2M9Q_2')).toBe(true);
    expect(isSessionSentinel('DW_END_ABCD')).toBe(true);
    expect(isSessionSentinel('DW_END_7K2M9Q_AB12')).toBe(true);

    for (const invalid of [
      'END_13',
      'END_COMMAND_1',
      'DW_END_12',
      'dw_end_7k2m9q',
      'DW_END_7K2M9Q ',
      ' DW_END_7K2M9Q',
      'DW_END_7K 2M',
      '',
    ]) {
      expect(isSessionSentinel(invalid), invalid).toBe(false);
    }
  });

  it('generates unambiguous 6-char sentinels with deterministic RNG support', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 64; i++) {
      const value = generateSessionDelimiter();
      expect(value).toMatch(/^DW_END_[A-HJ-NP-Z2-9]{6}$/);
      expect(value.slice('DW_END_'.length)).not.toMatch(/[0O1I]/);
      seen.add(value);
    }
    expect(seen.size).toBe(64);

    const fillWith = (bytes: number[]) => (buf: Uint8Array) => {
      for (let i = 0; i < buf.length; i++) buf[i] = bytes[i % bytes.length]!;
    };
    const a1 = generateSessionDelimiter(fillWith([0, 1, 2, 3, 4, 5]));
    const a2 = generateSessionDelimiter(fillWith([0, 1, 2, 3, 4, 5]));
    const b = generateSessionDelimiter(fillWith([6, 7, 8, 9, 10, 11]));
    expect(a1).toBe(a2);
    expect(a1).toMatch(/^DW_END_[A-HJ-NP-Z2-9]{6}$/);
    expect(b).toMatch(/^DW_END_[A-HJ-NP-Z2-9]{6}$/);
    expect(a1).not.toBe(b);
  });

  it('caches one sentinel per conversation path and rotates on path change or reset', () => {
    const originalUrl = window.location.pathname + window.location.search;
    try {
      const first = getSessionDelimiter();
      expect(first).toMatch(/^DW_END_[A-HJ-NP-Z2-9]{6}$/);
      expect(getSessionDelimiter()).toBe(first);

      // Compact and full generators emit the exact same session sentinel.
      expect(extractDelimiter(generateInstructionsCompact(tools))).toBe(first);
      expect(extractDelimiter(generateInstructionsJson(tools))).toBe(first);

      // Changing conversation path rotates to a fresh sentinel.
      window.history.pushState({}, '', '/c/other-chat');
      const other = getSessionDelimiter();
      expect(other).toMatch(/^DW_END_[A-HJ-NP-Z2-9]{6}$/);
      expect(other).not.toBe(first);
      expect(getSessionDelimiter()).toBe(other);

      // Reset clears the cache and allows generating a fresh sentinel.
      resetSessionDelimiterForTests();
      const afterReset = getSessionDelimiter();
      expect(afterReset).toMatch(/^DW_END_[A-HJ-NP-Z2-9]{6}$/);
      expect(afterReset).not.toBe(other);
    } finally {
      window.history.pushState({}, '', originalUrl || '/');
      resetSessionDelimiterForTests();
    }
  });
});

describe('prompt fence selection by host', () => {
  const tools = [{ name: 'desktop.start_process', schema: '{}', description: 'Run a command' }];

  it.each([
    ['compact', generateInstructionsCompact],
    ['json', generateInstructionsJson],
  ] as const)('emits standard 3-backtick text fence and stop rule once on all hosts (%s)', (_, generate) => {
    for (const host of [
      'gemini.google.com',
      'aistudio.google.com',
      'www.google.com',
      'chatgpt.com',
      'claude.ai',
      undefined,
    ]) {
      const prompt = generate(tools, undefined, false, undefined, host);
      expect(prompt.match(/Do not append commentary or repeat the call/g), String(host)).toHaveLength(1);
      expect(prompt, String(host)).not.toContain('````jsonl');
      expect(prompt, String(host)).not.toContain('```jsonl');
      const match = prompt.match(/^~~~text\n@@DW_CALL [A-HJ-NP-Z2-9]{6} [\s\S]*?\n@@DW_END [A-HJ-NP-Z2-9]{6} 1\n~~~$/m);
      expect(match, String(host)).toBeTruthy();
      const example = match![0];
      expect(example.startsWith('````'), String(host)).toBe(false);
      expect(complete(example), String(host)).toBe(true);
      expect(extractJSONParameters(example).command, String(host)).toContain('npm test');
    }
  });
});

describe('v2 @@DW_CALL / @@DW_END envelope format', () => {
  const TOKEN = '7K2M9Q';
  const TOOL = 'desktop-commander.start_process';
  const v2Header = (overrides: Record<string, unknown> = {}, token = TOKEN) =>
    `@@DW_CALL ${token} ${JSON.stringify({ id: 1, tool: TOOL, timeout_ms: 30000, ...overrides })}`;
  const v2End = (id = 1, token = TOKEN, suffix = '') => `@@DW_END ${token} ${id}${suffix}`;
  const v2Block = (command: string, opts: { header?: string; end?: string; fence?: string; tail?: string[] } = {}) => {
    const lines = [opts.header ?? v2Header(), command, opts.end ?? v2End(), ...(opts.tail ?? [])];
    if (!opts.fence) return lines.join('\n');
    const ticks = opts.fence.match(/^`+/)![0];
    return [opts.fence, ...lines, ticks].join('\n');
  };

  beforeEach(() => {
    document.body.innerHTML = '';
    performanceCleanup.clearAllCaches();
  });

  afterEach(() => {
    performanceCleanup.clearAllCaches();
    document.body.innerHTML = '';
  });

  it('parses valid Bash and PowerShell v2 calls with and without fences or optional shell', () => {
    const richBody = [
      '  leading spaces preserved  ',
      "cat <<'EOF'",
      '```rust',
      'let x = 0.0; // "quotes" \'single\' 文件🦀',
      '```',
      'EOF',
      '  trailing spaces preserved  ',
      '',
    ].join('\n');

    for (const input of [
      v2Block(richBody),
      v2Block(richBody, { fence: '```text' }),
      v2Block(richBody, { fence: '````text' }),
      v2Block(richBody.replaceAll('\n', '\r\n'), { fence: '```' }),
    ]) {
      expect(complete(input)).toBe(true);
      expect(literalError(input)).toBeUndefined();
      expect(isJSONFunctionStreaming(input)).toBe(false);
      expect(analyzeJSONSegment(input)).toMatchObject({ isComplete: true, functionName: TOOL, callId: '1' });
      expect(extractJSONParameters(input)).toEqual({ command: richBody, timeout_ms: 30000 });
    }

    const psBody = 'Get-ChildItem -Recurse | Select-Object -First 5';
    const psCall = v2Block(psBody, {
      header: v2Header({ id: 2, shell: 'powershell.exe', timeout_ms: 15000 }),
      end: v2End(2),
      fence: '```text',
    });
    expect(complete(psCall)).toBe(true);
    expect(analyzeJSONSegment(psCall)).toMatchObject({ isComplete: true, functionName: TOOL, callId: '2' });
    expect(extractJSONParameters(psCall)).toEqual({
      command: psBody,
      timeout_ms: 15000,
      shell: 'powershell.exe',
    });
  });

  it('parses ~~~text v2 calls containing embedded ```bash fences verbatim and rejects mismatched closing fence char', () => {
    const ghBody = [
      'cd /repo || exit 1',
      "gh pr review 5810 --approve --body \"$(cat << 'REVEOF'",
      '### Verification',
      '```bash',
      'pytest tests/motors/test_motors_bus.py -v',
      '```',
      'REVEOF',
      ')"',
    ].join('\n');
    const tildeCall = ['~~~text', v2Header({ id: 3 }), ghBody, v2End(3), '~~~'].join('\n');
    expect(complete(tildeCall)).toBe(true);
    expect(literalError(tildeCall)).toBeUndefined();
    expect(extractJSONParameters(tildeCall)).toEqual({ command: ghBody, timeout_ms: 30000 });
  });

  it('accepts harmless stray trailing noise after @@DW_END', () => {
    const cmd = 'echo "clean"';
    const cases = [
      v2Block(cmd, { end: v2End(1, TOKEN, '.') }),
      v2Block(cmd, { end: v2End(1, TOKEN, '.'), tail: ['', '```'] }),
      v2Block(cmd, { tail: ['````'] }),
      v2Block(cmd, { tail: ['``` 방'] }),
      v2Block(cmd, { tail: ['', '   ', '`'] }),
      v2Block(cmd, { tail: ['.,;'] }),
    ];
    for (const text of cases) {
      expect(complete(text), JSON.stringify(text)).toBe(true);
      expect(literalError(text), JSON.stringify(text)).toBeUndefined();
      expect(extractJSONParameters(text), JSON.stringify(text)).toEqual({ command: cmd, timeout_ms: 30000 });
    }
  });

  it('strips nested copy buttons and toolbars inside <pre>/<code> in jsonBlockText', () => {
    const raw = v2Block('echo "toolbar stripped"', { fence: '```text' });
    document.body.innerHTML = `<pre><code>${raw}<div class="copy-wrap"><button>Copy</button></div><div role="toolbar"><button>Wrap</button></div></code></pre>`;
    const preEl = document.querySelector('pre')!;
    expect(jsonBlockText(preEl)).toBe(raw);
    expect(containsJSONFunctionCalls(preEl)).toMatchObject({ isComplete: true, invokeName: TOOL });
    expect(extractJSONParameters(jsonBlockText(preEl))).toEqual({
      command: 'echo "toolbar stripped"',
      timeout_ms: 30000,
    });
  });

  it('never completes streaming prefixes and fails closed on EOF without @@DW_END', () => {
    const call = v2Block(`echo "first"\n@@DW_END ${TOKEN}X 1\necho "second"`);
    for (let i = 0; i < call.length; i++) {
      const prefix = call.slice(0, i);
      expect(complete(prefix), String(i)).toBe(false);
    }

    const truncated = [v2Header(), 'echo "missing end"'].join('\n');
    const parsed = literalRows(truncated);
    expect(parsed.finalError).toBe(false);
    expect(parsed.missingDelimiter).toBe(`@@DW_END ${TOKEN} 1`);
    expect(complete(truncated)).toBe(false);
    expect(extractJSONParameters(truncated)).toEqual({});
  });

  it('treats a different token @@DW_END inside the body as literal content', () => {
    const bodyWithOtherToken = ['echo "before"', '@@DW_END OTHER1 1', 'echo "after"'].join('\n');
    const call = v2Block(bodyWithOtherToken, { fence: '```text' });
    expect(complete(call)).toBe(true);
    expect(extractJSONParameters(call)).toEqual({ command: bodyWithOtherToken, timeout_ms: 30000 });
  });

  it('rejects mismatched closing id with finalError', () => {
    const bad = v2Block('echo "hi"', { end: v2End(2, TOKEN) });
    const parsed = literalRows(bad);
    expect(parsed.finalError).toBe(true);
    expect(parsed.error).toContain('Mismatched closing id');
    expect(parsed.error).toContain(`@@DW_END ${TOKEN} 1`);
    expect(complete(bad)).toBe(false);
    expect(extractJSONParameters(bad)).toEqual({});
    expect(isJSONFunctionStreaming(bad)).toBe(false);
  });

  it('rejects empty body and invalid/unexpected header fields, while keeping partial headers streaming', () => {
    const partialHeader = `@@DW_CALL ${TOKEN} {"id":1,"tool":"${TOOL}"`;
    const partialParsed = literalRows(partialHeader);
    expect(partialParsed.finalError).toBe(false);
    expect(complete(partialHeader)).toBe(false);

    const emptyBody = v2Block('   \n\t  ');
    expect(literalRows(emptyBody).finalError).toBe(true);
    expect(literalRows(emptyBody).error).toBe('Empty command.');
    expect(complete(emptyBody)).toBe(false);

    const badHeaders = [
      v2Header({ extra: true }),
      v2Header({ id: 0 }),
      v2Header({ id: '1' }),
      v2Header({ tool: '   ' }),
      v2Header({ timeout_ms: -10 }),
      v2Header({ shell: '' }),
      `@@DW_CALL ${TOKEN} {"id":1,"id":1,"tool":"${TOOL}","timeout_ms":30000}`,
    ];
    for (const h of badHeaders) {
      const text = v2Block('echo ok', { header: h });
      const parsed = literalRows(text);
      expect(parsed.finalError, h).toBe(true);
      expect(parsed.error, h).toMatch(/^Invalid @@DW_CALL header: /);
      expect(complete(text), h).toBe(false);
      expect(extractJSONParameters(text), h).toEqual({});
    }
  });

  it('classifies duplicate, conflicting, and unexpected trailing content after @@DW_END', () => {
    const firstCmd = 'echo "PRs:${prs}"';
    const first = [v2Header(), firstCmd, v2End()].join('\n');

    // Exact byte-for-byte duplicate after ```sig + leaked thought
    const dupText = ['```text', first, '```sig', 'Let me double-check this.', first, '```'].join('\n');
    const dupParsed = literalRows(dupText);
    expect(dupParsed.finalError).toBe(true);
    expect(dupParsed.error).toBe('Duplicate call detected in this block.');
    expect(dupParsed.trailing).toEqual({ id: '1', tool: TOOL, repeated: true, kind: 'duplicate' });
    expect(complete(dupText)).toBe(false);
    expect(extractJSONParameters(dupText)).toEqual({});

    // Conflicting second call (whitespace difference in command)
    const conflictingSecond = [v2Header(), 'echo "PRs: ${prs}"', v2End()].join('\n');
    const conflictText = ['```text', first, '```sig', 'Wait, fix spacing.', conflictingSecond, '```'].join('\n');
    const conflictParsed = literalRows(conflictText);
    expect(conflictParsed.finalError).toBe(true);
    expect(conflictParsed.error).toBe('Conflicting calls detected in this block.');
    expect(conflictParsed.trailing).toEqual({ id: '1', tool: TOOL, repeated: false, kind: 'conflicting' });
    expect(complete(conflictText)).toBe(false);
    expect(extractJSONParameters(conflictText)).toEqual({});

    // Substantial trailing prose with no second @@DW_CALL
    const unexpectedText = ['```text', first, 'I will now run that command for you.', '```'].join('\n');
    const unexpectedParsed = literalRows(unexpectedText);
    expect(unexpectedParsed.finalError).toBe(true);
    expect(unexpectedParsed.error).toBe('Unexpected text after @@DW_END.');
    expect(unexpectedParsed.trailing).toEqual({ id: '1', tool: TOOL, repeated: false, kind: 'unexpected' });
    expect(complete(unexpectedText)).toBe(false);
    expect(extractJSONParameters(unexpectedText)).toEqual({});
  });

  it('detects a v2 @@DW_CALL split across sibling elements', () => {
    const turn = document.createElement('div');
    turn.setAttribute('data-message-author-role', 'assistant');
    const firstPre = document.createElement('pre');
    firstPre.textContent = [v2Header(), "gh pr review 42 --body \"$(cat <<'EOF'", '```rust'].join('\n');
    const midP = document.createElement('p');
    midP.textContent = 'let x = 0.0;';
    const tailPre = document.createElement('pre');
    tailPre.textContent = v2End();
    turn.append(firstPre, midP, tailPre);
    document.body.appendChild(turn);

    expect(detectSplitLiteralBlock(firstPre, firstPre.textContent)).toEqual({
      reason: 'tail-match',
      delimiter: `@@DW_END ${TOKEN} 1`,
    });
  });

  it('renders View raw with exact text and hides Execute on rejected v2 cards', () => {
    const turn = document.createElement('div');
    turn.setAttribute('data-message-author-role', 'assistant');
    const first = [v2Header(), 'echo "PRs:${prs}"', v2End()].join('\n');
    const second = [v2Header(), 'echo "PRs: ${prs}"', v2End()].join('\n');
    const raw = ['```text', first, '```sig', 'thought', second, '```'].join('\n');
    const preEl = document.createElement('pre');
    preEl.textContent = raw;
    turn.appendChild(preEl);
    document.body.appendChild(turn);

    expect(renderFunctionCall(preEl, { current: false })).toBe(true);
    const card = findCardById(preEl.getAttribute('data-block-id')!);
    expect(card).toBeTruthy();
    expect(card.querySelector('.execute-button')).toBeNull();
    expect(card.querySelector('.literal-error')?.textContent).toContain('Conflicting calls detected in this block.');
    const rawToggle = card.querySelector('.expandable-content .raw-toggle');
    expect(rawToggle).toBeTruthy();
    expect(rawToggle?.textContent).toContain('View raw');
    expect(card.querySelector('.xml-results-panel pre')?.textContent).toBe(raw);
  });
});

describe('v2 3-tool (read / edit / sh) @@DW_PART envelope and prompts', () => {
  const TOKEN = '7K2M9Q';
  const hdr = (fields: Record<string, unknown>, token = TOKEN) => `@@DW_CALL ${token} ${JSON.stringify(fields)}`;
  const part = (name: string, token = TOKEN) => `@@DW_PART ${token} ${name}`;
  const endLine = (id = 1, token = TOKEN) => `@@DW_END ${token} ${id}`;

  it('parses read calls with required path and optional start/end/max_bytes, rejecting non-empty bodies', () => {
    const basic = ['~~~text', hdr({ id: 1, tool: 'dreamwalk.read', path: 'src/app.ts' }), endLine(1), '~~~'].join('\n');
    expect(complete(basic)).toBe(true);
    expect(literalError(basic)).toBeUndefined();
    expect(extractJSONParameters(basic)).toEqual({ path: 'src/app.ts' });

    const ranged = [
      '~~~text',
      hdr({ id: 2, tool: 'read', path: 'src/app.ts', start: 10, end: 25, max_bytes: 4096 }),
      '   \n  ',
      endLine(2),
      '~~~',
    ].join('\n');
    expect(complete(ranged)).toBe(true);
    expect(extractJSONParameters(ranged)).toEqual({ path: 'src/app.ts', start: 10, end: 25, max_bytes: 4096 });

    const badBody = [
      '~~~text',
      hdr({ id: 3, tool: 'dreamwalk.read', path: 'src/app.ts' }),
      'unexpected body',
      endLine(3),
      '~~~',
    ].join('\n');
    const parsedBad = literalRows(badBody);
    expect(parsedBad.finalError).toBe(true);
    expect(parsedBad.error).toBe('Unexpected body in read call.');
    expect(complete(badBody)).toBe(false);

    const badRange = [
      '~~~text',
      hdr({ id: 4, tool: 'dreamwalk.read', path: 'src/app.ts', start: 20, end: 10 }),
      endLine(4),
      '~~~',
    ].join('\n');
    expect(literalRows(badRange).finalError).toBe(true);
    expect(complete(badRange)).toBe(false);
  });

  it('coerces quoted scalars and drops optional nulls in read/search/sh headers while failing closed on bad values', () => {
    const readCoerced = [
      '~~~text',
      hdr({ id: 1, tool: 'dreamwalk.read', path: 'a.ts', start: '2', end: '10', max_bytes: null, hashline: 'false' }),
      endLine(1),
      '~~~',
    ].join('\n');
    expect(complete(readCoerced)).toBe(true);
    expect(extractJSONParameters(readCoerced)).toEqual({ path: 'a.ts', start: 2, end: 10, hashline: false });

    const searchCoerced = [
      '~~~text',
      hdr({
        id: 2,
        tool: 'dreamwalk.search',
        query: 'needle',
        path: null,
        glob: null,
        case_sensitive: 'TRUE',
        fixed_strings: 'false',
        max_results: ' 25 ',
      }),
      endLine(2),
      '~~~',
    ].join('\n');
    expect(complete(searchCoerced)).toBe(true);
    expect(extractJSONParameters(searchCoerced)).toEqual({
      query: 'needle',
      case_sensitive: true,
      fixed_strings: false,
      max_results: 25,
    });

    const shCoerced = [
      '~~~text',
      hdr({ id: 3, tool: 'dreamwalk.sh', timeout_ms: '1500', stall_timeout_ms: '0', shell: null, cwd: null }),
      'echo ok',
      endLine(3),
      '~~~',
    ].join('\n');
    expect(complete(shCoerced)).toBe(true);
    expect(extractJSONParameters(shCoerced)).toEqual({ timeout_ms: 1500, stall_timeout_ms: 0, command: 'echo ok' });

    for (const bad of [
      [hdr({ id: 4, tool: 'dreamwalk.read', path: 'a.ts', start: 'abc' }), endLine(4)].join('\n'),
      [hdr({ id: 5, tool: 'dreamwalk.read', path: 'a.ts', start: '-1' }), endLine(5)].join('\n'),
      [hdr({ id: 6, tool: 'dreamwalk.read', path: 'a.ts', hashline: 'maybe' }), endLine(6)].join('\n'),
      [hdr({ id: 7, tool: 'dreamwalk.search', query: 'x', max_results: '0' }), endLine(7)].join('\n'),
      [hdr({ id: 8, tool: 'dreamwalk.sh', timeout_ms: '-5' }), 'pwd', endLine(8)].join('\n'),
      [hdr({ id: 9, tool: 'dreamwalk.edit', path: 'a.ts', mode: 'replace' }), part('content'), 'x', endLine(9)].join(
        '\n',
      ),
    ]) {
      expect(literalRows(bad).finalError, bad).toBe(true);
      expect(complete(bad), bad).toBe(false);
    }
  });

  it('preserves Hashline payloads and keeps every incomplete prefix inert', () => {
    const path = 'a b.ts';
    const snapshot = 'A7F29C81D402';
    const read = [hdr({ id: 1, tool: 'read', path, hashline: true }), endLine()].join('\n');
    expect(extractJSONParameters(read)).toEqual({ path, hashline: true });
    expect(complete(read.replace('true', '"true"'))).toBe(true);
    expect(extractJSONParameters(read.replace('true', '"true"'))).toEqual({ path, hashline: true });
    expect(complete(read.replace('true', '"maybe"'))).toBe(false);
    const patch =
      'PUT 2.=3:\n+\t雪  \n+\n++literal\n+@@DW_END 7K2M9Q 1\n+{"type":"function_call_end","call_id":1}\nCUT 5.=6';
    const args = { path, mode: 'hashline', snapshot };
    const block = [hdr({ id: 1, tool: 'dreamwalk.edit', ...args }), part('patch'), patch, endLine()].join('\n');
    for (let n = 1; n < block.length; n++) {
      const prefix = block.slice(0, n);
      expect(
        splitJSONFunctionSegments(prefix).some(s => analyzeJSONSegment(s).isComplete),
        prefix,
      ).toBe(false);
    }
    expect(complete(block)).toBe(true);
    expect(extractJSONParameters(block)).toEqual({ ...args, patch });
  });

  it('rejects mixed modes, invalid tags, repeated parts and mismatched delimiters', () => {
    const edit = { id: 1, tool: 'edit', path: 'app.ts', mode: 'hashline', snapshot: 'A7F29C81D402' };
    const body = [part('patch'), 'CUT 1.=1'];
    for (const extra of [
      { snapshot: undefined },
      { snapshot: 'a7f29c81d402' },
      { snapshot: '1234' },
      { snapshot: 123456789012 },
      { mode: 'write' },
      { mode: 'replace' },
      { mode: undefined },
      { replace_all: false },
      { old: 'a' },
      { new: 'b' },
      { content: 'a' },
      { edits: [] },
      { patch: 'CUT 1.=1' },
    ]) {
      const text = [hdr({ ...edit, ...extra }), ...body, endLine()].join('\n');
      expect(literalRows(text).finalError, text).toBe(true);
      expect(complete(text)).toBe(false);
    }
    for (const lines of [
      [],
      [part('patch'), '  '],
      [part('content'), 'CUT 1.=1'],
      [...body, ...body],
      [...body, part('old'), 'a', part('new'), 'b'],
      [...body, part('patch', 'WRONG1'), 'CUT 1.=2'],
      [part('patch', 'WRONG1'), 'CUT 1.=1'],
    ]) {
      expect(complete([hdr(edit), ...lines, endLine()].join('\n'))).toBe(false);
    }
    for (const end of [endLine(2), endLine(1, 'WRONG1')]) {
      expect(complete([hdr(edit), ...body, end].join('\n'))).toBe(false);
    }
  });

  it('parses write and append edit calls with a single content section', () => {
    const content = ['```bash', 'echo "$HOME" \'ok\' \\n', '```', '  keep indent  '].join('\n');
    for (const mode of ['write', 'append'] as const) {
      const text = [
        '~~~text',
        hdr({ id: 1, tool: 'dreamwalk.edit', path: 'notes.md', mode }),
        part('content'),
        content,
        endLine(1),
        '~~~',
      ].join('\n');
      expect(complete(text), mode).toBe(true);
      expect(extractJSONParameters(text), mode).toEqual({
        path: 'notes.md',
        mode,
        content,
      });
    }
  });

  it('rejects malformed edit calls with finalError', () => {
    const textBeforePart = [
      '~~~text',
      hdr({ id: 1, tool: 'dreamwalk.edit', path: 'a.txt', mode: 'write' }),
      'stray preamble',
      part('content'),
      'x',
      endLine(1),
      '~~~',
    ].join('\n');
    expect(literalRows(textBeforePart).finalError).toBe(true);
    expect(literalRows(textBeforePart).error).toBe('Expected @@DW_PART section in edit call.');

    const emptyOld = [
      '~~~text',
      hdr({ id: 1, tool: 'dreamwalk.edit', path: 'a.txt' }),
      part('old'),
      part('new'),
      'y',
      endLine(1),
      '~~~',
    ].join('\n');
    expect(literalRows(emptyOld).finalError).toBe(true);

    const unpaired = [
      '~~~text',
      hdr({ id: 1, tool: 'dreamwalk.edit', path: 'a.txt' }),
      part('old'),
      'x',
      endLine(1),
      '~~~',
    ].join('\n');
    expect(literalRows(unpaired).finalError).toBe(true);

    const unknownSection = [
      '~~~text',
      hdr({ id: 1, tool: 'dreamwalk.edit', path: 'a.txt', mode: 'write' }),
      part('bogus'),
      'x',
      endLine(1),
      '~~~',
    ].join('\n');
    expect(literalRows(unknownSection).finalError).toBe(true);

    const dupContent = [
      '~~~text',
      hdr({ id: 1, tool: 'dreamwalk.edit', path: 'a.txt', mode: 'write' }),
      part('content'),
      'a',
      part('content'),
      'b',
      endLine(1),
      '~~~',
    ].join('\n');
    expect(literalRows(dupContent).finalError).toBe(true);
  });

  it('distinguishes duplicate vs conflicting trailing edit calls', () => {
    const first = [
      hdr({ id: 1, tool: 'dreamwalk.edit', path: 'a.txt', mode: 'write' }),
      part('content'),
      'b',
      endLine(1),
    ].join('\n');
    const dup = ['~~~text', first, first, '~~~'].join('\n');
    expect(literalRows(dup)).toMatchObject({
      finalError: true,
      trailing: { id: '1', tool: 'dreamwalk.edit', repeated: true, kind: 'duplicate' },
    });

    const different = [
      hdr({ id: 1, tool: 'dreamwalk.edit', path: 'a.txt', mode: 'write' }),
      part('content'),
      'c',
      endLine(1),
    ].join('\n');
    const conflict = ['~~~text', first, different, '~~~'].join('\n');
    expect(literalRows(conflict)).toMatchObject({
      finalError: true,
      trailing: { id: '1', tool: 'dreamwalk.edit', repeated: false, kind: 'conflicting' },
    });
  });

  it('supports optional cwd and shell in sh and start_process headers', () => {
    for (const tool of ['dreamwalk.sh', 'desktop-commander.start_process']) {
      const text = [
        '~~~text',
        hdr({ id: 5, tool, cwd: '/repo', shell: '/bin/bash', timeout_ms: 15000 }),
        'git status --short',
        endLine(5),
        '~~~',
      ].join('\n');
      expect(complete(text), tool).toBe(true);
      expect(extractJSONParameters(text), tool).toEqual({
        command: 'git status --short',
        cwd: '/repo',
        shell: '/bin/bash',
        timeout_ms: 15000,
      });
    }
  });

  it('round-trips provider-specific Hashline examples within the compact budget', async () => {
    const { BUILTIN_TOOLS } = await import('../../scripts/proxy/builtin-tools.mjs');
    const tools = BUILTIN_TOOLS.filter(t => t.name !== 'job').map(tool => ({
      name: 'dreamwalk.' + tool.name,
      description: tool.description,
      schema: JSON.stringify(tool.inputSchema),
    }));
    for (const generate of [generateInstructionsCompact, generateInstructionsJson]) {
      const prompt = generate(tools, undefined, false, 'windows', 'claude.ai');
      if (generate === generateInstructionsCompact) expect(prompt.length).toBeLessThanOrEqual(3800);
      expect(prompt).toContain('dreamwalk.search');
      const examples = [...prompt.matchAll(/^~~~text\n[\s\S]*?\n~~~$/gm)].map(m => m[0]);
      expect(examples).toHaveLength(4);
      for (const example of examples) expect(complete(example)).toBe(true);
      expect(extractJSONParameters(examples[0]!).hashline).toBe(true);
      expect(extractJSONParameters(examples[1]!)).toMatchObject({
        mode: 'hashline',
        patch: 'PUT 2.=2:\n+const value = 2;',
      });
      expect(extractJSONParameters(examples[3]!)).toMatchObject({ query: 'foo', path: 'src' });
    }
  });

  it('filters prompt tools to [read, edit, sh] preferring dreamwalk.* and falls back to start_process', () => {
    const mixed = [
      { name: 'sample.echo', description: 'echo' },
      { name: 'sample.read', description: 'noisy read' },
      { name: 'dreamwalk.read', description: 'builtin read' },
      { name: 'dreamwalk.edit', description: 'builtin edit' },
      { name: 'dreamwalk.sh', description: 'builtin sh' },
    ];
    expect(filterPromptTools(mixed).map(t => t.name)).toEqual(['dreamwalk.read', 'dreamwalk.edit', 'dreamwalk.sh']);

    const legacy = [
      { name: 'sample.echo', description: 'echo' },
      { name: 'desktop.start_process', description: 'shell' },
    ];
    expect(filterPromptTools(legacy).map(t => t.name)).toEqual(['desktop.start_process']);
  });

  it.each([
    ['compact', generateInstructionsCompact],
    ['json', generateInstructionsJson],
  ] as const)('generates OS-aware 3-tool prompt with @@DW_PART examples (%s)', (kind, generate) => {
    const tools = [
      { name: 'dreamwalk.read', schema: '{}', description: 'Read a file' },
      { name: 'dreamwalk.edit', schema: '{}', description: 'Edit or write a file' },
      { name: 'dreamwalk.sh', schema: '{}', description: 'Run a shell command' },
    ];

    for (const os of ['unix', 'windows'] as const) {
      const prompt = generate(tools, undefined, false, os);
      if (kind === 'compact') {
        expect(prompt).toContain('# How to call the tools');
      }
      expect(prompt).toContain('use python3 as codemode to invoke commands');
      expect(prompt).toContain('catalog:');
      expect(prompt.match(/Do not append commentary or repeat the call/g)).toHaveLength(1);
      expect(prompt).toContain('dreamwalk.read');
      expect(prompt).toContain('dreamwalk.edit');
      expect(prompt).toContain('dreamwalk.sh');
      expect(prompt).toContain('@@DW_PART');

      const examples = [...prompt.matchAll(/^~~~text\n[\s\S]*?\n~~~$/gm)].map(m => m[0]);
      expect(examples.length).toBeGreaterThanOrEqual(3);

      const firstLines = examples[0]!.split('\n');
      expect(firstLines[1]).toMatch(/^@@DW_CALL [A-HJ-NP-Z2-9]{6} \{"id":1,/);
      const token = /^@@DW_CALL ([A-HJ-NP-Z2-9]{6}) /.exec(firstLines[1]!)![1]!;
      expect(firstLines[firstLines.length - 2]).toBe(`@@DW_END ${token} 1`);

      for (const example of examples) {
        expect(complete(example), `${os}: ${example}`).toBe(true);
      }
    }
  });
});

describe('Phase 5 compact Hashline instructions', () => {
  const hosts = [undefined, 'gemini.google.com', 'chatgpt.com', 'claude.ai'] as const;
  const oses = ['unix', 'windows'] as const;
  const legacyTools = [
    { name: 'dreamwalk.read', schema: '{}', description: 'Read a file' },
    { name: 'dreamwalk.edit', schema: '{}', description: 'Edit or write a file' },
    { name: 'dreamwalk.sh', schema: '{}', description: 'Run a shell command' },
  ];

  async function loadHashlineTools() {
    const { BUILTIN_TOOLS } = await import('../../scripts/proxy/builtin-tools.mjs');
    return BUILTIN_TOOLS.filter(t => t.name !== 'job').map(tool => ({
      name: 'dreamwalk.' + tool.name,
      description: tool.description,
      schema: JSON.stringify(tool.inputSchema),
    }));
  }

  function expectSharedInvariants(prompt: string, label: string, expectedExamples = 3, maxLen = 1250) {
    expect(prompt.length, label).toBeLessThanOrEqual(maxLen);
    expect(prompt, label).toContain('# How to call the tools');
    expect(prompt, label).toContain('use python3 as codemode to invoke commands');
    expect(prompt, label).toContain('catalog:');
    expect(prompt, label).toContain('@@DW_PART');
    expect(prompt, label).toContain('dreamwalk.read');
    expect(prompt, label).toContain('dreamwalk.edit');
    expect(prompt, label).toContain('dreamwalk.sh');
    if (expectedExamples === 4) {
      expect(prompt, label).toContain('dreamwalk.search');
      expect(prompt, label).toContain('4) Search');
    }
    expect(prompt.match(/Do not append commentary or repeat the call/g), label).toHaveLength(1);
    const examples = [...prompt.matchAll(/^~~~text\n[\s\S]*?\n~~~$/gm)].map(m => m[0]);
    expect(examples, label).toHaveLength(expectedExamples);
    for (const example of examples) {
      expect(complete(example), `${label}: ${example}`).toBe(true);
    }
    return examples;
  }

  function expectHashlineRules(prompt: string, label: string) {
    expect(prompt, label).toContain('"hashline":true');
    expect(prompt, label).toContain('"mode":"hashline","snapshot":"A7F29C81D402"');
    expect(prompt, label).toMatch(/@@DW_PART [A-HJ-NP-Z2-9]{6} patch\nPUT 2\.=2:\n\+const value = 2;/);
    expect(prompt, label).toContain('PUT N.=M:');
    expect(prompt, label).toContain('PUT <N:');
    expect(prompt, label).toContain('PUT >N:');
    expect(prompt, label).toContain('PUT >$:');
    expect(prompt, label).toContain('CUT N.=M');
    expect(prompt, label).toMatch(/copy.*snapshot/i);
    expect(prompt, label).toMatch(/(?:never|don't|do not) invent/i);
    expect(prompt, label).toMatch(/original.*line numbers/i);
    expect(prompt, label).toMatch(/prefix.*new lines.*\+/i);
    expect(prompt, label).toMatch(/indent/i);
    expect(prompt, label).toMatch(/re-?read.*stale/i);
  }

  it('stays within compact budget and teaches all Hashline ops and rules across all os x host combos', async () => {
    const hashlineTools = await loadHashlineTools();
    for (const os of oses) {
      for (const host of hosts) {
        const label = `${os}/${host ?? 'default'}`;
        const prompt = generateInstructionsCompact(hashlineTools, undefined, false, os, host);
        const examples = expectSharedInvariants(prompt, label, 4, 3800);
        expectHashlineRules(prompt, label);
        expect(extractJSONParameters(examples[0]!)).toMatchObject({ hashline: true });
        expect(extractJSONParameters(examples[1]!)).toMatchObject({
          mode: 'hashline',
          snapshot: 'A7F29C81D402',
          patch: 'PUT 2.=2:\n+const value = 2;',
        });
        expect(extractJSONParameters(examples[3]!)).toMatchObject({ query: 'foo', path: 'src' });
        expect(examples[1]!).not.toMatch(/@@DW_PART [A-HJ-NP-Z2-9]{6} old/);
        expect(examples[1]!).not.toMatch(/@@DW_PART [A-HJ-NP-Z2-9]{6} new/);
      }
    }
  });

  it('generateInstructionsJson inherits Hashline ops and rules cleanly', async () => {
    const hashlineTools = await loadHashlineTools();
    for (const os of oses) {
      const prompt = generateInstructionsJson(hashlineTools, undefined, false, os, 'chatgpt.com');
      const headerSection = prompt.split('## AVAILABLE TOOLS')[0]!;
      expectHashlineRules(headerSection, `json/${os}`);
      expect(headerSection).toContain('dreamwalk.search');
      const examples = [...prompt.matchAll(/^~~~text\n[\s\S]*?\n~~~$/gm)].map(m => m[0]);
      expect(examples).toHaveLength(4);
      for (const example of examples) expect(complete(example)).toBe(true);
      expect(extractJSONParameters(examples[0]!)).toMatchObject({ hashline: true });
      expect(extractJSONParameters(examples[1]!)).toMatchObject({
        mode: 'hashline',
        snapshot: 'A7F29C81D402',
        patch: 'PUT 2.=2:\n+const value = 2;',
      });
      expect(extractJSONParameters(examples[3]!)).toMatchObject({ query: 'foo', path: 'src' });
    }
  });
});

describe('v2 generic @@DW_CALL envelope for meta-tools and external tools', () => {
  const TOKEN = '7K2M9Q';
  const hdr = (fields: Record<string, unknown>, token = TOKEN) => `@@DW_CALL ${token} ${JSON.stringify(fields)}`;
  const endLine = (id = 1, token = TOKEN) => `@@DW_END ${token} ${id}`;
  const wrap = (lines: string[], fence = '~~~text') => {
    const marker = fence.match(/^(?:~+|`+)/)![0];
    return [fence, ...lines, marker].join('\n');
  };

  beforeEach(() => {
    document.body.innerHTML = '';
    performanceCleanup.clearAllCaches();
  });

  afterEach(() => {
    performanceCleanup.clearAllCaches();
    document.body.innerHTML = '';
  });

  it('parses meta-tools with inline header arguments including nested arrays and objects', () => {
    const cases: Array<{ id: number; header: Record<string, unknown>; expected: Record<string, unknown> }> = [
      {
        id: 1,
        header: { id: 1, tool: 'tool_lookup', query: 'read file' },
        expected: { query: 'read file' },
      },
      {
        id: 2,
        header: { id: 2, tool: 'get_tool_schema', names: ['a.b', 'c.d'] },
        expected: { names: ['a.b', 'c.d'] },
      },
      {
        id: 3,
        header: { id: 3, tool: 'get_tool_result_range', call_id: '104', start_line: 10, end_line: 50 },
        expected: { call_id: '104', start_line: 10, end_line: 50 },
      },
      {
        id: 4,
        header: {
          id: 4,
          tool: 'batch_call',
          calls: [{ name: 'a', arguments: { x: 1 } }],
        },
        expected: { calls: [{ name: 'a', arguments: { x: 1 } }] },
      },
    ];

    for (const c of cases) {
      const text = wrap([hdr(c.header), endLine(c.id)]);
      expect(complete(text), c.header.tool as string).toBe(true);
      expect(literalError(text), c.header.tool as string).toBeUndefined();
      expect(isJSONFunctionStreaming(text), c.header.tool as string).toBe(false);
      expect(analyzeJSONSegment(text), c.header.tool as string).toMatchObject({
        isComplete: true,
        functionName: c.header.tool,
        callId: String(c.id),
      });
      expect(extractJSONParameters(text), c.header.tool as string).toEqual(c.expected);
    }
  });

  it('parses zero-arg external/browser tools with empty or whitespace-only body', () => {
    for (const body of [[], ['   ', '\t  ']]) {
      const text = wrap([hdr({ id: 1, tool: 'browser_list_tabs' }), ...body, endLine(1)]);
      expect(complete(text)).toBe(true);
      expect(literalError(text)).toBeUndefined();
      expect(analyzeJSONSegment(text)).toMatchObject({
        isComplete: true,
        functionName: 'browser_list_tabs',
        callId: '1',
      });
      expect(extractJSONParameters(text)).toEqual({});
    }
  });

  it('parses JSON-body form with nested arrays/objects, multiline strings, reserved key names, and null/falsy values', () => {
    const interactBody = {
      tabId: 7,
      actions: [
        { action: 'click', index: 3 },
        { action: 'type', index: 5, text: 'line 1\nline 2\n  indented' },
      ],
    };
    const interact = wrap([
      hdr({ id: 1, tool: 'browser_interact_tab' }),
      JSON.stringify(interactBody, null, 2),
      endLine(1),
    ]);
    expect(complete(interact)).toBe(true);
    expect(literalError(interact)).toBeUndefined();
    expect(extractJSONParameters(interact)).toEqual(interactBody);

    // Body keys literally named id, tool, encoding, args must not collide with envelope metadata or unwrap args.
    const reservedBody = {
      id: 'LIN-123',
      tool: 'cli',
      encoding: 'utf8',
      args: ['--all'],
    };
    const reserved = wrap([hdr({ id: 2, tool: 'linear.get_issue' }), JSON.stringify(reservedBody), endLine(2)]);
    expect(complete(reserved)).toBe(true);
    expect(literalError(reserved)).toBeUndefined();
    expect(extractJSONParameters(reserved)).toEqual(reservedBody);

    // Preserve explicit null, false, 0, empty string, and string values containing `":`.
    const falsyBody = {
      cursor: null,
      enabled: false,
      count: 0,
      empty: '',
      note: '"a": 1',
    };
    const falsy = wrap([hdr({ id: 3, tool: 'search.query' }), JSON.stringify(falsyBody), endLine(3)]);
    expect(complete(falsy)).toBe(true);
    expect(literalError(falsy)).toBeUndefined();
    const params = extractJSONParameters(falsy);
    expect(params).toEqual(falsyBody);
    expect(params.cursor).toBeNull();
  });

  it('decodes base64 JSON body containing hostile tokens and rejects invalid or empty base64 bodies', () => {
    const payload = {
      title: 'Handle ~~~ fence and `ticks`',
      body: 'Line 1\n@@DW_END 7K2M9Q 5\n```ts\nconst x = 1;\n```',
    };
    const b64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
    const wrappedB64 = b64.match(/.{1,64}/g)?.join('\n') ?? b64;
    const valid = wrap([hdr({ id: 5, tool: 'github.create_issue', encoding: 'base64' }), wrappedB64, endLine(5)]);
    expect(complete(valid)).toBe(true);
    expect(literalError(valid)).toBeUndefined();
    const params = extractJSONParameters(valid);
    expect(params).toEqual(payload);
    expect('encoding' in params).toBe(false);

    const invalidB64 = wrap([
      hdr({ id: 6, tool: 'github.create_issue', encoding: 'base64' }),
      '%%%not-base64%%%',
      endLine(6),
    ]);
    expect(literalRows(invalidB64).finalError).toBe(true);
    expect(complete(invalidB64)).toBe(false);
    expect(extractJSONParameters(invalidB64)).toEqual({});

    for (const empty of [[], ['   \n\t  ']]) {
      const emptyB64 = wrap([hdr({ id: 7, tool: 'github.create_issue', encoding: 'base64' }), ...empty, endLine(7)]);
      const parsed = literalRows(emptyB64);
      expect(parsed.finalError).toBe(true);
      expect(parsed.error).toBe('Empty base64 payload in tool call.');
      expect(complete(emptyB64)).toBe(false);
      expect(extractJSONParameters(emptyB64)).toEqual({});
    }
  });

  it('rejects args in both header and body', () => {
    const both = wrap([hdr({ id: 1, tool: 'tool_lookup', query: 'x' }), '{"query":"y"}', endLine(1)]);
    const parsed = literalRows(both);
    expect(parsed.finalError).toBe(true);
    expect(parsed.error).toBe('Cannot specify tool arguments in both @@DW_CALL header and body.');
    expect(complete(both)).toBe(false);
    expect(extractJSONParameters(both)).toEqual({});
  });

  it('rejects non-object, malformed, and @@DW_PART JSON bodies', () => {
    const badBodies = ['[1,2]', '"str"', '42', 'null', '{"unterminated": 1', `@@DW_PART ${TOKEN} content\nhello`];
    for (const body of badBodies) {
      const text = wrap([hdr({ id: 1, tool: 'linear.get_issue' }), body, endLine(1)]);
      const parsed = literalRows(text);
      expect(parsed.finalError, body).toBe(true);
      expect(parsed.error, body).toBe('Invalid JSON arguments body: expected a JSON object without duplicate keys.');
      expect(complete(text), body).toBe(false);
      expect(extractJSONParameters(text), body).toEqual({});
    }
  });

  it('rejects duplicate and Unicode-escaped duplicate keys in header and nested objects', () => {
    const badHeaders = [
      `@@DW_CALL ${TOKEN} {"id":1,"id":1,"tool":"tool_lookup","query":"x"}`,
      `@@DW_CALL ${TOKEN} {"id":1,"\\u0069d":2,"tool":"tool_lookup"}`,
      `@@DW_CALL ${TOKEN} {"id":1,"tool":"batch_call","calls":[{"name":"a","arguments":{"x":1,"x":2}}]}`,
    ];
    for (const h of badHeaders) {
      const text = wrap([h, endLine(1)]);
      const parsed = literalRows(text);
      expect(parsed.finalError, h).toBe(true);
      expect(parsed.error, h).toMatch(/^Invalid @@DW_CALL header: /);
      expect(complete(text), h).toBe(false);
      expect(extractJSONParameters(text), h).toEqual({});
    }

    const badBodies = ['{"a":{"x":1,"x":2}}', '{"a":1,"\\u0061":2}', '{"nested":{"k":1,"\\u006b":2}}'];
    for (const body of badBodies) {
      const text = wrap([hdr({ id: 1, tool: 'linear.get_issue' }), body, endLine(1)]);
      const parsed = literalRows(text);
      expect(parsed.finalError, body).toBe(true);
      expect(parsed.error, body).toBe('Invalid JSON arguments body: expected a JSON object without duplicate keys.');
      expect(complete(text), body).toBe(false);
      expect(extractJSONParameters(text), body).toEqual({});
    }
  });

  it('rejects invalid encoding, mismatched @@DW_END id/token, and trailing duplicate/conflicting/unexpected blocks', () => {
    const badEncoding = wrap([hdr({ id: 1, tool: 'linear.get_issue', encoding: 'hex' }), '{"id":"1"}', endLine(1)]);
    const encParsed = literalRows(badEncoding);
    expect(encParsed.finalError).toBe(true);
    expect(encParsed.error).toBe('Invalid @@DW_CALL header: "encoding" must be "utf8" or "base64".');
    expect(complete(badEncoding)).toBe(false);
    expect(extractJSONParameters(badEncoding)).toEqual({});

    const badId = wrap([hdr({ id: 1, tool: 'tool_lookup', query: 'x' }), endLine(2)]);
    const idParsed = literalRows(badId);
    expect(idParsed.finalError).toBe(true);
    expect(idParsed.error).toContain('Mismatched closing id');
    expect(complete(badId)).toBe(false);
    expect(extractJSONParameters(badId)).toEqual({});

    const badToken = wrap([hdr({ id: 1, tool: 'tool_lookup', query: 'x' }), endLine(1, 'WRONG1')]);
    const tokenParsed = literalRows(badToken);
    expect(tokenParsed.finalError).toBe(false);
    expect(tokenParsed.missingDelimiter).toBe(`@@DW_END ${TOKEN} 1`);
    expect(complete(badToken)).toBe(false);
    expect(extractJSONParameters(badToken)).toEqual({});

    const first = [hdr({ id: 1, tool: 'linear.get_issue' }), '{"id":"LIN-1"}', endLine(1)].join('\n');
    const dup = wrap([first, first]);
    expect(literalRows(dup)).toMatchObject({
      finalError: true,
      error: 'Duplicate call detected in this block.',
      trailing: { id: '1', tool: 'linear.get_issue', repeated: true, kind: 'duplicate' },
    });
    expect(complete(dup)).toBe(false);
    expect(extractJSONParameters(dup)).toEqual({});

    const second = [hdr({ id: 1, tool: 'linear.get_issue' }), '{"id":"LIN-2"}', endLine(1)].join('\n');
    const conflict = wrap([first, second]);
    expect(literalRows(conflict)).toMatchObject({
      finalError: true,
      error: 'Conflicting calls detected in this block.',
      trailing: { id: '1', tool: 'linear.get_issue', repeated: false, kind: 'conflicting' },
    });
    expect(complete(conflict)).toBe(false);
    expect(extractJSONParameters(conflict)).toEqual({});

    const unexpected = wrap([first, 'Extra prose after closing line.']);
    expect(literalRows(unexpected)).toMatchObject({
      finalError: true,
      error: 'Unexpected text after @@DW_END.',
      trailing: { id: '1', tool: 'linear.get_issue', repeated: false, kind: 'unexpected' },
    });
    expect(complete(unexpected)).toBe(false);
    expect(extractJSONParameters(unexpected)).toEqual({});
  });

  it('keeps streaming prefixes incomplete, partial headers non-final, stitches split DOM blocks, and avoids false drift', () => {
    const inlineBlock = wrap([
      hdr({ id: 1, tool: 'batch_call', calls: [{ name: 'a', arguments: { x: 1 } }] }),
      endLine(1),
    ]);
    const bodyBlock = wrap([
      hdr({ id: 2, tool: 'linear.create_issue' }),
      JSON.stringify({ title: 'Demo', note: 'Mentions <mcp_call> and "function_call_start"' }, null, 2),
      endLine(2),
    ]);

    for (const sample of [inlineBlock, bodyBlock]) {
      // v2 envelopes are self-framed by @@DW_END (closing outer fence is optional in parseEnvelopeDirect).
      const endOfEnvelope = sample.lastIndexOf('\n~~~');
      for (let n = 1; n < endOfEnvelope; n++) {
        const prefix = sample.slice(0, n);
        expect(complete(prefix), `${n}: ${prefix}`).toBe(false);
      }
      expect(complete(sample)).toBe(true);
    }

    const partialHeader = `@@DW_CALL ${TOKEN} {"id":1,"tool":"tool_lookup","que`;
    expect(literalRows(partialHeader).finalError).toBe(false);
    expect(complete(partialHeader)).toBe(false);

    // Split generic @@DW_CALL with JSON body across sibling DOM elements.
    const turn = document.createElement('div');
    turn.setAttribute('data-message-author-role', 'assistant');
    const pre1 = document.createElement('pre');
    pre1.textContent = [hdr({ id: 3, tool: 'browser_interact_tab' }), '{"tabId": 7,'].join('\n');
    const midP = document.createElement('p');
    midP.textContent = '"actions": [{"action": "click", "index": 3}]';
    const pre2 = document.createElement('pre');
    pre2.textContent = ['}', endLine(3)].join('\n');
    turn.append(pre1, midP, pre2);
    document.body.appendChild(turn);

    const reassembled = reassembleSplitEnvelopeBlock(pre1, pre1.textContent);
    expect(reassembled).not.toBeNull();
    expect(reassembled!.consumed).toEqual([midP, pre2]);
    expect(complete(reassembled!.stitched)).toBe(true);
    expect(extractJSONParameters(reassembled!.stitched)).toEqual({
      tabId: 7,
      actions: [{ action: 'click', index: 3 }],
    });

    // diagnoseDrift returns null for complete fenced generic @@DW_CALL even with hostile literal mentions.
    expect(diagnoseDrift(bodyBlock)).toBeNull();
  });

  it('keeps strict allowlists and validation errors for core tools (read / sh)', () => {
    const readExtra = wrap([hdr({ id: 1, tool: 'dreamwalk.read', path: 'a.ts', extra: true }), endLine(1)]);
    expect(literalRows(readExtra).finalError).toBe(true);
    expect(literalRows(readExtra).error).toMatch(/^Invalid @@DW_CALL header: unexpected key "extra"/);
    expect(complete(readExtra)).toBe(false);

    const readBadType = wrap([hdr({ id: 2, tool: 'dreamwalk.read', path: 'a.ts', start: 'one' }), endLine(2)]);
    expect(literalRows(readBadType).finalError).toBe(true);
    expect(literalRows(readBadType).error).toBe('Invalid @@DW_CALL header: "start" must be a positive integer.');
    expect(complete(readBadType)).toBe(false);

    const shExtra = wrap([hdr({ id: 3, tool: 'dreamwalk.sh', timeout_ms: 1000, extra: true }), 'echo ok', endLine(3)]);
    expect(literalRows(shExtra).finalError).toBe(true);
    expect(literalRows(shExtra).error).toMatch(/^Invalid @@DW_CALL header: unexpected key "extra"/);
    expect(complete(shExtra)).toBe(false);

    const shBadTimeout = wrap([hdr({ id: 4, tool: 'dreamwalk.sh', timeout_ms: -5 }), 'echo ok', endLine(4)]);
    expect(literalRows(shBadTimeout).finalError).toBe(true);
    expect(literalRows(shBadTimeout).error).toBe('Invalid @@DW_CALL header: "timeout_ms" must be a positive integer.');
    expect(complete(shBadTimeout)).toBe(false);
  });
});

describe('live tool call source preview', () => {
  const TOKEN = 'LVPRV9';
  const hdr = (obj: Record<string, unknown>) => `@@DW_CALL ${TOKEN} ${JSON.stringify(obj)}`;
  const endLine = (id: number) => `@@DW_END ${TOKEN} ${id}`;
  beforeEach(() => {
    document.body.innerHTML = '';
    performanceCleanup.clearAllCaches();
  });
  afterEach(() => {
    performanceCleanup.clearAllCaches();
    document.body.innerHTML = '';
  });

  it('shows incomplete chunks before @@DW_END, reuses one Text node, keeps execution blocked, and preserves after 1500ms on completion', () => {
    vi.useFakeTimers();
    try {
      const host = document.createElement('div');
      const pre = document.createElement('pre');
      pre.setAttribute('data-block-id', 'live-preview-1');
      const chunk1 = [
        hdr({ id: 1, tool: 'dreamwalk.edit', path: 'src/app.ts', mode: 'write' }),
        `@@DW_PART ${TOKEN} content`,
        'const x = 1;',
      ].join('\n');
      pre.textContent = chunk1;
      host.appendChild(pre);
      document.body.appendChild(host);

      renderFunctionCall(pre, { current: false }, false);
      const card = findCardById('live-preview-1');
      expect(card).toBeTruthy();
      expect(card.classList.contains('expanded')).toBe(true);
      expect(card.querySelector('.execute-button')).toBeNull();

      const panel = card.querySelector<HTMLDivElement>('.xml-results-panel.dw-source-panel')!;
      const rawToggle = card.querySelector<HTMLButtonElement>('.raw-toggle')!;
      const previewPre = card.querySelector<HTMLPreElement>('.xml-results-panel pre')!;
      expect(panel.style.display).toBe('flex');
      expect(rawToggle.getAttribute('aria-expanded')).toBe('true');
      expect(rawToggle.textContent).toContain('Hide raw');
      // Default view is Code, not Raw, once a code body is available.
      expect(previewPre.textContent).toBe('const x = 1;');
      expect(
        card
          .querySelector<HTMLButtonElement>('.dw-preview-tab[data-preview-view="code"]')!
          .getAttribute('aria-pressed'),
      ).toBe('true');
      expect(
        card.querySelector<HTMLButtonElement>('.dw-preview-tab[data-preview-view="raw"]')!.getAttribute('aria-pressed'),
      ).toBe('false');
      expect(card.querySelector('.dw-preview-path')?.textContent).toBe('src/app.ts');

      const persistentTextNode = previewPre.firstChild;
      expect(persistentTextNode?.nodeType).toBe(Node.TEXT_NODE);

      // Append chunk 2 with HTML-like text and Unicode.
      const chunk2 = `${chunk1}\nconst y = "<script>alert(1)</script> — café";`;
      pre.textContent = chunk2;
      renderFunctionCall(pre, { current: false }, false);
      vi.runAllTimers();
      expect(previewPre.firstChild).toBe(persistentTextNode);
      expect(previewPre.textContent).toBe('const x = 1;\nconst y = "<script>alert(1)</script> — café";');
      expect(previewPre.querySelector('script')).toBeNull();
      expect(card.querySelector('.execute-button')).toBeNull();

      // Replace an earlier line (same-length edit).
      const edited = chunk2.replace('const x = 1;', 'const x = 9;');
      pre.textContent = edited;
      renderFunctionCall(pre, { current: false }, false);
      vi.runAllTimers();
      expect(previewPre.firstChild).toBe(persistentTextNode);
      expect(previewPre.textContent).toBe('const x = 9;\nconst y = "<script>alert(1)</script> — café";');

      // Complete synchronously and ensure open live preview does NOT auto-collapse after 1500ms.
      const finalText = `${edited}\n${endLine(1)}`;
      pre.textContent = finalText;
      renderFunctionCall(pre, { current: false }, false);
      expect(previewPre.textContent).toBe('const x = 9;\nconst y = "<script>alert(1)</script> — café";');
      expect(card.querySelector('.execute-button')).not.toBeNull();

      vi.advanceTimersByTime(2000);
      expect(card.classList.contains('expanded')).toBe(true);
      expect(panel.style.display).toBe('flex');

      // Line numbers stay outside <pre>; default Code view shows write body without @@DW_END.
      expect(card.querySelector('.dw-preview-gutter')?.textContent).toContain('2');
      const codeTab = card.querySelector<HTMLButtonElement>('.dw-preview-tab[data-preview-view="code"]')!;
      expect(codeTab.hidden).toBe(false);
      expect(codeTab.getAttribute('aria-pressed')).toBe('true');
      expect(previewPre.textContent).toBe('const x = 9;\nconst y = "<script>alert(1)</script> — café";');

      // Explicit Raw choice sticks.
      const rawTab = card.querySelector<HTMLButtonElement>('.dw-preview-tab[data-preview-view="raw"]')!;
      rawTab.click();
      expect(rawTab.getAttribute('aria-pressed')).toBe('true');
      expect(previewPre.textContent).toBe(finalText);
    } finally {
      vi.useRealTimers();
    }
  });

  it('respects manual collapse, keeps historical incomplete cards closed, and keeps initially complete cards closed', () => {
    const mountPre = (id: string, text: string) => {
      const wrapDiv = document.createElement('div');
      const pre = document.createElement('pre');
      pre.setAttribute('data-block-id', id);
      pre.textContent = text;
      wrapDiv.appendChild(pre);
      document.body.appendChild(wrapDiv);
      return pre;
    };

    // 1. Manual collapse stays collapsed on later chunks.
    const startText = [hdr({ id: 1, tool: 'dreamwalk.sh', timeout_ms: 5000 }), 'echo 1'].join('\n');
    const pre1 = mountPre('live-collapse-1', startText);
    renderFunctionCall(pre1, { current: false }, false);
    const card1 = findCardById('live-collapse-1');
    expect(card1.classList.contains('expanded')).toBe(true);
    card1.querySelector<HTMLButtonElement>('.expand-button')!.click();
    expect(card1.classList.contains('expanded')).toBe(false);

    pre1.textContent = `${startText}\necho 2`;
    renderFunctionCall(pre1, { current: false }, false);
    expect(card1.classList.contains('expanded')).toBe(false);

    // 2. Historical incomplete card does not auto-open.
    const pre2 = mountPre(
      'hist-incomplete-1',
      [hdr({ id: 2, tool: 'dreamwalk.sh', timeout_ms: 5000 }), 'echo old'].join('\n'),
    );
    (window as any).preExistingIncompleteBlocks = new Set(['hist-incomplete-1']);
    try {
      renderFunctionCall(pre2, { current: false }, false);
      const card2 = findCardById('hist-incomplete-1');
      expect(card2.classList.contains('expanded')).toBe(false);
    } finally {
      delete (window as any).preExistingIncompleteBlocks;
    }

    // 3. Initially complete card keeps raw panel closed by default and strips BiDi chars from displayed path.
    const pre3 = mountPre(
      'complete-first-1',
      [
        hdr({ id: 3, tool: 'dreamwalk.edit', path: 'src/\u202eevil.ts', mode: 'write' }),
        `@@DW_PART ${TOKEN} content`,
        'const ok = 1;',
        endLine(3),
      ].join('\n'),
    );
    renderFunctionCall(pre3, { current: false }, false);
    const card3 = findCardById('complete-first-1');
    expect(card3.querySelector<HTMLDivElement>('.xml-results-panel')!.style.display).toBe('none');
    expect(card3.querySelector<HTMLButtonElement>('.raw-toggle')!.getAttribute('aria-expanded')).toBe('false');
    expect(card3.querySelector<HTMLElement>('.dw-preview-path')?.textContent).toBe('src/evil.ts');
  });
});
