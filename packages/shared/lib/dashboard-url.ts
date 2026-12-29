export interface DashboardUrlOptions {
  metricsSupported?: boolean;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function parseSupportedUrl(rawUri?: string | null, opts?: DashboardUrlOptions): URL | null {
  if (typeof rawUri !== 'string') return null;
  const trimmed = rawUri.trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol === 'ws:') parsed.protocol = 'http:';
  else if (parsed.protocol === 'wss:') parsed.protocol = 'https:';
  else if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;

  const isLoopback = LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (!isLoopback && opts?.metricsSupported !== true) return null;

  return parsed;
}

export function metricsOriginFor(rawUri?: string | null, opts?: DashboardUrlOptions): string | null {
  const parsed = parseSupportedUrl(rawUri, opts);
  return parsed ? parsed.origin : null;
}

export function dashboardUrlFor(rawUri?: string | null, opts?: DashboardUrlOptions): string | null {
  const parsed = parseSupportedUrl(rawUri, opts);
  return parsed ? `${parsed.origin}/dashboard` : null;
}
