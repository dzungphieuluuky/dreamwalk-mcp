import { useCallback } from 'react';
import { useAdapterStore } from '../stores/adapter.store';
import { eventBus } from '../events';
import type { AdapterCapability } from '../plugins/plugin-types';

type InsertOptions = {
  targetElement?: HTMLElement;
  source?: 'instructions' | 'tool-result' | 'capture' | 'tab-content' | 'unknown';
  label?: string;
};

export function useCurrentAdapter() {
  const activeAdapterName = useAdapterStore(state => state.activeAdapterName);
  const plugin = useAdapterStore(state =>
    state.activeAdapterName ? (state.registeredPlugins[state.activeAdapterName]?.instance ?? null) : null,
  );
  const status = useAdapterStore(state =>
    state.activeAdapterName ? (state.registeredPlugins[state.activeAdapterName]?.status ?? 'inactive') : 'inactive',
  );
  const currentCapabilities = useAdapterStore(state => state.currentCapabilities);
  const error = useAdapterStore(state => state.lastAdapterError);

  const run = useCallback(async (toolName: string, fn: () => Promise<boolean>): Promise<boolean> => {
    try {
      eventBus.emit('tool:execution-started', { toolName, callId: `adapter-${Date.now()}` });
      return await fn();
    } catch (e) {
      eventBus.emit('tool:execution-failed', {
        toolName,
        error: e instanceof Error ? e.message : 'Unknown error',
        callId: `adapter-${Date.now()}`,
      });
      return false;
    }
  }, []);

  const insertText = useCallback(
    (text: string, options?: InsertOptions) =>
      plugin?.insertText ? run('insertText', () => plugin.insertText!(text, options)) : Promise.resolve(false),
    [plugin, run],
  );
  const submitForm = useCallback(
    () => (plugin?.submitForm ? run('submitForm', () => plugin.submitForm!()) : Promise.resolve(false)),
    [plugin, run],
  );
  const attachFile = useCallback(
    (file: File) =>
      plugin?.capabilities.includes('file-attachment') && plugin.attachFile
        ? run('attachFile', () => plugin.attachFile!(file))
        : Promise.resolve(false),
    [plugin, run],
  );
  const hasCapability = useCallback(
    (cap: AdapterCapability) => currentCapabilities.includes(cap),
    [currentCapabilities],
  );

  return {
    activeAdapterName,
    plugin,
    status,
    error,
    capabilities: currentCapabilities,
    insertText,
    submitForm,
    attachFile,
    hasCapability,
    isReady: !!plugin && status === 'active' && !error,
  };
}
