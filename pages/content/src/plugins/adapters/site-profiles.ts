import { DeclarativeHostAdapter, type ButtonInsertionPoint, type HostAdapterProfile } from './declarative.adapter';
import { inputChips, withProgrammaticInput } from '../../services/input-chips';
import { previews } from '../../services/diagnostics';
import { clickWhenReady } from '../../services/automation-batch';
import { useAppState } from '../../stores/appState';
import {
  attachmentsReady,
  countVisiblePreviews,
  hasVisibleUploadBusy,
  hasVisibleUploadError,
  inputHasFile,
  recordAttachmentOutcome,
  uploadToInput,
  waitForAttachmentResult,
  type AttachmentConfirmMode,
} from '../../../../../packages/host-adapters/src/result-attachments';
import {
  isControlDisabled,
  isElementVisible,
  resolveFirstHealthyElement,
} from '../../../../../packages/host-adapters/src/health';

const GEMINI_BUTTON_CSS = [
  '.mcp-gemini-button-base{display:inline-flex;align-items:center;justify-content:center;position:relative;height:40px;min-width:40px;padding:0 12px;gap:6px;border:none;border-radius:20px;background:transparent;color:var(--gem-sys-color--on-surface-variant,#5f6368);font-family:"Google Sans",Roboto,sans-serif;font-size:14px;font-weight:500;cursor:pointer;user-select:none;white-space:nowrap;transition:background-color 150ms ease,color 150ms ease}',
  '.mcp-gemini-button-base:hover{background:rgba(60,64,67,0.08);color:var(--gem-sys-color--on-surface,#202124)}',
  '.mcp-gemini-button-base:focus-visible{outline:2px solid #1a73e8;outline-offset:2px}',
  '.mcp-gemini-button-base.mcp-button-active{background:#e8f0fe;color:#1967d2}',
  '.mcp-gemini-button-content{display:inline-flex;align-items:center;gap:6px}',
  '.mcp-gemini-button-text{font-size:14px;font-weight:500}',
  ':root[data-ma-theme="dark"] .mcp-gemini-button-base{color:var(--gem-sys-color--on-surface-variant,#e8eaed)}:root[data-ma-theme="dark"] .mcp-gemini-button-base:hover{background:rgba(232,234,237,0.08)}:root[data-ma-theme="dark"] .mcp-gemini-button-base.mcp-button-active{background:rgba(138,180,248,0.16);color:#8ab4f8}',
  '@media (prefers-reduced-motion:reduce){.mcp-gemini-button-base{transition:none}}',
].join('');

const GEMINI_INPUT_SELECTOR =
  '[data-test-id="prompt-input"][contenteditable="true"], div.ql-editor.textarea.new-input-ui, .ql-editor, div[contenteditable="true"][role="textbox"], form [contenteditable="true"], div[contenteditable="true"]';
const GEMINI_SEND_SELECTOR =
  'button[aria-label="Send message" i]:has(gem-icon mat-icon[fonticon="arrow_upward"], gem-icon mat-icon[data-mat-icon-name="arrow_upward"]), button:has(mat-icon[fonticon="arrow_upward"]), button:has(mat-icon[data-mat-icon-name="arrow_upward"]), button:has(mat-icon[fonticon="send"]), button:has(mat-icon[data-mat-icon-name="send"]), button.mat-mdc-icon-button.send-button, button.send-button, button[aria-label*="Send"], button[data-testid="send-button"], button[data-test-id="send-button"], form button[type="submit"]';
const GEMINI_WRAPPED_SEND =
  'gem-icon-button:is([aria-label="Send message" i], [aria-label="Send" i], [data-test-id="send-button"], [data-testid="send-button"], .send-button) button';
const GEMINI_SEND_ICONS = new Set(['send', 'arrow_upward']);
const GEMINI_NON_SEND_ICONS = new Set(['stop', 'mic', 'mic_none', 'keyboard_voice', 'graphic_eq']);

