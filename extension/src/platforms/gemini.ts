import { PlatformAdapter, setNativeValue } from './base.js';

export const geminiAdapter: PlatformAdapter = {
  id: 'gemini',
  matches: (url) => url.hostname === 'gemini.google.com',
  getConversationKey: () => location.pathname,
  getAssistantMessageNodes: () =>
    Array.from(document.querySelectorAll<HTMLElement>('model-response, .response-content')),
  insertPrompt: (text) => {
    const input = document.querySelector<HTMLElement>('.ql-editor[contenteditable="true"], textarea');
    if (input) setNativeValue(input, text);
  },
  clickSubmit: () => {
    document.querySelector<HTMLButtonElement>('button.send-button, button[aria-label*="Send"]')?.click();
  },
};
