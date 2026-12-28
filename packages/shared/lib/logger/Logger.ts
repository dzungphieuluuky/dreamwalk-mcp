export enum LogLevel {
  DEBUG = 0,
  INFO = 1,
  WARN = 2,
  ERROR = 3,
  NONE = 4,
}

export type LogLevelString = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR' | 'NONE';

export interface LoggerConfig {
  level: LogLevel;
  componentLevels?: Record<string, LogLevel>;
  persist?: boolean;
  storageKey?: string;
}

export interface ILogger {
  debug(...args: any[]): void;
  info(...args: any[]): void;
  warn(...args: any[]): void;
  error(...args: any[]): void;
  setLevel(level: LogLevel | LogLevelString): void;
  getLevel(): LogLevel;
  setComponentLevel(component: string, level: LogLevel | LogLevelString): void;
  getComponentLevel(component: string): LogLevel | undefined;
  resetToDefaults(): void;
}

const parseLevel = (level: LogLevel | LogLevelString): LogLevel =>
  typeof level === 'number' ? level : LogLevel[level];

export class Logger implements ILogger {
  private level: LogLevel;
  private componentLevels: Map<string, LogLevel>;

  constructor(
    private namespace = '',
    config?: Partial<LoggerConfig>,
  ) {
    this.level = config?.level ?? LogLevel.ERROR;
    this.componentLevels = new Map(Object.entries(config?.componentLevels ?? {}));
  }

  private shouldLog(messageLevel: LogLevel): boolean {
    const effective = (this.namespace ? this.componentLevels.get(this.namespace) : undefined) ?? this.level;
    return messageLevel >= effective;
  }

  private fmt(args: any[]): any[] {
    return this.namespace ? [`[${this.namespace}]`, ...args] : args;
  }

  debug(...args: any[]): void {
    if (this.shouldLog(LogLevel.DEBUG)) console.debug(...this.fmt(args));
  }
  info(...args: any[]): void {
    if (this.shouldLog(LogLevel.INFO)) console.info(...this.fmt(args));
  }
  warn(...args: any[]): void {
    if (this.shouldLog(LogLevel.WARN)) console.warn(...this.fmt(args));
  }
  error(...args: any[]): void {
    if (this.shouldLog(LogLevel.ERROR)) console.error(...this.fmt(args));
  }
  setLevel(level: LogLevel | LogLevelString): void {
    this.level = parseLevel(level);
  }
  getLevel(): LogLevel {
    return this.level;
  }
  setComponentLevel(component: string, level: LogLevel | LogLevelString): void {
    this.componentLevels.set(component, parseLevel(level));
  }
  getComponentLevel(component: string): LogLevel | undefined {
    return this.componentLevels.get(component);
  }
  resetToDefaults(): void {
    this.level = LogLevel.ERROR;
    this.componentLevels.clear();
  }
  child(namespace: string): Logger {
    return new Logger(namespace, { level: this.level, componentLevels: Object.fromEntries(this.componentLevels) });
  }
}