function isGeminiSendButton(button: HTMLButtonElement): boolean {
  if (
    button.hasAttribute('aria-haspopup') ||
    button.closest('gem-icon-button[disabled], gem-icon-button[aria-disabled="true"]') ||
    button.matches('[aria-label*="Mic" i], [aria-label*="Dictat" i], [aria-label^="Stop" i]') ||
    button.querySelector(
      'mat-icon[fonticon="stop"], mat-icon[data-mat-icon-name="stop"], mat-icon[fonticon="mic"], mat-icon[data-mat-icon-name="mic"]',
    )
  ) {
    return false;
  }
  const iconText = button.querySelector('mat-icon')?.textContent?.trim();
  if (iconText && GEMINI_NON_SEND_ICONS.has(iconText)) return false;
  if (button.matches(GEMINI_SEND_SELECTOR) || button.matches(GEMINI_WRAPPED_SEND)) return true;
  if (iconText && GEMINI_SEND_ICONS.has(iconText)) return true;
  // Container alone proves nothing: model selector and other trailing-action
  // buttons also live there. Fall back only for icon-less buttons.
  return !iconText && Boolean(button.closest('.send-button-container'));
}

let geminiDropBridgeToken: string | null = null;
const geminiConfirmedAttachments = new Map<string, AttachmentConfirmMode>();

function geminiConfirmedFilesReady(names: string[], container: HTMLElement | null, input: HTMLElement): boolean {
  if (!names.length) return true;
  if (hasVisibleUploadError(container) || hasVisibleUploadBusy(container)) return false;
  const picker = input.closest('form')?.querySelector<HTMLInputElement>('input[type="file"]');
  return names.every(name => {
    const mode = geminiConfirmedAttachments.get(name);
    if (mode === 'count') return countVisiblePreviews(container) >= names.length;
    if (mode === 'input') return inputHasFile(picker, name) || attachmentsReady([name]);
    return attachmentsReady([name]);
  });
}

function findGeminiInsertionPoint(doc: Document): ButtonInsertionPoint | null {
  const wrapper = doc.querySelector('.leading-actions-wrapper, .input-area .actions, .chat-input-actions');
  if (wrapper) {
    const btns = wrapper.querySelectorAll('button');
    return { container: wrapper, insertAfter: btns[1] ?? btns[0] ?? null };
  }
  const fallback = doc.querySelector('.input-area .actions, .chat-input-actions, .conversation-input .actions');
  return fallback ? { container: fallback, insertAfter: null } : null;
}

const geminiSubmitRoot = (input: HTMLElement) =>
  input.closest('form, .input-area-container') ?? input.closest('.input-area') ?? input.closest('.text-input-field');

function findGeminiSendButton(input: HTMLElement): HTMLButtonElement | null {
  const root = geminiSubmitRoot(input) ?? document;
  for (const button of root.querySelectorAll<HTMLButtonElement>('button')) {
    const visible =
      typeof button.checkVisibility === 'function'
        ? button.checkVisibility({ visibilityProperty: true, opacityProperty: true })
        : isElementVisible(button);
    if (!visible || isControlDisabled(button) || !isGeminiSendButton(button)) continue;
    return button;
  }
  return null;
}

async function injectGeminiFileDropListener(): Promise<boolean> {
  try {
    geminiDropBridgeToken ??= crypto.randomUUID();
    const scriptEl = document.createElement('script');
    scriptEl.src = chrome.runtime.getURL('dragDropListener.js');
    scriptEl.dataset.mcpDropToken = geminiDropBridgeToken;
    await new Promise<void>((resolve, reject) => {
      scriptEl.onload = () => {
        delete scriptEl.dataset.mcpDropToken;
        resolve();
      };
      scriptEl.onerror = () => {
        delete scriptEl.dataset.mcpDropToken;
        reject(new Error('Failed to load drop listener script'));
      };
      (document.head || document.documentElement).appendChild(scriptEl);
    });
    scriptEl.remove();
    return true;
  } catch {
    return false;
  }
}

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

