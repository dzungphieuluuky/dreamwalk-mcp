import { DeclarativeHostAdapter, type ButtonInsertionPoint } from './declarative.adapter';

function findGitHubCopilotInsertionPoint(doc: Document): ButtonInsertionPoint | null {
  const leading = doc.querySelector('[data-testid="chat-composer-toolbar-leading"]');
  if (leading) {
    return {
      container: leading,
      insertAfter: leading.querySelector('button[data-testid="chat-composer-attach-menu"]'),
    };
  }

  const legacyAttach = doc.querySelector('button[data-testid="attachment-menu-button"]');
  if (legacyAttach?.parentElement) {
    return { container: legacyAttach.parentElement, insertAfter: legacyAttach };
  }

  const fallbackSelectors = [
    '.ChatInput-module__toolbar--ZtCiG',
    '.ChatInput-module__container--NFzCy',
    '.Layout-module__chatInputContainer--DXrKy',
  ];
  for (const selector of fallbackSelectors) {
    const container = doc.querySelector(selector);
    if (container) return { container, insertAfter: null };
  }
  return null;
}

export class GitHubCopilotAdapter extends DeclarativeHostAdapter {
  constructor() {
    super({
      name: 'GitHubCopilotAdapter',
      version: '2.0.0',
      hostnames: ['github.com/copilot'],
      capabilities: ['text-insertion', 'form-submission', 'file-attachment', 'dom-manipulation'],
      textInsertMode: 'textarea-native',
      submitMode: 'button-only',
      attachMode: 'file-input-then-drop',
      selectors: {
        chatInput:
          'textarea[data-testid="chat-composer-input"], #copilot-chat-textarea, .ChatInput-module__input--iApWs, textarea[placeholder*="How can I help"]',
        submitButton:
          'button[data-testid="chat-composer-submit"], button[aria-labelledby*="Send"], button:has(.octicon-paper-airplane), .ChatInput-module__toolbarRight--PiQJn button[type="button"]:last-child',
        fileUploadButton:
          'button[data-testid="attachment-menu-button"], button[aria-label*="Attach"], button:has(.octicon-paperclip)',
        fileInput:
          '#image-uploader, input[type="file"][accept*=".md"], input[type="file"][accept*=".txt"], input[type="file"][hidden], input[type="file"][multiple]',
        mainPanel: '.Layout-module__chatInputContainer--DXrKy, .ChatInput-module__container--NFzCy, main',
        dropZone:
          '.ChatInput-module__inputContainer--BcExV, .Layout-module__chatInputContainer--DXrKy, #copilot-chat-textarea',
        filePreview: '.file-preview, .attachment-preview, .ChatInput-module__attachment',
        buttonInsertionContainer:
          '.ChatInput-module__toolbarLeft--cjV2H, .ChatInput-module__toolbar--ZtCiG, .ChatInput-module__toolbarRight--PiQJn',
        fallbackInsertion: '.ChatInput-module__container--NFzCy, .Layout-module__chatInputContainer--DXrKy',
      },
      isUrlSupported: url =>
        url.hostname === 'github.com' && (url.pathname === '/copilot' || url.pathname.startsWith('/copilot/')),
      findButtonInsertionPoint: findGitHubCopilotInsertionPoint,
      popoverButton: {
        className: 'mcp-gh-button-base',
        contentClassName: 'mcp-gh-button-content',
        textClassName: 'mcp-gh-button-text',
        activeClassName: 'mcp-button-active',
        styleId: 'mcp-github-copilot-button-styles',
      },
    });
  }
}
