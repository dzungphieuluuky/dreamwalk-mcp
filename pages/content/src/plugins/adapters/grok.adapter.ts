import { DeclarativeHostAdapter, type ButtonInsertionPoint } from './declarative.adapter';

const PRIMARY_CONTAINERS = [
  '.grow.flex.items-center.gap-1\\.5',
  '.chat-input-actions',
  '.input-actions',
  '.chat-controls',
];
const FALLBACK_CONTAINERS = ['.grow.flex.items-center', '.chat-input-container', '.input-area', '.chat-interface'];

function findGrokInsertionPoint(doc: Document): ButtonInsertionPoint | null {
  const xAttach = doc.querySelector('button[aria-label^="Add files"]');
  if (xAttach?.parentElement) {
    return { container: xAttach.parentElement, insertAfter: xAttach };
  }

  const attachButton = doc.querySelector('button[data-testid="attach-button"], button[aria-label="Attach"]');
  if (attachButton) {
    const leftGroup = attachButton.parentElement;
    if (leftGroup?.parentElement) {
      return { container: leftGroup.parentElement, insertAfter: leftGroup };
    }
  }

  const submitButton = doc.querySelector(
    'button[aria-label="Submit"], button[type="submit"], button[data-testid="chat-submit"], button[aria-label="Enter voice mode"]',
  );
  if (submitButton) {
    const rightGroup =
      submitButton.closest('.ms-auto.flex.flex-row.items-end') ??
      submitButton.closest('.flex.flex-row.items-end') ??
      submitButton.parentElement;
    if (rightGroup?.parentElement) {
      return { container: rightGroup.parentElement, insertAfter: rightGroup.previousElementSibling };
    }
    if (rightGroup) return { container: rightGroup, insertAfter: null };
  }

  for (const selector of [...PRIMARY_CONTAINERS, ...FALLBACK_CONTAINERS]) {
    const container = doc.querySelector(selector);
    if (container) return { container, insertAfter: null };
  }
  return null;
}

export class GrokAdapter extends DeclarativeHostAdapter {
  constructor() {
    super({
      name: 'GrokAdapter',
      version: '2.0.0',
      hostnames: ['x.com', 'grok.com'],
      capabilities: ['text-insertion', 'form-submission', 'file-attachment', 'dom-manipulation'],
      textInsertMode: 'auto',
      submitMode: 'button-then-enter',
      attachMode: 'file-input-then-drop',
      selectors: {
        chatInput:
          'div.tiptap.ProseMirror[contenteditable="true"], div[contenteditable="true"], textarea[aria-label="Ask Grok anything"], textarea[placeholder="Ask anything"], textarea[placeholder], textarea[spellcheck="false"], textarea[data-gramm="false"], div.css-146c3p1 textarea, textarea.r-30o5oe',
        submitButton:
          'button[aria-label="Submit"], button[data-testid="chat-submit"], button[type="submit"], button.send-button, button[aria-label="Send message"], button[aria-label="Send"], button.chat-submit, button[data-testid="send-button"], svg.send-icon, button.submit-button',
        fileUploadButton: 'button[aria-label*="attach"], button[aria-label*="file"], button[data-testid="file-upload"]',
        fileInput: 'input[type="file"]',
        mainPanel: '.chat-container, .grok-chat, .main-content',
        dropZone: '.chat-input-container, .input-area, textarea, div[contenteditable="true"]',
        filePreview: '.file-preview, .attachment-preview, .file-attachment',
        buttonInsertionContainer: PRIMARY_CONTAINERS.join(', '),
        fallbackInsertion: FALLBACK_CONTAINERS.join(', '),
      },
      isUrlSupported: url => {
        const host = url.hostname;
        if (host === 'grok.com' || host.endsWith('.grok.com')) return true;
        if ((host === 'x.com' || host.endsWith('.x.com')) && url.pathname.startsWith('/i/grok')) return true;
        return false;
      },
      resolveChipContainer: input =>
        (input.closest('fieldset') ??
          input.closest('form')?.parentElement ??
          input.closest('.query-bar') ??
          input.parentElement) as HTMLElement | null,
      findButtonInsertionPoint: findGrokInsertionPoint,
      popoverButton: {
        className: 'mcp-grok-button-base',
        contentClassName: 'mcp-grok-button-content',
        textClassName: 'mcp-grok-button-text',
        iconClassName: 'mcp-grok-button-icon',
        activeClassName: 'mcp-button-active',
        styleId: 'mcp-grok-button-styles',
      },
    });
  }
}
