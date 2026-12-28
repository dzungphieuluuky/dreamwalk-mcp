export { Logger, LogLevel } from './Logger.js';
export type { ILogger, LoggerConfig, LogLevelString } from './Logger.js';
import { Logger } from './Logger.js';
import type { LoggerConfig } from './Logger.js';

let globalLogger: Logger | null = null;

export const getGlobalLogger = (config?: Partial<LoggerConfig>): Logger => (globalLogger ??= new Logger('', config));
export const createLogger = (namespace: string, config?: Partial<LoggerConfig>): Logger =>
  getGlobalLogger(config).child(namespace);
export const initializeLogger = (config?: Partial<LoggerConfig>): Logger => getGlobalLogger(config);
export default { createLogger, getGlobalLogger, initializeLogger };
