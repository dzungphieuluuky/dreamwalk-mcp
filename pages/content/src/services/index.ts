/**
 * Services Index
 *
 * Centralized export point for all application services
 */

import { createLogger } from '@extension/shared/lib/logger';
import { stopPeriodicHistoryCleanup } from '../render_prescript/src/mcpexecute/storage';
const logger = createLogger('Services Index');

export {
  AutomationService,
  automationService,
  initializeAutomationService,
  cleanupAutomationService,
  type AutomationState,
  type ToolExecutionCompleteDetail,
} from './automation.service';

export {
  MetricsObserver,
  metricsObserver,
  initializeMetricsObserver,
  cleanupMetricsObserver,
  reportDeliveryMetrics,
  type ClientMetricPayload,
} from './metrics-observer';

export {
  SelfReflectionObserver,
  selfReflectionObserver,
  initializeSelfReflectionObserver,
  cleanupSelfReflectionObserver,
} from './self-reflection-recovery';

// Export initialization function for all services
export async function initializeAllServices(): Promise<void> {
  logger.debug('[Services] Initializing all application services...');

  try {
    // Initialize automation service
    const { initializeAutomationService } = await import('./automation.service');
    initializeAutomationService();
    const { initializeMetricsObserver } = await import('./metrics-observer');
    initializeMetricsObserver();
    const { initializeSelfReflectionObserver } = await import('./self-reflection-recovery');
    initializeSelfReflectionObserver();

    logger.debug('[Services] All services initialized successfully');
  } catch (error) {
    logger.error('[Services] Error initializing services:', error);
    throw error;
  }
}

// Export cleanup function for all services
export async function cleanupAllServices(): Promise<void> {
  logger.debug('[Services] Cleaning up all application services...');

  try {
    stopPeriodicHistoryCleanup();
    // Cleanup automation service
    const { cleanupAutomationService } = await import('./automation.service');
    cleanupAutomationService();
    const { cleanupMetricsObserver } = await import('./metrics-observer');
    cleanupMetricsObserver();
    const { cleanupSelfReflectionObserver } = await import('./self-reflection-recovery');
    cleanupSelfReflectionObserver();

    logger.debug('[Services] All services cleaned up successfully');
  } catch (error) {
    logger.error('[Services] Error cleaning up services:', error);
  }
}
