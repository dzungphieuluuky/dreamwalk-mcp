import { DeclarativeHostAdapter, type ButtonInsertionPoint } from './declarative.adapter';

function findZInsertionPoint(doc: Document): ButtonInsertionPoint | null {
  const radioGroup = doc.querySelector('button[aria-label="More"], button[type="submit"]');
  if (radioGroup) {
    const container = radioGroup.closest('div.flex');
    if (container) {
      return { container, insertAfter: radioGroup.parentElement };
    }
  }

  const actionsContainer = doc.querySelector('div.flex.items-end.gap-sm');
  if (actionsContainer) {
    return {
      container: actionsContainer,
      insertAfter: actionsContainer.querySelector('button[aria-label*="Attach"]'),
    };
  }

  const fallbackSelectors = ['.input-area .actions', '.chat-input-actions', '.conversation-input .actions'];
  for (const selector of fallbackSelectors) {
    const container = doc.querySelector(selector);
    if (container) return { container, insertAfter: null };
  }
  return null;
}

export class ZAdapter extends DeclarativeHostAdapter {
  constructor() {
    super({
      name: 'ZAdapter',
      version: '1.0.0',
      hostnames: ['z.ai', 'chat.z.ai'],
      capabilities: ['text-insertion', 'form-submission', 'file-attachment', 'dom-manipulation'],
      textInsertMode: 'textarea-native',
      submitMode: 'button-then-enter',
      attachMode: 'drop-then-file-input',
      selectors: {
        chatInput: '#chat-input',
        submitButton: '#send-message-button, #send-message-button[type="submit"]',
        fileUploadButton: 'button[aria-label*="More"], button[aria-label*="more"]',
        fileInput:
          'input[type="file"][multiple][accept*=".pdf,.docx,.doc,.xls,.xlsx,.ppt,.pptx,.png,.jpg,.jpeg,.csv,.py,.txt,.md,.bmp,.gif"], input[type="file"][multiple]',
        mainPanel: 'form.w-full.flex.gap-1\\.5',
        dropZone: 'input[type="file"][multiple][hidden]',
        filePreview:
          'div.flex.relative.w-full.h-full > div > div.px-3.pb-3 > div.w-full.font-primary > div.transparent > div > div > form > div > div:nth-of-type(1)',
        buttonInsertionContainer: 'button[aria-label="More"], button[type="submit"]',
        fallbackInsertion: '#chat-input',
      },
      isUrlSupported: url => url.pathname.startsWith('/search/'),
      resolveChipContainer: input =>
        (input.closest('form > div') ??
          input.closest('.rounded-xl') ??
          input.closest('form') ??
          input.parentElement) as HTMLElement | null,
      findButtonInsertionPoint: findZInsertionPoint,
      popoverButton: {
        className: 'mcp-z-button-base',
        contentClassName: 'mcp-z-button-content',
        textClassName: 'mcp-z-button-text',
        activeClassName: 'mcp-button-active',
        styleId: 'mcp-z-button-styles',
      },
    });
  }
}
