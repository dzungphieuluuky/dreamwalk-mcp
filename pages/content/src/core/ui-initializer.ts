/**
 * UI Initialization Example (Session 10)
 * 
 * Example implementation for popup and options page initialization.
 * This demonstrates how to initialize the core application before rendering React UI.
 */

import React from 'react';
import ReactDOM from 'react-dom/client';
import { applicationInit, applicationCleanup } from '../core/main-initializer';
import { logMessage } from '../utils/helpers';
import { createLogger } from '@extension/shared/lib/logger';

// Simple logger for UI contexts

const logger = createLogger('UILogger');

class UILogger {
  constructor(private context: string) {}
  
  log(message: string, ...args: any[]): void {
    logMessage(`[${this.context}] ${message}`);
    if (args.length > 0) {
      logger.debug(...args);
    }
  }
  
  error(message: string, ...args: any[]): void {
    logger.error(`${message}`, ...args);
  }
}

/**
 * Initialize and render a React application with proper core initialization
 */
export async function initializeUIApplication(
  appComponent: React.ComponentType,
  rootElementId: string = 'root',
  context: string = 'UI'
): Promise<void> {

  
  logger.debug('UI application initialization started...');
  
  try {
    // Step 1: Initialize core application
    logger.debug('Initializing core application...');
    await applicationInit();
    logger.debug('Core application initialized successfully.');

    // Step 2: Find root element
    const rootElement = document.getElementById(rootElementId);
    if (!rootElement) {
      throw new Error(`Root element #${rootElementId} not found`);
    }

    // Step 3: Create React root and render
    logger.debug('Creating React root and rendering application...');
    const root = ReactDOM.createRoot(rootElement);
    
    // Use React.createElement instead of JSX to avoid TypeScript compilation issues
    root.render(
      React.createElement(
        React.StrictMode,
        null,
        React.createElement(appComponent)
      )
    );
    
    logger.debug('React UI rendered successfully.');

  } catch (error) {
    logger.error('Failed to initialize and render UI application:', error);
    
    // Display an error message in the UI if possible
    const rootElement = document.getElementById(rootElementId);
    if (rootElement) {
      const container = document.createElement('div');
      container.style.cssText =
        'color: #ef4444; padding: 20px; font-family: system-ui, -apple-system, sans-serif; background: #fef2f2; border: 1px solid #fecaca; border-radius: 8px; margin: 20px;';

      const heading = document.createElement('h3');
      heading.style.cssText = 'margin: 0 0 10px 0; color: #dc2626;';
      heading.textContent = 'Application Initialization Error';

      const message = document.createElement('p');
      message.style.margin = '0';
      message.textContent = error instanceof Error ? error.message : String(error);

      const details = document.createElement('details');
      details.style.marginTop = '10px';

      const summary = document.createElement('summary');
      summary.style.cssText = 'cursor: pointer; color: #dc2626;';
      summary.textContent = 'Technical Details';

      const pre = document.createElement('pre');
      pre.style.cssText =
        'margin-top: 10px; font-size: 12px; background: #fff; padding: 10px; border-radius: 4px; overflow: auto;';
      pre.textContent = error instanceof Error ? (error.stack ?? 'No stack trace available') : 'No stack trace available';

      details.append(summary, pre);
      container.append(heading, message, details);
      rootElement.replaceChildren(container);
    }
    
    throw error; // Re-throw for any external error handling
  }
}

/**
 * Example popup initialization
 */
export async function initializePopupApp(AppComponent: React.ComponentType): Promise<void> {
  return initializeUIApplication(AppComponent, 'root', 'PopupApp');
}

/**
 * Example options page initialization
 */
export async function initializeOptionsApp(AppComponent: React.ComponentType): Promise<void> {
  return initializeUIApplication(AppComponent, 'root', 'OptionsApp');
}

/**
 * Cleanup handler for UI applications
 */
export function setupUICleanup(): void {
  // Optional: Cleanup when the page/popup closes
  // Note: This might not always run reliably for popups due to their lifecycle
  window.addEventListener('beforeunload', () => {
    applicationCleanup().catch(err => {
      logger.error('Error during UI cleanup:', err);
    });
  });

  // For Chrome extension contexts, also listen for the page hiding
  window.addEventListener('pagehide', () => {
    applicationCleanup().catch(err => {
      logger.error('Error during page hide cleanup:', err);
    });
  });
}

/**
 * Complete popup app setup (example usage)
 */
export async function setupPopupApp(AppComponent: React.ComponentType): Promise<void> {
  setupUICleanup();
  await initializePopupApp(AppComponent);
}

/**
 * Complete options app setup (example usage)
 */
export async function setupOptionsApp(AppComponent: React.ComponentType): Promise<void> {
  setupUICleanup();
  await initializeOptionsApp(AppComponent);
}

// Export for convenience
export { applicationInit, applicationCleanup } from '../core/main-initializer';