const GROK_PRIMARY_CONTAINERS = [
  '.grow.flex.items-center.gap-1\\.5',
  '.chat-input-actions',
  '.input-actions',
  '.chat-controls',
];
const GROK_FALLBACK_CONTAINERS = ['.grow.flex.items-center', '.chat-input-container', '.input-area', '.chat-interface'];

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

  for (const selector of [...GROK_PRIMARY_CONTAINERS, ...GROK_FALLBACK_CONTAINERS]) {
    const container = doc.querySelector(selector);
    if (container) return { container, insertAfter: null };
  }
  return null;
}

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

function findDeepSeekInsertionPoint(doc: Document): ButtonInsertionPoint | null {
  const buttonContainer = doc.querySelector('.ec4f5d61');
  if (buttonContainer) {
    const attachContainer = buttonContainer.querySelector('.bf38813a');
    if (attachContainer) {
      const toggleButtons = buttonContainer.querySelectorAll('.ds-toggle-button');
      if (toggleButtons.length > 0) {
        return { container: buttonContainer, insertAfter: toggleButtons[toggleButtons.length - 1] };
      }
      return { container: buttonContainer, insertAfter: null };
    }

    const buttons = buttonContainer.querySelectorAll('.ds-button');
    for (const button of Array.from(buttons)) {
      if (button.textContent?.trim() === 'Search') {
        return { container: buttonContainer, insertAfter: button };
      }
    }
    const lastButton = buttonContainer.querySelector('.ds-button:last-child');
    if (lastButton) return { container: buttonContainer, insertAfter: lastButton };
  }

  const fallbackSelectors = [
    '._24fad49',
    '.bf38813a',
    '.aaff8b8f',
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

const OPENROUTER_PRIMARY_CONTAINERS = ['.flex.shrink-0.items-center.gap-1', '.flex.items-center.gap-1\\.5'];
const OPENROUTER_FALLBACK_CONTAINERS = ['.flex.items-center.gap-1\\.5', '.flex.shrink-0.items-center.gap-1'];

function findOpenRouterInsertionPoint(doc: Document): ButtonInsertionPoint | null {
  const sendButton =
    doc.querySelector('button[data-testid="send-button"]') ??
    doc.querySelector('button[aria-label="Send message"], button[aria-label="Send prompt"]');
  if (sendButton) {
    const rightGroup = sendButton.parentElement;
    const leftGroup = rightGroup?.previousElementSibling ?? null;
    if (leftGroup?.querySelector('button')) {
      return { container: leftGroup, insertAfter: leftGroup.lastElementChild };
    }
    if (rightGroup?.parentElement) {
      return { container: rightGroup.parentElement, insertAfter: rightGroup.previousElementSibling };
    }
  }

  for (const selector of OPENROUTER_PRIMARY_CONTAINERS) {
    const wrapper = doc.querySelector(selector);
    if (wrapper) {
      const webSearchButton =
        wrapper.querySelector('button[aria-label="Enable Web Search"]') ??
        wrapper.querySelector('svg path[d*="M12 21a9.004"]')?.closest('button') ??
        Array.from(wrapper.querySelectorAll('div.inline-flex.items-center')).find(el =>
          el.textContent?.includes('Web search'),
        ) ??
        null;
      return { container: wrapper, insertAfter: webSearchButton };
    }
  }

  for (const selector of OPENROUTER_FALLBACK_CONTAINERS) {
    const container = doc.querySelector(selector);
    if (container) return { container, insertAfter: null };
  }
  return null;
}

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

const CLAUDE_BUTTON_CONTAINERS = [
  'fieldset .relative.shrink-0.flex.items-center.gap-1',
  'div.relative.flex.items-center.w-full.gap-2',
];
const CLAUDE_FALLBACK_CONTAINERS = ['fieldset .relative.flex.items-center.w-full.gap-2', 'fieldset'];

function findClaudeInsertionPoint(doc: Document): ButtonInsertionPoint | null {
  for (const selector of CLAUDE_BUTTON_CONTAINERS) {
    const container = doc.querySelector(selector);
    if (container) {
      return {
        container,
        insertAfter: container.querySelector('button[aria-label="Add files, connectors, and more"]'),
      };
    }
  }
  for (const selector of CLAUDE_FALLBACK_CONTAINERS) {
    const container = doc.querySelector(selector);
    if (container) return { container, insertAfter: null };
  }
  return null;
}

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

function findZInsertionPoint(doc: Document): ButtonInsertionPoint | null {
  const radioGroup = doc.querySelector('button[aria-label="More"], button[type="submit"]');
  if (radioGroup) {
    const container = radioGroup.closest('div.flex');
    if (container) {
      return { container, insertAfter: radioGroup.parentElement };
    }
  }

  const actionsContainer = doc.querySelector('div.flex.items-end.gap-sm');
  if (actionsContainer) {
    return {
      container: actionsContainer,
      insertAfter: actionsContainer.querySelector('button[aria-label*="Attach"]'),
    };
  }

  const fallbackSelectors = ['.input-area .actions', '.chat-input-actions', '.conversation-input .actions'];
  for (const selector of fallbackSelectors) {
    const container = doc.querySelector(selector);
    if (container) return { container, insertAfter: null };
  }
  return null;
}

const MISTRAL_BUTTON_CONTAINERS = '.flex.w-full.max-w-full.items-center.justify-start.gap-3, .flex.gap-2.ms-auto';
const MISTRAL_FALLBACK_CONTAINERS = '.relative.flex.w-full.flex-col.px-4.pt-3.pb-4, .chat-input-container';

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

  const fallback = doc.querySelector(MISTRAL_FALLBACK_CONTAINERS);
  return fallback ? { container: fallback, insertAfter: null } : null;
}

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

export const SITE_PROFILES = {
  chatgpt: {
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
      fallbackInsertion: '.composer-parent, .relative.flex.w-full.items-end, [data-testid="composer-trailing-actions"]',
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
  },
  aistudio: {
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
  },
  perplexity: {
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
  },
  grok: {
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
      buttonInsertionContainer: GROK_PRIMARY_CONTAINERS.join(', '),
      fallbackInsertion: GROK_FALLBACK_CONTAINERS.join(', '),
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
  },
  qwen: {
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
  },
  deepseek: {
    name: 'DeepSeekAdapter',
    version: '2.0.0',
    hostnames: ['chat.deepseek.com'],
    capabilities: ['text-insertion', 'form-submission', 'file-attachment', 'dom-manipulation'],
    textInsertMode: 'textarea-native',
    submitMode: 'button-then-enter',
    attachMode: 'file-input-then-drop',
    selectors: {
      chatInput:
        'textarea[placeholder*="Message DeepSeek"], textarea[placeholder*="Ask"], .aaff8b8f textarea, ._24fad49 textarea, div[contenteditable="true"]',
      submitButton:
        '.ec4f5d61 .ds-button--primary, .aaff8b8f .ds-button--primary, .ds-button--primary, button[aria-label*="Send"], button[data-testid="send-button"], button.send-button',
      fileUploadButton: 'button[aria-label*="attach"], button[aria-label*="file"], input[type="file"]',
      fileInput: 'input[type="file"]',
      mainPanel: '.chat-container, .main-content, .conversation-container, .chat-interface',
      dropZone: '.chat-input-container, .input-area, .message-input, .chat-input, .file-drop-area',
      filePreview: '.file-preview, .attachment-preview, .uploaded-file',
      buttonInsertionContainer: '.ec4f5d61, .chat-input-actions, .input-actions, .actions-wrapper',
      fallbackInsertion: '.input-area, .chat-input-container, ._24fad49, .bf38813a, .aaff8b8f',
    },
    resolveChipContainer: input =>
      (input.closest('.aaff8b8f') ?? input.closest('._020ab5b') ?? input.parentElement) as HTMLElement | null,
    findButtonInsertionPoint: findDeepSeekInsertionPoint,
    popoverButton: {
      className: 'mcp-ds-button',
      contentClassName: 'mcp-ds-button-content',
      textClassName: 'mcp-ds-button-text',
      iconClassName: 'mcp-ds-button-icon',
      activeClassName: 'mcp-button-active',
      styleId: 'mcp-deepseek-button-styles',
    },
  },
  openrouter: {
    name: 'OpenRouterAdapter',
    version: '2.0.0',
    hostnames: ['openrouter.ai'],
    capabilities: ['text-insertion', 'form-submission', 'file-attachment', 'dom-manipulation'],
    textInsertMode: 'textarea-native',
    submitMode: 'button-then-enter',
    attachMode: 'file-input-then-drop',
    selectors: {
      chatInput:
        'textarea[data-testid="composer-input"], textarea[placeholder="Ask anything…"], textarea[placeholder="Start a new message..."]',
      submitButton:
        'button[data-testid="send-button"], button[aria-label="Send message"], button[aria-label="Send prompt"]',
      fileUploadButton:
        'button[aria-label="Add attachment"], button[aria-label="Attach file"], button[aria-label*="attach"], input[type="file"]',
      fileInput: 'input[type="file"]',
      mainPanel:
        '.rounded-xl.overflow-hidden.p-2.border.border-slate-4.w-full.max-w-4xl, .rounded-xl.overflow-hidden.p-2.border.border-slate-4, .chat-container, .main-content',
      dropZone:
        '.rounded-xl.overflow-hidden.p-2.border.border-slate-4.w-full.max-w-4xl, .rounded-lg.w-full.focus-within\\:bg-accent, textarea[data-testid="composer-input"], textarea[placeholder="Start a new message..."]',
      filePreview:
        '.duration-200.bg-accent\\/80.flex.w-full.shadow-inner.p-2, .bg-background.relative.h-32.w-48, .group.relative.flex.shrink-0, .file-preview, .attachment-preview, .file-attachment',
      buttonInsertionContainer: OPENROUTER_PRIMARY_CONTAINERS.join(', '),
      fallbackInsertion: OPENROUTER_FALLBACK_CONTAINERS.join(', '),
    },
    isUrlSupported: url => url.pathname.startsWith('/chat'),
    resolveChipContainer: input =>
      (input.closest('form') ??
        input.closest('.rounded-lg.w-full.focus-within\\:bg-accent') ??
        input.closest('.rounded-xl.overflow-hidden.p-2.border.border-slate-4') ??
        input.parentElement) as HTMLElement | null,
    findButtonInsertionPoint: findOpenRouterInsertionPoint,
  },
  kimi: {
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
  },
  claude: {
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
      buttonInsertionContainer: CLAUDE_BUTTON_CONTAINERS.join(', '),
      fallbackInsertion: CLAUDE_FALLBACK_CONTAINERS.join(', '),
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
  },
  ghcopilot: {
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
  },
  z: {
    name: 'ZAdapter',
    version: '1.0.0',
    hostnames: ['z.ai', 'chat.z.ai'],
    capabilities: ['text-insertion', 'form-submission', 'file-attachment', 'dom-manipulation'],
    textInsertMode: 'textarea-native',
    submitMode: 'button-then-enter',
    attachMode: 'file-input-then-drop',
    selectors: {
      chatInput: '#chat-input',
      submitButton: '#send-message-button, #send-message-button[type="submit"]',
      fileUploadButton: 'button[aria-label*="More"], button[aria-label*="more"]',
      fileInput:
        'input[type="file"][multiple][accept*=".pdf,.docx,.doc,.xls,.xlsx,.ppt,.pptx,.png,.jpg,.jpeg,.csv,.py,.txt,.md,.bmp,.gif"], input[type="file"][multiple]',
      mainPanel: 'form.w-full.flex.gap-1\\.5',
      dropZone: 'form.w-full, #chat-input',
      filePreview:
        'div.flex.relative.w-full.h-full > div > div.px-3.pb-3 > div.w-full.font-primary > div.transparent > div > div > form > div > div:nth-of-type(1)',
      buttonInsertionContainer: 'button[aria-label="More"], button[type="submit"]',
      fallbackInsertion: '#chat-input',
    },
    resolveChipContainer: input =>
      (input.closest('form > div') ??
        input.closest('.rounded-xl') ??
        input.closest('form') ??
        input.parentElement) as HTMLElement | null,
    findButtonInsertionPoint: findZInsertionPoint,
    popoverButton: {
      className: 'mcp-z-button-base',
      contentClassName: 'mcp-z-button-content',
      textClassName: 'mcp-z-button-text',
      activeClassName: 'mcp-button-active',
      styleId: 'mcp-z-button-styles',
    },
  },
  mistral: {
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
      buttonInsertionContainer: MISTRAL_BUTTON_CONTAINERS,
      fallbackInsertion: MISTRAL_FALLBACK_CONTAINERS,
    },
    resolveChipContainer: input => {
      const row = input.closest('[class*="chat-input-row"]');
      return (row?.parentElement?.parentElement ?? input.closest('form') ?? input.parentElement) as HTMLElement | null;
    },
    findButtonInsertionPoint: findMistralInsertionPoint,
  },
  t3chat: {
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
  },
  gemini: {
    name: 'GeminiAdapter',
    version: '2.0.0',
    hostnames: ['gemini.google.com'],
    capabilities: ['text-insertion', 'form-submission', 'file-attachment', 'dom-manipulation'],
    submitMode: 'click-when-ready',
    attachMode: 'drop-then-file-input',
    selectors: {
      chatInput: GEMINI_INPUT_SELECTOR,
      submitButton: GEMINI_SEND_SELECTOR,
      fileUploadButton: 'button[aria-label="Add files"], button[aria-label*="attach"]',
      fileInput: 'input[type="file"]',
      mainPanel: '.chat-web, .main-content, .conversation-container',
      dropZone: 'div[xapfileselectordropzone], .text-input-field, .input-area, .ql-editor, .chat-input-container',
      filePreview:
        'uploader-file-preview, .file-preview-container, [data-test-id*="file-preview"], .file-preview, .xap-filed-upload-preview, .attachment-preview',
      buttonInsertionContainer: '.leading-actions-wrapper, .input-area .actions, .chat-input-actions',
      fallbackInsertion: '.input-area, .chat-input-container, .conversation-input',
    },
    healthSpec: {
      selectors: {
        composer: [
          {
            selector: 'div.ql-editor.textarea.new-input-ui, [data-test-id="prompt-input"][contenteditable="true"]',
            tier: 'primary',
          },
          {
            selector: '.ql-editor[contenteditable="true"], div[contenteditable="true"][role="textbox"]',
            tier: 'fallback',
          },
          { selector: 'form [contenteditable="true"]', tier: 'legacy' },
        ],
        attachment: [
          { selector: 'input[type="file"]', tier: 'primary', allowHidden: true },
          { selector: 'div[xapfileselectordropzone]', tier: 'primary' },
          {
            selector: 'button[aria-label="Add files"], button[aria-label*="attach"], .text-input-field',
            tier: 'fallback',
          },
          { selector: '.input-area', tier: 'legacy' },
        ],
        submit: [
          {
            selector:
              'button[aria-label="Send message" i]:has(gem-icon mat-icon[fonticon="arrow_upward"], gem-icon mat-icon[data-mat-icon-name="arrow_upward"]), button[data-test-id="send-button"], button[data-testid="send-button"], button:has(mat-icon[fonticon="arrow_upward"])',
            tier: 'primary',
          },
          {
            selector:
              'button:has(mat-icon[data-mat-icon-name="arrow_upward"]), button:has(mat-icon[fonticon="send"]), button:has(mat-icon[data-mat-icon-name="send"]), button.mat-mdc-icon-button.send-button, button.send-button, button[aria-label*="Send"]',
            tier: 'fallback',
          },
          {
            selector: `.send-button-container button, button:has(mat-icon), ${GEMINI_WRAPPED_SEND}`,
            tier: 'fallback',
            validate: el => el instanceof HTMLButtonElement && isGeminiSendButton(el),
          },
          { selector: 'form button[type="submit"]', tier: 'legacy' },
        ],
      },
    },
    resolveChipContainer: input =>
      (input.closest('.text-input-field') ??
        input.closest('.input-area-container') ??
        input.closest('.input-area') ??
        input.closest('form') ??
        input.parentElement) as HTMLElement | null,
    isUrlSupported: url => url.protocol === 'https:' && url.hostname === 'gemini.google.com',
    findButtonInsertionPoint: findGeminiInsertionPoint,
    findSubmitButton: doc => {
      const editors = Array.from(doc.querySelectorAll<HTMLElement>(GEMINI_INPUT_SELECTOR));
      const editor = editors.find(el => isElementVisible(el)) ?? editors[0] ?? null;
      return editor ? findGeminiSendButton(editor) : null;
    },
    isSubmitTarget: (target, input) => {
      const btn = target.closest?.('button');
      if (!btn) return false;
      const root = geminiSubmitRoot(input);
      return (!root || root.contains(btn)) && isGeminiSendButton(btn);
    },
    popoverButton: {
      className: 'mcp-gemini-button-base',
      contentClassName: 'mcp-gemini-button-content',
      textClassName: 'mcp-gemini-button-text',
      activeClassName: 'mcp-button-active',
      styleId: 'mcp-gemini-button-styles',
      customStyles: GEMINI_BUTTON_CSS,
    },
    insertText: async (adapter, text, options) => {
      if (inputChips.tryCapture(adapter, text, options)) return true;
      const target =
        options?.targetElement ??
        adapter.getChipAnchors()?.input ??
        (resolveFirstHealthyElement(adapter.getHealthSpec().selectors.composer ?? [])?.element as
          HTMLElement | undefined) ??
        Array.from(document.querySelectorAll<HTMLElement>(GEMINI_INPUT_SELECTOR)).find(isElementVisible);
      if (!target) return false;
      try {
        const original = target.textContent || '';
        target.focus();
        const selection = window.getSelection();
        if (selection) {
          const range = document.createRange();
          range.selectNodeContents(target);
          range.collapse(false);
          selection.removeAllRanges();
          selection.addRange(range);
        }
        const prefix = original.trim() ? '\n' : '';
        const inserted =
          typeof document.execCommand === 'function' &&
          withProgrammaticInput(() => document.execCommand('insertText', false, prefix + text));
        if (!inserted) {
          const p = document.createElement('p');
          p.textContent = text;
          target.append(p);
          target.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
        }
        return true;
      } catch {
        return false;
      }
    },
    attachFile: async (adapter, file) => {
      if (!file || file.size === 0) {
        if (file) recordAttachmentOutcome(file, { status: 'failed', reason: 'dispatch_failed' });
        return false;
      }
      if (!adapter.supportsFileUpload()) {
        recordAttachmentOutcome(file, { status: 'failed', reason: 'missing_picker' });
        return false;
      }
      const path = location.pathname;
      const anchors = adapter.getChipAnchors();
      const editor = anchors?.input;
      const form = editor?.closest('form');
      const container = (anchors?.container ?? form ?? document.body) as HTMLElement;
      const picker = form?.querySelector<HTMLInputElement>(
        'input[type="file"][multiple]:not([accept]):not([webkitdirectory])',
      );
      const baselineCount = countVisiblePreviews(container);
      geminiConfirmedAttachments.delete(file.name);
      let usedInput = false;
      if (editor?.matches('[data-test-id="prompt-input"]') && picker) {
        usedInput = true;
        uploadToInput(picker, file);
      } else {
        if (!(await injectGeminiFileDropListener())) {
          recordAttachmentOutcome(file, { status: 'failed', reason: 'dispatch_failed' });
          return false;
        }
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result as string);
          reader.onerror = () => reject(new Error('Failed to read file as data URL'));
          reader.readAsDataURL(file);
        });
        if (location.pathname !== path) {
          recordAttachmentOutcome(file, { status: 'unknown', reason: 'aborted' });
          return false;
        }
        window.postMessage(
          {
            type: 'MCP_DROP_FILE',
            token: geminiDropBridgeToken,
            fileName: file.name,
            fileType: file.type,
            fileSize: file.size,
            lastModified: file.lastModified,
            fileData: dataUrl,
          },
          window.location.origin,
        );
      }
      const res = await waitForAttachmentResult(file.name, () => location.pathname === path, {
        container,
        fileInput: usedInput ? picker : null,
        baselineCount,
        findSubmitButton: () => (editor ? findGeminiSendButton(editor) : null),
        inputSettleMs: 600,
        noChipTimeoutMs: 6_000,
        busyTimeoutMs: 30_000,
      });
      recordAttachmentOutcome(file, res);
      if (res.status === 'attached') {
        if (res.confirmedBy) geminiConfirmedAttachments.set(file.name, res.confirmedBy);
        previews.add(file);
        return true;
      }
      return false;
    },
    submitForm: async (adapter, options) => {
      const anchors = adapter.getChipAnchors();
      if (!anchors) return false;
      const input = (anchors.input.closest('[contenteditable="true"]') as HTMLElement | null) ?? anchors.input;
      const container = anchors.container;
      const path = location.pathname;
      const auto = options?.automatic;
      if (!(await inputChips.flushBeforeSubmit(adapter)) || location.pathname !== path) return false;

      const text = input.innerText ?? input.textContent ?? '';
      const files = auto
        ? [...new Set(text.match(/dw-result-[\w-]+\.txt/g) ?? [])].filter(name => geminiConfirmedAttachments.has(name))
        : [];
      if (auto && !files.length && !text.trim()) return false;

      const findSend = () => findGeminiSendButton(input);
      try {
        const sent = await clickWhenReady(findSend, input, 10_000, () => {
          const state = useAppState.getState();
          return (
            adapter.getStatus() === 'active' &&
            (!auto ||
              (state.mcpEnabled && state.preferences.autoSubmit && geminiConfirmedFilesReady(files, container, input)))
          );
        });
        if (!sent) return false;
        for (const name of files) geminiConfirmedAttachments.delete(name);
        return true;
      } catch {
        return false;
      }
    },
  },
} satisfies Record<string, HostAdapterProfile>;

