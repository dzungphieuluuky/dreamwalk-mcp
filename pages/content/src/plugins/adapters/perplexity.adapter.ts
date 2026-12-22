import { DeclarativeHostAdapter, type ButtonInsertionPoint } from './declarative.adapter';

function findPerplexityInsertionPoint(doc: Document): ButtonInsertionPoint | null {
  const addButton = doc.querySelector('button[aria-label^="Add files"]');
  const addRow = addButton?.closest('div.col-start-1.row-start-2');
  if (addButton && addRow) {
    let wrapper: Element = addButton;
    while (wrapper.parentElement && wrapper.parentElement !== addRow) wrapper = wrapper.parentElement;
    return { container: addRow, insertAfter: wrapper };
  }

  const leftActionsContainer = doc.querySelector(
    'div.gap-sm.flex.col-start-1.row-start-2, div.gap-sm.flex.col-start-1',
  );
  if (leftActionsContainer) {
    const innerContainer = leftActionsContainer.querySelector('div.gap-xs.flex.items-center');
    if (innerContainer) {
      return {
        container: innerContainer,
        insertAfter: innerContainer.querySelector('button[aria-label="Add files or tools"]'),
      };
    }
    return { container: leftActionsContainer, insertAfter: null };
  }

  const rightActionsContainer = doc.querySelector(
    'div.flex.items-center.justify-self-end.col-start-3.row-start-2, div.flex.items-center.justify-self-end.col-start-3',
  );
  if (rightActionsContainer) {
    return { container: rightActionsContainer, insertAfter: null };
  }

  const radioGroup = doc.querySelector('div[role="radiogroup"].group.relative.isolate.flex');
  if (radioGroup) {
    const container = radioGroup.closest('.flex.items-center');
    if (container) return { container, insertAfter: radioGroup.parentElement };
  }

  const actionsContainer = doc.querySelector('div.flex.items-end.gap-sm');
  if (actionsContainer) {
    return {
      container: actionsContainer,
      insertAfter: actionsContainer.querySelector(
        'button[aria-label*="Attach"], button[aria-label="Add files or tools"]',
      ),
    };
  }

  const fallbackSelectors = [
    '.px-3\\.5.grid-rows-1fr-auto',
    '.input-area .actions',
    '.chat-input-actions',
    '.conversation-input .actions',
  ];
  for (const selector of fallbackSelectors) {
    const container = doc.querySelector(selector);
    if (container) return { container, insertAfter: null };
  }
  return null;
}

export class PerplexityAdapter extends DeclarativeHostAdapter {
  constructor() {
    super({
      name: 'PerplexityAdapter',
      version: '2.0.0',
      hostnames: ['perplexity.ai', 'www.perplexity.ai'],
      capabilities: ['text-insertion', 'form-submission', 'file-attachment', 'dom-manipulation'],
      textInsertMode: 'auto',
      submitMode: 'button-then-enter',
      attachMode: 'drop-then-file-input',
      selectors: {
        chatInput:
          '#ask-input[contenteditable="true"], #ask-input[role="textbox"], div[role="textbox"][contenteditable="true"], div[contenteditable="true"][data-lexical-editor="true"]',
        submitButton: 'button[aria-label="Submit"], button[aria-label="Send"], button[type="submit"]',
        fileUploadButton: 'button[aria-label^="Add files"], button[aria-label*="Attach"], button[aria-label*="attach"]',
        fileInput: 'input[type="file"][multiple][style="display: none;"], input[type="file"][multiple]',
        mainPanel: '.bg-raised, .main-content, .chat-container, .conversation-container',
        dropZone: '#ask-input, div[data-lexical-editor="true"], .input-area, .chat-input-container',
        filePreview: '.file-preview, .attachment-preview, .file-upload-preview',
        buttonInsertionContainer:
          'div.gap-sm.flex.col-start-1.row-start-2, div.flex.items-center.justify-self-end.col-start-3.row-start-2, div[role="radiogroup"].group.relative.isolate.flex, div.flex.items-end.gap-sm',
        fallbackInsertion: '.px-3\\.5.grid-rows-1fr-auto, .input-area, .chat-input-container, .conversation-input',
      },
      isUrlSupported: url =>
        url.pathname === '/' || url.pathname.startsWith('/search/') || url.pathname.startsWith('/library/'),
      resolveChipContainer: input =>
        (input.closest('[class*="group/composer-row"]')?.parentElement ??
          input.closest('form') ??
          input.closest('.bg-raised') ??
          input.parentElement?.parentElement ??
          input.parentElement) as HTMLElement | null,
      findButtonInsertionPoint: findPerplexityInsertionPoint,
      popoverButton: {
        className: 'mcp-perplexity-button-base',
        contentClassName: 'mcp-perplexity-button-content',
        textClassName: 'mcp-perplexity-button-text',
        activeClassName: 'mcp-button-active',
        styleId: 'mcp-perplexity-button-styles',
      },
    });
  }
}
