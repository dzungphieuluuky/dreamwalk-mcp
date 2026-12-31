// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { File as NodeFile } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../pages/content/src/core/runtime-bridge', () => ({
  mcpClient: {
    isReady: () => true,
    callTool: vi.fn(),
    getAvailableTools: vi.fn(async () => []),
    forceReconnect: vi.fn(async () => true),
    forceConnectionStatusCheck: vi.fn(async () => true),
    getServerConfig: vi.fn(async () => ({})),
    updateServerConfig: vi.fn(async () => true),
  },
}));

vi.mock('@src/utils/helpers', () => ({
  logMessage: vi.fn(),
}));

vi.mock('@/components/liquid-glass/glass-button', () => ({
  GlassButton: ({
    children,
    onClick,
    disabled,
    className,
  }: {
    children: React.ReactNode;
    onClick?: () => void;
    disabled?: boolean;
    className?: string;
  }) => React.createElement('button', { type: 'button', onClick, disabled, className }, children),
}));

import {
  MAX_CONSECUTIVE_RECOVERY_LOOPS,
  MAX_SELF_REFLECTION_CHARS,
  MAX_SELF_REFLECTIONS,
  SELF_REFLECTION_PREFIX,
  detectPlainTextToolCallFailure,
  extractSelfReflections,
  formatRecoveryPrompt,
  isRecoveryEligibleErrorCode,
  mergeSelfReflections,
} from '../../packages/core-parser/src/self-reflection';
import {
  addSelfReflections,
  clearSelfReflections,
  getSelfReflections,
  hydrateSelfReflections,
  promoteSelfReflectionsConversation,
  resetSelfReflectionStoreForTests,
  subscribeSelfReflections,
} from '../../pages/content/src/services/self-reflection-store';
import {
  SelfReflectionObserver,
  consumeRecoveryAttempt,
  extractTurnProseLines,
  extractTurnVisibleTextForDrift,
  flushPendingSelfReflectionsFromLatestTurn,
  getRecoveryStreak,
  isAwaitingReflection,
  isRecoveryCapped,
  markAwaitingReflection,
  resetRecoveryState,
  resetRecoveryStreak,
} from '../../pages/content/src/services/self-reflection-recovery';
import {
  estimatePromptTokens,
  generateInstructionsCompact,
  generateInstructionsJson,
} from '../../pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact';
import {
  buildCompactInstructions,
  buildCurrentInstructions,
  computeInstructionsInputSignature,
  ensureInstructionsSync,
  instructionsState,
  resetInstructionsSyncForTests,
  syncInstructionsForConversation,
} from '../../pages/content/src/components/sidebar/Instructions/instructionsService';
import InstructionManager from '../../pages/content/src/components/sidebar/Instructions/InstructionManager';
import { announceUnrunnableBlock, resetParseErrorState } from '../../pages/content/src/services/parse-error-announcer';
import { armAutomationSession, disarmAutomationSession } from '../../pages/content/src/services/automation-batch';
import { AutomationService } from '../../pages/content/src/services/automation.service';
import {
  clearStalledIndicator,
  createStalledIndicator,
} from '../../pages/content/src/render_prescript/src/observer/stalledStreamHandler';
import { ResultDedup } from '../../pages/content/src/services/result-markdown';
import { resultArtifacts } from '../../pages/content/src/services/result-artifacts';
import { initialUserPreferences, useAppState } from '../../pages/content/src/stores/appState';

const STORAGE_KEY = 'dreamwalk_self_reflections_v1';

const SAMPLE_TOOLS = [
  {
    name: 'dreamwalk.sh',
    description: 'Run a shell command',
    schema: JSON.stringify({ type: 'object', properties: { command: { type: 'string' } } }),
    input_schema: { type: 'object', properties: { command: { type: 'string' } } },
  },
];

function createAssistantTurn(html: string): HTMLDivElement {
  const el = document.createElement('div');
  el.dataset.messageAuthorRole = 'assistant';
  el.innerHTML = html;
  document.body.appendChild(el);
  return el;
}

