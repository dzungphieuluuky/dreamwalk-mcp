/**
 * Core Architecture Components
 *
 * Exports all core architectural components for the Dreamwalk MCP.
 */

export { contextBridge, ContextBridge } from './context-bridge';
export type { ContextMessage, ContextBridgeConfig } from './context-bridge';

// Main initialization system (Session 10)
export {
  applicationInit,
  applicationCleanup,
  getInitializationStatus,
  forceReinitialization,
  initializationUtils,
} from './main-initializer';

// UI initialization utilities
export {
  initializeUIApplication,
  initializePopupApp,
  initializeOptionsApp,
  setupUICleanup,
  setupPopupApp,
  setupOptionsApp,
} from './ui-initializer';

// Import for default export
import { contextBridge } from './context-bridge';

// Re-export default instances for convenience
export default {
  contextBridge,
};
