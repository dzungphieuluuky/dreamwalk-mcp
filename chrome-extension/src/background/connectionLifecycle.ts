import { isLoopback } from '../../../packages/core-protocol/src/streamable-http';
import type { TransportType } from '../mcpclient/index';

export const DEFAULT_STREAMABLE_HTTP_URL = 'http://localhost:3006/mcp';
export const DEFAULT_CONNECTION_TYPE: TransportType = 'streamable-http';

export function defaultServerUrlFor(_type: TransportType = DEFAULT_CONNECTION_TYPE): string {
  return DEFAULT_STREAMABLE_HTTP_URL;
}

export function resolveServerConfig(
  stored: { mcpServerUrl?: string; mcpConnectionType?: string },
  _fallbackType: TransportType = DEFAULT_CONNECTION_TYPE,
): { uri: string; connectionType: TransportType } {
  const rawUri = stored.mcpServerUrl?.trim() || '';
  if (
    !rawUri ||
    rawUri === 'http://localhost:3006/sse' ||
    rawUri === 'http://127.0.0.1:3006/sse' ||
    /^wss?:\/\/(?:localhost|127\.0\.0\.1):3006\/message$/.test(rawUri)
  ) {
    return { uri: DEFAULT_STREAMABLE_HTTP_URL, connectionType: 'streamable-http' };
  }
  return { uri: rawUri, connectionType: 'streamable-http' };
}

export function validateProxyTokenUpdate(input: {
  isOptionsPage: boolean;
  parsedUrl: URL;
  proxyToken: unknown;
}): 'unchanged' | 'clear' | 'set' {
  if (input.proxyToken === undefined) return 'unchanged';
  if (!input.isOptionsPage || typeof input.proxyToken !== 'string') {
    throw new Error('Only extension options can change the proxy token');
  }
  if (!input.proxyToken) return 'clear';
  if (!isLoopback(input.parsedUrl) || !/^[!-~]+$/.test(input.proxyToken)) {
    throw new Error('Use a loopback URL and a proxy token without spaces or control characters');
  }
  return 'set';
}

