import { PlatformAdapter, setNativeValue } from './base.js';

interface PlatformSpec {
  id: string;
  host: string;
  transcript: string;
  messages: string;
  streaming: (node: HTMLElement) => boolean;
  input: string;
  submit: string;
}

const SPECS: PlatformSpec[] = [
  {
    id: 'chatgpt',
    host: 'chatgpt.com',
    transcript: 'main',
    messages: '[data-message-author-role="assistant"]',
    streaming: (n) =>
      Boolean(n.querySelector('.result-streaming') || document.querySelector('button[data-testid="stop-button"]')),
    input: '#prompt-textarea, textarea[data-id]',
    submit: 'button[data-testid="send-button"]',
  },
  {
    id: 'claude',
    host: 'claude.ai',
    transcript: 'main',
    messages: '[data-is-streaming], .font-claude-message',
    streaming: (n) =>
      n.getAttribute('data-is-streaming') === 'true' ||
      Boolean(n.closest('[data-is-streaming="true"]')) ||
      Boolean(document.querySelector('button[aria-label="Stop response"]')),
    input: '[contenteditable="true"].ProseMirror',
    submit: 'button[aria-label="Send message"]',
  },
  {
    id: 'gemini',
    host: 'gemini.google.com',
    transcript: 'chat-window, infinite-scroller, main',
    messages: 'model-response, .response-content',
    streaming: (n) =>
      n.getAttribute('aria-busy') === 'true' ||
      Boolean(n.querySelector('[aria-busy="true"], .loading-indicator')) ||
      Boolean(document.querySelector('button[aria-label*="Stop"], mat-icon[data-mat-icon-name="stop"]')),
    input: '.ql-editor[contenteditable="true"], textarea',
    submit: 'button.send-button, button[aria-label*="Send"]',
  },
  {
    id: 'grok',
    host: 'grok.com',
    transcript: 'main',
    messages: '[data-testid="assistant-message"], .message-bubble',
    streaming: (n) =>
      n.getAttribute('aria-busy') === 'true' || Boolean(document.querySelector('button[aria-label*="Stop"]')),
    input: 'textarea, [contenteditable="true"]',
    submit: 'button[type="submit"]',
  },
  {
    id: 'perplexity',
    host: 'www.perplexity.ai',
    transcript: 'main',
    messages: '.prose, [data-testid="answer"]',
    streaming: (n) =>
      n.getAttribute('aria-busy') === 'true' || Boolean(document.querySelector('button[aria-label*="Stop"]')),
    input: 'textarea',
    submit: 'button[aria-label="Submit"]',
  },
];

function makeAdapter(s: PlatformSpec): PlatformAdapter {
  return {
    id: s.id,
    matches: (url) => url.hostname === s.host,
    getConversationKey: () => location.pathname,
    getTranscriptRoot: () => document.querySelector(s.transcript) ?? document.body,
    getAssistantMessageNodes: () => Array.from(document.querySelectorAll<HTMLElement>(s.messages)),
    isMessageStreaming: s.streaming,
    insertPrompt: (text) => {
      const el = document.querySelector<HTMLElement>(s.input);
      if (el) setNativeValue(el, text);
    },
    clickSubmit: () => document.querySelector<HTMLButtonElement>(s.submit)?.click(),
  };
}

const ADAPTERS: PlatformAdapter[] = SPECS.map(makeAdapter);

export function detectPlatform(url = new URL(location.href)): PlatformAdapter | null {
  return ADAPTERS.find((a) => a.matches(url)) ?? null;
}

export type { PlatformAdapter } from './base.js';