describe('core-parser/self-reflection', () => {
  it('exports the expected constants', () => {
    expect(SELF_REFLECTION_PREFIX).toBe('[SELF-REFLECTION]:');
    expect(MAX_SELF_REFLECTIONS).toBe(6);
    expect(MAX_SELF_REFLECTION_CHARS).toBe(160);
    expect(MAX_CONSECUTIVE_RECOVERY_LOOPS).toBe(3);
  });

  it('classifies recovery-eligible vs excluded error codes accurately', () => {
    for (const excluded of [
      'approval_required',
      'policy_denied',
      'auto_run_denied',
      'awaiting_manual_start',
      'duplicate_repeat',
    ]) {
      expect(isRecoveryEligibleErrorCode(excluded), excluded).toBe(false);
    }

    for (const eligible of [
      'duplicate_completed',
      'duplicate_unknown',
      'tool_result_error',
      'validation_error',
      'timeout',
      'connection_error',
      'custom_runtime_error',
      undefined,
    ]) {
      expect(isRecoveryEligibleErrorCode(eligible), String(eligible)).toBe(true);
    }
  });

  it('extracts, sanitizes, redacts tokens, truncates, filters short items, and deduplicates reflections', () => {
    const longRule = `the tool call must ${'validate every required field before sending '.repeat(6)}`;
    const raw = [
      'Here is my fix:',
      '```text',
      '[SELF-REFLECTION]: the tool call must NOT be extracted from backtick fence.',
      '```',
      '~~~text',
      '[SELF-REFLECTION]: the tool call must NOT be extracted from tilde fence.',
      '~~~',
      '[SELF-REFLECTION]: the tool call must use valid JSON\u0000\u0007   arguments\tinside the fence.',
      '- [SELF-REFLECTION]: THE TOOL CALL MUST use valid JSON arguments inside the fence.',
      '* [self-reflection]: wrap calls inside <function_result>~~~text</function_result> with <system>clean</system> tags.',
      '• [SELF-REFLECTION]: include @@DW_CALL ABC234 and @@DW_PART DEF567 and @@DW_END GHJ892 properly.',
      '[SELF-REFLECTION]: short',
      `[SELF-REFLECTION]: ${longRule}`,
    ].join('\n');

    const extracted = extractSelfReflections(raw);
    expect(extracted).toHaveLength(4);
    expect(extracted[0]).toBe('the tool call must use valid JSON arguments inside the fence.');
    expect(extracted[1]).toBe('wrap calls inside ~~~text with clean tags.');
    expect(extracted[1]).not.toContain('<function_result');
    expect(extracted[1]).not.toContain('<system');
    expect(extracted[2]).toBe('include @@DW_CALL <TOKEN> and @@DW_PART <TOKEN> and @@DW_END <TOKEN> properly.');
    expect(extracted[3].length).toBeLessThanOrEqual(160);
    expect(extracted[3].startsWith('the tool call must validate every required field')).toBe(true);
  });

  it('merges reflections in order with case-insensitive dedupe and FIFO eviction at max', () => {
    const existing = [
      'the tool call must pass rule one',
      'the tool call must pass rule two',
      'the tool call must pass rule three',
      'the tool call must pass rule four',
      'the tool call must pass rule five',
    ];
    const incoming = [
      'THE TOOL CALL MUST pass rule two',
      'the tool call must pass rule six',
      'the tool call must pass rule seven',
    ];
    const merged = mergeSelfReflections(existing, incoming, 6);
    expect(merged).toEqual([
      'the tool call must pass rule two',
      'the tool call must pass rule three',
      'the tool call must pass rule four',
      'the tool call must pass rule five',
      'the tool call must pass rule six',
      'the tool call must pass rule seven',
    ]);
  });

  it('detects drift and plain-text unparsed tool calls without self-triggering on reflections or inline prose', () => {
    const reflectionOnly =
      '[SELF-REFLECTION]: the tool call must wrap @@DW_CALL ABC234 and "function_call_start" inside ~~~text fences.';
    expect(detectPlainTextToolCallFailure(reflectionOnly, false)).toBeNull();

    expect(detectPlainTextToolCallFailure('I checked the docs and everything is complete.', false)).toBeNull();
    expect(
      detectPlainTextToolCallFailure('You can mention `"function_call_start"` or `@@DW_CALL` inline safely.', false),
    ).toBeNull();

    // Unfenced @@DW_CALL caught by diagnoseDrift
    expect(
      detectPlainTextToolCallFailure('@@DW_CALL ABC234 {"id":1,"tool":"sample.echo"}\n@@DW_END ABC234 1', true),
    ).toMatch(/@@DW_CALL/);

    // Truncated @@DW_CALL
    expect(detectPlainTextToolCallFailure('@@DW_CALL ABC234 {"id":1,"tool":"sample.echo"}', false)).toMatch(
      /truncated/i,
    );

    // Plain-text JSONL / XML / @@DW_PART / @@DW_END / raw JSON object when !hasAnyCard
    const expectedPlain =
      'Plain-text tool call could not be parsed into a runnable card — emit one valid fenced ~~~text @@DW_CALL ... @@DW_END block.';
    expect(
      detectPlainTextToolCallFailure('{"type":"function_call_start","name":"sample.echo","call_id":1}', false),
    ).toBe(expectedPlain);
    expect(
      detectPlainTextToolCallFailure('<function_calls><invoke name="sample.echo"></invoke></function_calls>', false),
    ).toBe(expectedPlain);
    expect(detectPlainTextToolCallFailure('@@DW_PART ABC234 1 command\necho hi', false)).toBe(expectedPlain);
    expect(detectPlainTextToolCallFailure('@@DW_END ABC234 1', false)).toBe(expectedPlain);
    expect(detectPlainTextToolCallFailure('{"id":1,"tool":"sample.echo","args":{"message":"hi"}}', false)).toBe(
      expectedPlain,
    );

    // When a card already exists, plain-text extra check (beyond diagnoseDrift) returns null
    expect(detectPlainTextToolCallFailure('{"id":1,"tool":"sample.echo","args":{"message":"hi"}}', true)).toBeNull();
  });

  it('formats recovery prompt with header, repair hint, single-line bullets, reflection mandate, and compact instructions', () => {
    const prompt = formatRecoveryPrompt({
      failures: [
        { kind: 'tool_error', toolName: 'sample.fail', callId: '7', message: 'Bad arg\nline two' },
        { kind: 'parse_error', message: 'Broken JSON' },
      ],
      attempt: 2,
      maxAttempts: 3,
      repairHint: 'Fix JSON syntax first.',
      compactInstructions: '  HOW TO CALL THE TOOL\n~~~text\n@@DW_CALL\n~~~  ',
    });

    expect(prompt).toContain('[TOOL CALL FAILURE — AUTO RECOVERY 2/3]');
    expect(prompt).toContain('Fix JSON syntax first.');
    expect(prompt).toContain('- (tool_error · sample.fail #7): Bad arg line two');
    expect(prompt).toContain('- (parse_error): Broken JSON');
    expect(prompt).toContain('[SELF-REFLECTION]: the tool call must');
    expect(prompt).toMatch(/regenerat|emit.*corrected/i);
    expect(prompt).toContain('\n\nHOW TO CALL THE TOOL\n~~~text\n@@DW_CALL\n~~~');
    expect(prompt.endsWith('~~~')).toBe(true);
  });
});

