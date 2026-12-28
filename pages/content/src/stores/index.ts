import { useConnectionStore } from './connection.store';
import { useToolStore } from './tool.store';
import { useUIStore } from './ui.store';
import { useAdapterStore } from './adapter.store';
import { createLogger } from '@extension/shared/lib/logger';

const logger = createLogger('Stores');

export { useConnectionStore } from './connection.store';
export type { ConnectionState } from './connection.store';

export { useToolStore } from './tool.store';
export type { ToolState } from './tool.store';

export { useUIStore } from './ui.store';
export type { UIState } from './ui.store';

export { useAdapterStore } from './adapter.store';
export type { AdapterState } from './adapter.store';

export async function initializeAllStores(): Promise<void> {
  logger.debug('Initializing all stores...');
  useConnectionStore.getState();
  useToolStore.getState();
  useUIStore.getState();
  useAdapterStore.getState();
  logger.debug('All stores accessed/initialized.');
}
