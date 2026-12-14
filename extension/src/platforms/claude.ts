import { PlatformAdapter, setNativeValue } from './base.js';

export const claudeAdapter: PlatformAdapter = {
  id: 'claude',
  matches: (url) => url.hostname === 'claude.ai',
  getConversationKey: () => location.pathname,
  getAssistantMessageNodes: () =>
    Array.from(document.querySelectorAll<HTMLElement>('[data-is-streaming], .font-claude-message')),
  insertPrompt: (text) => {
    const input = document.querySelector<HTMLElement>('[contenteditable="true"].ProseMirror');
    if (input) setNativeValue(input, text);
  },
  clickSubmit: () => {
    document.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')?.click();
  },
};