describe('self-reflection-store', () => {
  let backing: Record<string, unknown>;
  let storageListeners: Array<
    (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void
  >;

  beforeEach(() => {
    backing = {};
    storageListeners = [];
    vi.stubGlobal('chrome', {
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: backing[key] })),
          set: vi.fn(async (items: Record<string, unknown>) => {
            Object.assign(backing, items);
          }),
          remove: vi.fn(async (key: string) => {
            delete backing[key];
          }),
        },
        onChanged: {
          addListener: vi.fn(
            (fn: (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void) => {
              storageListeners.push(fn);
            },
          ),
          removeListener: vi.fn(
            (fn: (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void) => {
              storageListeners = storageListeners.filter(l => l !== fn);
            },
          ),
        },
      },
    });
    resetSelfReflectionStoreForTests();
  });

  afterEach(() => {
    resetSelfReflectionStoreForTests();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('isolates reflections per conversation, evicts FIFO at 6, promotes keys, notifies, and clears', () => {
    const listener = vi.fn();
    const unsub = subscribeSelfReflections(listener);

    addSelfReflections(['the tool call must rule 1', 'the tool call must rule 2'], '/c/alpha');
    addSelfReflections(['the tool call must beta rule'], '/c/beta');

    expect(getSelfReflections('/c/alpha')).toEqual(['the tool call must rule 1', 'the tool call must rule 2']);
    expect(getSelfReflections('/c/beta')).toEqual(['the tool call must beta rule']);
    expect(listener).toHaveBeenCalledTimes(2);

    addSelfReflections(
      [
        'the tool call must rule 3',
        'the tool call must rule 4',
        'the tool call must rule 5',
        'the tool call must rule 6',
        'the tool call must rule 7',
      ],
      '/c/alpha',
    );
    expect(getSelfReflections('/c/alpha')).toEqual([
      'the tool call must rule 2',
      'the tool call must rule 3',
      'the tool call must rule 4',
      'the tool call must rule 5',
      'the tool call must rule 6',
      'the tool call must rule 7',
    ]);

    // Promote /app -> /app/123
    addSelfReflections(['the tool call must draft rule'], '/app');
    promoteSelfReflectionsConversation('/app', '/app/123');
    expect(getSelfReflections('/app')).toEqual([]);
    expect(getSelfReflections('/app/123')).toEqual(['the tool call must draft rule']);

    clearSelfReflections('/c/beta');
    expect(getSelfReflections('/c/beta')).toEqual([]);
    expect(getSelfReflections('/c/alpha')).toHaveLength(6);

    unsub();
  });

  it('persists to chrome.storage.local and merges with pre-hydration entries on hydrateSelfReflections()', async () => {
    backing[STORAGE_KEY] = {
      '/c/one': ['the tool call must persisted rule'],
    };

    // Add an in-memory rule before hydration resolves
    addSelfReflections(['the tool call must pre-hydration rule'], '/c/one');
    await hydrateSelfReflections();

    const merged = getSelfReflections('/c/one');
    expect(merged).toContain('the tool call must persisted rule');
    expect(merged).toContain('the tool call must pre-hydration rule');
    expect(chrome.storage.local.get).toHaveBeenCalledWith(STORAGE_KEY);
    expect(chrome.storage.local.set).toHaveBeenCalled();
  });

  it('syncs added and cleared rules across bundles via chrome.storage.onChanged', () => {
    const listener = vi.fn();
    const unsub = subscribeSelfReflections(listener);
    expect(storageListeners).toHaveLength(1);

    storageListeners[0]!(
      {
        [STORAGE_KEY]: {
          newValue: {
            '/c/sync': { rules: ['the tool call must sync across bundles'], updatedAt: 100 },
          },
        },
      },
      'local',
    );
    expect(getSelfReflections('/c/sync')).toEqual(['the tool call must sync across bundles']);
    expect(listener).toHaveBeenCalledTimes(1);

    // Repeating identical payload does not trigger duplicate notifications
    storageListeners[0]!(
      {
        [STORAGE_KEY]: {
          newValue: {
            '/c/sync': { rules: ['the tool call must sync across bundles'], updatedAt: 100 },
          },
        },
      },
      'local',
    );
    expect(listener).toHaveBeenCalledTimes(1);

    // Clearing in another bundle removes local cache and notifies listeners
    storageListeners[0]!({ [STORAGE_KEY]: { newValue: {} } }, 'local');
    expect(getSelfReflections('/c/sync')).toEqual([]);
    expect(listener).toHaveBeenCalledTimes(2);

    unsub();
    resetSelfReflectionStoreForTests();
    expect(storageListeners).toHaveLength(0);
  });
});

