import { DeclarativeHostAdapter, type ButtonInsertionPoint } from './declarative.adapter';

const BUTTON_CONTAINERS = [
  'fieldset .relative.shrink-0.flex.items-center.gap-1',
  'div.relative.flex.items-center.w-full.gap-2',
];
const FALLBACK_CONTAINERS = ['fieldset .relative.flex.items-center.w-full.gap-2', 'fieldset'];

function findClaudeInsertionPoint(doc: Document): ButtonInsertionPoint | null {
  for (const selector of BUTTON_CONTAINERS) {
    const container = doc.querySelector(selector);
    if (container) {
      return {
        container,
        insertAfter: container.querySelector('button[aria-label="Add files, connectors, and more"]'),
      };
    }
  }
  for (const selector of FALLBACK_CONTAINERS) {
    const container = doc.querySelector(selector);
    if (container) return { container, insertAfter: null };
  }
  return null;
}

export class ClaudeAdapter extends DeclarativeHostAdapter {
  constructor() {
    super({
      name: 'ClaudeAdapter',
      version: '1.0.0',
      hostnames: ['claude.ai'],
      capabilities: ['text-insertion', 'form-submission', 'file-attachment', 'dom-manipulation'],
      textInsertMode: 'prosemirror-paste',
      submitMode: 'button-then-enter',
      attachMode: 'file-input-then-drop',
      selectors: {
        chatInput:
          'div[data-testid="chat-input"][contenteditable="true"], div.ProseMirror[contenteditable="true"][role="textbox"], div[aria-label="Write your prompt to Claude"]',
        submitButton:
          'button[aria-label="Send message"], fieldset button[type="submit"], button[aria-label="Send Message"]',
        fileUploadButton: 'button[aria-label="Add files, connectors, and more"], input[data-testid="file-upload"]',
        fileInput: 'input[data-testid="file-upload"], input[type="file"]',
        mainPanel: 'main, .flex.flex-col',
        dropZone: 'div[data-testid="chat-input"], fieldset',
        filePreview: '.file-preview, [data-testid*="attachment"]',
        buttonInsertionContainer: BUTTON_CONTAINERS.join(', '),
        fallbackInsertion: FALLBACK_CONTAINERS.join(', '),
      },
      isUrlSupported: url =>
        url.pathname === '/' ||
        url.pathname.startsWith('/new') ||
        url.pathname.startsWith('/chat/') ||
        url.pathname.startsWith('/project/'),
      resolveChipContainer: input =>
        (input.closest('div.\\!box-content') ??
          input.closest('[class*="box-content"]') ??
          input.closest('fieldset') ??
          input.parentElement?.parentElement ??
          input.parentElement) as HTMLElement | null,
      findButtonInsertionPoint: findClaudeInsertionPoint,
      popoverButton: {
        className: 'mcp-claude-button-base',
        contentClassName: 'mcp-claude-button-content',
        textClassName: 'mcp-claude-button-text',
        activeClassName: 'mcp-button-active',
        styleId: 'mcp-claude-button-styles',
      },
    });
  }
}
