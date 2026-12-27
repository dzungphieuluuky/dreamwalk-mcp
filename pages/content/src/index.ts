/**
 * Content Script
 *
 * This is the entry point for the content script that runs on web pages.
 * Now uses the comprehensive Session 10 initialization system.
 */

import './tailwind-input.css';
import { watchGoogleMode } from './google-mode';
import { logMessage } from '@src/utils/helpers';
import { mcpClient } from './core/mcp-client';
import { subscribeDomHub } from './core/dom-hub';
import { eventBus } from './events/event-bus';
import type { ConnectionStatus } from './types/stores';
import { useConnectionStore } from './stores/connection.store';
import { useUIStore } from './stores/ui.store';
import { useConfigStore } from './stores/config.store';
import { useToolStore } from './stores/tool.store';
import { META_TOOLS } from './core/metaTools';
import { useAdapterStore } from './stores/adapter.store';
import { initializeLogger } from '@extension/shared/lib/logger';

// Import the new initialization system
import { applicationInit, applicationCleanup, initializationUtils } from './core/main-initializer';

// Import the render script functions
import {
  initialize as initializeRenderer,
  startDirectMonitoring,
  stopDirectMonitoring,
  processFunctionCalls as renderFunctionCalls,
  checkForUnprocessedFunctionCalls,
  configureFunctionCallRenderer,
} from '@src/render_prescript/src/index';

// Legacy adapter registry has been removed - functionality moved to new architecture

// Import the automation service
import { initializeAllServices, cleanupAllServices } from './services';
import { canPromoteConversation } from '../../../packages/core-automation/src/conversation-scope';
import { EPHEMERAL_SCOPE_PATHS, syncAutomationArmingForUrl } from './services/automation-batch';
import { receiveCapture } from './services/capture-receiver';
import { createLogger } from '@extension/shared/lib/logger';

// Add this as a global recovery mechanism for the sidebar

const logger = createLogger('content_script');

function setupSidebarRecovery(): void {
  // Watch for push mode enabled but sidebar invisible/missing. Event-driven
  // (observer + visibility/focus) instead of a perpetual 1s poll that forced
  // style recalc on heavy host SPAs.
  let scheduled = false;
  const check = (): void => {
    scheduled = false;
    try {
      // Get HTML element to check for push-mode-enabled class
      const htmlElement = document.documentElement;
      if (!htmlElement.classList.contains('push-mode-enabled')) return;

      // Check if there's an active sidebar manager
      const sidebarManager = (window as any).activeSidebarManager;
      if (!sidebarManager) return;

      // Check if push mode is enabled but host is invisible or missing
      {
        const shadowHost = sidebarManager.getShadowHost();

        // If shadow host exists but is not visible, force it
        if (shadowHost) {
          if (
            shadowHost.style.display !== 'block' ||
            window.getComputedStyle(shadowHost).display === 'none' ||
            shadowHost.style.opacity !== '1' ||
            parseFloat(window.getComputedStyle(shadowHost).opacity) < 0.9
          ) {
            logMessage('[SidebarRecovery] Detected invisible sidebar with push mode enabled, forcing visibility');
            shadowHost.style.display = 'block';
            shadowHost.style.opacity = '1';
            shadowHost.classList.add('initialized');

            // OPTIMIZATION: Don't force a re-render unless absolutely necessary
            // The sidebar content should automatically update through React state management
            logMessage(
              '[SidebarRecovery] Sidebar visibility restored - skipping re-render to avoid performance issues',
            );
            // sidebarManager.refreshContent();
          }
        } else {
          // If shadow host doesn't exist but push mode is enabled,
          // try to re-initialize the sidebar
          logMessage('[SidebarRecovery] Push mode enabled but shadow host missing, re-initializing sidebar');
          sidebarManager.initialize().then(() => {
            sidebarManager.show();
          });
        }
      }
    } catch (error) {
      logger.error('[SidebarRecovery] Error:', error);
    }
  };
  const schedule = (): void => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(check);
  };
  subscribeDomHub(
    ({ changedTargets }) => {
      if (changedTargets.has(document.documentElement) || changedTargets.has(document.body)) {
        schedule();
      }
    },
    {
      types: ['childList', 'attributes'],
      attributeFilter: ['class', 'style'],
    },
  );
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) schedule();
  });
  window.addEventListener('focus', schedule);
  schedule();

  logMessage('[SidebarRecovery] Sidebar recovery mechanism set up');
}

