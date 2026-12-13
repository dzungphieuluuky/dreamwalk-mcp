/**
 * Session token ledger — estimates tokens delivered to the host model from
 * tool results (delivered attachment bodies + range fetches) at chars/3
 * (deliberate over-count vs the usual chars/4, so thresholds fire early).
 *
 * The host owns chat history (200k–1M window, unknown), so this cannot
 * compact — it only tightens future deliveries: capScale shrinks the
 * post-processor budgets as the cumulative estimate grows past half of a
 * conservative 150k-token budget, floored at 0.25.
 *
 * Resets when the chat path changes (SPA conversation switch).
 */

export const LEDGER_BUDGET_TOKENS = 150_000;
const SCALE_FLOOR = 0.25;
const CHARS_PER_TOKEN = 3;

export class TokenLedger {
  private chars = 0;
  private path: string | null = null;

  /** Reset when the conversation path differs from the tracked one. */
  trackPath(pathname: string): void {
    if (this.path === null) {
      this.path = pathname;
      return;
    }
    if (this.path !== pathname) {
      this.path = pathname;
      this.chars = 0;
    }
  }

  addChars(count: number): void {
    if (Number.isFinite(count) && count > 0) this.chars += Math.floor(count);
  }

  addText(text: string): void {
    this.addChars(text.length);
  }

  get totalChars(): number {
    return this.chars;
  }

  get estimatedTokens(): number {
    return Math.ceil(this.chars / CHARS_PER_TOKEN);
  }

  /** 1.0 below half budget, linear to SCALE_FLOOR at budget, floored after. */
  capScale(): number {
    const est = this.estimatedTokens;
    const start = LEDGER_BUDGET_TOKENS / 2;
    if (est <= start) return 1;
    if (est >= LEDGER_BUDGET_TOKENS) return SCALE_FLOOR;
    return 1 - ((est - start) / (LEDGER_BUDGET_TOKENS - start)) * (1 - SCALE_FLOOR);
  }

  reset(): void {
    this.chars = 0;
  }
}

export const tokenLedger = new TokenLedger();
