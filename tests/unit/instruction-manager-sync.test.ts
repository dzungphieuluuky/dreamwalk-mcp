// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../pages/content/src/core/mcp-client', () => ({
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

import { useMcpCommunication } from '../../pages/content/src/hooks/useMcpCommunication';
import InstructionManager from '../../pages/content/src/components/sidebar/Instructions/InstructionManager';
import {
  instructionsState,
  resetInstructionsSyncForTests,
} from '../../pages/content/src/components/sidebar/Instructions/instructionsService';
import { useConnectionStore } from '../../pages/content/src/stores/connection.store';
import { useToolStore } from '../../pages/content/src/stores/tool.store';
import { initialUserPreferences, useUIStore } from '../../pages/content/src/stores/ui.store';

function setTextareaValue(el: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  if (!setter) throw new Error('HTMLTextAreaElement value setter not found');
  setter.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function findButtonByText(container: HTMLElement, text: string): HTMLButtonElement {
  const buttons = Array.from(container.querySelectorAll('button'));
  const match = buttons.find(btn => btn.textContent?.trim() === text);
  if (!match) {
    throw new Error(`Button "${text}" not found. Available: ${buttons.map(b => b.textContent?.trim()).join(', ')}`);
  }
  return match;
}

describe('useMcpCommunication & InstructionManager sync', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    resetInstructionsSyncForTests();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    useToolStore.setState({
      availableTools: [],
      enabledTools: new Set(),
      isLoadingEnablement: false,
      enablementError: null,
    });
    useConnectionStore.setState({
      status: 'connected',
      error: null,
      isReconnecting: false,
      serverInfo: null,
    });
    useUIStore.setState({
      preferences: { ...initialUserPreferences },
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    resetInstructionsSyncForTests();
    delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
  });

  it('recomputes useMcpCommunication normalizedTools when enabledTools changes without replacing availableTools reference', async () => {
    const sharedToolsRef = [
      {
        name: 'start_process',
        description: 'Run a shell command',
        input_schema: { type: 'object', properties: { command: { type: 'string' } } },
      },
      {
        name: 'read_file',
        description: 'Read a file',
        input_schema: { type: 'object', properties: { path: { type: 'string' } } },
      },
    ];

    useToolStore.setState({
      availableTools: sharedToolsRef,
      enabledTools: new Set(),
    });

    let latestTools: ReturnType<typeof useMcpCommunication>['availableTools'] = [];

    function Harness() {
      const comm = useMcpCommunication();
      latestTools = comm.availableTools;
      return React.createElement('div', null, String(comm.availableTools.length));
    }

    await act(async () => {
      root.render(React.createElement(Harness));
    });
    expect(latestTools.map(t => t.name)).toEqual([]);

    // Update enabledTools while keeping the exact same availableTools array reference
    await act(async () => {
      useToolStore.setState({
        enabledTools: new Set(['start_process']),
      });
    });
    expect(useToolStore.getState().availableTools).toBe(sharedToolsRef);
    expect(latestTools.map(t => t.name)).toEqual(['start_process']);

    await act(async () => {
      useToolStore.setState({
        enabledTools: new Set(['start_process', 'read_file']),
      });
    });
    expect(useToolStore.getState().availableTools).toBe(sharedToolsRef);
    expect(latestTools.map(t => t.name)).toEqual(['start_process', 'read_file']);
  });

  it('passes serverInfo.hostOs (windows) into generated instructions in both compact and full modes', async () => {
    const tools = [
      {
        name: 'start_process',
        description: 'Run a shell command',
        schema: JSON.stringify({ type: 'object', properties: { command: { type: 'string' } } }),
        input_schema: { type: 'object', properties: { command: { type: 'string' } } },
      },
    ];
    const adapter = {
      insertTextIntoInput: vi.fn(),
      supportsFileUpload: () => false,
      attachFile: vi.fn(),
    };

    useToolStore.setState({
      availableTools: tools,
      enabledTools: new Set(['start_process']),
    });
    useConnectionStore.setState({
      serverInfo: { name: 'win-host', version: '1.0.0', hostOs: 'windows' },
    });
    useUIStore.setState({
      preferences: { ...initialUserPreferences, promptMode: 'compact' },
    });

    await act(async () => {
      root.render(React.createElement(InstructionManager, { adapter, tools }));
    });

    expect(instructionsState.instructions).toContain('PowerShell');
    expect(instructionsState.instructions).toContain('Windows PowerShell');
    expect(instructionsState.instructions).not.toContain('Write raw Bash');

    // Switch to full mode and verify hostOs is still passed through
    await act(async () => {
      useUIStore.setState({
        preferences: { ...useUIStore.getState().preferences, promptMode: 'full' },
      });
    });

    expect(instructionsState.instructions).toContain('[Dreamwalk Operational Instructions]');
    expect(instructionsState.instructions).toContain('PowerShell');
    expect(instructionsState.instructions).toContain('Windows PowerShell');
    expect(instructionsState.instructions).not.toContain('Write raw Bash');
  });

  it('does not broadcast half-typed edits to instructionsState while editing until Save is clicked', async () => {
    const tools = [
      {
        name: 'start_process',
        description: 'Run a shell command',
        schema: JSON.stringify({ type: 'object', properties: { command: { type: 'string' } } }),
        input_schema: { type: 'object', properties: { command: { type: 'string' } } },
      },
    ];
    const adapter = {
      insertTextIntoInput: vi.fn(),
      supportsFileUpload: () => false,
      attachFile: vi.fn(),
    };

    useToolStore.setState({
      availableTools: tools,
      enabledTools: new Set(['start_process']),
    });

    await act(async () => {
      root.render(React.createElement(InstructionManager, { adapter, tools }));
    });

    const initialGlobal = instructionsState.instructions;
    expect(initialGlobal).toContain('start_process');

    const listener = vi.fn();
    instructionsState.subscribe(listener);

    // Enter edit mode (second Edit button belongs to main Instructions panel)
    const editButtons = Array.from(container.querySelectorAll('button')).filter(b => b.textContent?.trim() === 'Edit');
    expect(editButtons.length).toBeGreaterThanOrEqual(2);
    await act(async () => {
      editButtons[1]!.click();
    });

    const textarea = container.querySelector('textarea');
    expect(textarea).not.toBeNull();

    // Type draft edits - global state must NOT change yet
    await act(async () => {
      setTextareaValue(textarea!, 'half-typed draft');
    });
    expect(instructionsState.instructions).toBe(initialGlobal);
    expect(listener).not.toHaveBeenCalled();

    await act(async () => {
      setTextareaValue(textarea!, 'final saved manual instructions');
    });
    expect(instructionsState.instructions).toBe(initialGlobal);
    expect(listener).not.toHaveBeenCalled();

    await act(async () => {
      instructionsState.setInstructions('incoming refresh');
      useToolStore.setState({ enabledTools: new Set<string>() });
    });
    expect(textarea!.value).toBe('final saved manual instructions');
    listener.mockClear();

    // Clicking Save publishes the manual edit to instructionsState
    await act(async () => {
      findButtonByText(container, 'Save').click();
    });
    expect(instructionsState.instructions).toBe('final saved manual instructions');
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith('final saved manual instructions');
  });

  it('preserves unsaved custom instructions draft across preference updates while editing until Save', async () => {
    const adapter = {
      insertTextIntoInput: vi.fn(),
      supportsFileUpload: () => false,
      attachFile: vi.fn(),
    };

    useUIStore.setState({
      preferences: {
        ...initialUserPreferences,
        customInstructionsEnabled: true,
        customInstructions: 'saved before',
      },
    });

    await act(async () => {
      root.render(React.createElement(InstructionManager, { adapter, tools: [] }));
    });

    const editButtons = Array.from(container.querySelectorAll('button')).filter(b => b.textContent?.trim() === 'Edit');
    expect(editButtons.length).toBeGreaterThanOrEqual(2);

    await act(async () => {
      editButtons[0]!.click();
    });

    const textarea = container.querySelector('textarea');
    expect(textarea).not.toBeNull();
    expect(textarea!.value).toBe('saved before');

    await act(async () => {
      setTextareaValue(textarea!, 'unsaved draft text');
    });
    expect(textarea!.value).toBe('unsaved draft text');

    const checkbox = container.querySelector('input[type="checkbox"]') as HTMLInputElement | null;
    expect(checkbox).not.toBeNull();
    expect(checkbox!.checked).toBe(true);

    // Toggle Enable checkbox off and update another preference while still editing
    await act(async () => {
      checkbox!.click();
    });
    expect(checkbox!.checked).toBe(false);
    expect(useUIStore.getState().preferences.customInstructionsEnabled).toBe(false);

    await act(async () => {
      useUIStore.setState({
        preferences: {
          ...useUIStore.getState().preferences,
          promptMode: 'full',
        },
      });
    });

    // Draft and Save/Cancel controls remain intact
    expect(container.querySelector('textarea')).toBe(textarea);
    expect(textarea!.value).toBe('unsaved draft text');
    expect(findButtonByText(container, 'Save')).toBeDefined();
    expect(findButtonByText(container, 'Cancel')).toBeDefined();

    // Re-enable and save
    await act(async () => {
      checkbox!.click();
    });
    expect(checkbox!.checked).toBe(true);
    expect(textarea!.value).toBe('unsaved draft text');

    await act(async () => {
      findButtonByText(container, 'Save').click();
    });

    expect(useUIStore.getState().preferences.customInstructions).toBe('unsaved draft text');
    expect(useUIStore.getState().preferences.customInstructionsEnabled).toBe(true);
    expect(container.querySelector('textarea')).toBeNull();
    expect(container.querySelector('pre')?.textContent).toBe('unsaved draft text');
  });

  it('restores saved custom instructions on Cancel and syncs external preference updates when not editing', async () => {
    const adapter = {
      insertTextIntoInput: vi.fn(),
      supportsFileUpload: () => false,
      attachFile: vi.fn(),
    };

    useUIStore.setState({
      preferences: {
        ...initialUserPreferences,
        customInstructionsEnabled: true,
        customInstructions: 'saved before',
      },
    });

    await act(async () => {
      root.render(React.createElement(InstructionManager, { adapter, tools: [] }));
    });

    const editButtons = Array.from(container.querySelectorAll('button')).filter(b => b.textContent?.trim() === 'Edit');
    expect(editButtons.length).toBeGreaterThanOrEqual(2);

    await act(async () => {
      editButtons[0]!.click();
    });

    const textarea = container.querySelector('textarea');
    expect(textarea).not.toBeNull();

    await act(async () => {
      setTextareaValue(textarea!, 'discard me');
    });
    expect(textarea!.value).toBe('discard me');

    await act(async () => {
      findButtonByText(container, 'Cancel').click();
    });

    expect(container.querySelector('textarea')).toBeNull();
    expect(container.querySelector('pre')?.textContent).toBe('saved before');
    expect(useUIStore.getState().preferences.customInstructions).toBe('saved before');

    // External update while not editing still syncs into display
    await act(async () => {
      useUIStore.setState({
        preferences: {
          ...useUIStore.getState().preferences,
          customInstructions: 'external update',
        },
      });
    });

    expect(container.querySelector('pre')?.textContent).toBe('external update');
  });

  it('reactively updates generated instructions when serverInfo.rtkAvailable toggles false -> true -> false', async () => {
    const tools = [
      {
        name: 'start_process',
        description: 'Run a shell command',
        schema: JSON.stringify({ type: 'object', properties: { command: { type: 'string' } } }),
        input_schema: { type: 'object', properties: { command: { type: 'string' } } },
      },
    ];
    const adapter = {
      insertTextIntoInput: vi.fn(),
      supportsFileUpload: () => false,
      attachFile: vi.fn(),
    };

    useToolStore.setState({
      availableTools: tools,
      enabledTools: new Set(['start_process']),
    });
    useConnectionStore.setState({
      serverInfo: { name: 'host', version: '1.0.0', hostOs: 'unix', rtkAvailable: false },
    });

    await act(async () => {
      root.render(React.createElement(InstructionManager, { adapter, tools }));
    });
    expect(instructionsState.instructions).not.toContain('use `rtk` by default');

    await act(async () => {
      useConnectionStore.setState({
        serverInfo: { name: 'host', version: '1.0.0', hostOs: 'unix', rtkAvailable: true },
      });
    });
    expect(instructionsState.instructions).toContain('use `rtk` by default');
    expect(instructionsState.instructions).toContain('rtk bypass');

    await act(async () => {
      useConnectionStore.setState({
        serverInfo: { name: 'host', version: '1.0.0', hostOs: 'unix', rtkAvailable: false },
      });
    });
    expect(instructionsState.instructions).not.toContain('use `rtk` by default');
  });
});
