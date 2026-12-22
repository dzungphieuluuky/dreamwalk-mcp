import { DeclarativeHostAdapter, type ButtonInsertionPoint } from './declarative.adapter';

const PRIMARY_CONTAINERS = ['.flex.shrink-0.items-center.gap-1', '.flex.items-center.gap-1\\.5'];
const FALLBACK_CONTAINERS = ['.flex.items-center.gap-1\\.5', '.flex.shrink-0.items-center.gap-1'];

function findOpenRouterInsertionPoint(doc: Document): ButtonInsertionPoint | null {
  const sendButton =
    doc.querySelector('button[data-testid="send-button"]') ??
    doc.querySelector('button[aria-label="Send message"], button[aria-label="Send prompt"]');
  if (sendButton) {
    const rightGroup = sendButton.parentElement;
    const leftGroup = rightGroup?.previousElementSibling ?? null;
    if (leftGroup?.querySelector('button')) {
      return { container: leftGroup, insertAfter: leftGroup.lastElementChild };
    }
    if (rightGroup?.parentElement) {
      return { container: rightGroup.parentElement, insertAfter: rightGroup.previousElementSibling };
    }
  }

  for (const selector of PRIMARY_CONTAINERS) {
    const wrapper = doc.querySelector(selector);
    if (wrapper) {
      const webSearchButton =
        wrapper.querySelector('button[aria-label="Enable Web Search"]') ??
        wrapper.querySelector('svg path[d*="M12 21a9.004"]')?.closest('button') ??
        Array.from(wrapper.querySelectorAll('div.inline-flex.items-center')).find(el =>
          el.textContent?.includes('Web search'),
        ) ??
        null;
      return { container: wrapper, insertAfter: webSearchButton };
    }
  }

  for (const selector of FALLBACK_CONTAINERS) {
    const container = doc.querySelector(selector);
    if (container) return { container, insertAfter: null };
  }
  return null;
}

export class OpenRouterAdapter extends DeclarativeHostAdapter {
  constructor() {
    super({
      name: 'OpenRouterAdapter',
      version: '2.0.0',
      hostnames: ['openrouter.ai'],
      capabilities: ['text-insertion', 'form-submission', 'file-attachment', 'dom-manipulation'],
      textInsertMode: 'textarea-native',
      submitMode: 'button-then-enter',
      attachMode: 'file-input-then-drop',
      selectors: {
        chatInput:
          'textarea[data-testid="composer-input"], textarea[placeholder="Ask anything…"], textarea[placeholder="Start a new message..."]',
        submitButton:
          'button[data-testid="send-button"], button[aria-label="Send message"], button[aria-label="Send prompt"]',
        fileUploadButton:
          'button[aria-label="Add attachment"], button[aria-label="Attach file"], button[aria-label*="attach"], input[type="file"]',
        fileInput: 'input[type="file"]',
        mainPanel:
          '.rounded-xl.overflow-hidden.p-2.border.border-slate-4.w-full.max-w-4xl, .rounded-xl.overflow-hidden.p-2.border.border-slate-4, .chat-container, .main-content',
        dropZone:
          '.rounded-xl.overflow-hidden.p-2.border.border-slate-4.w-full.max-w-4xl, .rounded-lg.w-full.focus-within\\:bg-accent, textarea[data-testid="composer-input"], textarea[placeholder="Start a new message..."]',
        filePreview:
          '.duration-200.bg-accent\\/80.flex.w-full.shadow-inner.p-2, .bg-background.relative.h-32.w-48, .group.relative.flex.shrink-0, .file-preview, .attachment-preview, .file-attachment',
        buttonInsertionContainer: PRIMARY_CONTAINERS.join(', '),
        fallbackInsertion: FALLBACK_CONTAINERS.join(', '),
      },
      isUrlSupported: url => url.pathname.startsWith('/chat'),
      resolveChipContainer: input =>
        (input.closest('form') ??
          input.closest('.rounded-lg.w-full.focus-within\\:bg-accent') ??
          input.closest('.rounded-xl.overflow-hidden.p-2.border.border-slate-4') ??
          input.parentElement) as HTMLElement | null,
      findButtonInsertionPoint: findOpenRouterInsertionPoint,
    });
  }
}
