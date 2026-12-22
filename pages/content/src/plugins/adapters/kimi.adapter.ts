import { DeclarativeHostAdapter, type ButtonInsertionPoint } from './declarative.adapter';

function findKimiInsertionPoint(doc: Document): ButtonInsertionPoint | null {
  const toolkitBtn = doc.querySelector('.chat-editor-action .left-area .toolkit-trigger-btn');
  const leftArea = toolkitBtn?.closest('.left-area');
  if (toolkitBtn && leftArea) {
    let anchor: Element = toolkitBtn;
    while (anchor.parentElement && anchor.parentElement !== leftArea) anchor = anchor.parentElement;
    return { container: leftArea, insertAfter: anchor };
  }

  const buttonContainer = doc.querySelector('.chat-editor-action .right-area');
  if (buttonContainer) {
    const anchor =
      buttonContainer.querySelector('.attachment-button') ??
      buttonContainer.querySelector('.prompt-library-button') ??
      buttonContainer.lastElementChild;
    return { container: buttonContainer, insertAfter: anchor };
  }

  const fallbackSelectors = [
    '.chat-editor-action',
    '.right-area',
    '.chat-editor',
    '.chat-input-editor-container',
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

export class KimiAdapter extends DeclarativeHostAdapter {
  constructor() {
    super({
      name: 'KimiAdapter',
      version: '2.0.0',
      hostnames: ['kimi.com', 'kimi.ai'],
      capabilities: ['text-insertion', 'form-submission', 'file-attachment', 'dom-manipulation'],
      textInsertMode: 'auto',
      submitMode: 'button-then-enter',
      attachMode: 'file-input-then-drop',
      selectors: {
        chatInput:
          '.chat-input-editor[contenteditable="true"], div[contenteditable="true"][data-lexical-editor="true"], .chat-input-editor, .chat-input, textarea[placeholder*="Ask"]',
        submitButton:
          '.send-button-container:not(.disabled), .send-button-container, .send-button, .send-icon, svg.send-icon, button[aria-label*="Send"]',
        fileUploadButton: '.attachment-button, .attachment-icon, input[type="file"], label.attachment-button',
        fileInput: 'input[type="file"]',
        mainPanel: '.chat-container, .main-content, .conversation-container, .chat-interface, .chat-editor',
        dropZone: '.chat-editor, .chat-input-editor-container, .chat-input, .file-drop-area',
        filePreview: '.file-preview, .attachment-preview, .uploaded-file',
        buttonInsertionContainer: '.chat-editor-action .right-area, .right-area, .chat-editor-action, .actions-wrapper',
        fallbackInsertion: '.chat-editor-action, .chat-input-editor-container, .left-area, .right-area',
      },
      resolveChipContainer: input =>
        (input.closest('.chat-editor-content') ??
          input.closest('.chat-editor') ??
          input.closest('.chat-box') ??
          input.parentElement) as HTMLElement | null,
      findButtonInsertionPoint: findKimiInsertionPoint,
    });
  }
}