describe('instructions generation & InstructionManager self-reflections card', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    resetSelfReflectionStoreForTests();
    resetInstructionsSyncForTests();
    window.history.replaceState({}, '', '/c/inst-test');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useAppState.setState({
      availableTools: SAMPLE_TOOLS,
      enabledTools: new Set(['dreamwalk.sh']),
      isLoadingEnablement: false,
      enablementError: null,
      serverInfo: null,
      preferences: { ...initialUserPreferences, promptMode: 'compact' },
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    resetInstructionsSyncForTests();
    resetSelfReflectionStoreForTests();
    delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  });

  it('produces zero diff when selfReflections is omitted or empty, and renders LEARNED RULES when non-empty within 950 tokens', () => {
    const baseCompact = generateInstructionsCompact(SAMPLE_TOOLS, undefined, false, 'unix', 'chatgpt.com', false);
    const emptyCompact = generateInstructionsCompact(SAMPLE_TOOLS, undefined, false, 'unix', 'chatgpt.com', false, []);
    expect(emptyCompact).toBe(baseCompact);

    const baseJson = generateInstructionsJson(SAMPLE_TOOLS, undefined, false, 'unix', 'chatgpt.com', false);
    const emptyJson = generateInstructionsJson(SAMPLE_TOOLS, undefined, false, 'unix', 'chatgpt.com', false, []);
    expect(emptyJson).toBe(baseJson);

    const rules = ['the tool call must pass valid JSON', 'the tool call must close @@DW_END'];
    const withRulesCompact = generateInstructionsCompact(
      SAMPLE_TOOLS,
      undefined,
      false,
      'unix',
      'chatgpt.com',
      false,
      rules,
    );
    expect(withRulesCompact).toContain('LEARNED RULES (SELF-REFLECTION)');
    expect(withRulesCompact).toContain('- [SELF-REFLECTION]: the tool call must pass valid JSON');
    expect(withRulesCompact).toContain('- [SELF-REFLECTION]: the tool call must close @@DW_END');

    const withRulesJson = generateInstructionsJson(SAMPLE_TOOLS, undefined, false, 'unix', 'chatgpt.com', false, rules);
    expect(withRulesJson).toContain('LEARNED RULES (SELF-REFLECTION)');
    expect(withRulesJson).toContain('- [SELF-REFLECTION]: the tool call must pass valid JSON');

    // Token budget guard: fill catalog + 6 max-length reflections, verify oldest dropped to stay <= 950 tokens
    const bigCatalog = [
      ...SAMPLE_TOOLS,
      ...Array.from({ length: 40 }, (_, i) => ({
        name: `ext.op_${i}`,
        description: `Operation ${i} description`,
        schema: JSON.stringify({ type: 'object', properties: { id: { type: 'string' } } }),
      })),
    ];
    const maxRules = Array.from({ length: 6 }, (_, i) => `rule-${i + 1} ${'x'.repeat(145)}`);
    const budgeted = generateInstructionsCompact(bigCatalog, undefined, false, 'unix', 'chatgpt.com', false, maxRules);
    expect(estimatePromptTokens(budgeted)).toBeLessThanOrEqual(950);
    // If any rule had to be dropped, oldest drops before newest
    if (!budgeted.includes('rule-1 ')) {
      expect(budgeted).toContain('rule-6 ');
    }
  });

  it('updates instructionsService reactively on add/clear/conversation switch', () => {
    ensureInstructionsSync();
    const sigBefore = computeInstructionsInputSignature();
    expect(buildCurrentInstructions()).not.toContain('LEARNED RULES (SELF-REFLECTION)');
    expect(buildCompactInstructions()).not.toContain('LEARNED RULES (SELF-REFLECTION)');

    addSelfReflections(['the tool call must always quote paths']);
    const sigAfter = computeInstructionsInputSignature();
    expect(sigAfter).not.toBe(sigBefore);
    expect(instructionsState.instructions).toContain('LEARNED RULES (SELF-REFLECTION)');
    expect(instructionsState.instructions).toContain('- [SELF-REFLECTION]: the tool call must always quote paths');
    expect(buildCompactInstructions()).toContain('- [SELF-REFLECTION]: the tool call must always quote paths');

    // Switching conversation syncs rules for the new conversation
    window.history.replaceState({}, '', '/c/other-conv');
    syncInstructionsForConversation();
    expect(instructionsState.instructions).not.toContain('always quote paths');

    window.history.replaceState({}, '', '/c/inst-test');
    syncInstructionsForConversation();
    expect(instructionsState.instructions).toContain('always quote paths');

    clearSelfReflections();
    expect(instructionsState.instructions).not.toContain('LEARNED RULES (SELF-REFLECTION)');
  });

  it('renders Self-Reflections (N/6) card below Instructions with list items and Clear button', async () => {
    const adapter = {
      insertTextIntoInput: vi.fn(),
      supportsFileUpload: () => false,
      attachFile: vi.fn(),
    };

    await act(async () => {
      root.render(React.createElement(InstructionManager, { adapter, tools: SAMPLE_TOOLS }));
    });

    expect(container.textContent).toContain('Self-Reflections (0/6)');
    expect(container.textContent).toContain('No self-reflections recorded for this conversation');
    const clearBtn = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Clear');
    expect(clearBtn).toBeTruthy();
    expect(clearBtn!.disabled).toBe(true);

    // Add rules and verify card updates and sits below Instructions
    await act(async () => {
      addSelfReflections(['the tool call must supply numeric timeout_ms', 'the tool call must escape double quotes']);
    });

    expect(container.textContent).toContain('Self-Reflections (2/6)');
    const list = container.querySelector('ul[aria-label="Learned self-reflections"]');
    expect(list).not.toBeNull();
    const items = Array.from(list!.querySelectorAll('li')).map(li => li.textContent?.trim());
    expect(items).toEqual([
      expect.stringContaining('the tool call must supply numeric timeout_ms'),
      expect.stringContaining('the tool call must escape double quotes'),
    ]);
    // Uses <ul><li>, not <pre>
    expect(list!.closest('pre')).toBeNull();

    // Order check: Instructions card appears before Self-Reflections card in DOM
    const html = container.innerHTML;
    expect(html.indexOf('Instructions')).toBeLessThan(html.indexOf('Self-Reflections (2/6)'));

    // Click Clear -> empties list and refreshes instructions preview
    const enabledClear = Array.from(container.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Clear');
    expect(enabledClear!.disabled).toBe(false);
    await act(async () => {
      enabledClear!.click();
    });

    expect(container.textContent).toContain('Self-Reflections (0/6)');
    expect(container.textContent).toContain('No self-reflections recorded for this conversation');
    expect(instructionsState.instructions).not.toContain('LEARNED RULES (SELF-REFLECTION)');
  });
});

