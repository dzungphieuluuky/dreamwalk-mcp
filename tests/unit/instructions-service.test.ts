// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildCurrentInstructions,
  ensureInstructionsSync,
  getCurrentInstructions,
  instructionsState,
  resetInstructionsSyncForTests,
  resolveInstructionsForAction,
} from '../../pages/content/src/components/sidebar/Instructions/instructionsService';
import {
  INDEX_NAMES_ONLY_THRESHOLD,
  estimatePromptTokens,
  generateInstructionsCompact,
  generateInstructionsJson,
} from '../../pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact';
import { parseLiteralDirect } from '../../pages/content/src/render_prescript/src/parser/literalCommand';
import { useAppState } from '../../pages/content/src/stores/appState';
import { initialUserPreferences } from '../../pages/content/src/stores/appState';

function extractDwCallBlocks(text: string): string[] {
  return [...text.matchAll(/^~~~text\n([\s\S]*?)\n~~~$/gm)].map(m => m[1]!);
}

describe('instructionsService (sidebar-independent instructions)', () => {
  beforeEach(() => {
    resetInstructionsSyncForTests();
    useAppState.setState({
      availableTools: [],
      enabledTools: new Set(),
      isLoadingEnablement: false,
      enablementError: null,
    });
    useAppState.setState({
      preferences: { ...initialUserPreferences },
    });
    useAppState.setState({
      serverInfo: null,
    });
  });

  it('generates compact instructions without Sidebar or InstructionManager mounted', () => {
    useAppState.setState({
      availableTools: [
        {
          name: 'start_process',
          description: 'Run a shell command',
          input_schema: { type: 'object', properties: { command: { type: 'string' } } },
        },
      ],
      enabledTools: new Set(['start_process']),
    });

    const text = getCurrentInstructions();
    expect(text).toContain('# How to call the tools');
    expect(text).toContain('start_process');
    expect(text).toContain('catalog:');
    expect(instructionsState.instructions).toBe(text);
  });

  it('refreshes the catalog only when a compatible read and edit pair is available for Hashline', () => {
    ensureInstructionsSync();
    const path = { type: 'string' };
    const read = { path, hashline: { type: 'boolean' } };
    const edit = { path, mode: { type: 'string', enum: ['replace', 'hashline'] }, snapshot: path, patch: path };
    const update = (reader: object, editor: object) => {
      const availableTools = Object.entries({ read: reader, edit: editor, sh: { command: path } }).map(
        ([name, properties]) => ({
          name: 'dreamwalk.' + name,
          description: name,
          input_schema: { type: 'object', properties },
        }),
      );
      useAppState.setState({ availableTools, enabledTools: new Set(availableTools.map(tool => tool.name)) });
      return instructionsState.instructions;
    };
    const legacy = update({ path }, { path });
    expect(legacy).toContain('@@DW_PART');
    expect(legacy).toContain('"mode":"hashline"');
    const modern = update(read, edit);
    expect(modern).toContain('"hashline":true');
    expect(modern).toMatch(/@@DW_PART \w+ patch/);
    expect(modern.match(/catalog:\w+/)?.[0]).not.toBe(legacy.match(/catalog:\w+/)?.[0]);
    expect(update({ path }, { path })).toBe(legacy);
  });

  it('reactively updates instructionsState on tool, enablement, promptMode, and customInstructions changes', () => {
    ensureInstructionsSync();
    expect(instructionsState.instructions).toContain('# No tools available');

    useAppState.setState({
      availableTools: [
        { name: 'start_process', description: 'Run a shell command', input_schema: { type: 'object' } },
        { name: 'other.tool', description: 'Filtered tool', input_schema: { type: 'object' } },
      ],
      enabledTools: new Set(['other.tool']),
    });
    expect(instructionsState.instructions).toContain('catalog:9084fbcc · 0 tools');

    // Enable start_process
    useAppState.setState({
      enabledTools: new Set(['start_process', 'other.tool']),
    });
    expect(instructionsState.instructions).toContain('Run a shell command');
    expect(instructionsState.instructions).toContain('· 1 tools');

    // Switch promptMode to full (JSON generator)
    useAppState.setState({
      preferences: {
        ...useAppState.getState().preferences,
        promptMode: 'full',
      },
    });
    expect(instructionsState.instructions).toContain('[Dreamwalk Operational Instructions]');

    // Enable custom instructions
    useAppState.setState({
      preferences: {
        ...useAppState.getState().preferences,
        customInstructionsEnabled: true,
        customInstructions: 'Always answer concisely.',
      },
    });
    expect(instructionsState.instructions).toContain('Always answer concisely.');
  });

  it('preserves manual edits in instructionsState across unrelated store updates', () => {
    useAppState.setState({
      availableTools: [{ name: 'start_process', description: 'Run a shell command', input_schema: { type: 'object' } }],
      enabledTools: new Set(['start_process']),
    });
    ensureInstructionsSync();

    instructionsState.setInstructions('manual user edit');
    // Unrelated state updates should not overwrite manual edit
    useAppState.setState({ isExecuting: true });
    useAppState.setState({ activeModal: 'settings' });
    expect(instructionsState.instructions).toBe('manual user edit');

    // Actual input change regenerates
    useAppState.setState({
      availableTools: [{ name: 'start_process', description: 'Updated description', input_schema: { type: 'object' } }],
    });
    expect(instructionsState.instructions).toContain('Updated description');
    expect(instructionsState.instructions).not.toBe('manual user edit');
  });

  it('resolveInstructionsForAction waits briefly for tool enablement to finish loading', async () => {
    useAppState.setState({
      availableTools: [
        { name: 'start_process', description: 'Delayed shell runner', input_schema: { type: 'object' } },
      ],
      enabledTools: new Set(),
      isLoadingEnablement: true,
    });

    const listener = vi.fn();
    instructionsState.subscribe(listener);

    const promise = resolveInstructionsForAction(500);
    setTimeout(() => {
      useAppState.setState({
        enabledTools: new Set(['start_process']),
        isLoadingEnablement: false,
      });
    }, 20);

    const resolved = await promise;
    expect(resolved).toContain('Delayed shell runner');
    expect(resolved).toContain('# How to call the tools');
    expect(listener).toHaveBeenCalled();
  });

  it('buildCurrentInstructions normalizes legacy string schema field cleanly', () => {
    useAppState.setState({
      availableTools: [
        {
          name: 'start_process',
          description: 'Legacy schema tool',
          schema: '{"type":"object"}',
        } as any,
      ],
      enabledTools: new Set(['start_process']),
    });

    const text = buildCurrentInstructions();
    expect(text).toContain('Legacy schema tool');
    expect(text).toContain('· 1 tools');
  });

  it('keeps the same session sentinel and catalogHash across preference toggles and rotates on reset', () => {
    const extractSentinel = (text: string) => {
      const match = /@@DW_CALL ([A-HJ-NP-Z2-9]{6}) /.exec(text);
      expect(match?.[1]).toBeTruthy();
      return match![1];
    };
    const extractHash = (text: string) => {
      const match = /catalog:([0-9a-f]{8})/.exec(text);
      expect(match?.[1]).toBeTruthy();
      return match![1];
    };

    useAppState.setState({
      availableTools: [{ name: 'start_process', description: 'Run a shell command', input_schema: { type: 'object' } }],
      enabledTools: new Set(['start_process']),
    });
    ensureInstructionsSync();

    const compactText = getCurrentInstructions();
    const sentinel = extractSentinel(compactText);
    const hash = extractHash(compactText);

    // Switch promptMode to full
    useAppState.setState({
      preferences: {
        ...useAppState.getState().preferences,
        promptMode: 'full',
      },
    });
    const fullText = instructionsState.instructions;
    expect(extractSentinel(fullText)).toBe(sentinel);
    expect(extractHash(fullText)).toBe(hash);

    // Enable custom instructions
    useAppState.setState({
      preferences: {
        ...useAppState.getState().preferences,
        customInstructionsEnabled: true,
        customInstructions: 'Keep replies short.',
      },
    });
    const customText = instructionsState.instructions;
    expect(customText).toContain('Keep replies short.');
    expect(extractSentinel(customText)).toBe(sentinel);
    expect(extractHash(customText)).toBe(hash);

    // Switch back to compact
    useAppState.setState({
      preferences: {
        ...useAppState.getState().preferences,
        promptMode: 'compact',
      },
    });
    expect(extractSentinel(instructionsState.instructions)).toBe(sentinel);
    expect(extractHash(instructionsState.instructions)).toBe(hash);

    // Resetting instructions sync clears the cached session sentinel without changing catalogHash
    resetInstructionsSyncForTests();
    const afterReset = getCurrentInstructions();
    expect(extractSentinel(afterReset)).not.toBe(sentinel);
    expect(extractHash(afterReset)).toBe(hash);
  });

  it('produces PowerShell instructions for hostOs: windows in both compact and full prompt modes', () => {
    useAppState.setState({
      availableTools: [
        {
          name: 'start_process',
          description: 'Run a shell command',
          input_schema: { type: 'object', properties: { command: { type: 'string' } } },
        },
      ],
      enabledTools: new Set(['start_process']),
    });
    useAppState.setState({
      serverInfo: { name: 'win-server', version: '1.0.0', hostOs: 'windows' },
    });

    // compact mode
    useAppState.setState({
      preferences: { ...useAppState.getState().preferences, promptMode: 'compact' },
    });
    const compactText = buildCurrentInstructions();
    expect(compactText).toContain('PowerShell');
    expect(compactText).toContain('Windows PowerShell');
    expect(compactText).not.toContain('Write raw Bash');

    // full mode
    useAppState.setState({
      preferences: { ...useAppState.getState().preferences, promptMode: 'full' },
    });
    const fullText = buildCurrentInstructions();
    expect(fullText).toContain('[Dreamwalk Operational Instructions]');
    expect(fullText).toContain('PowerShell');
    expect(fullText).toContain('Windows PowerShell');
    expect(fullText).not.toContain('Write raw Bash');
  });

  it('injects default RTK instructions, updates examples, stays under budget, and refreshes catalogHash when rtkAvailable is true', () => {
    const coreTools = ['read', 'edit', 'sh'].map(name => ({
      name: `dreamwalk.${name}`,
      description: `${name} tool`,
      input_schema: {
        type: 'object',
        properties:
          name === 'sh'
            ? { command: { type: 'string' } }
            : name === 'read'
              ? { path: { type: 'string' } }
              : { path: { type: 'string' } },
      },
    }));
    const legacyTools = [
      {
        name: 'desktop.start_process',
        description: 'Run a shell command',
        input_schema: { type: 'object', properties: { command: { type: 'string' } } },
      },
    ];

    for (const [label, tools, maxCompactLen] of [
      ['core', coreTools, 1800],
      ['legacy', legacyTools, 1850],
    ] as const) {
      useAppState.setState({
        availableTools: tools,
        enabledTools: new Set(tools.map(t => t.name)),
      });

      for (const hostOs of ['unix', 'windows'] as const) {
        useAppState.setState({ serverInfo: { name: 'p', version: '1', hostOs, rtkAvailable: false } });
        useAppState.setState({ preferences: { ...useAppState.getState().preferences, promptMode: 'compact' } });
        const withoutRtk = buildCurrentInstructions();
        expect(withoutRtk, `${label}/${hostOs} off`).not.toContain('use `rtk` by default');

        useAppState.setState({ serverInfo: { name: 'p', version: '1', hostOs, rtkAvailable: true } });
        const compactRtk = buildCurrentInstructions();
        expect(compactRtk, `${label}/${hostOs} compact`).toContain('use `rtk` by default');
        expect(compactRtk, `${label}/${hostOs} bypass`).toContain('* RTK: use `rtk` by default.');
        expect(compactRtk, `${label}/${hostOs} example`).toMatch(/rtk (git|rg)/);
        expect(compactRtk.length, `${label}/${hostOs} len`).toBeLessThanOrEqual(maxCompactLen);
        expect(compactRtk.match(/catalog:[0-9a-f]{8}/)?.[0]).not.toBe(withoutRtk.match(/catalog:[0-9a-f]{8}/)?.[0]);

        useAppState.setState({ preferences: { ...useAppState.getState().preferences, promptMode: 'full' } });
        const fullRtk = buildCurrentInstructions();
        expect(fullRtk, `${label}/${hostOs} full`).toContain('use `rtk` by default');
        expect(fullRtk, `${label}/${hostOs} full bypass`).toContain('* RTK: use `rtk` by default.');
        expect(fullRtk.match(/catalog:[0-9a-f]{8}/)?.[0]).not.toBe(withoutRtk.match(/catalog:[0-9a-f]{8}/)?.[0]);
      }
    }
  });

  it('keeps compact prompt under 1000 estimated tokens across single-tool, core suite, and 60-tool catalogs', () => {
    expect(INDEX_NAMES_ONLY_THRESHOLD).toBe(12);
    const schema = JSON.stringify({ type: 'object', properties: { command: { type: 'string' } } });
    const singleShell = generateInstructionsCompact(
      [{ name: 'dreamwalk.sh', description: 'Run a shell command.', schema }],
      undefined,
      false,
      'unix',
      'chatgpt.com',
      true,
    );
    expect(estimatePromptTokens(singleShell)).toBeLessThan(1000);

    const coreSuite = [
      {
        name: 'dreamwalk.read',
        description: 'Read a file.',
        schema: JSON.stringify({
          type: 'object',
          properties: { path: { type: 'string' }, hashline: { type: 'boolean' } },
        }),
      },
      {
        name: 'dreamwalk.edit',
        description: 'Edit a file.',
        schema: JSON.stringify({
          type: 'object',
          properties: {
            path: { type: 'string' },
            mode: { type: 'string', enum: ['replace', 'hashline'] },
            snapshot: { type: 'string' },
            patch: { type: 'string' },
          },
        }),
      },
      { name: 'dreamwalk.sh', description: 'Run a shell command.', schema },
      {
        name: 'dreamwalk.search',
        description: 'Search files.',
        schema: JSON.stringify({ type: 'object', properties: { query: { type: 'string' } } }),
      },
    ];
    const corePrompt = generateInstructionsCompact(coreSuite, undefined, false, 'unix', 'chatgpt.com', true);
    expect(estimatePromptTokens(corePrompt)).toBeLessThan(1000);
    expect(corePrompt).toContain('PUT N.=M:');
    expect(corePrompt).toContain('use `rtk` by default');

    const providers = ['browser', 'github', 'slack', 'linear', 'postgres'];
    const largeCatalog = [...coreSuite];
    for (let i = 0; i < 56; i++) {
      const p = providers[i % providers.length];
      largeCatalog.push({
        name: `${p}.action_${i}_with_long_name`,
        description: `Perform ${p} action ${i} with extra verbose description text.`,
        schema: JSON.stringify({ type: 'object', properties: { id: { type: 'string' } } }),
      });
    }
    expect(largeCatalog.length).toBe(60);
    const largePrompt = generateInstructionsCompact(largeCatalog, undefined, false, 'unix', 'chatgpt.com', true);
    expect(estimatePromptTokens(largePrompt)).toBeLessThanOrEqual(950);
    expect(largePrompt).toContain('tool_lookup');
    expect(largePrompt).toContain('get_tool_schema');
    expect(largePrompt).toContain('browser');
    expect(largePrompt).toContain('github');
    // Prose dies first while names survive in names-only rung.
    expect(largePrompt).not.toContain('with extra verbose description text');
    expect(largePrompt).toContain('action_0_with_long_name');
    expect(largePrompt).toContain('action_55_with_long_name');
    expect(largePrompt).not.toContain('... +');

    const token = /@@DW_CALL ([A-HJ-NP-Z2-9]{6}) /.exec(largePrompt)?.[1];
    expect(token).toBeTruthy();
    const parsedCalls = extractDwCallBlocks(largePrompt).map(b => ({ raw: b, parsed: parseLiteralDirect(b) }));
    const lookupCall = parsedCalls.find(c => c.parsed.tool === 'tool_lookup');
    const schemaCall = parsedCalls.find(c => c.parsed.tool === 'get_tool_schema');
    expect(lookupCall?.parsed.complete).toBe(true);
    expect(lookupCall?.raw).toContain(`@@DW_CALL ${token} `);
    expect(schemaCall?.parsed.complete).toBe(true);
    expect(schemaCall?.raw).toContain(`@@DW_CALL ${token} `);
  });

  it('steps down the discovery-first budget ladder across core-only, small, medium, and huge catalogs', () => {
    const coreSuite = [
      {
        name: 'dreamwalk.read',
        description: 'Read a file.',
        schema: JSON.stringify({
          type: 'object',
          required: ['path'],
          properties: {
            path: { type: 'string', description: 'Path to file' },
            start: { type: 'integer', minimum: 1 },
            hashline: { type: 'boolean' },
          },
        }),
      },
      {
        name: 'dreamwalk.edit',
        description: 'Edit a file.',
        schema: JSON.stringify({
          type: 'object',
          required: ['path'],
          properties: {
            path: { type: 'string' },
            mode: { type: 'string', enum: ['replace', 'write', 'append', 'hashline'], default: 'replace' },
            snapshot: { type: 'string' },
            patch: { type: 'string' },
          },
        }),
      },
      {
        name: 'dreamwalk.sh',
        description: 'Run a shell command.',
        schema: JSON.stringify({
          type: 'object',
          required: ['command'],
          properties: { command: { type: 'string' } },
        }),
      },
      {
        name: 'dreamwalk.search',
        description: 'Search files.',
        schema: JSON.stringify({ type: 'object', properties: { query: { type: 'string' } } }),
      },
    ];

    // Core-only 3- and 4-tool suites emit NO tool_lookup / get_tool_schema examples.
    for (const suite of [coreSuite.slice(0, 3), coreSuite]) {
      const prompt = generateInstructionsCompact(suite, undefined, false, 'unix', 'chatgpt.com', true);
      expect(prompt).not.toContain('tool_lookup');
      expect(prompt).not.toContain('get_tool_schema');
    }

    // Small extra catalog (core + 3 external tools): includes grouped oneLiner (first sentence <=120 chars) + parseable examples sharing session token.
    const smallCatalog = [
      ...coreSuite,
      {
        name: 'jira.create_issue',
        description: 'Create a Jira issue ticket. Extra sentence omitted.',
        schema: JSON.stringify({ type: 'object', properties: { summary: { type: 'string' } } }),
      },
      {
        name: 'jira.get_issue',
        description: 'Fetch a Jira issue by key. Second sentence omitted.',
        schema: JSON.stringify({ type: 'object', properties: { key: { type: 'string' } } }),
      },
      {
        name: 'slack.post_message',
        description: 'Post a message to a Slack channel.',
        schema: JSON.stringify({ type: 'object', properties: { text: { type: 'string' } } }),
      },
    ];
    const smallPrompt = generateInstructionsCompact(smallCatalog, undefined, false, 'unix', 'chatgpt.com', true);
    expect(estimatePromptTokens(smallPrompt)).toBeLessThanOrEqual(950);
    expect(smallPrompt).toContain('create_issue — Create a Jira issue ticket.');
    expect(smallPrompt).not.toContain('Extra sentence omitted.');
    expect(smallPrompt).toContain('post_message — Post a message to a Slack channel.');

    const smallToken = /@@DW_CALL ([A-HJ-NP-Z2-9]{6}) /.exec(smallPrompt)?.[1];
    expect(smallToken).toBeTruthy();
    const smallBlocks = extractDwCallBlocks(smallPrompt).map(raw => ({ raw, parsed: parseLiteralDirect(raw) }));
    const lookup = smallBlocks.find(b => b.parsed.tool === 'tool_lookup');
    const schema = smallBlocks.find(b => b.parsed.tool === 'get_tool_schema');
    expect(lookup?.parsed).toMatchObject({ complete: true, id: '5', tool: 'tool_lookup', args: { query: 'keyword' } });
    expect(lookup?.raw).toContain(`@@DW_CALL ${smallToken} `);
    expect(schema?.parsed).toMatchObject({
      complete: true,
      id: '6',
      tool: 'get_tool_schema',
      args: { names: ['provider.tool'] },
    });
    expect(schema?.raw).toContain(`@@DW_CALL ${smallToken} `);

    // Medium extra catalog (core + 36 tools): drops prose first while keeping all names inside 950 tokens.
    const mediumProviders = ['github', 'slack', 'linear', 'postgres'];
    const mediumCatalog = [
      ...coreSuite,
      ...Array.from({ length: 36 }, (_, i) => ({
        name: `${mediumProviders[i % mediumProviders.length]}.med_op_${i}`,
        description: `Verbose medium operation description number ${i} with lots of filler prose words to exceed budget.`,
        schema: JSON.stringify({ type: 'object', properties: { id: { type: 'string' } } }),
      })),
    ];
    const mediumPrompt = generateInstructionsCompact(mediumCatalog, undefined, false, 'unix', 'chatgpt.com', true);
    expect(estimatePromptTokens(mediumPrompt)).toBeLessThanOrEqual(950);
    expect(mediumPrompt).not.toContain('lots of filler prose');
    for (let i = 0; i < 36; i++) {
      expect(mediumPrompt).toContain(`med_op_${i}`);
    }

    // Huge catalog (core + 160 tools): steps down to maxPerProvider / provider-count summary within 950 tokens.
    const hugeProviders = ['browser', 'github', 'slack', 'linear', 'postgres'];
    const hugeCatalog = [
      ...coreSuite,
      ...Array.from({ length: 160 }, (_, i) => ({
        name: `${hugeProviders[i % hugeProviders.length]}.huge_action_${i}_with_long_name`,
        description: `Perform huge action ${i} with verbose explanation.`,
        schema: JSON.stringify({ type: 'object', properties: { id: { type: 'string' } } }),
      })),
    ];
    const hugePrompt = generateInstructionsCompact(hugeCatalog, undefined, false, 'unix', 'chatgpt.com', true);
    expect(estimatePromptTokens(hugePrompt)).toBeLessThanOrEqual(950);
    expect(hugePrompt).toMatch(/\.\.\. \+\d+ more|\(\d+ tools\)/);
    expect(hugePrompt).toContain('tool_lookup');
    expect(hugePrompt).toContain('get_tool_schema');

    // Full mode uses compact formatToolSignature lines instead of verbose parameter bullets.
    const full = generateInstructionsJson(coreSuite, undefined, false, 'unix', 'chatgpt.com', true);
    expect(full).toContain('## AVAILABLE TOOLS');
    expect(full).toMatch(/^- `dreamwalk\.edit\(/m);
    expect(full).toContain('(replace|write|append|hashline)');
    expect(full).toContain('="replace"');
    expect(full).toContain('[>=1]');
    expect(full).toContain('Path to file');
    expect(full).not.toContain('- `path`:');
    expect(full).not.toContain('(required)');

    const singleFull = generateInstructionsJson([coreSuite[2]!], undefined, false, 'unix', 'chatgpt.com', true);
    expect(singleFull).toContain('## AVAILABLE TOOL\n');
    expect(singleFull).toMatch(/^- `dreamwalk\.sh\(command: string\*\)`/m);
  });

  it('includes a single-line session handoff follow-up prompt in compact and full modes across suites, OSes, and RTK states', () => {
    const handoff = 'When finishing a task, ask if the user wants a session handoff (env specs & current task state).';
    const schema = JSON.stringify({ type: 'object', properties: { command: { type: 'string' } } });
    const coreTools = [
      {
        name: 'dreamwalk.read',
        description: 'Read a file.',
        schema: JSON.stringify({
          type: 'object',
          properties: { path: { type: 'string' }, hashline: { type: 'boolean' } },
        }),
      },
      {
        name: 'dreamwalk.edit',
        description: 'Edit a file.',
        schema: JSON.stringify({
          type: 'object',
          properties: {
            path: { type: 'string' },
            mode: { type: 'string', enum: ['replace', 'hashline'] },
            snapshot: { type: 'string' },
            patch: { type: 'string' },
          },
        }),
      },
      { name: 'dreamwalk.sh', description: 'Run a shell command.', schema },
      {
        name: 'dreamwalk.search',
        description: 'Search files.',
        schema: JSON.stringify({ type: 'object', properties: { query: { type: 'string' } } }),
      },
    ];
    const legacyTools = [{ name: 'desktop.start_process', description: 'Run a shell command.', schema }];

    for (const [label, tools] of [
      ['core', coreTools],
      ['legacy', legacyTools],
    ] as const) {
      for (const hostOs of ['unix', 'windows'] as const) {
        for (const rtk of [false, true] as const) {
          const compact = generateInstructionsCompact(tools, undefined, false, hostOs, 'chatgpt.com', rtk);
          const occurrences = compact.split(handoff).length - 1;
          expect(occurrences, `${label}/${hostOs}/rtk=${rtk} compact`).toBe(1);
          expect(
            compact.split('\n').filter(line => line === `- ${handoff}`),
            `${label}/${hostOs}/rtk=${rtk} single line`,
          ).toHaveLength(1);
          expect(compact).toContain('catalog:');
          expect(estimatePromptTokens(compact)).toBeLessThan(1000);

          const full = generateInstructionsJson(tools, undefined, false, hostOs, 'chatgpt.com', rtk);
          expect(full.split(handoff).length - 1, `${label}/${hostOs}/rtk=${rtk} full`).toBe(1);
          expect(
            full.split('\n').filter(line => line === `- ${handoff}`),
            `${label}/${hostOs}/rtk=${rtk} full single line`,
          ).toHaveLength(1);
          expect(full).toContain('catalog:');

          const fullCustom = generateInstructionsJson(tools, 'Keep answers brief.', true, hostOs, 'chatgpt.com', rtk);
          expect(fullCustom.split(handoff).length - 1, `${label}/${hostOs}/rtk=${rtk} fullCustom`).toBe(1);
          expect(fullCustom).toContain('Keep answers brief.');
          expect(fullCustom).toContain('catalog:');
        }
      }
    }
  });

  it('opens with the pi-adapted preamble and rules, with conditional shell/read-search rules by variant', () => {
    const shellSchema = JSON.stringify({ type: 'object', properties: { command: { type: 'string' } } });
    const coreSuite = [
      {
        name: 'dreamwalk.read',
        description: 'Read a file.',
        schema: JSON.stringify({
          type: 'object',
          properties: { path: { type: 'string' }, hashline: { type: 'boolean' } },
        }),
      },
      {
        name: 'dreamwalk.edit',
        description: 'Edit a file.',
        schema: JSON.stringify({
          type: 'object',
          properties: {
            path: { type: 'string' },
            mode: { type: 'string', enum: ['replace', 'hashline'] },
            snapshot: { type: 'string' },
            patch: { type: 'string' },
          },
        }),
      },
      { name: 'dreamwalk.sh', description: 'Run a shell command.', schema: shellSchema },
      {
        name: 'dreamwalk.search',
        description: 'Search files.',
        schema: JSON.stringify({ type: 'object', properties: { query: { type: 'string' } } }),
      },
    ];

    const suite = generateInstructionsCompact(coreSuite, undefined, false, 'unix', 'chatgpt.com', false);
    expect(suite.split('You are a coding assistant.').length - 1).toBe(1);
    expect(suite.indexOf('You are a coding assistant.')).toBeLessThan(suite.indexOf('# How to call the tools'));
    expect(suite).toContain('# Rules:');
    expect(suite).toContain('- Be concise in your responses.');
    expect(suite).toContain('- Show file paths clearly when working with files.');
    expect(suite).toContain(
      '- Use dreamwalk.read and dreamwalk.search to examine files instead of cat, sed, or grep via sh.',
    );
    expect(suite).not.toContain('Use dreamwalk.sh for file operations');
    expect(suite).not.toContain('Pi documentation');
    expect(suite).not.toContain('<skills>');
    expect(suite).not.toContain('powered by the model');
    expect(estimatePromptTokens(suite)).toBeLessThanOrEqual(950);

    const shOnly = generateInstructionsCompact(
      [{ name: 'dreamwalk.sh', description: 'Run a shell command.', schema: shellSchema }],
      undefined,
      false,
      'unix',
      'chatgpt.com',
      false,
    );
    expect(shOnly).toContain('- Use dreamwalk.sh for file operations like ls, rg, find.');
    expect(shOnly).toContain('- Be concise in your responses.');

    const threeTool = generateInstructionsCompact(
      coreSuite.slice(0, 3),
      undefined,
      false,
      'unix',
      'chatgpt.com',
      false,
    );
    expect(threeTool).toContain('You are a coding assistant.');
    expect(threeTool).not.toContain('instead of cat, sed, or grep via sh');
    expect(threeTool).not.toContain('Use dreamwalk.sh for file operations');

    expect(generateInstructionsCompact([], undefined, false, 'unix', 'chatgpt.com', false)).toBe(
      '# No tools available\n\nConnect to the MCP server to see available tools.',
    );

    const full = generateInstructionsJson(coreSuite, undefined, false, 'unix', 'chatgpt.com', false);
    expect(full).toContain('You are a coding assistant.');
    expect(full).toContain('- Show file paths clearly when working with files.');
    expect(full).toContain('## AVAILABLE TOOLS');
  });
});
