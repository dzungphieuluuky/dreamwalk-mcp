// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  analyzeJSONSegment,
  containsJSONFunctionCalls,
  detectSplitLiteralBlock,
  extractJSONParameters,
  isJSONFunctionStreaming,
  isSessionSentinel,
  jsonBlockText,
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
  filterPromptTools,
  generateInstructionsCompact,
  generateInstructionsJson,
  generateSessionDelimiter,
  getSessionDelimiter,
  resetSessionDelimiterForTests,
} from '../../pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact';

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
  expect(prompt.match(/Do not append commentary or repeat the call/g)).toHaveLength(1);
  expect(prompt).not.toContain('END_COMMAND_1');
  expect(prompt).not.toContain('````jsonl');
  const example = prompt.match(/^~~~text\n[\s\S]*?\n~~~$/m)![0];
  expect(complete(example)).toBe(true);
  expect(extractJSONParameters(example).command).toContain('npm test');

  const lines = example.split('\n');
  const headerLine = lines.find(line => line.startsWith('@@DW_CALL '))!;
  const headerMatch = /^@@DW_CALL ([A-HJ-NP-Z2-9]{6}) (\{.*\})$/.exec(headerLine);
  expect(headerMatch).toBeTruthy();
  const token = headerMatch![1]!;
  expect(isSessionSentinel(`DW_END_${token}`)).toBe(true);
  const parsedHeader = JSON.parse(headerMatch![2]!) as { id: number; tool: string; timeout_ms: number };
  expect(parsedHeader).toMatchObject({ id: 1, tool: 'desktop.start_process' });
  expect(parsedHeader.timeout_ms).toBeGreaterThan(0);

  const endIdx = lines.findIndex(line => line.startsWith('@@DW_END '));
  expect(lines[endIdx]).toBe(`@@DW_END ${token} 1`);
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
    const example = winPrompt.match(/^~~~text\n[\s\S]*?\n~~~$/m)![0];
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

it('trims leading blank lines after opening fence and trailing blank lines before closing fence', () => {
  const cases = [
    ['```jsonl', '', block, '', '```'].join('\n'),
    ['````jsonl', '', '   ', block, '', '  ', '````'].join('\n'),
    ['```', block, '', '```'].join('\n'),
    ['````jsonl', block, '', '', '````'].join('\n'),
  ];
  for (const text of cases) {
    expect(complete(text), JSON.stringify(text)).toBe(true);
    expect(literalError(text)).toBeUndefined();
    expect(extractJSONParameters(text)).toEqual({ command: body, timeout_ms: 30000 });
  }
});

