import { DeclarativeHostAdapter, type ButtonInsertionPoint } from './declarative.adapter';

function findT3ChatInsertionPoint(doc: Document): ButtonInsertionPoint | null {
  const attach = Array.from(doc.querySelectorAll<HTMLElement>('form button[aria-label*="ttach"]')).find(
    b => b.offsetParent,
  );
  const attachWrap = attach?.parentElement;
  if (attachWrap?.parentElement) {
    return { container: attachWrap.parentElement, insertAfter: attachWrap };
  }

  const messageActions = doc.querySelector('div[aria-label="Message actions"]');
  if (messageActions) {
    return { container: messageActions, insertAfter: messageActions.querySelector('button[type="submit"]') };
  }

  const flexContainer = doc.querySelector('.-mb-px.mt-2.flex.w-full.flex-row-reverse.justify-between');
  if (flexContainer) {
    return { container: flexContainer, insertAfter: flexContainer.querySelector('div') };
  }

  const fallbackSelectors = ['.chat-input-actions', '.message-actions', '.input-area .actions'];
  for (const selector of fallbackSelectors) {
    const container = doc.querySelector(selector);
    if (container) return { container, insertAfter: null };
  }

  const chatInput = doc.querySelector('#chat-input');
  const parentContainer = chatInput?.closest('div');
  return parentContainer ? { container: parentContainer, insertAfter: null } : null;
}

export class T3ChatAdapter extends DeclarativeHostAdapter {
  constructor() {
    super({
      name: 'T3ChatAdapter',
      version: '2.0.0',
      hostnames: ['t3.chat'],
      capabilities: ['text-insertion', 'form-submission', 'file-attachment', 'dom-manipulation'],
      textInsertMode: 'textarea-native',
      submitMode: 'button-then-enter',
      attachMode: 'file-input-then-drop',
      selectors: {
        chatInput:
          'textarea#chat-input, textarea[placeholder*="Type your message"], textarea.resize-none, div[contenteditable="true"]',
        submitButton:
          'button[type="submit"], button[aria-label*="Submit"], button[aria-label*="Send"], button.send-button',
        fileUploadButton: 'button[aria-label="Add files"], button[aria-label*="attach"], input[type="file"]',
        fileInput: 'input[type="file"]',
        mainPanel: '.chat-container, .main-content, .conversation-container',
        dropZone: '.chat-input-container, .text-input-field, .input-area, textarea#chat-input',
        filePreview: '.file-preview, .attachment-preview, .uploaded-file',
        buttonInsertionContainer:
          'div[aria-label="Message actions"], .message-actions, .chat-input-actions, .-mb-px.mt-2.flex.w-full.flex-row-reverse.justify-between',
        fallbackInsertion: '.chat-input-container, .input-area, .conversation-input',
      },
      findButtonInsertionPoint: findT3ChatInsertionPoint,
    });
  }
}
