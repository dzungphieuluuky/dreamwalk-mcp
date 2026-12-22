import { DeclarativeHostAdapter, type ButtonInsertionPoint } from './declarative.adapter';

const CHATGPT_SUBMIT_SELECTORS =
  'button[data-testid="send-button"], button#composer-submit-button, button[aria-label="Send"], button[aria-label="Send prompt"], button[aria-label*="Send"]';

function findChatGPTInsertionPoint(doc: Document): ButtonInsertionPoint | null {
  const plusButton = doc.querySelector('[data-testid="composer-plus-btn"], button[aria-label^="Add files"]');
  const dictation = plusButton?.closest('form[data-logged-out]')?.querySelector('button[aria-label="Start dictation"]');
  if (dictation?.parentElement) {
    return {
      container: dictation.parentElement,
      insertAfter: dictation.previousElementSibling,
      insertBefore: dictation,
    };
  }
  if (plusButton?.parentElement) {
    return { container: plusButton.parentElement, insertAfter: plusButton };
  }

  const leadingArea = doc.querySelector('[grid-area="leading"]');
  if (leadingArea) {
    return { container: leadingArea, insertAfter: leadingArea.querySelector('button') };
  }

  const fallbackSelectors = [
    '[data-testid="composer-footer-actions"]',
    '.composer-footer-actions',
    '.flex.items-center[data-testid*="composer"]',
    '.relative.flex.w-full.items-end',
    '[data-testid="composer-trailing-actions"]',
  ];
  for (const selector of fallbackSelectors) {
    const container = doc.querySelector(selector);
    if (container) {
      const buttons = container.querySelectorAll('button');
      return { container, insertAfter: buttons.length ? buttons[buttons.length - 1] : null };
    }
  }
  return null;
}

export class ChatGPTAdapter extends DeclarativeHostAdapter {
  constructor() {
    super({
      name: 'ChatGPTAdapter',
      version: '2.0.0',
      hostnames: ['chatgpt.com'],
      capabilities: ['text-insertion', 'form-submission', 'file-attachment', 'dom-manipulation'],
      textInsertMode: 'prosemirror-paste',
      submitMode: 'button-only',
      attachMode: 'file-input-then-drop',
      selectors: {
        chatInput:
          '#prompt-textarea, .ProseMirror[contenteditable="true"], div[contenteditable="true"][role="textbox"], div[contenteditable="true"][data-id*="prompt"], textarea#mobile-composer-prompt, form textarea',
        submitButton: CHATGPT_SUBMIT_SELECTORS,
        chipSubmitButtonSelector: CHATGPT_SUBMIT_SELECTORS,
        fileUploadButton:
          '#upload-file-btn, button[aria-label^="Add files"], button[aria-label*="Add photos"], button[data-testid="composer-action-file-upload"] button',
        fileInput: 'input[type="file"][multiple], input[type="file"]',
        mainPanel:
          'main, [role="region"][aria-label="Conversation"], .chat-container, [data-testid="conversation-turn-wrapper"]',
        dropZone:
          '#prompt-textarea, .ProseMirror, [data-composer-body], [data-testid="composer-text-input"], .composer-parent',
        filePreview: '.file-preview, .attachment-preview, [data-testid="file-attachment"]',
        buttonInsertionContainer:
          '[grid-area="leading"], .composer-leading-actions, [data-testid="composer-plus-btn"], button[aria-label^="Add files"]',
        fallbackInsertion:
          '.composer-parent, .relative.flex.w-full.items-end, [data-testid="composer-trailing-actions"]',
      },
      healthSpec: {
        selectors: {
          composer: [
            { selector: '#prompt-textarea, .ProseMirror[contenteditable="true"]', tier: 'primary' },
            {
              selector:
                'div[contenteditable="true"][role="textbox"], div[contenteditable="true"][data-id*="prompt"], textarea#mobile-composer-prompt',
              tier: 'fallback',
            },
            { selector: 'form textarea', tier: 'legacy' },
          ],
          attachment: [
            { selector: 'input[type="file"][multiple]', tier: 'primary', allowHidden: true },
            { selector: 'input[type="file"]', tier: 'fallback', allowHidden: true },
            { selector: '[data-testid="composer-plus-btn"], button[aria-label^="Add files"]', tier: 'fallback' },
            { selector: '[data-composer-body], .composer-parent', tier: 'legacy' },
          ],
          submit: [
            { selector: 'button[data-testid="send-button"], button#composer-submit-button', tier: 'primary' },
            {
              selector: 'button[aria-label="Send"], button[aria-label="Send prompt"], button[aria-label*="Send"]',
              tier: 'fallback',
            },
            { selector: 'form button[type="submit"]', tier: 'legacy' },
          ],
        },
      },
      resolveChipContainer: input => {
        const form = input.closest('form');
        return (
          form?.matches('[data-logged-out]') ? form.parentElement : (form ?? input.parentElement)
        ) as HTMLElement | null;
      },
      findButtonInsertionPoint: findChatGPTInsertionPoint,
      popoverButton: {
        className: 'mcp-chatgpt-button-base',
        contentClassName: 'mcp-chatgpt-button-content',
        textClassName: 'mcp-chatgpt-button-text',
        activeClassName: 'mcp-button-active',
        styleId: 'mcp-chatgpt-button-styles',
      },
    });
  }
}
