import { PlatformAdapter } from './base.js';
import { chatgptAdapter } from './chatgpt.js';
import { claudeAdapter } from './claude.js';
import { geminiAdapter } from './gemini.js';
import { grokAdapter } from './grok.js';
import { perplexityAdapter } from './perplexity.js';

const ADAPTERS: PlatformAdapter[] = [
  chatgptAdapter,
  claudeAdapter,
  geminiAdapter,
  grokAdapter,
  perplexityAdapter,
];

export function detectPlatform(url = new URL(location.href)): PlatformAdapter | null {
  return ADAPTERS.find((a) => a.matches(url)) ?? null;
}

export type { PlatformAdapter } from './base.js';
