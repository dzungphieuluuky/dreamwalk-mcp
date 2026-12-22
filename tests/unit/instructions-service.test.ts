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
import { useToolStore } from '../../pages/content/src/stores/tool.store';
import { initialUserPreferences, useUIStore } from '../../pages/content/src/stores/ui.store';

describe('instructionsService (sidebar-independent instructions)', () => {
  beforeEach(() => {
    resetInstructionsSyncForTests();
    useToolStore.setState({
      availableTools: [],
      enabledTools: new Set(),
      isLoadingEnablement: false,
      enablementError: null,
    });
    useUIStore.setState({
      preferences: { ...initialUserPreferences },
    });
  });

  it('generates compact instructions without Sidebar or InstructionManager mounted', () => {
    useToolStore.setState({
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

  it('reactively updates instructionsState on tool, enablement, promptMode, and customInstructions changes', () => {
    ensureInstructionsSync();
    expect(instructionsState.instructions).toContain('# No tools available');

    useToolStore.setState({
      availableTools: [
        { name: 'start_process', description: 'Run a shell command', input_schema: { type: 'object' } },
        { name: 'other.tool', description: 'Filtered tool', input_schema: { type: 'object' } },
      ],
      enabledTools: new Set(['other.tool']),
    });
    expect(instructionsState.instructions).toContain('catalog:811c9dc5 · 0 tools');

    // Enable start_process
    useToolStore.setState({
      enabledTools: new Set(['start_process', 'other.tool']),
    });
    expect(instructionsState.instructions).toContain('Run a shell command');
    expect(instructionsState.instructions).toContain('· 1 tools');

    // Switch promptMode to full (JSON generator)
    useUIStore.setState({
      preferences: {
        ...useUIStore.getState().preferences,
        promptMode: 'full',
      },
    });
    expect(instructionsState.instructions).toContain('[Dreamwalk Operational Instructions]');

    // Enable custom instructions
    useUIStore.setState({
      preferences: {
        ...useUIStore.getState().preferences,
        customInstructionsEnabled: true,
        customInstructions: 'Always answer concisely.',
      },
    });
    expect(instructionsState.instructions).toContain('Always answer concisely.');
  });

  it('preserves manual edits in instructionsState across unrelated store updates', () => {
    useToolStore.setState({
      availableTools: [{ name: 'start_process', description: 'Run a shell command', input_schema: { type: 'object' } }],
      enabledTools: new Set(['start_process']),
    });
    ensureInstructionsSync();

    instructionsState.setInstructions('manual user edit');
    // Unrelated state updates should not overwrite manual edit
    useToolStore.setState({ isExecuting: true });
    useUIStore.setState({ activeModal: 'settings' });
    expect(instructionsState.instructions).toBe('manual user edit');

    // Actual input change regenerates
    useToolStore.setState({
      availableTools: [{ name: 'start_process', description: 'Updated description', input_schema: { type: 'object' } }],
    });
    expect(instructionsState.instructions).toContain('Updated description');
    expect(instructionsState.instructions).not.toBe('manual user edit');
  });

  it('resolveInstructionsForAction waits briefly for tool enablement to finish loading', async () => {
    useToolStore.setState({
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
      useToolStore.setState({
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
    useToolStore.setState({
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
});
