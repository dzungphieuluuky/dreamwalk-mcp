// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  analyzeJSONSegment,
  containsJSONFunctionCalls,
  detectSplitLiteralBlock,
  extractJSONParameters,
  isJSONFunctionStreaming,
  isSessionSentinel,
  splitJSONFunctionSegments,
  literalError,
} from '../../pages/content/src/render_prescript/src/parser/jsonFunctionParser';
import {
  isSessionSentinel as isLiteralSessionSentinel,
  literalRows,
} from '../../pages/content/src/render_prescript/src/parser/literalCommand';
import * as stalledHandler from '../../pages/content/src/render_prescript/src/observer/stalledStreamHandler';
import {
  abruptlyEndedStreams,
  completedStreams,
  monitorNode,
  streamingLastUpdated,
  streamingObservers,
} from '../../pages/content/src/render_prescript/src/observer/streamObserver';
import {
  performanceCleanup,
  renderFunctionCall,
} from '../../pages/content/src/render_prescript/src/renderer/functionBlock';
import {
  generateInstructionsCompact,
  generateSessionDelimiter,
  getSessionDelimiter,
  resetSessionDelimiterForTests,
} from '../../pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact';
import { generateInstructionsJson } from '../../pages/content/src/components/sidebar/Instructions/instructionGeneratorJson';

import { incident, literal } from '../google-literal';

it.each([literal, literal.replace('script.sh', 'other.sh')])('rejects a repeated fenced call %#', repeat => {
  const text = incident(repeat);
  expect(complete(text)).toBe(false);
  expect(literalError(text)).toContain('only one call');
  expect(extractJSONParameters(text)).toEqual({});
  expect(isJSONFunctionStreaming(text)).toBe(false);
});

const start = '{"type":"function_call_start","name":"desktop.start_process","call_id":13}';
const timeout = '{"type":"parameter","key":"timeout_ms","value":30000}';
const header = '{"type":"parameter_start","key":"command","delimiter":"END_13"}';
const end = '{"type":"function_call_end","call_id":13}';
const body = [
  '  printf \'%s\\n\' "$HOME"  ',
  '',
  'rg "a\\s+\\w+" 文件🦀',
  "\tcat <<'EOF'",
  start,
  timeout,
  end,
  '```',
  '<invoke name="foo">',
  ' EOF ',
  'EOF',
  ' END_13',
  'END_13 ',
  'END_130',
  '',
].join('\n');
const block = [start, timeout, header, body, 'END_13', end].join('\n');
const pre = document.createElement('pre');
function complete(text: string) {
  pre.textContent = text;
  return containsJSONFunctionCalls(pre).isComplete;
}

it('keeps all shell text literal and emits exactly one group', () => {
  for (const text of [block, block.replaceAll('\n', '\r\n'), '````jsonl\n' + block + '\n````']) {
    expect(complete(text)).toBe(true);
    expect(isJSONFunctionStreaming(text)).toBe(false);
    const segments = splitJSONFunctionSegments(text);
    expect(segments).toHaveLength(1);
    for (const input of [text, segments[0]!]) {
      expect(analyzeJSONSegment(input)).toMatchObject({ isComplete: true, callId: '13' });
      expect(extractJSONParameters(input)).toEqual({ command: body, timeout_ms: 30000 });
    }
  }
});

it('never completes a streaming prefix including embedded calls', () => {
  for (let i = 0; i < block.length; i++) {
    const prefix = block.slice(0, i);
    expect(complete(prefix), String(i)).toBe(false);
    expect(splitJSONFunctionSegments(prefix).some(s => analyzeJSONSegment(s).isComplete)).toBe(false);
  }
});

