/**
 * Main Application Initializer (Session 10)
 *
 * This module orchestrates the complete initialization sequence for the Dreamwalk MCP
 * application, ensuring all components are initialized in the correct order with proper
 * dependency management and error handling.
 */

import { eventBus, initializeEventBus } from '../events';
import {
  useAppStore,
  useConnectionStore,
  useToolStore,
  useUIStore,
  useAdapterStore,
  initializeAllStores,
} from '../stores';
import { contextBridge } from '../core';
import { pluginRegistry, cleanupPluginSystem, createPluginContext } from '../plugins';
import { setCodeBlockTextExtractor } from '../render_prescript/src/parser/jsonFunctionParser';
import { initializeGlobalEventHandlers, cleanupGlobalEventHandlers } from '../events/event-handlers';
import { createLogger } from '@extension/shared/lib/logger';

const logger = createLogger('MainInitializer');

let isInitialized = false;
let isApplicationStateInitialized = false;
let initializationStartTime = 0;

/**
 * Initialize core services in the correct order
 */
async function initializeCoreServices(): Promise<void> {
  logger.debug('Initializing core services...');

  // 1. Environment Setup
  if (process.env.NODE_ENV === 'development') {
    logger.debug('Development mode enabled.');
    if (typeof window !== 'undefined') {
      (window as any)._appDebug = {
        eventBus,
        stores: {
          app: useAppStore,
          connection: useConnectionStore,
          tool: useToolStore,
          ui: useUIStore,
          adapter: useAdapterStore,
        },
        services: {
          contextBridge,
        },
      };
      logger.debug('Debug utilities exposed on window._appDebug');
    }
  }

  // 2. Event Bus
  await initializeEventBus();
  logger.debug('Event bus initialized.');

  // 3. Core Architectural Components
  contextBridge.initialize();
  logger.debug('ContextBridge initialized.');

  // 4. Global Event Handlers
  initializeGlobalEventHandlers();
  logger.debug('GlobalEventHandlers initialized.');

  // 5. Stores - Initialize all Zustand stores
  await initializeAllStores();
  logger.debug('All stores initialized.');
}

/**
 * Initialize plugin system with context
 */
async function initializePluginSystem(): Promise<void> {
  logger.debug('Initializing plugin system...');
  const pluginContext = createPluginContext('system');
  await pluginRegistry.initialize(pluginContext);
  logger.debug('Plugin system initialized successfully.');
}

/**
 * Activate sidebar plugin for universal sidebar functionality
 */
async function activateSidebarPlugin(): Promise<void> {
  logger.debug('Activating sidebar plugin...');
  try {
    await pluginRegistry.activatePlugin('sidebar-plugin');
    logger.debug('Sidebar plugin activated successfully.');
  } catch (error) {
    logger.error('Failed to activate sidebar plugin:', error);
    // Don't throw - sidebar is not critical for app functionality
  }
}

/**
 * Initialize application state and trigger initial actions
 */
async function initializeApplicationState(): Promise<void> {
  if (isApplicationStateInitialized) {
    logger.warn('Application state already initialized, skipping.');
    return;
  }

  logger.debug('Initializing application state...');

  if (!useAppStore.getState().isInitialized) {
    await useAppStore.getState().initialize();
    logger.debug('AppStore initialized (settings loaded, etc.).');
  }

  if (typeof window !== 'undefined' && window.location && window.location.hostname) {
    const hostname = window.location.hostname;
    const site = window.location.href;

    const { pluginRegistry } = await import('../plugins/plugin-registry');
    pluginRegistry.setInitialActivationFlag(true);

    try {
      useAppStore.getState().setCurrentSite({ site, host: hostname });
      logger.debug(`Current site set to: ${hostname}`);

      logger.debug(`Attempting to auto-activate adapter for hostname: ${hostname}`);
      await pluginRegistry.activatePluginForHostname(hostname, true);
      logger.debug(`Adapter auto-activation completed for hostname: ${hostname}`);
    } finally {
      pluginRegistry.setInitialActivationFlag(false);
    }
  }

  const connectionStore = useConnectionStore.getState();
  if (connectionStore.serverConfig?.uri) {
    logger.debug('Server configuration found, deferring connection management to background script');
  }

  isApplicationStateInitialized = true;
  logger.debug('Application state initialization completed.');
}

/**
 * Main application initialization function
 */
export async function applicationInit(): Promise<void> {
  if (isInitialized) {
    logger.warn('Application already initialized.');
    return;
  }

  initializationStartTime = performance.now();
  logger.debug('Application initialization started...');

  try {
    await initializeCoreServices();
    await initializePluginSystem();
    setCodeBlockTextExtractor(pre => pluginRegistry.getActivePlugin()?.extractCodeBlockText?.(pre) ?? null);
    await activateSidebarPlugin();
    await initializeApplicationState();

    const initializationTime = performance.now() - initializationStartTime;
    isInitialized = true;
    logger.debug(`Application initialization completed successfully in ${initializationTime.toFixed(2)}ms`);

    eventBus.emit('app:initialized', {
      version: '1.0.0',
      timestamp: Date.now(),
      initializationTime,
    });
  } catch (error) {
    const initializationTime = performance.now() - initializationStartTime;
    logger.error(`Application initialization failed after ${initializationTime.toFixed(2)}ms:`, error);

    eventBus.emit('app:initialization-failed', {
      error: error instanceof Error ? error : new Error(String(error)),
      timestamp: Date.now(),
      initializationTime,
    });

    throw error;
  }
}

/**
 * Application cleanup function
 */
export async function applicationCleanup(): Promise<void> {
  if (!isInitialized) {
    logger.warn('Application not initialized, nothing to clean up.');
    return;
  }

  logger.debug('Application cleanup started...');

  try {
    setCodeBlockTextExtractor(null);
    await cleanupPluginSystem();
    logger.debug('Plugin system cleaned up.');

    contextBridge.cleanup();
    logger.debug('Core services cleaned up.');

    cleanupGlobalEventHandlers();
    logger.debug('Global event handlers cleaned up.');

    isInitialized = false;
    isApplicationStateInitialized = false;
    logger.debug('Application cleanup completed.');

    eventBus.emit('app:shutdown', {
      reason: 'Application cleanup initiated',
      timestamp: Date.now(),
    });
  } catch (error) {
    logger.error('Error during application cleanup:', error);
  }
}

/**
 * Get initialization status
 */
export function getInitializationStatus(): {
  isInitialized: boolean;
  initializationTime?: number;
} {
  return {
    isInitialized,
    initializationTime: isInitialized ? performance.now() - initializationStartTime : undefined,
  };
}

/**
 * Force re-initialization (for development/testing)
 */
export async function forceReinitialization(): Promise<void> {
  logger.warn('Force re-initialization requested...');

  if (isInitialized) {
    await applicationCleanup();
  }

  isInitialized = false;
  await applicationInit();
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', () => {
    applicationCleanup().catch(err => {
      logger.error('Error during beforeunload cleanup:', err);
    });
  });
}

if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onSuspend) {
  chrome.runtime.onSuspend.addListener(() => {
    applicationCleanup().catch(err => {
      logger.error('Error during extension suspend cleanup:', err);
    });
  });
}

export const initializationUtils = {
  getStatus: getInitializationStatus,
  forceReinit: forceReinitialization,
  isInitialized: () => isInitialized,
};
