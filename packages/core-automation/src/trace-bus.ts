export interface TraceEvent { time: number; turnId: string; kind: string; detail: unknown }
export class TraceBus {
  private listeners = new Set<(event: TraceEvent) => void>();
  subscribe(listener: (event: TraceEvent) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  emit(turnId: string, kind: string, detail: unknown) {
    const event = {time: Date.now(), turnId, kind, detail};
    for (const listener of this.listeners) listener(event);
  }
}
