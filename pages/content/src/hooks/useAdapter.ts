import { useCallback, useEffect, useState } from 'react';
import { useActiveAdapter, useRegisteredAdapters } from './useStores';
import { useEventListener, useEventEmitter } from './useEventBus';
import type { AdapterPlugin, AdapterCapability } from '../plugins/plugin-types';
import { createLogger } from '@extension/shared/lib/logger';

const logger = createLogger('UseAdapter');

type InsertOptions = {
  targetElement?: HTMLElement;
  source?: 'instructions' | 'tool-result' | 'capture' | 'tab-content' | 'unknown';
  label?: string;
};

export function useCurrentAdapter() {
  const { activeAdapterName, plugin, status, currentCapabilities, error } = useActiveAdapter();
  const emit = useEventEmitter();

  const run = useCallback(
    async (toolName: string, fn: () => Promise<boolean>): Promise<boolean> => {
      try {
        emit('tool:execution-started', { toolName, callId: `adapter-${Date.now()}` });
        return await fn();
      } catch (e) {
        emit('tool:execution-failed', {
          toolName,
          error: e instanceof Error ? e.message : 'Unknown error',
          callId: `adapter-${Date.now()}`,
        });
        return false;
      }
    },
    [emit],
  );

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

export function useAdapterManagement() {
  const { adapters, registerPlugin, unregisterPlugin } = useRegisteredAdapters();
  const { activeAdapterName } = useActiveAdapter();
  const emit = useEventEmitter();

  const activateAdapter = useCallback(
    async (adapterName: string): Promise<boolean> => {
      emit('plugin:activation-requested', { pluginName: adapterName, timestamp: Date.now() });
      return true;
    },
    [emit],
  );

  const deactivateCurrentAdapter = useCallback(async (): Promise<boolean> => {
    if (!activeAdapterName) return false;
    emit('plugin:deactivation-requested', { pluginName: activeAdapterName, timestamp: Date.now() });
    return true;
  }, [activeAdapterName, emit]);

  const getAdapterForHostname = useCallback(
    (hostname: string): AdapterPlugin | null =>
      adapters.find(
        a =>
          Array.isArray(a.plugin.hostnames) &&
          a.plugin.hostnames.some(p =>
            typeof p === 'string' ? p === '*' || hostname.includes(p) : p instanceof RegExp ? p.test(hostname) : false,
          ),
      )?.plugin || null,
    [adapters],
  );

  return {
    adapters,
    registerPlugin,
    unregisterPlugin,
    activateAdapter,
    deactivateCurrentAdapter,
    getAdapterForHostname,
  };
}

export function useAdapterCapabilities() {
  const { plugin } = useCurrentAdapter();
  const [availableCapabilities, setAvailableCapabilities] = useState<AdapterCapability[]>([]);
  useEffect(() => {
    setAvailableCapabilities(plugin ? plugin.capabilities : []);
  }, [plugin]);
  const has = (c: AdapterCapability) => availableCapabilities.includes(c);
  return {
    availableCapabilities,
    supportsTextInsertion: has('text-insertion'),
    supportsFormSubmission: has('form-submission'),
    supportsFileUpload: has('file-attachment'),
    supportsUrlNavigation: has('url-navigation'),
    supportsElementSelection: has('element-selection'),
    supportsScreenshotCapture: has('screenshot-capture'),
    supportsDomManipulation: has('dom-manipulation'),
    hasAnyCapability: availableCapabilities.length > 0,
  };
}

export function useAdapterStatus() {
  const [adapterEvents, setAdapterEvents] = useState<
    Array<{ type: string; adapterName?: string; timestamp: number; data?: unknown }>
  >([]);
  useEventListener('adapter:activated', d =>
    setAdapterEvents(p => [...p, { type: 'activated', adapterName: d.pluginName, timestamp: d.timestamp, data: d }]),
  );
  useEventListener('adapter:deactivated', d =>
    setAdapterEvents(p => [...p, { type: 'deactivated', adapterName: d.pluginName, timestamp: d.timestamp, data: d }]),
  );
  useEventListener('adapter:error', d =>
    setAdapterEvents(p => [...p, { type: 'error', adapterName: d.name, timestamp: Date.now(), data: d }]),
  );
  const clearEvents = useCallback(() => setAdapterEvents([]), []);
  const getEventsForAdapter = useCallback(
    (name: string) => adapterEvents.filter(e => e.adapterName === name),
    [adapterEvents],
  );
  return { adapterEvents, eventCount: adapterEvents.length, clearEvents, getEventsForAdapter };
}

export function useAutoAdapterSwitching(enabled = true) {
  const { getAdapterForHostname, activateAdapter } = useAdapterManagement();
  const { activeAdapterName } = useCurrentAdapter();
  useEventListener('app:site-changed', async ({ hostname }) => {
    if (!enabled) return;
    const suitable = getAdapterForHostname(hostname);
    if (suitable && suitable.name !== activeAdapterName) {
      logger.debug(`Switching to ${suitable.name} for ${hostname}`);
      await activateAdapter(suitable.name);
    }
  });
  return { enabled, activeAdapterName };
}
