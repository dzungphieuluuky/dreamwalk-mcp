import { runtimeBridge } from './runtime-bridge';
import { initializeAllStores } from '../stores';
import { adapterController, cleanupPluginSystem, createPluginContext } from '../plugins/adapter-controller';
import { setCodeBlockTextExtractor } from '../render_prescript/src/parser/jsonFunctionParser';
import { createLogger } from '@extension/shared/lib/logger';

const logger = createLogger('CoreInit');

let isInitialized = false;
let initializationStartTime = 0;

export async function applicationInit(): Promise<void> {
  if (isInitialized) return;
  initializationStartTime = performance.now();
  runtimeBridge.initialize();
  await initializeAllStores();
  await adapterController.initialize(createPluginContext('system'));
  setCodeBlockTextExtractor(pre => adapterController.getActivePlugin()?.extractCodeBlockText?.(pre) ?? null);
  try {
    await adapterController.activateSidebar();
  } catch (error) {
    logger.error('Failed to activate sidebar:', error);
  }
  if (typeof window !== 'undefined' && window.location?.hostname) {
    adapterController.setInitialActivationFlag(true);
    try {
      await adapterController.activatePluginForHostname(window.location.hostname, true);
    } finally {
      adapterController.setInitialActivationFlag(false);
    }
  }
  isInitialized = true;
}

export async function applicationCleanup(): Promise<void> {
  if (!isInitialized) return;
  try {
    setCodeBlockTextExtractor(null);
    await cleanupPluginSystem();
    runtimeBridge.cleanup();
  } catch (error) {
    logger.error('Error during application cleanup:', error);
  } finally {
    isInitialized = false;
  }
}

export function getInitializationStatus(): { isInitialized: boolean; initializationTime?: number } {
  return {
    isInitialized,
    initializationTime: isInitialized ? performance.now() - initializationStartTime : undefined,
  };
}

export async function forceReinitialization(): Promise<void> {
  if (isInitialized) await applicationCleanup();
  await applicationInit();
}

export const initializationUtils = {
  getStatus: getInitializationStatus,
  forceReinit: forceReinitialization,
  isInitialized: () => isInitialized,
};

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', () => {
    void applicationCleanup();
  });
}

if (typeof chrome !== 'undefined' && chrome.runtime?.onSuspend) {
  chrome.runtime.onSuspend.addListener(() => {
    void applicationCleanup();
  });
}

export { runtimeBridge, RuntimeBridge, contextBridge, mcpClient } from './runtime-bridge';
export type { ContextMessage, CallToolMeta, RuntimeBridgeContract } from './runtime-bridge';

export default {
  runtimeBridge,
  contextBridge: runtimeBridge,
};
