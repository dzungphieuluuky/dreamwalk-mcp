export function sendToBackground(event: Record<string, unknown>): void {
  try {
    const rt = (globalThis as { chrome?: typeof chrome }).chrome?.runtime;
    if (typeof rt?.sendMessage === 'function') {
      void Promise.resolve(rt.sendMessage({ type: 'mcp:metrics', event })).catch(() => {});
    }
  } catch {
    // Best-effort telemetry must never interrupt host page flows.
  }
}

export function reportModelCall(outcome: 'valid' | 'unknown_tool' | 'invalid_args' | 'malformed'): void {
  sendToBackground({ kind: 'model_call', outcome });
}