/**
 * Content Script Entry Point - Session 10 Implementation
 */

// Initialize the centralized logger system
// Logs are automatically controlled by environment:
// - Development (import.meta.env.DEV): All logs enabled (DEBUG level)
// - Production (import.meta.env.PROD): Only errors enabled (ERROR level)
if (!(window as { __dwContentLoaded?: boolean }).__dwContentLoaded) {
  (window as { __dwContentLoaded?: boolean }).__dwContentLoaded = true;
  if (location.hostname === 'www.google.com') watchGoogleMode();
  else startChat();
}

function startChat() {
  initializeLogger();
  logMessage('Content script loaded - initializing with Session 10 architecture');

  // Add this call right before your existing script loads
  setupSidebarRecovery();

  // Watch ephemeral new-chat -> concrete conversation SPA transitions and promote ledger scope.
  let lastScopeHref = location.href;
  let scopeWatchTimer: number | null = null;
  const stopScopeFallback = (): void => {
    if (scopeWatchTimer !== null) {
      window.clearInterval(scopeWatchTimer);
      scopeWatchTimer = null;
    }
  };
  const navTarget = (window as { navigation?: EventTarget }).navigation ?? null;
  const hasNavigationApi = typeof navTarget?.addEventListener === 'function';
  const syncScopeFallback = (): void => {
    if (!hasNavigationApi && EPHEMERAL_SCOPE_PATHS.has(location.pathname)) {
      if (scopeWatchTimer === null) {
        scopeWatchTimer = window.setInterval(checkScopePromotion, 500);
      }
    } else {
      stopScopeFallback();
    }
  };
  const checkScopePromotion = (): void => {
    const nextHref = location.href;
    if (nextHref === lastScopeHref) {
      syncScopeFallback();
      return;
    }
    const prevHref = lastScopeHref;
    lastScopeHref = nextHref;
    syncAutomationArmingForUrl(nextHref);
    try {
      if (canPromoteConversation(prevHref, nextHref)) {
        void chrome.runtime
          .sendMessage({ type: 'mcp:promote-execution-scope', payload: { oldUrl: prevHref, newUrl: nextHref } })
          .catch(() => {});
      }
    } catch {
      // ignore malformed URLs
    } finally {
      syncScopeFallback();
    }
  };
  window.addEventListener('popstate', checkScopePromotion);
  window.addEventListener('hashchange', checkScopePromotion);
  navTarget?.addEventListener('navigatesuccess', checkScopePromotion);
  navTarget?.addEventListener('currententrychange', checkScopePromotion);
  syncScopeFallback();
  window.addEventListener('beforeunload', () => {
    window.removeEventListener('popstate', checkScopePromotion);
    window.removeEventListener('hashchange', checkScopePromotion);
    navTarget?.removeEventListener('navigatesuccess', checkScopePromotion);
    navTarget?.removeEventListener('currententrychange', checkScopePromotion);
    stopScopeFallback();
  });

  // Initialize the renderer at the earliest possible moment (styles are injected automatically)
  // This ensures function call blocks are hidden before they can be seen by the user
  (function instantInitialize() {
    try {
      // This will set up early observers to hide function blocks before they render
      initializeRenderer();
      logMessage('Function call renderer initialized immediately at script load');
    } catch (error) {
      logger.error('Error in immediate renderer initialization:', error);
      // If this fails, we'll try again with the standard approach
    }
  })();

  // Legacy adapter initialization has been moved to the new plugin system in Session 10
  // Adapter initialization is now handled automatically by the plugin registry during applicationInit()

  // Initialize the new application architecture (Session 10)
  (async function initializeNewArchitecture() {
    try {
      logMessage('Starting comprehensive application initialization...');

      // Initialize MCP client first to ensure communication layer is ready
      try {
        if (!mcpClient.isReady()) {
          logMessage('MCP client not ready, initialization will be handled by the client itself');
        } else {
          logMessage('MCP client is ready for communication');
        }

        // Expose MCP client globally for debugging and legacy compatibility
        (window as any).mcpClient = mcpClient;
        logMessage('MCP client exposed on window.mcpClient');
      } catch (mcpError) {
        logger.error('MCP client initialization warning:', mcpError);
        // Don't fail the entire initialization for MCP client issues
      }

      // Initialize the complete application with all core services
      await applicationInit();

      // Initialize automation service and other services
      await initializeAllServices();

      logMessage('Application initialized successfully with Session 10 architecture');

      // Browser Bridge: tell the background we're ready and drain any queued capture
      // (retry briefly in case a newly opened tab announces ready before storage write lands).
      const pollPendingCapture = async (delaysMs: number[]) => {
        for (let i = 0; i < delaysMs.length; i++) {
          if (delaysMs[i] > 0) {
            await new Promise(resolve => setTimeout(resolve, delaysMs[i]));
          }
          try {
            const readyResponse = await chrome.runtime.sendMessage({ type: 'browser-bridge:content-ready' });
            const queue = Array.isArray(readyResponse?.pendingQueue)
              ? readyResponse.pendingQueue
              : readyResponse?.pending
                ? [readyResponse.pending]
                : [];
            if (queue.length > 0) {
              logMessage(`[Browser Bridge] Received ${queue.length} pending capture(s) on content-ready`);
              for (const item of queue) {
                await receiveCapture(item);
              }
              return;
            }
          } catch (captureError) {
            logger.debug('[Browser Bridge] content-ready ping failed (non-fatal):', captureError);
            return;
          }
        }
      };
      void pollPendingCapture([0, 300, 900]);

      // Expose plugin registry globally for adapter access
      try {
        const { pluginRegistry } = await import('./plugins/plugin-registry');
        (window as any).pluginRegistry = pluginRegistry;
        logMessage('Plugin registry exposed on window.pluginRegistry');
      } catch (pluginError) {
        logger.warn('Failed to expose plugin registry globally:', pluginError);
      }

      // Expose initialization utilities for debugging
      if (process.env.NODE_ENV === 'development') {
        (window as any).appInitUtils = initializationUtils;
        logMessage('Initialization utilities exposed on window.appInitUtils');
      }
    } catch (error) {
      logger.error('Failed to initialize application with Session 10 architecture:', error);

      // Fallback to basic functionality if available
      logMessage('Attempting fallback initialization...');
      try {
        // Basic renderer initialization as fallback
        initializeRenderer();
        logMessage('Fallback renderer initialization completed');
      } catch (fallbackError) {
        logger.error('Fallback initialization also failed:', fallbackError);
      }
    }
  })();

  // Listen for connection status changes via the global event bus
  eventBus.on('connection:status-changed', ({ status }: { status: ConnectionStatus }) => {
    const isConnected = status === 'connected';
    logMessage(`[Content Script] MCP connection status changed: ${isConnected ? 'Connected' : 'Disconnected'}`);

    // Update the current adapter via the new plugin system
    const adapterStore = useAdapterStore.getState();
    const currentAdapterReg = adapterStore.getActiveAdapter();
    if (currentAdapterReg && currentAdapterReg.instance) {
      // Emit adapter connection status update event
      eventBus.emit('adapter:connection-status-changed', {
        isConnected,
        adapterId: adapterStore.activeAdapterName,
      });
      (window as any).mcpAdapter = currentAdapterReg.instance;
    }
  });

  // Improved initialization strategy for the function call renderer
  let rendererInitialized = false;

  // More robust initialization with retries if immediate initialization failed
  const initRendererWithRetry = (retries = 3, delay = 300) => {
    if (rendererInitialized) return; // Don't try again if already initialized

    if (document.readyState === 'complete' || document.readyState === 'interactive') {
      try {
        initializeRenderer();
        rendererInitialized = true;
        logMessage('Function call renderer initialized successfully on retry.');

        // Process any function calls that might have been missed
        setTimeout(() => {
          if (rendererInitialized) {
            renderFunctionCalls();
            checkForUnprocessedFunctionCalls();
          }
        }, 500);
      } catch (error) {
        logger.error('Error initializing function call renderer:', error);
        if (retries > 0) {
          logMessage(`Retrying renderer initialization in ${delay}ms... (${retries} retries left)`);
          setTimeout(() => initRendererWithRetry(retries - 1, delay), delay);
        } else {
          logMessage('Failed to initialize function call renderer after multiple retries.');
        }
      }
    } else {
      // DOM not fully ready, schedule another check
      logMessage('DOM not ready for renderer initialization, retrying...');
      setTimeout(() => initRendererWithRetry(retries, delay), 100); // Use shorter delay for readyState check
    }
  };

  // Also set up the standard initialization path as a fallback
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      if (!rendererInitialized) {
        initRendererWithRetry();
      }
    });
  } else {
    // If DOMContentLoaded already fired but initialization failed earlier
    if (!rendererInitialized) {
      initRendererWithRetry();
    }
  }

  // App version update handler
  function handleVersionUpdate(message: any, sendResponse: (response: any) => void): void {
    try {
      const { oldVersion, newVersion, timestamp } = message.data;
      logger.debug(`Extension updated from ${oldVersion} to ${newVersion}`);

      // Update config store with new version
      const configStore = useConfigStore.getState();
      configStore.setUserProperties({
        extensionVersion: newVersion,
        lastActiveDate: new Date().toISOString(),
      });

      // Emit version update event
      eventBus.emit('app:version-updated', { oldVersion, newVersion, timestamp });

      sendResponse({ success: true, timestamp: Date.now() });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error(`Error handling version update:`, error);
      sendResponse({ success: false, error: errorMessage });
    }
  }

  // Listen for messages from the background script
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    // Only this extension's own pages may command the content script.
    if (sender.id && sender.id !== chrome.runtime.id) return false;
    logMessage(`Message received in content script: ${JSON.stringify(message)}`); // Log all incoming messages

    // Use the new plugin system to get current adapter
    const adapterStore = useAdapterStore.getState();
    const currentAdapterReg = adapterStore.getActiveAdapter();
    const adapter = currentAdapterReg?.instance;

    if (message.command === 'getStats') {
      sendResponse({
        success: true,
        stats: {
          mcpConnected: useConnectionStore.getState().status === 'connected',
          activeSite: adapter?.name || 'Unknown',
        },
      });
    } else if (message.command === 'toggleSidebar') {
      // Use the sidebar plugin events since adapters may not have direct sidebar methods
      eventBus.emit('sidebar:toggle-requested', {});
      sendResponse({ success: true });
    } else if (message.command === 'showSidebarWithToolOutputs') {
      // Use the sidebar plugin events since adapters may not have direct sidebar methods
      eventBus.emit('sidebar:show-with-outputs', {});
      sendResponse({ success: true });
    } else if (message.command === 'callMcpTool') {
      // Handle MCP tool call requests from popup
      const { toolName, args } = message;
      if (toolName && args) {
        // Honor the user's per-tool enablement (meta-tools always allowed).
        const toolState = useToolStore.getState();
        const knownTool = toolState.availableTools?.some(t => t.name === toolName);
        if (knownTool && !toolState.enabledTools.has(toolName) && !META_TOOLS.has(toolName)) {
          sendResponse({ success: false, error: `Tool ${toolName} is disabled` });
          return true;
        }
        mcpClient
          .callTool(toolName, args)
          .then(result => {
            sendResponse({ success: true, result });
          })
          .catch(err => {
            const errorMsg = err instanceof Error ? err.message : String(err);
            sendResponse({ success: false, error: errorMsg });
          });
        return true; // Indicate we'll respond asynchronously
      } else {
        sendResponse({ success: false, error: 'Invalid tool call request' });
      }
    } else if (message.command === 'refreshSidebarContent') {
      // Use the sidebar plugin events since adapters may not have direct sidebar methods
      eventBus.emit('sidebar:refresh-content', {});
      sendResponse({ success: true });
    } else if (message.command === 'setFunctionCallRendering') {
      // Handle toggling function call rendering
      const { enabled } = message;
      if (rendererInitialized) {
        if (enabled) {
          logMessage('Starting function call monitoring.');
          startDirectMonitoring();
          // Run a check immediately after enabling
          renderFunctionCalls();
          checkForUnprocessedFunctionCalls();
        } else {
          logMessage('Stopping function call monitoring.');
          stopDirectMonitoring();
        }
        sendResponse({ success: true });
      } else {
        logMessage('Cannot toggle function call rendering: Renderer not initialized.');
        sendResponse({ success: false, error: 'Renderer not initialized' });
      }
    } else if (message.command === 'forceRenderFunctionCalls') {
      // Force a re-render/check for function calls
      if (rendererInitialized) {
        logMessage('Forcing function call render check.');
        renderFunctionCalls();
        checkForUnprocessedFunctionCalls();
        sendResponse({ success: true });
      } else {
        logMessage('Cannot force render: Renderer not initialized.');
        sendResponse({ success: false, error: 'Renderer not initialized' });
      }
    } else if (message.command === 'configureRenderer') {
      // Configure the renderer
      if (rendererInitialized) {
        logMessage(`Configuring function call renderer with options: ${JSON.stringify(message.options)}`);
        configureFunctionCallRenderer(message.options);
        sendResponse({ success: true });
      } else {
        logMessage('Cannot configure renderer: Not initialized.');
        sendResponse({ success: false, error: 'Renderer not initialized' });
      }
    }
    // Browser Bridge: capture pushed from the background (capture shortcut)
    else if (message.type === 'browser-bridge:insert-capture') {
      void receiveCapture(message.payload)
        .then(outcome => sendResponse({ success: outcome !== 'failed' }))
        .catch(() => sendResponse({ success: false }));
      return true; // Async response
    }
    // App version update handling
    else if (message.type === 'app:version-updated') {
      handleVersionUpdate(message, sendResponse);
      return true; // Async response
    }

    // Always return true if you want to use sendResponse asynchronously
    return true;
  });

  // Handle page unload to clean up resources (Session 10)
  window.addEventListener('beforeunload', async () => {
    logMessage('Page unloading - starting comprehensive cleanup...');

    try {
      // Cleanup all services first
      await cleanupAllServices();

      // Use the comprehensive cleanup from Session 10
      await applicationCleanup();

      // Legacy adapter cleanup is now handled by the plugin system cleanup
      // The applicationCleanup() already handles all plugin cleanup

      logMessage('Comprehensive cleanup completed');
    } catch (error) {
      logger.error('Error during comprehensive cleanup:', error);
    }
  });

  // Expose mcpClient to the global window object for renderer or debugging access
  (window as any).mcpClient = mcpClient;
  logger.debug('[Content Script] mcpClient exposed to window object for renderer use.');

  // Set the current adapter to global window object using the new plugin system
  const adapterStore = useAdapterStore.getState();
  const currentAdapterReg = adapterStore.getActiveAdapter();
  if (currentAdapterReg && currentAdapterReg.instance) {
    (window as any).mcpAdapter = currentAdapterReg.instance;
    logger.debug(`Current adapter (${currentAdapterReg.plugin.name}) exposed to window object as mcpAdapter.`);
  } else {
    logger.debug('[Content Script] No active adapter found to expose to window object.');
  }
}
