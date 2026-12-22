import { DeclarativeHostAdapter, type ButtonInsertionPoint } from './declarative.adapter';

const QWEN_SUBMIT_SELECTORS =
  'button.omni-button-content-btn, div.message-input-right-button-send button, button.send-button, div.chat-prompt-send-button button, #send-message-button';

function findQwenInsertionPoint(doc: Document): ButtonInsertionPoint | null {
  const rightButtonContainer = doc.querySelector('div.message-input-right-button');
  if (rightButtonContainer) {
    const thinkingButton = rightButtonContainer.querySelector('div.thinking-button');
    return {
      container: rightButtonContainer,
      insertAfter: null,
      insertBefore: thinkingButton ?? rightButtonContainer.firstElementChild,
    };
  }

  const modeSelect = doc.querySelector('div.mode-select');
  if (modeSelect?.parentElement) {
    return { container: modeSelect.parentElement, insertAfter: modeSelect };
  }

  const actionBarLeftBtns = doc.querySelector('div.action-bar-left-btns');
  if (actionBarLeftBtns) {
    return { container: actionBarLeftBtns, insertAfter: actionBarLeftBtns.lastElementChild };
  }

  const actionBarLeft = doc.querySelector('div.action-bar-left');
  if (actionBarLeft) {
    const btns = actionBarLeft.querySelector('div.action-bar-left-btns');
    return btns
      ? { container: btns, insertAfter: btns.lastElementChild }
      : { container: actionBarLeft, insertAfter: actionBarLeft.lastElementChild };
  }

  const actionBar = doc.querySelector('div.prompt-input-action-bar');
  if (actionBar) {
    const sendBtn = actionBar.querySelector('div.chat-prompt-send-button');
    return sendBtn
      ? { container: actionBar, insertAfter: null, insertBefore: sendBtn }
      : { container: actionBar, insertAfter: actionBar.lastElementChild };
  }

  const submitButton = doc.querySelector(QWEN_SUBMIT_SELECTORS);
  if (submitButton?.parentElement) {
    return { container: submitButton.parentElement, insertAfter: null, insertBefore: submitButton };
  }

  const fallback = doc.querySelector(
    'div.message-input-container-area div.message-input-right-button, div.prompt-input-container div.prompt-input-action-bar',
  );
  return fallback ? { container: fallback, insertAfter: null } : null;
}

export class QwenAdapter extends DeclarativeHostAdapter {
  constructor() {
    super({
      name: 'QwenAdapter',
      version: '1.0.0',
      hostnames: ['qwen.ai', 'chat.qwen.ai'],
      capabilities: ['text-insertion', 'form-submission', 'file-attachment', 'dom-manipulation'],
      textInsertMode: 'textarea-native',
      submitMode: 'button-then-enter',
      attachMode: 'drop-then-file-input',
      selectors: {
        chatInput: 'textarea.message-input-textarea, #chat-input, textarea.chat-input',
        submitButton: QWEN_SUBMIT_SELECTORS,
        fileUploadButton:
          'div.mode-select .ant-dropdown-trigger, div.mode-select-open, button.chat-prompt-upload-group-btn, div.upload-group button',
        fileInput: 'input#filesUpload, input[type="file"][multiple]',
        mainPanel: 'div.message-input-container, div.message-input-container-area, div.prompt-input-container',
        dropZone: 'textarea.message-input-textarea, textarea#chat-input, textarea.chat-input',
        filePreview: 'div.prompt-input-file-list',
        buttonInsertionContainer: 'div.message-input-right-button, div.action-bar-left-btns, div.action-bar-left',
        fallbackInsertion: 'div.message-input-container-area, div.prompt-input-action-bar, #chat-input',
      },
      resolveChipContainer: input =>
        (input.closest('.message-input-wrapper') ?? input.parentElement?.parentElement) as HTMLElement | null,
      findButtonInsertionPoint: findQwenInsertionPoint,
      popoverButton: {
        className: 'mcp-qwen-button-base',
        contentClassName: 'mcp-qwen-button-content',
        textClassName: 'mcp-qwen-button-text',
        activeClassName: 'mcp-button-active',
        styleId: 'mcp-qwen-button-styles',
      },
    });
  }
}
