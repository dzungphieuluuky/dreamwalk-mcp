import { DeclarativeHostAdapter, type ButtonInsertionPoint } from './declarative.adapter';

function findAIStudioSubmitButton(doc: Document): HTMLElement | null {
  return (
    doc.querySelector<HTMLElement>('ms-run-button button') ??
    doc.querySelector<HTMLElement>('button[aria-label="Run"]') ??
    doc.querySelector<HTMLElement>('button[aria-label="Submit"]') ??
    doc.querySelector<HTMLElement>('button[aria-label="Send"]') ??
    doc.querySelector<HTMLElement>('button[data-testid="send-button"]') ??
    doc.querySelector<HTMLElement>('button[type="submit"]')
  );
}

function findAIStudioInsertionPoint(doc: Document): ButtonInsertionPoint | null {
  const buttonsRow = doc.querySelector('.prompt-box-container .buttons-row, .buttons-row');
  if (buttonsRow) {
    const buttonWrapper = buttonsRow.querySelector('.button-wrapper');
    if (buttonWrapper) {
      const addMediaButton = buttonWrapper.querySelector('ms-add-media-button');
      if (addMediaButton) {
        return { container: buttonWrapper, insertAfter: addMediaButton };
      }
      const runButton = buttonWrapper.querySelector('ms-run-button');
      if (runButton) {
        return { container: buttonWrapper, insertBefore: runButton };
      }
      return { container: buttonWrapper, insertAfter: null };
    }
    return { container: buttonsRow, insertAfter: null };
  }

  const runBtn = doc.querySelector('ms-run-button, button[aria-label="Run"]');
  if (runBtn?.parentElement) {
    const addBtn = runBtn.parentElement.querySelector('ms-add-media-button, button[aria-label*="Insert assets"]');
    if (addBtn) return { container: runBtn.parentElement, insertAfter: addBtn };
    return { container: runBtn.parentElement, insertBefore: runBtn };
  }

  const legacySelectors = [
    '.prompt-input-wrapper-container',
    '.prompt-input-wrapper',
    'footer .actions-container',
    '.actions-container',
  ];
  for (const selector of legacySelectors) {
    const container = doc.querySelector(selector);
    if (container) {
      const wrappers = container.querySelectorAll('.button-wrapper');
      if (wrappers.length > 0) {
        return { container: wrappers[0].parentElement ?? container, insertAfter: wrappers[wrappers.length - 1] };
      }
      return { container, insertAfter: null };
    }
  }
  return null;
}

export class AIStudioAdapter extends DeclarativeHostAdapter {
  constructor() {
    super({
      name: 'AIStudioAdapter',
      version: '2.0.0',
      hostnames: ['aistudio.google.com'],
      capabilities: ['text-insertion', 'form-submission', 'file-attachment', 'dom-manipulation'],
      textInsertMode: 'textarea-native',
      submitMode: 'click-when-ready',
      attachMode: 'drop-then-file-input',
      selectors: {
        chatInput:
          'textarea.textarea[aria-label="Enter a prompt"], textarea.textarea[placeholder^="Start typing a prompt"], .prompt-box-container textarea.textarea, textarea.textarea, ms-prompt-box textarea',
        submitButton:
          'ms-run-button button, button[aria-label="Run"], button[aria-label="Submit"], button[aria-label="Send"], button[data-testid="send-button"], button[type="submit"]',
        chipSubmitButtonSelector:
          'ms-run-button button, button[aria-label="Submit"], button[aria-label="Send"], button[type="submit"]',
        fileUploadButton: 'button[aria-label*="Insert assets"], button[aria-label*="Add"]',
        fileInput: 'input[type="file"]',
        dropZone: 'textarea.textarea',
        buttonInsertionContainer:
          '.buttons-row .button-wrapper, .buttons-row, .prompt-box-container .buttons-row, .prompt-input-wrapper, .actions-container',
        fallbackInsertion: '.prompt-box-container, .input-area, .chat-input-container, .conversation-input',
      },
      healthSpec: {
        selectors: {
          composer: [
            {
              selector:
                'textarea.textarea[aria-label="Enter a prompt"], textarea.textarea[placeholder^="Start typing a prompt"]',
              tier: 'primary',
            },
            { selector: '.prompt-box-container textarea.textarea, textarea.textarea', tier: 'fallback' },
            { selector: 'ms-prompt-box textarea', tier: 'legacy' },
          ],
          attachment: [
            { selector: 'input[type="file"]', tier: 'primary', allowHidden: true },
            { selector: 'button[aria-label*="Insert assets"], button[aria-label*="Add"]', tier: 'primary' },
            { selector: 'textarea.textarea', tier: 'fallback' },
          ],
          submit: [
            { selector: 'ms-run-button button, button[aria-label="Run"]', tier: 'primary' },
            { selector: 'button[data-testid="send-button"], button[type="submit"]', tier: 'fallback' },
          ],
        },
      },
      resolveChipContainer: input =>
        (input.closest('.prompt-box-container') ??
          input.closest('ms-prompt-box') ??
          input.closest('footer') ??
          input.parentElement) as HTMLElement | null,
      findSubmitButton: findAIStudioSubmitButton,
      findButtonInsertionPoint: findAIStudioInsertionPoint,
      popoverButton: {
        className: 'mcp-aistudio-button-base',
        contentClassName: 'mcp-aistudio-button-content',
        textClassName: 'mcp-aistudio-button-text',
        activeClassName: 'active',
        styleId: 'mcp-aistudio-button-styles',
      },
    });
  }
}