it.each(
  [
    block.replace('END_13\n' + end, ' END_13\n' + end),
    block.replace('parameter_start', 'parameter_star'),
    block.replace('parameter_start', 'parameter'),
    block.replace(body, ' '),
    block.replace(body, 'a\0b'),
    block.replace(body, 'x'.repeat(1048576)),
    block.replace(body, 'echo ok\nEND_13\necho lost'),
    block + '\n' + start,
    block.replace(timeout, timeout + '\n' + timeout),
    block.replace(timeout, ''),
    block.replace(timeout, timeout.replace('30000', '"30000"')),
    block.replace('30000', '-1'),
    block.replace('30000', '1,"value":30000'),
    block.replace('30000', '30000,'),
    block.replace(header, header.replace('END_13', 'END 13')),
    block.replace(header, header.replace('command', 'path')),
    block.replace(header, '{"type":"parameter","key":"command","value":"other"}\n' + header),
    block.replace(start, start.replace('13', '0')),
    block.replace(start, start.replace('13', '14')),
    block.slice(0, -end.length) + '{"type":"function_call_end"}',
    block.replace(timeout, 'invalid line'),
    block.replace(header, header + ' trailing'),
  ].map((text, i) => [i, text] as const),
)('rejects malformed literal case %i', (_, text) => {
  expect(complete(text)).toBe(false);
  expect(literalError(text)).toBeTruthy();
  expect(extractJSONParameters(text)).toEqual({});
  expect(splitJSONFunctionSegments(text).some(s => analyzeJSONSegment(s).isComplete)).toBe(false);
});

it('supports optional shell and timeout after the command', () => {
  const text = [start, header, 'pwd', 'END_13', timeout, '{"type":"parameter","key":"shell","value":"bash"}', end].join(
    '\n',
  );
  expect(complete(text)).toBe(true);
  expect(extractJSONParameters(text)).toEqual({ command: 'pwd', timeout_ms: 30000, shell: 'bash' });
});

it('keeps legacy inline commands and multiple groups', () => {
  const inline = [
    start,
    JSON.stringify({ type: 'parameter', key: 'command', value: body + header }),
    timeout,
    end,
  ].join('\n');
  expect(complete(inline)).toBe(true);
  expect(extractJSONParameters(inline).command).toBe(body + header);
  expect(splitJSONFunctionSegments(inline + inline)).toHaveLength(2);
});

it.each([generateInstructionsCompact, generateInstructionsJson])('parses the generated shell example', generate => {
  const prompt = generate([{ name: 'desktop.start_process', schema: '{}', description: 'Run a command' }]);
  expect(prompt).toContain('Always use the exact function name "desktop.start_process"');
  expect(prompt).toContain('Never shorten it to "start_process"');
  expect(prompt).toMatch(/4-backtick/i);
  expect(prompt).not.toContain('END_COMMAND_1');
  const example = prompt.match(/^````jsonl\n[\s\S]*?\n````$/m)![0];
  expect(complete(example)).toBe(true);
  expect(extractJSONParameters(example).command).toContain('npm test');

  const lines = example.split('\n');
  const headerLine = lines.find(line => line.includes('"type":"parameter_start"'))!;
  const delimiter = (JSON.parse(headerLine) as { delimiter: string }).delimiter;
  expect(delimiter).toMatch(/^DW_END_[A-HJ-NP-Z2-9]{6}$/);
  expect(isSessionSentinel(delimiter)).toBe(true);
  expect(prompt).toContain(`Reuse the fixed session delimiter ${delimiter}`);

  const endIdx = lines.findIndex(line => line.includes('"type":"function_call_end"'));
  expect(lines[endIdx - 1]).toBe(delimiter);
});

it.each([generateInstructionsCompact, generateInstructionsJson])(
  'emits PowerShell instructions on windows and keeps Bash on unix',
  generate => {
    const tools = [{ name: 'desktop.start_process', schema: '{}', description: 'Run a command' }];
    const unixPrompt = generate(tools, undefined, false, 'unix');
    expect(unixPrompt).toContain('Bash');
    expect(unixPrompt).toContain("cd /repo && grep -rn 'foo' src/ && npm test");

    const winPrompt = generate(tools, undefined, false, 'windows');
    expect(winPrompt).toContain('PowerShell');
    expect(winPrompt).toContain('Windows');
    const example = winPrompt.match(/^````jsonl\n[\s\S]*?\n````$/m)![0];
    expect(complete(example)).toBe(true);
    expect(extractJSONParameters(example).command).toContain('npm test');
  },
);

