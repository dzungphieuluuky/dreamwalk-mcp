import { PlatformAdapter, setNativeValue } from './base.js';

export const perplexityAdapter: PlatformAdapter = {
  id: 'perplexity',
  matches: (url) => url.hostname === 'www.perplexity.ai',
  getConversationKey: () => location.pathname,
  getAssistantMessageNodes: () =>
    Array.from(document.querySelectorAll<HTMLElement>('.prose, [data-testid="answer"]')),
  insertPrompt: (text) => {
    const input = document.querySelector<HTMLElement>('textarea');
    if (input) setNativeValue(input, text);
  },
  clickSubmit: () => {
    document.querySelector<HTMLButtonElement>('button[aria-label="Submit"]')?.click();
  },
};
