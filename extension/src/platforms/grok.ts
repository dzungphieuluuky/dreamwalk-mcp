import { PlatformAdapter, setNativeValue } from './base.js';

export const grokAdapter: PlatformAdapter = {
  id: 'grok',
  matches: (url) => url.hostname === 'grok.com',
  getConversationKey: () => location.pathname,
  getAssistantMessageNodes: () =>
    Array.from(document.querySelectorAll<HTMLElement>('[data-testid="assistant-message"], .message-bubble')),
  insertPrompt: (text) => {
    const input = document.querySelector<HTMLElement>('textarea, [contenteditable="true"]');
    if (input) setNativeValue(input, text);
  },
  clickSubmit: () => {
    document.querySelector<HTMLButtonElement>('button[type="submit"]')?.click();
  },
};