it('accepts a closing Markdown fence left in the code by the host, without ignoring more records', () => {
  for (const text of [block + '\n```', block + '\n``` 방', '```jsonl\n' + block + '\n``` 방']) {
    expect(complete(text)).toBe(true);
    expect(extractJSONParameters(text).command).toBe(body);
    expect(complete(text + '\n' + block)).toBe(false);
  }
  expect(complete(block + '\n``` && pwd')).toBe(false);
  expect(complete(block + '\n```\ninvalid')).toBe(false);
  pre.textContent = block + '\n```\n';
  const button = document.createElement('button');
  button.textContent = 'Copy code';
  pre.append(button);
  expect(containsJSONFunctionCalls(pre).isComplete).toBe(true);
});

it('detects the wrong closing ID without treating it as streaming or exposing command parameters', () => {
  const close = '{"type":"function_call_end","call_id":12}';
  const prefix = block.slice(0, -end.length);
  expect(isJSONFunctionStreaming(prefix)).toBe(true);
  expect(isJSONFunctionStreaming(prefix + close.slice(0, -1))).toBe(true);
  const malformed = prefix + close;
  expect(isJSONFunctionStreaming(malformed)).toBe(false);
  expect(literalError(malformed)).toContain(end);
  expect(complete(malformed)).toBe(false);
  expect(extractJSONParameters(malformed)).toEqual({});
  expect(splitJSONFunctionSegments(malformed).some(s => analyzeJSONSegment(s).isComplete)).toBe(false);
  expect(complete(prefix + end)).toBe(true);
});

it('allows blank metadata separators while preserving all command whitespace', () => {
  const text = [start, '', timeout, '  ', header, body, 'END_13', '', end].join('\n');
  expect(complete(text)).toBe(true);
  expect(extractJSONParameters(text)).toEqual({ command: body, timeout_ms: 30000 });
});

it('preserves embedded triple-backtick fences inside a 4-backtick outer fence', () => {
  const reviewBody = [
    "gh pr review 42 --comment --body \"$(cat <<'EOF'",
    'Looks good, minor note:',
    '```rust',
    'let x = 0.0;',
    '```',
    'EOF',
    ')"',
  ].join('\n');
  const fenced = ['````jsonl', start, timeout, header, reviewBody, 'END_13', end, '````'].join('\n');
  expect(complete(fenced)).toBe(true);
  expect(literalError(fenced)).toBeUndefined();
  expect(extractJSONParameters(fenced)).toEqual({ command: reviewBody, timeout_ms: 30000 });
});

it('accepts language-tag-agnostic outer fences and rejects shorter or invalid fences', () => {
  const accepted = [
    ['```', block, '```'].join('\n'),
    ['````', block, '````'].join('\n'),
    ['````text', block, '````'].join('\n'),
    ['```json', block, '```'].join('\n'),
    ['```txt', block, '```'].join('\n'),
    ['````mcp', block, '````'].join('\n'),
    ['````jsonl   ', block, '````  '].join('\n'),
    ['````jsonl', block, '`````'].join('\n'),
  ];
  for (const text of accepted) {
    expect(complete(text), text.split('\n')[0]).toBe(true);
    expect(extractJSONParameters(text).command).toBe(body);
  }

  const rejected = [
    ['````jsonl', block, '```'].join('\n'),
    '```',
    '````',
    ['```jsonl && pwd', block, '```'].join('\n'),
    ['``` Let me correct that.', block, '```'].join('\n'),
    ['```{"type":"function_call_start"}', block, '```'].join('\n'),
  ];
  for (const text of rejected) {
    expect(complete(text), text.split('\n')[0]).toBe(false);
    expect(extractJSONParameters(text)).toEqual({});
  }
  expect(literalRows('```').error).toBeTruthy();
  expect(literalRows([start, timeout, header, 'echo hi'].join('\n')).missingDelimiter).toBe('END_13');
});

