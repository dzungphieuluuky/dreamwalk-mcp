import { DeclarativeHostAdapter, type ButtonInsertionPoint } from './declarative.adapter';

function findDeepSeekInsertionPoint(doc: Document): ButtonInsertionPoint | null {
  const buttonContainer = doc.querySelector('.ec4f5d61');
  if (buttonContainer) {
    const attachContainer = buttonContainer.querySelector('.bf38813a');
    if (attachContainer) {
      const toggleButtons = buttonContainer.querySelectorAll('.ds-toggle-button');
      if (toggleButtons.length > 0) {
        return { container: buttonContainer, insertAfter: toggleButtons[toggleButtons.length - 1] };
      }
      return { container: buttonContainer, insertAfter: null };
    }

    const buttons = buttonContainer.querySelectorAll('.ds-button');
    for (const button of Array.from(buttons)) {
      if (button.textContent?.trim() === 'Search') {
        return { container: buttonContainer, insertAfter: button };
      }
    }
    const lastButton = buttonContainer.querySelector('.ds-button:last-child');
    if (lastButton) return { container: buttonContainer, insertAfter: lastButton };
  }

  const fallbackSelectors = [
    '._24fad49',
    '.bf38813a',
    '.aaff8b8f',
    '.chat-input-actions',
    '.input-actions',
    '.actions-wrapper',
  ];
  for (const selector of fallbackSelectors) {
    const container = doc.querySelector(selector);
    if (container) {
      return container.parentElement
        ? { container: container.parentElement, insertAfter: container }
        : { container, insertAfter: null };
    }
  }
  return null;
}

export class DeepSeekAdapter extends DeclarativeHostAdapter {
  constructor() {
    super({
      name: 'DeepSeekAdapter',
      version: '2.0.0',
      hostnames: ['chat.deepseek.com'],
      capabilities: ['text-insertion', 'form-submission', 'file-attachment', 'dom-manipulation'],
      textInsertMode: 'textarea-native',
      submitMode: 'button-then-enter',
      attachMode: 'file-input-then-drop',
      selectors: {
        chatInput:
          'textarea[placeholder*="Message DeepSeek"], textarea[placeholder*="Ask"], .aaff8b8f textarea, ._24fad49 textarea, div[contenteditable="true"]',
        submitButton:
          '.ec4f5d61 .ds-button--primary, .aaff8b8f .ds-button--primary, .ds-button--primary, button[aria-label*="Send"], button[data-testid="send-button"], button.send-button',
        fileUploadButton: 'button[aria-label*="attach"], button[aria-label*="file"], input[type="file"]',
        fileInput: 'input[type="file"]',
        mainPanel: '.chat-container, .main-content, .conversation-container, .chat-interface',
        dropZone: '.chat-input-container, .input-area, .message-input, .chat-input, .file-drop-area',
        filePreview: '.file-preview, .attachment-preview, .uploaded-file',
        buttonInsertionContainer: '.ec4f5d61, .chat-input-actions, .input-actions, .actions-wrapper',
        fallbackInsertion: '.input-area, .chat-input-container, ._24fad49, .bf38813a, .aaff8b8f',
      },
      resolveChipContainer: input =>
        (input.closest('.aaff8b8f') ?? input.closest('._020ab5b') ?? input.parentElement) as HTMLElement | null,
      findButtonInsertionPoint: findDeepSeekInsertionPoint,
      popoverButton: {
        className: 'mcp-ds-button',
        contentClassName: 'mcp-ds-button-content',
        textClassName: 'mcp-ds-button-text',
        iconClassName: 'mcp-ds-button-icon',
        activeClassName: 'mcp-button-active',
        styleId: 'mcp-deepseek-button-styles',
      },
    });
  }
}