describe('self-reflection-recovery DOM extraction, observer, and end-to-end loops', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('File', NodeFile);
    document.body.innerHTML = '';
    window.history.replaceState({}, '', '/c/recovery-test');
    resetSelfReflectionStoreForTests();
    resetRecoveryState();
    resetParseErrorState();
    armAutomationSession();
    useAppState.setState({
      availableTools: SAMPLE_TOOLS,
      enabledTools: new Set(['dreamwalk.sh']),
      serverInfo: null,
      preferences: {
        ...initialUserPreferences,
        autoExecute: true,
        autoInsert: true,
        autoSubmit: true,
        autoExecuteDelay: 0,
        autoInsertDelay: 0,
        autoSubmitDelay: 0,
      },
    });
  });

  afterEach(() => {
    document.body.innerHTML = '';
    disarmAutomationSession();
    resetRecoveryState();
    resetParseErrorState();
    resetSelfReflectionStoreForTests();
    resultArtifacts.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('extractTurnProseLines breaks lines on block tags and skips excluded/hidden regions while extractTurnVisibleTextForDrift keeps visible <pre>', () => {
    const turn = createAssistantTurn(`
      <p>[SELF-REFLECTION]: the tool call must pass JSON args.</p>
      <div>Line one<br>Line two</div>
      <ul><li>[SELF-REFLECTION]: the tool call must check schema.</li></ul>
      <pre>@@DW_CALL ABC234 {"id":1,"tool":"sample.echo"}</pre>
      <div class="function-block">[SELF-REFLECTION]: ignored card</div>
      <div class="function-results-panel">[SELF-REFLECTION]: ignored results</div>
      <div data-dw-card-host>[SELF-REFLECTION]: ignored host</div>
      <div data-dreamwalk-ui>[SELF-REFLECTION]: ignored ui</div>
      <div id="mcp-popover-portal">[SELF-REFLECTION]: ignored portal</div>
      <p style="display: none">[SELF-REFLECTION]: ignored hidden</p>
    `);

    const prose = extractTurnProseLines(turn);
    expect(prose).toContain('[SELF-REFLECTION]: the tool call must pass JSON args.');
    expect(prose).toContain('Line one\nLine two');
    expect(prose).toContain('[SELF-REFLECTION]: the tool call must check schema.');
    expect(prose).not.toContain('@@DW_CALL ABC234');
    expect(prose).not.toContain('ignored card');
    expect(prose).not.toContain('ignored results');
    expect(prose).not.toContain('ignored host');
    expect(prose).not.toContain('ignored ui');
    expect(prose).not.toContain('ignored portal');
    expect(prose).not.toContain('ignored hidden');

    const driftText = extractTurnVisibleTextForDrift(turn);
    expect(driftText).toContain('@@DW_CALL ABC234');
    expect(driftText).not.toContain('ignored card');
    expect(driftText).not.toContain('ignored hidden');
  });

  it('SelfReflectionObserver waits for a new turn before clearing awaitingReflection and announces plain-text unparsed tool call once', async () => {
    const oldTurn = createAssistantTurn('<p>Old assistant reply before failure.</p>');
    markAwaitingReflection();
    expect(isAwaitingReflection()).toBe(true);

    const domHolder: { cb: (() => void) | null } = { cb: null };
    const observer = new SelfReflectionObserver({
      settleDebounceMs: 50,
      isHostBusy: () => false,
      subscribeDom: cb => {
        domHolder.cb = () => cb({} as never);
        return () => {
          domHolder.cb = null;
        };
      },
    });
    observer.start();

    try {
      // Trigger settle while ONLY the old baseline turn is present -> must NOT clear awaitingReflection
      domHolder.cb?.();
      await vi.advanceTimersByTimeAsync(100);
      expect(isAwaitingReflection()).toBe(true);

      // (a) Settled turn with ONLY reflection prose clears awaitingReflection and saves reflection
      const received: CustomEvent[] = [];
      const onComplete = (ev: Event) => received.push(ev as CustomEvent);
      document.addEventListener('mcp:tool-execution-complete', onComplete);
      try {
        createAssistantTurn('<p>[SELF-REFLECTION]: the tool call must wrap calls in ~~~text fences.</p>');
        domHolder.cb?.();
        await vi.advanceTimersByTimeAsync(100);

        expect(isAwaitingReflection()).toBe(false);
        expect(getSelfReflections()).toEqual(['the tool call must wrap calls in ~~~text fences.']);
        expect(received).toHaveLength(0);

        // (b) Subsequent settled turn with unparsed plain-text tool call dispatches recovery 1/3,
        // re-arms awaitingReflection, and does NOT double-announce on a second settle
        createAssistantTurn('<p>{"id":1,"tool":"sample.echo","args":{"message":"hi"}}</p>');
        domHolder.cb?.();
        await vi.advanceTimersByTimeAsync(100);

        expect(received).toHaveLength(1);
        expect(received[0].detail.diagnosis).toBe('plain_text_unparsed');
        expect(received[0].detail.result).toContain('[TOOL CALL FAILURE — AUTO RECOVERY 1/3]');
        expect(isAwaitingReflection()).toBe(true);

        domHolder.cb?.();
        await vi.advanceTimersByTimeAsync(100);
        expect(received).toHaveLength(1);
      } finally {
        document.removeEventListener('mcp:tool-execution-complete', onComplete);
      }
    } finally {
      observer.stop();
      oldTurn.remove();
    }
  });

  it('SelfReflectionObserver skips incomplete Google AI Mode blocks and quoted .AdmSkc/aside calls', async () => {
    const domHolder: { cb: (() => void) | null } = { cb: null };
    const observer = new SelfReflectionObserver({
      settleDebounceMs: 50,
      isHostBusy: () => false,
      subscribeDom: cb => {
        domHolder.cb = () => cb({} as never);
        return () => {
          domHolder.cb = null;
        };
      },
    });
    const received: CustomEvent[] = [];
    const onComplete = (ev: Event) => received.push(ev as CustomEvent);
    document.addEventListener('mcp:tool-execution-complete', onComplete);
    observer.start();
    try {
      const turn = createAssistantTurn(
        '<div class="AdmSkc"><pre>@@DW_CALL QWE234 {"id":1,"tool":"sample.echo"}</pre></div>' +
          '<aside><pre>@@DW_CALL QWE234 {"id":2,"tool":"sample.echo"}</pre></aside>' +
          '<div class="aiModeUiCodeBlock__Container" data-complete="false"><pre><code>{"id":3,"tool":"sample.echo","args":{}}</code></pre></div>',
      );
      domHolder.cb?.();
      await vi.advanceTimersByTimeAsync(100);
      expect(received).toHaveLength(0);

      // Once data-complete flips true and a .function-block card renders, observer stays silent.
      turn.querySelector('.aiModeUiCodeBlock__Container')!.setAttribute('data-complete', 'true');
      const card = document.createElement('div');
      card.className = 'function-block';
      turn.append(card);
      domHolder.cb?.();
      await vi.advanceTimersByTimeAsync(100);
      expect(received).toHaveLength(0);
    } finally {
      document.removeEventListener('mcp:tool-execution-complete', onComplete);
      observer.stop();
    }
  });

  it('tracks streak, 3-retry cap, flushPendingSelfReflectionsFromLatestTurn, and reset helpers', () => {
    expect(getRecoveryStreak()).toBe(0);
    expect(isRecoveryCapped()).toBe(false);

    expect(consumeRecoveryAttempt()).toBe(1);
    expect(consumeRecoveryAttempt()).toBe(2);
    expect(consumeRecoveryAttempt()).toBe(3);
    expect(isRecoveryCapped()).toBe(true);
    expect(consumeRecoveryAttempt()).toBeNull();

    // Fast tool failure before 500ms observer debounce: synchronous flush captures new turn reflection
    createAssistantTurn('<p>First turn</p>');
    markAwaitingReflection();
    createAssistantTurn('<p>[SELF-REFLECTION]: the tool call must send string message.</p>');
    const flushed = flushPendingSelfReflectionsFromLatestTurn();
    expect(flushed).toEqual(['the tool call must send string message.']);
    expect(isAwaitingReflection()).toBe(false);

    resetRecoveryStreak();
    expect(getRecoveryStreak()).toBe(0);
    expect(isRecoveryCapped()).toBe(false);
    // Saved reflections survive streak reset
    expect(getSelfReflections()).toEqual(['the tool call must send string message.']);
  });

  it('AutomationService appends recovery prompt on red error, coalesces two failures in one turn, caps on 4th turn, respects excluded codes, resets on success, and handles autoSubmit:false', async () => {
    const insertText = vi.fn(async (_text: string) => true);
    const submitForm = vi.fn(async () => true);
    const addNotification = vi.fn();
    const plugin: Record<string, unknown> = { name: 'TestAdapter', insertText, submitForm };

    let currentAutoSubmit = true;
    vi.spyOn(useAppState, 'subscribe').mockReturnValue(() => {});
    vi.spyOn(useAppState, 'getState').mockImplementation(
      () =>
        ({
          availableTools: SAMPLE_TOOLS,
          enabledTools: new Set(['dreamwalk.sh']),
          isToolEnabled: (name: string) => name === 'dreamwalk.sh',
          serverInfo: null,
          preferences: {
            ...initialUserPreferences,
            autoExecute: true,
            autoInsert: true,
            autoSubmit: currentAutoSubmit,
            autoExecuteDelay: 0,
            autoInsertDelay: 0,
            autoSubmitDelay: 0,
          },
          addNotification,
          lastAdapterError: null,
          getActiveAdapter: () => ({ status: 'active', plugin }),
        }) as any,
    );

    const service = AutomationService.getInstance();
    service.cleanup();
    (service as any).resultDedup = new ResultDedup();
    await service.initialize();
    armAutomationSession();

    try {
      // Excluded security/manual pause error codes must NOT inject recovery prompt or bump streak
      for (const code of [
        'approval_required',
        'policy_denied',
        'duplicate_repeat',
        'auto_run_denied',
        'awaiting_manual_start',
      ]) {
        document.dispatchEvent(
          new CustomEvent('mcp:tool-execution-complete', {
            detail: {
              callId: `excl-${code}`,
              functionName: 'sample.fail',
              result: `Blocked by ${code}`,
              isError: true,
              errorCode: code,
              isAutomated: true,
            },
          }),
        );
      }
      await vi.advanceTimersByTimeAsync(1000);
      expect(getRecoveryStreak()).toBe(0);
      for (const [text] of insertText.mock.calls) {
        expect(String(text)).not.toContain('[TOOL CALL FAILURE — AUTO RECOVERY');
      }
      insertText.mockClear();
      submitForm.mockClear();

      // Turn 1: two red failures in the same turn -> coalesced single recovery prompt & streak === 1
      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: {
            callId: 't1-1',
            functionName: 'sample.fail',
            result: 'First failure',
            isError: true,
            errorCode: 'tool_result_error',
            isAutomated: true,
          },
        }),
      );
      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: {
            callId: 't1-2',
            functionName: 'sample.fail',
            result: 'Second failure',
            isError: true,
            errorCode: 'tool_result_error',
            isAutomated: true,
          },
        }),
      );
      await vi.advanceTimersByTimeAsync(2500);
      expect(getRecoveryStreak()).toBe(1);
      const t1Payloads = insertText.mock.calls.map(c => String(c[0]));
      expect(t1Payloads.filter(p => p.includes('[TOOL CALL FAILURE — AUTO RECOVERY 1/3]'))).toHaveLength(1);
      expect(submitForm).toHaveBeenCalledTimes(1);

      // Model replies with a reflection BEFORE fast failure on turn 2
      createAssistantTurn('<p>[SELF-REFLECTION]: the tool call must pass valid JSON parameters.</p>');
      insertText.mockClear();
      submitForm.mockClear();

      // Turn 2: automated duplicate_completed -> eligible recovery 2/3, includes accumulated reflection
      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: {
            callId: 't2-1',
            functionName: 'sample.echo',
            result: 'Duplicate completed',
            isError: true,
            errorCode: 'duplicate_completed',
            isAutomated: true,
          },
        }),
      );
      await vi.advanceTimersByTimeAsync(2500);
      expect(getRecoveryStreak()).toBe(2);
      const t2Text = insertText.mock.calls.map(c => String(c[0])).join('\n');
      expect(t2Text).toContain('[TOOL CALL FAILURE — AUTO RECOVERY 2/3]');
      expect(t2Text).toContain('the tool call must pass valid JSON parameters.');

      // Turn 3: automated duplicate_unknown -> recovery 3/3
      insertText.mockClear();
      submitForm.mockClear();
      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: {
            callId: 't3-1',
            functionName: 'sample.echo',
            result: 'Duplicate unknown',
            isError: true,
            errorCode: 'duplicate_unknown',
            isAutomated: true,
          },
        }),
      );
      await vi.advanceTimersByTimeAsync(2500);
      expect(getRecoveryStreak()).toBe(3);
      expect(insertText.mock.calls.map(c => String(c[0])).join('\n')).toContain(
        '[TOOL CALL FAILURE — AUTO RECOVERY 3/3]',
      );

      // Turn 4: capped -> halts auto-submit and notifies user
      insertText.mockClear();
      submitForm.mockClear();
      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: {
            callId: 't4-1',
            functionName: 'sample.fail',
            result: 'Fourth failure',
            isError: true,
            errorCode: 'tool_result_error',
            isAutomated: true,
          },
        }),
      );
      await vi.advanceTimersByTimeAsync(2500);
      expect(submitForm).not.toHaveBeenCalled();
      expect(addNotification).toHaveBeenCalled();

      // Successful tool call resets streak while keeping reflections
      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: {
            callId: 'ok-1',
            functionName: 'sample.echo',
            result: 'Success!',
            isError: false,
            isAutomated: true,
          },
        }),
      );
      await vi.advanceTimersByTimeAsync(1000);
      expect(getRecoveryStreak()).toBe(0);
      expect(getSelfReflections()).toContain('the tool call must pass valid JSON parameters.');

      // Manual rerun of duplicate_completed (isAutomated: false) does NOT trigger recovery
      insertText.mockClear();
      submitForm.mockClear();
      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: {
            callId: 'man-dup',
            functionName: 'sample.echo',
            result: 'Duplicate completed',
            isError: true,
            errorCode: 'duplicate_completed',
            isAutomated: false,
          },
        }),
      );
      await vi.advanceTimersByTimeAsync(1000);
      expect(getRecoveryStreak()).toBe(0);
      expect(insertText.mock.calls.map(c => String(c[0])).join('\n')).not.toContain(
        '[TOOL CALL FAILURE — AUTO RECOVERY',
      );

      // autoSubmit: false inserts recovery prompt without submitting, keeps awaitingReflection armed
      currentAutoSubmit = false;
      insertText.mockClear();
      submitForm.mockClear();
      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: {
            callId: 'nosub-1',
            functionName: 'sample.fail',
            result: 'Fail with autoSubmit off',
            isError: true,
            errorCode: 'tool_result_error',
            isAutomated: true,
          },
        }),
      );
      await vi.advanceTimersByTimeAsync(2500);
      expect(insertText).toHaveBeenCalledTimes(1);
      expect(String(insertText.mock.calls[0][0])).toContain('[TOOL CALL FAILURE — AUTO RECOVERY 1/3]');
      expect(submitForm).not.toHaveBeenCalled();
      expect(isAwaitingReflection()).toBe(true);
    } finally {
      service.cleanup();
    }
  });

  it('triggers yellow stalled_stream recovery via createStalledIndicator and yellow parse errors via announceUnrunnableBlock', () => {
    const received: CustomEvent[] = [];
    const onComplete = (ev: Event) => received.push(ev as CustomEvent);
    document.addEventListener('mcp:tool-execution-complete', onComplete);

    try {
      const turn = createAssistantTurn('<pre>incomplete call</pre>');
      const block = document.createElement('div');
      block.className = 'function-block function-loading';
      block.setAttribute('data-block-id', 'stall-1');
      turn.appendChild(block);

      createStalledIndicator('stall-1', block, true);
      expect(received.some(e => e.detail.diagnosis === 'stalled_stream')).toBe(true);
      clearStalledIndicator('stall-1', block);

      resetRecoveryState();
      received.length = 0;
      for (const reason of ['invalid_header', 'invalid_jsonl', 'split_fence'] as const) {
        const res = announceUnrunnableBlock({
          cardId: `pe-${reason}`,
          message: `Parse snag ${reason}`,
          reason,
          hostIsBusy: false,
        });
        expect(res.status).toBe('dispatched');
        expect(res.text).toContain('[TOOL CALL FAILURE — AUTO RECOVERY');
      }
      expect(received).toHaveLength(3);
    } finally {
      document.removeEventListener('mcp:tool-execution-complete', onComplete);
    }
  });

  it('puts recovery prompt inside insertReceipt on file-attached path', async () => {
    const attachFile = vi.fn(async (_file: File) => true);
    const insertText = vi.fn(async (_text: string) => true);
    const submitForm = vi.fn(async () => true);
    const plugin: Record<string, unknown> = {
      name: 'AttachAdapter',
      insertText,
      submitForm,
      attachFile,
    };

    vi.spyOn(useAppState, 'subscribe').mockReturnValue(() => {});
    vi.spyOn(useAppState, 'getState').mockReturnValue({
      availableTools: SAMPLE_TOOLS,
      enabledTools: new Set(['dreamwalk.sh']),
      isToolEnabled: (name: string) => name === 'dreamwalk.sh',
      serverInfo: null,
      preferences: {
        ...initialUserPreferences,
        autoExecute: true,
        autoInsert: true,
        autoSubmit: true,
        autoExecuteDelay: 0,
        autoInsertDelay: 0,
        autoSubmitDelay: 0,
      },
      addNotification: vi.fn(),
      lastAdapterError: null,
      getActiveAdapter: () => ({ status: 'active', plugin }),
    } as any);

    const service = AutomationService.getInstance();
    service.cleanup();
    (service as any).resultDedup = new ResultDedup();
    await service.initialize();
    armAutomationSession();

    try {
      document.dispatchEvent(
        new CustomEvent('mcp:tool-execution-complete', {
          detail: {
            callId: 'attach-err-1',
            functionName: 'sample.fail',
            result: `Error payload:\n${'e'.repeat(30_000)}`,
            isError: true,
            errorCode: 'tool_result_error',
            isAutomated: true,
          },
        }),
      );
      await vi.advanceTimersByTimeAsync(1000);
      expect(attachFile).toHaveBeenCalledTimes(1);
      expect(insertText).toHaveBeenCalledTimes(1);
      expect(String(insertText.mock.calls[0][0])).toContain('[TOOL CALL FAILURE — AUTO RECOVERY 1/3]');
      expect(String(insertText.mock.calls[0][0])).toContain('[SELF-REFLECTION]: the tool call must');
    } finally {
      service.cleanup();
    }
  });

  it('Flaw 2: SelfReflectionObserver ignores valid @@DW_CALL envelopes inside <pre> whose outer fence was stripped', async () => {
    const domHolder: { cb: (() => void) | null } = { cb: null };
    const observer = new SelfReflectionObserver({
      settleDebounceMs: 50,
      isHostBusy: () => false,
      subscribeDom: cb => {
        domHolder.cb = () => cb({} as never);
        return () => {
          domHolder.cb = null;
        };
      },
    });
    const received: CustomEvent[] = [];
    const onComplete = (ev: Event) => received.push(ev as CustomEvent);
    document.addEventListener('mcp:tool-execution-complete', onComplete);
    observer.start();
    try {
      const turn = createAssistantTurn(
        '<pre><code>@@DW_CALL AB23CD {"id":21,"tool":"sample.echo","message":"hi"}\n@@DW_END AB23CD 21</code></pre>',
      );
      expect(extractTurnVisibleTextForDrift(turn)).not.toContain('@@DW_CALL');
      domHolder.cb?.();
      await vi.advanceTimersByTimeAsync(100);
      expect(received).toHaveLength(0);
    } finally {
      document.removeEventListener('mcp:tool-execution-complete', onComplete);
      observer.stop();
    }
  });

  it('Flaw 2: SelfReflectionObserver suppresses plain_text_unparsed while deliveryPending is true', async () => {
    const domHolder: { cb: (() => void) | null } = { cb: null };
    const observer = new SelfReflectionObserver({
      settleDebounceMs: 50,
      isHostBusy: () => false,
      isDeliveryPending: () => true,
      subscribeDom: cb => {
        domHolder.cb = () => cb({} as never);
        return () => {
          domHolder.cb = null;
        };
      },
    } as any);
    const received: CustomEvent[] = [];
    const onComplete = (ev: Event) => received.push(ev as CustomEvent);
    document.addEventListener('mcp:tool-execution-complete', onComplete);
    observer.start();
    try {
      createAssistantTurn('<p>@@DW_CALL AB23CD {"id":22,"tool":"sample.echo"}<br>@@DW_END AB23CD 22</p>');
      domHolder.cb?.();
      await vi.advanceTimersByTimeAsync(100);
      expect(received).toHaveLength(0);
    } finally {
      document.removeEventListener('mcp:tool-execution-complete', onComplete);
      observer.stop();
    }
  });
});