describe('split literal block detection and renderer integration', () => {
  // Real host-rendered <pre> text after an inner triple-backtick splits the block:
  // the outer fence was consumed by the host Markdown parser.
  const splitPrefix = [start, timeout, header, "gh pr review 42 --body \"$(cat <<'EOF'", '```rust'].join('\n');

  function makeTurn() {
    const turn = document.createElement('div');
    turn.setAttribute('data-message-author-role', 'assistant');
    document.body.appendChild(turn);
    return turn;
  }

  function makeStopButton(): HTMLButtonElement {
    const stopBtn = document.createElement('button');
    stopBtn.setAttribute('data-testid', 'stop-button');
    stopBtn.textContent = 'Stop generating';
    stopBtn.getClientRects = () =>
      [{ width: 24, height: 24, x: 0, y: 0, top: 0, left: 0, right: 24, bottom: 24 }] as unknown as DOMRectList;
    document.body.appendChild(stopBtn);
    return stopBtn;
  }

  beforeEach(() => {
    document.body.innerHTML = '';
    performanceCleanup.clearAllCaches();
    stalledHandler.stalledStreams.clear();
    stalledHandler.stalledStreamRetryCount.clear();
    stalledHandler.preExistingIncompleteBlocks.clear();
    abruptlyEndedStreams.clear();
    completedStreams.clear();
    streamingLastUpdated.clear();
    streamingObservers.forEach(observer => observer.disconnect());
    streamingObservers.clear();
    window._stalledStreams = new Set<string>();
  });

  afterEach(() => {
    vi.useRealTimers();
    streamingObservers.forEach(observer => observer.disconnect());
    streamingObservers.clear();
    performanceCleanup.clearAllCaches();
    document.body.innerHTML = '';
  });

  it('detects tail-match split literal block and renders diagnostic without stitching', () => {
    const turn = makeTurn();
    const firstPre = document.createElement('pre');
    firstPre.textContent = splitPrefix;
    const midParagraph = document.createElement('p');
    midParagraph.textContent = 'let x = 0.0;';
    const tailPre = document.createElement('pre');
    tailPre.textContent = ['END_13', end].join('\n');
    turn.append(firstPre, midParagraph, tailPre);

    expect(detectSplitLiteralBlock(firstPre, splitPrefix)).toEqual({
      reason: 'tail-match',
      delimiter: 'END_13',
    });

    expect(renderFunctionCall(firstPre, { current: false })).toBe(true);
    const blockId = firstPre.getAttribute('data-block-id')!;
    const card = document.querySelector(`.function-block[data-block-id="${blockId}"]`) as HTMLDivElement;
    expect(card).toBeTruthy();
    expect(card.dataset.splitFence).toBe('true');
    expect(card.classList.contains('function-loading')).toBe(false);
    expect(card.querySelector('.spinner')).toBeNull();
    expect(card.querySelector('.execute-button')).toBeNull();

    const warning = card.querySelector('.literal-error[data-split-fence="true"]');
    expect(warning).toBeTruthy();
    expect(warning?.getAttribute('role')).toBe('status');
    expect(warning?.textContent).toContain('4-backtick');

    // Sibling text must never be stitched into the parsed command or DOM parameter.
    expect(extractJSONParameters(firstPre.textContent)).toEqual({});
    expect(card.textContent).not.toContain('let x = 0.0;');
  });

  it('detects sibling-content split literal block when only prose follows', () => {
    const turn = makeTurn();
    const firstPre = document.createElement('pre');
    firstPre.textContent = splitPrefix;
    const prose = document.createElement('p');
    prose.textContent = 'rust';
    turn.append(firstPre, prose);

    expect(detectSplitLiteralBlock(firstPre, splitPrefix)).toEqual({
      reason: 'sibling-content',
      delimiter: 'END_13',
    });

    expect(renderFunctionCall(firstPre, { current: false })).toBe(true);
    const blockId = firstPre.getAttribute('data-block-id')!;
    const card = document.querySelector(`.function-block[data-block-id="${blockId}"]`) as HTMLDivElement;
    expect(card.dataset.splitFence).toBe('true');
    expect(card.querySelector('.literal-error[data-split-fence="true"]')?.textContent).toContain('4-backtick');
    expect(card.querySelector('.execute-button')).toBeNull();
  });

  it('detects split literal block when outer fence is present but unclosed', () => {
    const turn = makeTurn();
    const fencedSplit = ['````jsonl', splitPrefix].join('\n');
    const firstPre = document.createElement('pre');
    firstPre.textContent = fencedSplit;
    const prose = document.createElement('p');
    prose.textContent = 'let x = 0.0;';
    const tailPre = document.createElement('pre');
    tailPre.textContent = ['END_13', end].join('\n');
    turn.append(firstPre, prose, tailPre);

    expect(literalRows(fencedSplit).error).toBe('Missing closing code fence.');
    expect(detectSplitLiteralBlock(firstPre, fencedSplit)).toMatchObject({ reason: 'tail-match' });
  });

  it('gates split-fence diagnostic on hostBusy and triggers via monitorNode within 2s after stop clears', async () => {
    vi.useFakeTimers();
    const abruptEvents: Event[] = [];
    const onAbrupt = (event: Event) => {
      abruptEvents.push(event);
      const detail = (event as CustomEvent).detail;
      if (detail?.blockId && detail?.element) {
        stalledHandler.createStalledIndicator(detail.blockId, detail.element, true);
      }
    };
    document.addEventListener('stream-abruptly-ended', onAbrupt);

    try {
      const turn = makeTurn();
      const firstPre = document.createElement('pre');
      firstPre.textContent = splitPrefix;
      const midParagraph = document.createElement('p');
      midParagraph.textContent = 'let x = 0.0;';
      const tailPre = document.createElement('pre');
      tailPre.textContent = ['END_13', end].join('\n');
      turn.append(firstPre, midParagraph, tailPre);

      const stopBtn = makeStopButton();
      expect(renderFunctionCall(firstPre, { current: false })).toBe(true);
      const blockId = firstPre.getAttribute('data-block-id')!;
      const card = document.querySelector(`.function-block[data-block-id="${blockId}"]`) as HTMLDivElement;

      // While host is busy, split-fence diagnostic must NOT be rendered yet.
      expect(card.dataset.splitFence).toBeUndefined();
      expect(card.querySelector('[data-split-fence="true"]')).toBeNull();
      expect(card.querySelector('.execute-button')).toBeNull();

      monitorNode(firstPre, blockId);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(card.dataset.splitFence).toBeUndefined();
      expect(card.querySelector('[data-split-fence="true"]')).toBeNull();
      expect(abruptEvents).toHaveLength(0);
      expect(card.querySelector('.stalled-indicator')).toBeNull();

      // Once host finishes streaming, monitorNode's 1s interval triggers split-fence diagnostic immediately (no 8s wait).
      stopBtn.remove();
      await vi.advanceTimersByTimeAsync(2_000);

      expect(card.dataset.splitFence).toBe('true');
      const warning = card.querySelector('.literal-error[data-split-fence="true"]');
      expect(warning).toBeTruthy();
      expect(warning?.getAttribute('role')).toBe('status');
      expect(warning?.textContent).toContain('4-backtick');
      expect(card.querySelector('.function-loading')).toBeNull();
      expect(card.querySelector('.spinner')).toBeNull();
      expect(card.querySelector('.execute-button')).toBeNull();
      expect(card.querySelector('.stalled-indicator')).toBeNull();
      expect(abruptEvents).toHaveLength(0);

      // Even past 8s, abrupt-end banner must never fire for a diagnosed split block.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(abruptEvents).toHaveLength(0);
      expect(card.querySelector('.stalled-indicator')).toBeNull();
    } finally {
      document.removeEventListener('stream-abruptly-ended', onAbrupt);
    }
  });

  it('ignores trailing buttons, toolbars, and content in other assistant turns', () => {
    const turn = makeTurn();
    const firstPre = document.createElement('pre');
    firstPre.textContent = splitPrefix;
    const copyBtn = document.createElement('button');
    copyBtn.textContent = 'Copy code';
    const toolbar = document.createElement('div');
    toolbar.setAttribute('role', 'toolbar');
    const likeBtn = document.createElement('button');
    likeBtn.textContent = 'Like';
    toolbar.appendChild(likeBtn);
    turn.append(firstPre, copyBtn, toolbar);

    const otherTurn = makeTurn();
    const otherParagraph = document.createElement('p');
    otherParagraph.textContent = 'let x = 0.0;';
    const otherPre = document.createElement('pre');
    otherPre.textContent = ['END_13', end].join('\n');
    otherTurn.append(otherParagraph, otherPre);

    expect(detectSplitLiteralBlock(firstPre, splitPrefix)).toBeNull();

    // Unscoped element whose fallback container is document.body must also return null.
    const orphanPre = document.createElement('pre');
    orphanPre.textContent = splitPrefix;
    const orphanP = document.createElement('p');
    orphanP.textContent = 'after';
    document.body.append(orphanPre, orphanP);
    expect(detectSplitLiteralBlock(orphanPre, splitPrefix)).toBeNull();

    // Final error (mismatched call_id) must not be classified as split fence.
    const badCallId = block.slice(0, -end.length) + '{"type":"function_call_end","call_id":12}';
    const badPre = document.createElement('pre');
    badPre.textContent = badCallId;
    const badTail = document.createElement('p');
    badTail.textContent = 'after';
    turn.append(badPre, badTail);
    expect(detectSplitLiteralBlock(badPre, badCallId)).toBeNull();
  });

  it('clears split-fence diagnostic when the block is updated to a complete literal command', () => {
    const turn = makeTurn();
    const firstPre = document.createElement('pre');
    firstPre.textContent = splitPrefix;
    const midParagraph = document.createElement('p');
    midParagraph.textContent = 'let x = 0.0;';
    turn.append(firstPre, midParagraph);

    expect(renderFunctionCall(firstPre, { current: false })).toBe(true);
    const blockId = firstPre.getAttribute('data-block-id')!;
    const card = document.querySelector(`.function-block[data-block-id="${blockId}"]`) as HTMLDivElement;
    expect(card.dataset.splitFence).toBe('true');
    expect(card.querySelector('.literal-error[data-split-fence="true"]')).toBeTruthy();
    expect(card.querySelector('.execute-button')).toBeNull();

    firstPre.textContent = ['````jsonl', start, timeout, header, body, 'END_13', end, '````'].join('\n');
    expect(renderFunctionCall(firstPre, { current: false })).toBe(true);

    expect(card.dataset.splitFence).toBeUndefined();
    expect(card.querySelector('.literal-error')).toBeNull();
    expect(card.querySelector('.execute-button')).toBeTruthy();
    expect(card.classList.contains('function-complete')).toBe(true);
  });
});

