import { hasLiteralCommand, literalRows } from './render_prescript/src/parser/literalCommand';

// One user request can span several assistant replies and composer remounts.
export class GoogleRequest {
  navigated = false;
  queued = false;
  readonly reviewed = new WeakSet<Element>();
  readonly calls = new Map<string, 'pending' | 'approval' | 'finished'>();
  correction?: { id: string; tool: string; waiting: boolean };

  constructor(public restored = false) {}

  inspect(texts: string[], fresh: boolean) {
    const literals = texts.map(text => (hasLiteralCommand(text) ? literalRows(text) : undefined));
    const single = literals.length === 1 ? literals[0] : undefined;
    let allow = !literals.some(parsed => parsed?.trailing);
    if (this.correction) {
      allow =
        allow &&
        fresh &&
        this.correction.waiting &&
        single?.call?.tool === this.correction.tool &&
        single.call.id === this.correction.id;
      if (fresh && !allow) this.correction = { ...this.correction, waiting: false };
    }
    const trailing = single?.trailing;
    if (
      !fresh ||
      !trailing ||
      this.queued ||
      this.calls.has(trailing.id) ||
      [...this.calls.values()].some(status => status !== 'finished')
    )
      return { allow };
    return { allow, trailing };
  }

  async correct(id: string, tool: string, send: () => Promise<boolean>) {
    if (this.correction) return;
    const attempt = { id, tool, waiting: false };
    this.correction = attempt;
    attempt.waiting = await send();
  }

  canDispatch(id: string, automated: boolean) {
    const previous = this.calls.get(id);
    return !previous || (previous === 'approval' && !automated);
  }
}