const MANIFEST_MATCH_PATTERN_RE = /^(\*|https?):\/\/(\*\.)?([^/*]+)(\/.*)$/;

export function isAllowedSidebarHostUrl(
  senderUrl: string,
  contentScripts?: Array<{ matches?: string[] }>,
  fallbackMatch?: (url: string) => boolean,
): boolean {
  if (!senderUrl) return false;
  let url: URL;
  try {
    url = new URL(senderUrl);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return false;
  }

  const parsedPatterns = (contentScripts ?? [])
    .flatMap(cs => cs.matches ?? [])
    .map(pattern => MANIFEST_MATCH_PATTERN_RE.exec(pattern))
    .filter((match): match is RegExpExecArray => match !== null);

  if (parsedPatterns.length === 0) {
    return Boolean(fallbackMatch?.(senderUrl));
  }

  const host = url.hostname.toLowerCase();
  const target = url.pathname + url.search;

  return parsedPatterns.some(match => {
    const scheme = match[1].toLowerCase();
    const hasWildcardSubdomain = Boolean(match[2]);
    const patternHost = match[3].toLowerCase();
    const pathPart = match[4];

    if (scheme === '*') {
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    } else if (url.protocol !== `${scheme}:`) {
      return false;
    }

    const hostMatches = hasWildcardSubdomain
      ? host === patternHost || host.endsWith(`.${patternHost}`)
      : host === patternHost;
    if (!hostMatches) return false;

    if (!pathPart.includes('*')) {
      return url.pathname === pathPart;
    }
    const escaped = pathPart.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp(`^${escaped}$`).test(target);
  });
}

export function computeReconnectBackoffMs(attempts: number, opts?: { baseMs?: number; maxMs?: number }): number {
  if (attempts <= 0) return 0;
  const baseMs = opts?.baseMs ?? 1_000;
  const maxMs = opts?.maxMs ?? 30_000;
  return Math.min(baseMs * 2 ** Math.min(attempts - 1, 10), maxMs);
}

export interface ConnectionAttemptControllerOptions {
  minUptimeMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  now?: () => number;
}

/**
 * Owns the single connection-attempt and backoff-retry lock in the background worker.
 * Every attempt gets a monotonic token so a superseded attempt (including a manual
 * reconnect to the exact same endpoint) can never clear the lock or trigger a stale retry.
 */
export class ConnectionAttemptController {
  private readonly minUptimeMs: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly now: () => number;
  private nextId = 0;
  private activeId: number | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private stabilityTimer: ReturnType<typeof setTimeout> | null = null;
  private connectedSince: number | null = null;
  private attemptCount = 0;

  constructor(options: ConnectionAttemptControllerOptions = {}) {
    this.minUptimeMs = options.minUptimeMs ?? 10_000;
    this.baseBackoffMs = options.baseBackoffMs ?? 1_000;
    this.maxBackoffMs = options.maxBackoffMs ?? 30_000;
    this.now = options.now ?? (() => Date.now());
  }

  get isConnecting(): boolean {
    return this.activeId !== null;
  }

  get isWaitingRetry(): boolean {
    return this.retryTimer !== null;
  }

  get attempts(): number {
    return this.attemptCount;
  }

  get isStable(): boolean {
    return this.connectedSince !== null && this.now() - this.connectedSince >= this.minUptimeMs;
  }

  /** Claim the lock for an automatic attempt. Returns null if another attempt already owns it. */
  beginAuto(resetCounter = false): number | null {
    if (this.activeId !== null) return null;
    this.clearRetryTimer();
    this.clearStabilityTimer();
    this.connectedSince = null;
    if (resetCounter) this.attemptCount = 0;
    this.attemptCount++;
    this.activeId = ++this.nextId;
    return this.activeId;
  }

  /** Supersede any in-flight attempt or pending backoff timer (manual reconnect / config change). */
  supersede(): number {
    this.clearRetryTimer();
    this.clearStabilityTimer();
    this.connectedSince = null;
    this.attemptCount = 0;
    this.activeId = ++this.nextId;
    return this.activeId;
  }

  isCurrent(id: number): boolean {
    return this.activeId === id;
  }

  /** Mark the current attempt connected and start the minUptime stability gate. */
  markConnected(id: number): boolean {
    if (this.activeId !== id) return false;
    this.clearRetryTimer();
    this.clearStabilityTimer();
    this.activeId = null;
    this.connectedSince = this.now();
    if (this.minUptimeMs <= 0) {
      this.attemptCount = 0;
    } else {
      this.stabilityTimer = setTimeout(() => {
        this.stabilityTimer = null;
        if (this.connectedSince !== null && this.now() - this.connectedSince >= this.minUptimeMs) {
          this.attemptCount = 0;
        }
      }, this.minUptimeMs);
    }
    return true;
  }

  /** Record a disconnect and compute whether the prior session survived minUptimeMs. */
  recordDisconnect(): { wasStable: boolean; attempts: number; nextDelayMs: number } {
    this.clearStabilityTimer();
    const uptime = this.connectedSince !== null ? this.now() - this.connectedSince : 0;
    const wasStable = this.connectedSince !== null && uptime >= this.minUptimeMs;
    this.connectedSince = null;
    if (wasStable) {
      this.attemptCount = 0;
      return { wasStable: true, attempts: 0, nextDelayMs: 0 };
    }
    this.attemptCount = Math.max(1, this.attemptCount);
    const nextDelayMs = computeReconnectBackoffMs(this.attemptCount, {
      baseMs: this.baseBackoffMs,
      maxMs: this.maxBackoffMs,
    });
    return { wasStable: false, attempts: this.attemptCount, nextDelayMs };
  }

  /** Schedule a delayed reconnect attempt when no attempt currently holds the lock. */
  scheduleDelayedReconnect(delayMs: number, onRetry: () => void): boolean {
    if (this.activeId !== null) return false;
    const id = ++this.nextId;
    this.activeId = id;
    return this.scheduleRetry(id, delayMs, onRetry);
  }

  /** Release the lock if and only if `id` is still the current owner. */
  finish(id: number, resetCounter = false): void {
    if (this.activeId !== id) return;
    this.clearRetryTimer();
    if (resetCounter) this.attemptCount = 0;
    this.activeId = null;
  }

  /** Hold the lock through backoff, firing `onRetry` only if `id` still owns the lock. */
  scheduleRetry(id: number, delayMs: number, onRetry: () => void): boolean {
    if (this.activeId !== id) return false;
    this.clearRetryTimer();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.activeId !== id) return;
      this.activeId = null;
      onRetry();
    }, delayMs);
    return true;
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private clearStabilityTimer(): void {
    if (this.stabilityTimer !== null) {
      clearTimeout(this.stabilityTimer);
      this.stabilityTimer = null;
    }
  }
}
