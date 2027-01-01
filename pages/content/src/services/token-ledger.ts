import {
  canPromoteConversation,
  normalizeConversationKey,
} from '../../../../packages/core-automation/src/conversation-scope';

import type { ResultUsage } from '../types/plugins';

export const LEDGER_BUDGET_TOKENS = 150_000;
const SCALE_FLOOR = 0.25;
const CHARS_PER_TOKEN = 3;
const CODE_PUNCT = new Set('{}[]()<>:;,.=+-*/\\|&!?\'\"`~@#$%^');

/**
 * Exact integer-twelfths content-aware token estimator (zero float drift):
 * - CJK / fullwidth: 8/12 token/char (~1.5 chars/token)
 * - Code / JSON punctuation: 4/12 token/char (3 chars/token)
 * - Prose / Latin / whitespace: 3/12 token/char (4 chars/token)
 */
function tokenTwelfths(text: string): number {
  if (typeof text !== 'string' || text.length === 0) return 0;
  let twelfths = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (
      (c >= 0x3000 && c <= 0x9fff) ||
      (c >= 0xac00 && c <= 0xd7af) ||
      (c >= 0xf900 && c <= 0xfaff) ||
      (c >= 0xff00 && c <= 0xffef)
    ) {
      twelfths += 8;
    } else if (CODE_PUNCT.has(text[i])) {
      twelfths += 4;
    } else {
      twelfths += 3;
    }
  }
  return twelfths;
}

export function estimateTextTokens(text: string): number {
  return Math.ceil(tokenTwelfths(text) / 12);
}

export function resultUsage(raw: string, body: string, mode: string): ResultUsage {
  const file = mode === 'file' || mode === 'stub' || mode === 'delta';
  const tokens = estimateTextTokens(body);
  return {
    mode,
    fileChars: file ? body.length : 0,
    fileTokens: file ? tokens : 0,
    savedChars: Math.max(0, raw.length - body.length),
    savedTokens: Math.max(0, estimateTextTokens(raw) - tokens),
  };
}

/** Tracks confirmed input and observed replies separately from the host's context counter. */
export class TokenLedger {
  private chars = 0;
  private twelfths = 0;
  private anchoredTokens = 0;
  private path: string | null = null;

  /** Reset when the conversation key changes (SPA conversation switch), preserving on ephemeral promotion. */
  trackConversation(urlOrPath: string): void {
    const nextKey = normalizeConversationKey(urlOrPath);
    if (this.path === null) {
      this.path = nextKey;
      return;
    }
    if (this.path === nextKey) return;
    if (canPromoteConversation(this.path, nextKey)) {
      this.path = nextKey;
      return;
    }
    this.path = nextKey;
    this.chars = 0;
    this.twelfths = 0;
    this.anchoredTokens = 0;
  }

  /** Reset when the conversation path differs from the tracked one. */
  trackPath(pathname: string): void {
    this.trackConversation(pathname);
  }

  addChars(count: number, tokens = count / CHARS_PER_TOKEN): void {
    if (!Number.isFinite(count) || count <= 0 || !Number.isFinite(tokens) || tokens < 0) return;
    this.chars += Math.floor(count);
    this.twelfths += Math.round(tokens * 12);
  }

  addText(text: string): void {
    this.addChars(text.length, tokenTwelfths(text) / 12);
  }

  /** Re-anchor ledger to ground-truth host context tokens (e.g. AI Studio token counter). */
  anchorContextTokens(tokens: number): void {
    if (Number.isFinite(tokens) && tokens >= 0) this.anchoredTokens = Math.floor(tokens);
  }

  get totalChars(): number {
    return this.chars;
  }

  get estimatedTokens(): number {
    return Math.ceil(this.twelfths / 12);
  }

  get effectiveTokens(): number {
    return Math.max(this.estimatedTokens, this.anchoredTokens);
  }

  /** 1.0 below half budget, linear to SCALE_FLOOR at budget, floored after. */
  capScale(): number {
    const est = this.effectiveTokens;
    const start = LEDGER_BUDGET_TOKENS / 2;
    if (est <= start) return 1;
    if (est >= LEDGER_BUDGET_TOKENS) return SCALE_FLOOR;
    return 1 - ((est - start) / (LEDGER_BUDGET_TOKENS - start)) * (1 - SCALE_FLOOR);
  }

  reset(): void {
    this.chars = 0;
    this.twelfths = 0;
    this.anchoredTokens = 0;
  }
}

export const tokenLedger = new TokenLedger();
