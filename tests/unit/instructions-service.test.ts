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
import { useAppState } from '../../pages/content/src/stores/appState';
import { initialUserPreferences } from '../../pages/content/src/stores/appState';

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
    expect(text).toContain('HOW TO CALL THE TOOL');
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
    for (const text of [
      legacy,
      update(read, { ...edit, mode: { type: 'number', enum: ['hashline'] } }),
      update(read, { path }),
      update({ path }, edit),
      update(read, { ...edit, patch: undefined }),
      update(read, { ...edit, snapshot: { type: 'number' } }),
      update(read, { ...edit, mode: { enum: ['replace'] } }),
    ]) {
      expect(text).not.toContain('"mode":"hashline"');
    }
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
    expect(instructionsState.instructions).toContain('catalog:811c9dc5 · 0 tools');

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
    expect(resolved).toContain('HOW TO CALL THE TOOL');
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
      ['core', coreTools, 1450],
      ['legacy', legacyTools, 1600],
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
        expect(compactRtk, `${label}/${hostOs} bypass`).toContain('rtk bypass');
        expect(compactRtk, `${label}/${hostOs} example`).toMatch(/rtk (git|rg)/);
        expect(compactRtk.length, `${label}/${hostOs} len`).toBeLessThanOrEqual(maxCompactLen);
        expect(compactRtk.match(/catalog:[0-9a-f]{8}/)?.[0]).not.toBe(withoutRtk.match(/catalog:[0-9a-f]{8}/)?.[0]);

        useAppState.setState({ preferences: { ...useAppState.getState().preferences, promptMode: 'full' } });
        const fullRtk = buildCurrentInstructions();
        expect(fullRtk, `${label}/${hostOs} full`).toContain('use `rtk` by default');
        expect(fullRtk, `${label}/${hostOs} full bypass`).toContain('rtk bypass');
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
    expect(estimatePromptTokens(largePrompt)).toBeLessThan(1000);
    expect(largePrompt).toContain('Other tools (use schema/describe if needed):');
    expect(largePrompt).toContain('browser');
    expect(largePrompt).toContain('github');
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
            compact.split('\n').filter(line => line === handoff),
            `${label}/${hostOs}/rtk=${rtk} single line`,
          ).toHaveLength(1);
          expect(compact).toContain('catalog:');
          expect(estimatePromptTokens(compact)).toBeLessThan(1000);

          const full = generateInstructionsJson(tools, undefined, false, hostOs, 'chatgpt.com', rtk);
          expect(full.split(handoff).length - 1, `${label}/${hostOs}/rtk=${rtk} full`).toBe(1);
          expect(
            full.split('\n').filter(line => line === handoff),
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
});
