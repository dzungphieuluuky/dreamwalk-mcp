import { DeclarativeHostAdapter, type ButtonInsertionPoint } from './declarative.adapter';

const BUTTON_CONTAINERS = '.flex.w-full.max-w-full.items-center.justify-start.gap-3, .flex.gap-2.ms-auto';
const FALLBACK_CONTAINERS = '.relative.flex.w-full.flex-col.px-4.pt-3.pb-4, .chat-input-container';

function findMistralInsertionPoint(doc: Document): ButtonInsertionPoint | null {
  const row = doc.querySelector('.ProseMirror[contenteditable="true"]')?.closest('[class*="chat-input-row"]');
  const plusWrap = row?.firstElementChild;
  if (row && plusWrap?.querySelector('button[aria-label="Open settings menu"]')) {
    return { container: row, insertAfter: plusWrap };
  }

  const toolsButton = doc.querySelector(
    'button[data-testid="tools-selection-button"], button[aria-label*="Tools"], button[title*="Tools"]',
  );
  if (toolsButton?.parentElement) {
    return { container: toolsButton.parentElement, insertAfter: toolsButton };
  }

  const buttonContainer = doc.querySelector('.flex.w-full.max-w-full.items-center.justify-start.gap-3');
  if (buttonContainer) {
    const btns = buttonContainer.querySelectorAll('button');
    return { container: buttonContainer, insertAfter: btns.length ? btns[btns.length - 1] : null };
  }

  const fallback = doc.querySelector(FALLBACK_CONTAINERS);
  return fallback ? { container: fallback, insertAfter: null } : null;
}

export class MistralAdapter extends DeclarativeHostAdapter {
  constructor() {
    super({
      name: 'MistralAdapter',
      version: '2.0.1',
      hostnames: ['chat.mistral.ai'],
      capabilities: ['text-insertion', 'form-submission', 'file-attachment', 'dom-manipulation'],
      textInsertMode: 'prosemirror-paste',
      submitMode: 'button-only',
      attachMode: 'drop-then-file-input',
      selectors: {
        chatInput:
          'textarea[name="message.text"], textarea[placeholder="Ask Le Chat anything"], div.ProseMirror[contenteditable="true"][data-placeholder="Ask Le Chat anything"], div.ProseMirror[contenteditable="true"]',
        submitButton:
          'button[type="submit"][aria-label="Send"], button[aria-label="Send"], .ms-auto .flex.gap-2 button[type="submit"], button.bg-state-primary',
        fileUploadButton: 'button[data-testid="attach-file-button"], button[aria-label="Add files"]',
        fileInput: 'input[name="file-upload"], input[type="file"][multiple]',
        mainPanel: '.relative.flex.w-full.flex-col.px-4.pt-3.pb-4',
        dropZone:
          'div.ProseMirror[contenteditable="true"][data-placeholder="Ask Le Chat anything"], div.ProseMirror[contenteditable="true"], div[data-radix-scroll-area-viewport], .relative.flex.w-full.flex-col.px-4.pt-3.pb-4, textarea[name="message.text"]',
        filePreview:
          'div.relative.rounded-md.border.border-default.bg-muted, .file-preview, .attachment-preview, .uploaded-file',
        buttonInsertionContainer: BUTTON_CONTAINERS,
        fallbackInsertion: FALLBACK_CONTAINERS,
      },
      resolveChipContainer: input => {
        const row = input.closest('[class*="chat-input-row"]');
        return (row?.parentElement?.parentElement ??
          input.closest('form') ??
          input.parentElement) as HTMLElement | null;
      },
      findButtonInsertionPoint: findMistralInsertionPoint,
    });
  }
}