it('still rejects Gemini-style ````sig leaked thought and duplicate call after function_call_end', () => {
  const geminiLeak = [
    '````jsonl',
    start,
    timeout,
    header,
    'echo "first"',
    'END_13',
    end,
    '````sig',
    'Let me verify that command before running it.',
    start,
    timeout,
    header,
    'echo "duplicate"',
    'END_13',
    end,
    '````',
  ].join('\n');
  expect(complete(geminiLeak)).toBe(false);
  expect(literalError(geminiLeak)).toBe('Expected only one call in this block.');
  expect(extractJSONParameters(geminiLeak)).toEqual({});
  expect(isJSONFunctionStreaming(geminiLeak)).toBe(false);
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
    expect(warning?.textContent).toContain('~~~text');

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
    expect(card.querySelector('.literal-error[data-split-fence="true"]')?.textContent).toContain('~~~text');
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
      expect(warning?.textContent).toContain('~~~text');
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

  it('mounts View raw inside expandable-content on rejected and split-fence cards and refreshes on update', () => {
    const turn = makeTurn();

    // 1. Multiple calls / trailing ````sig block
    const geminiLeak = [
      '````jsonl',
      start,
      timeout,
      header,
      'echo "first"',
      'END_13',
      end,
      '````sig',
      'thought',
      start,
      timeout,
      header,
      'echo "repeat"',
      'END_13',
      end,
      '````',
    ].join('\n');
    const dupPre = document.createElement('pre');
    dupPre.textContent = geminiLeak;
    turn.appendChild(dupPre);

    expect(renderFunctionCall(dupPre, { current: false })).toBe(true);
    const dupCard = document.querySelector(
      `.function-block[data-block-id="${dupPre.getAttribute('data-block-id')}"]`,
    ) as HTMLDivElement;
    expect(dupCard.querySelector('.execute-button')).toBeNull();
    expect(dupCard.querySelector('.literal-error')?.textContent).toContain('Expected only one call in this block.');
    const dupExpandable = dupCard.querySelector('.expandable-content')!;
    const dupToggle = dupExpandable.querySelector('.raw-toggle');
    expect(dupToggle).toBeTruthy();
    expect(dupToggle?.textContent).toContain('View raw');
    expect(dupCard.querySelector('.xml-results-panel pre')?.textContent).toBe(geminiLeak);

    // 2. Mismatched call_id
    const badCallId = block.slice(0, -end.length) + '{"type":"function_call_end","call_id":12}';
    const badPre = document.createElement('pre');
    badPre.textContent = badCallId;
    turn.appendChild(badPre);

    expect(renderFunctionCall(badPre, { current: false })).toBe(true);
    const badCard = document.querySelector(
      `.function-block[data-block-id="${badPre.getAttribute('data-block-id')}"]`,
    ) as HTMLDivElement;
    expect(badCard.querySelector('.execute-button')).toBeNull();
    const badToggle = badCard.querySelector('.expandable-content .raw-toggle');
    expect(badToggle?.textContent).toContain('View raw');
    expect(badCard.querySelector('.xml-results-panel pre')?.textContent).toBe(badCallId);

    // Updating the card from error to complete refreshes `.xml-results-panel pre` textContent.
    const validBlock = ['````jsonl', start, timeout, header, body, 'END_13', end, '````'].join('\n');
    badPre.textContent = validBlock;
    expect(renderFunctionCall(badPre, { current: false })).toBe(true);
    expect(badCard.querySelector('.execute-button')).toBeTruthy();
    expect(badCard.querySelectorAll('.raw-toggle')).toHaveLength(1);
    expect(badCard.querySelector('.xml-results-panel pre')?.textContent).toBe(validBlock);

    // 3. splitFence card
    const splitTurn = makeTurn();
    const splitPre = document.createElement('pre');
    splitPre.textContent = splitPrefix;
    const midParagraph = document.createElement('p');
    midParagraph.textContent = 'let x = 0.0;';
    splitTurn.append(splitPre, midParagraph);

    expect(renderFunctionCall(splitPre, { current: false })).toBe(true);
    const splitCard = document.querySelector(
      `.function-block[data-block-id="${splitPre.getAttribute('data-block-id')}"]`,
    ) as HTMLDivElement;
    expect(splitCard.dataset.splitFence).toBe('true');
    expect(splitCard.querySelector('.execute-button')).toBeNull();
    expect(splitCard.querySelector('.expandable-content .raw-toggle')?.textContent).toContain('View raw');
    expect(splitCard.querySelector('.xml-results-panel pre')?.textContent).toBe(splitPrefix);
  });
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

    const mismatchedLegacy = ['~~~jsonl', block, '```'].join('\n');
    expect(complete(mismatchedLegacy)).toBe(false);
    expect(literalRows(mismatchedLegacy).error).toBe('Missing closing code fence.');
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
    const card = document.querySelector(
      `.function-block[data-block-id="${preEl.getAttribute('data-block-id')}"]`,
    ) as HTMLDivElement;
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

  it('preserves Hashline payloads and keeps every incomplete prefix inert', () => {
    const path = 'a b.ts';
    const snapshot = 'A7F29C81D402';
    const read = [hdr({ id: 1, tool: 'read', path, hashline: true }), endLine()].join('\n');
    expect(extractJSONParameters(read)).toEqual({ path, hashline: true });
    expect(complete(read.replace('true', '"true"'))).toBe(false);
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

  it('parses single-hunk and multi-hunk edit calls verbatim with @@DW_PART sections', () => {
    const single = [
      '~~~text',
      hdr({ id: 1, tool: 'dreamwalk.edit', path: 'src/app.ts' }),
      part('old'),
      '  const a = `hello`;',
      '@@DW_PART OTHER1 old',
      part('new'),
      '  const a = "world\\n";',
      endLine(1),
      '~~~',
    ].join('\n');
    expect(complete(single)).toBe(true);
    expect(literalError(single)).toBeUndefined();
    expect(extractJSONParameters(single)).toEqual({
      path: 'src/app.ts',
      old: '  const a = `hello`;\n@@DW_PART OTHER1 old',
      new: '  const a = "world\\n";',
    });

    // Empty `new` section is a valid deletion.
    const del = [
      '~~~text',
      hdr({ id: 2, tool: 'dreamwalk.edit', path: 'src/app.ts', replace_all: true }),
      part('old'),
      'remove me',
      part('new'),
      endLine(2),
      '~~~',
    ].join('\n');
    expect(complete(del)).toBe(true);
    expect(extractJSONParameters(del)).toEqual({
      path: 'src/app.ts',
      replace_all: true,
      old: 'remove me',
      new: '',
    });

    // 2+ pairs emit `edits: [{ old, new }, ...]`.
    const multi = [
      '~~~text',
      hdr({ id: 3, tool: 'dreamwalk.edit', path: 'src/app.ts', mode: 'replace' }),
      part('old'),
      '  first',
      part('new'),
      '  FIRST',
      part('old'),
      '  second  ',
      part('new'),
      '  SECOND  ',
      endLine(3),
      '~~~',
    ].join('\n');
    expect(complete(multi)).toBe(true);
    expect(extractJSONParameters(multi)).toEqual({
      path: 'src/app.ts',
      mode: 'replace',
      edits: [
        { old: '  first', new: '  FIRST' },
        { old: '  second  ', new: '  SECOND  ' },
      ],
    });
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
      hdr({ id: 1, tool: 'dreamwalk.edit', path: 'a.txt' }),
      'stray preamble',
      part('old'),
      'x',
      part('new'),
      'y',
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
      hdr({ id: 1, tool: 'dreamwalk.edit', path: 'a.txt' }),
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
      hdr({ id: 1, tool: 'dreamwalk.edit', path: 'a.txt' }),
      part('old'),
      'a',
      part('new'),
      'b',
      endLine(1),
    ].join('\n');
    const dup = ['~~~text', first, first, '~~~'].join('\n');
    expect(literalRows(dup)).toMatchObject({
      finalError: true,
      trailing: { id: '1', tool: 'dreamwalk.edit', repeated: true, kind: 'duplicate' },
    });

    const different = [
      hdr({ id: 1, tool: 'dreamwalk.edit', path: 'a.txt' }),
      part('old'),
      'a',
      part('new'),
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
    const tools = BUILTIN_TOOLS.map(tool => ({
      name: 'dreamwalk.' + tool.name,
      description: tool.description,
      schema: JSON.stringify(tool.inputSchema),
    }));
    for (const generate of [generateInstructionsCompact, generateInstructionsJson]) {
      const prompt = generate(tools, undefined, false, 'windows', 'claude.ai');
      if (generate === generateInstructionsCompact) expect(prompt.length).toBeLessThanOrEqual(1450);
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
        expect(prompt).toContain('HOW TO CALL THE TOOL');
      }
      expect(prompt).toContain('batch all necessary terminal commands');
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
    return BUILTIN_TOOLS.map(tool => ({
      name: 'dreamwalk.' + tool.name,
      description: tool.description,
      schema: JSON.stringify(tool.inputSchema),
    }));
  }

  function expectSharedInvariants(prompt: string, label: string, expectedExamples = 3, maxLen = 1250) {
    expect(prompt.length, label).toBeLessThanOrEqual(maxLen);
    expect(prompt, label).toContain('HOW TO CALL THE TOOL');
    expect(prompt, label).toContain('batch all necessary terminal commands');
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

  it('stays <= 1450 chars and teaches all Hashline ops and rules across all os x host combos', async () => {
    const hashlineTools = await loadHashlineTools();
    for (const os of oses) {
      for (const host of hosts) {
        const label = `${os}/${host ?? 'default'}`;
        const prompt = generateInstructionsCompact(hashlineTools, undefined, false, os, host);
        const examples = expectSharedInvariants(prompt, label, 4, 1450);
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

  it('omits Hashline syntax and keeps exact-replacement example when Hashline is not supported', () => {
    for (const os of oses) {
      for (const host of hosts) {
        const label = `legacy ${os}/${host ?? 'default'}`;
        const prompt = generateInstructionsCompact(legacyTools, undefined, false, os, host);
        const examples = expectSharedInvariants(prompt, label, 3, 1250);
        expect(prompt, label).not.toContain('hashline');
        expect(prompt, label).not.toContain('PUT ');
        expect(prompt, label).not.toContain('CUT ');
        expect(prompt, label).not.toContain('dreamwalk.search');
        expect(prompt, label).not.toContain('4) Search');
        expect(examples[1]!, label).toMatch(/@@DW_PART [A-HJ-NP-Z2-9]{6} old/);
        expect(examples[1]!, label).toMatch(/@@DW_PART [A-HJ-NP-Z2-9]{6} new/);
        expect(extractJSONParameters(examples[1]!)).toMatchObject({
          old: 'const value = 1;',
          new: 'const value = 2;',
        });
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

      const legacyJson = generateInstructionsJson(legacyTools, undefined, false, os, 'chatgpt.com');
      expect(legacyJson).not.toContain('PUT N.=M:');
      expect(legacyJson).not.toContain('CUT N.=M');
      expect(legacyJson).not.toContain('dreamwalk.search');
      expect(legacyJson).not.toContain('4) Search');
      expect(legacyJson).toMatch(/@@DW_PART [A-HJ-NP-Z2-9]{6} old/);
    }
  });
});