export function createSiteAdapterClass(profile: HostAdapterProfile): new () => DeclarativeHostAdapter {
  const Cls = class extends DeclarativeHostAdapter {
    constructor() {
      super(profile);
    }
  };
  Object.defineProperty(Cls, 'name', { value: profile.name });
  return Cls;
}

export const ChatGPTAdapter = createSiteAdapterClass(SITE_PROFILES.chatgpt);
export const AIStudioAdapter = createSiteAdapterClass(SITE_PROFILES.aistudio);
export const PerplexityAdapter = createSiteAdapterClass(SITE_PROFILES.perplexity);
export const GrokAdapter = createSiteAdapterClass(SITE_PROFILES.grok);
export const QwenAdapter = createSiteAdapterClass(SITE_PROFILES.qwen);
export const DeepSeekAdapter = createSiteAdapterClass(SITE_PROFILES.deepseek);
export const OpenRouterAdapter = createSiteAdapterClass(SITE_PROFILES.openrouter);
export const KimiAdapter = createSiteAdapterClass(SITE_PROFILES.kimi);
export const ClaudeAdapter = createSiteAdapterClass(SITE_PROFILES.claude);
export const GitHubCopilotAdapter = createSiteAdapterClass(SITE_PROFILES.ghcopilot);
export const ZAdapter = createSiteAdapterClass(SITE_PROFILES.z);
export const MistralAdapter = createSiteAdapterClass(SITE_PROFILES.mistral);
export const T3ChatAdapter = createSiteAdapterClass(SITE_PROFILES.t3chat);
export const GeminiAdapter = createSiteAdapterClass(SITE_PROFILES.gemini);
