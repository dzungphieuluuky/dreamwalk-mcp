import { PlatformAdapter, setNativeValue } from './base.js';

export const chatgptAdapter: PlatformAdapter = {
  id: 'chatgpt',
  matches: (url) => url.hostname === 'chatgpt.com',
  getConversationKey: () => location.pathname,
  getAssistantMessageNodes: () =>
    Array.from(document.querySelectorAll<HTMLElement>('[data-message-author-role="assistant"]')),
  insertPrompt: (text) => {
    const input = document.querySelector<HTMLElement>('#prompt-textarea, textarea[data-id]');
    if (input) setNativeValue(input, text);
  },
  clickSubmit: () => {
    document.querySelector<HTMLButtonElement>('button[data-testid="send-button"]')?.click();
  },
};