describe('per-session sentinel delimiter', () => {
  const tools = [{ name: 'desktop.start_process', schema: '{}', description: 'Run a command' }];
  const extractDelimiter = (prompt: string) => {
    const example = prompt.match(/^````jsonl\n[\s\S]*?\n````$/m)![0];
    const headerLine = example.split('\n').find(line => line.includes('"type":"parameter_start"'))!;
    return (JSON.parse(headerLine) as { delimiter: string }).delimiter;
  };

  beforeEach(() => {
    resetSessionDelimiterForTests();
  });

  afterEach(() => {
    resetSessionDelimiterForTests();
  });

  it('re-exports isSessionSentinel and validates sentinel format strictly', () => {
    expect(isSessionSentinel).toBe(isLiteralSessionSentinel);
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

  it('accepts indented/trailing-spaced session sentinels and escape-hatch suffix while preserving body whitespace', () => {
    const sentinel = 'DW_END_7K2M9Q';
    const sentinelBody = [
      '  leading spaces preserved  ',
      '\tindented line',
      'echo ' + sentinel,
      sentinel + '0',
      'END_COMMAND_1',
      'EOF',
      '```rust',
      'let x = 0.0;',
      '```',
      '',
    ].join('\n');

    for (const closingLine of [`  ${sentinel}  `, `\t${sentinel}`, sentinel]) {
      const text = [
        '````jsonl',
        start,
        timeout,
        JSON.stringify({ type: 'parameter_start', key: 'command', delimiter: sentinel }),
        sentinelBody,
        closingLine,
        end,
        '````',
      ].join('\n');
      expect(complete(text), JSON.stringify(closingLine)).toBe(true);
      expect(literalError(text)).toBeUndefined();
      expect(extractJSONParameters(text)).toEqual({ command: sentinelBody, timeout_ms: 30000 });
    }

    const escaped = 'DW_END_7K2M9Q_2';
    const escapedBody = `echo "${sentinel}"\n  keep indent  `;
    const escapedText = [
      '````jsonl',
      start,
      timeout,
      JSON.stringify({ type: 'parameter_start', key: 'command', delimiter: escaped }),
      escapedBody,
      `  ${escaped}  `,
      end,
      '````',
    ].join('\n');
    expect(complete(escapedText)).toBe(true);
    expect(extractJSONParameters(escapedText)).toEqual({ command: escapedBody, timeout_ms: 30000 });
  });

  it('never completes partial streaming prefixes containing embedded sentinel text', () => {
    const sentinel = 'DW_END_7K2M9Q';
    const sentinelBlock = [
      start,
      timeout,
      JSON.stringify({ type: 'parameter_start', key: 'command', delimiter: sentinel }),
      `echo ${sentinel}`,
      `${sentinel}0`,
      'printf "done\\n"',
      sentinel,
      end,
    ].join('\n');

    for (let i = 0; i < sentinelBlock.length; i++) {
      const prefix = sentinelBlock.slice(0, i);
      expect(complete(prefix), String(i)).toBe(false);
      expect(splitJSONFunctionSegments(prefix).some(s => analyzeJSONSegment(s).isComplete)).toBe(false);
    }
  });

  it('fails closed on EOF before the declared session sentinel', () => {
    const sentinel = 'DW_END_7K2M9Q';
    const truncated = [
      start,
      timeout,
      JSON.stringify({ type: 'parameter_start', key: 'command', delimiter: sentinel }),
      `echo ${sentinel}`,
      'echo truncated',
    ].join('\n');

    expect(complete(truncated)).toBe(false);
    expect(literalRows(truncated).missingDelimiter).toBe(sentinel);
    expect(extractJSONParameters(truncated)).toEqual({});
  });

  it('statelessly parses historical self-declared sentinels regardless of active session sentinel', () => {
    const activeSentinel = getSessionDelimiter();
    const historicalSentinel = 'DW_END_OLD99X';
    expect(activeSentinel).not.toBe(historicalSentinel);

    const historical = [
      '````jsonl',
      start,
      timeout,
      JSON.stringify({ type: 'parameter_start', key: 'command', delimiter: historicalSentinel }),
      'echo "from old chat turn"',
      historicalSentinel,
      end,
      '````',
    ].join('\n');

    expect(complete(historical)).toBe(true);
    expect(extractJSONParameters(historical)).toEqual({
      command: 'echo "from old chat turn"',
      timeout_ms: 30000,
    });
  });
});
