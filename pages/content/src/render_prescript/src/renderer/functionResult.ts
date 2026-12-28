import { CONFIG } from '../core/config';
import { applyThemeClass } from '../utils/themeDetector';
import { onDelegatedClick } from './delegatedEvents';
import { createLogger } from '@extension/shared/lib/logger';
import { createCardHost } from '../../../../../../packages/ui-cards/src/card-host';

const logger = createLogger('FunctionResultRenderer');

export const processedResultElements = new WeakSet<HTMLElement>();
export const renderedFunctionResults = new Map<string, HTMLDivElement>();

interface ExpandableConfig {
  blockId: string;
  className: string;
  headerText: string;
  expandTitle: string;
  collapseTitle: string;
  callId?: string;
}

const WRAP_STYLE = { whiteSpace: 'pre-wrap', wordBreak: 'break-word' };
const PRE_STYLE = { margin: '0', ...WRAP_STYLE, fontFamily: 'monospace' };

const mk = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  style?: Partial<CSSStyleDeclaration>,
): HTMLElementTagNameMap[K] => {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (style) Object.assign(el.style, style);
  return el;
};

const mkPre = (text: string): HTMLPreElement => {
  const pre = mk('pre', undefined, PRE_STYLE);
  pre.textContent = text;
  return pre;
};

const createThemedContentArea = (className: string): HTMLDivElement =>
  mk('div', className, { width: '100%', boxSizing: 'border-box', ...WRAP_STYLE });

const createExpandableContent = (): HTMLDivElement =>
  mk('div', 'expandable-content', {
    overflow: 'hidden',
    maxHeight: '0px',
    opacity: '0',
    padding: '0 12px',
    width: '100%',
    boxSizing: 'border-box',
    transition: 'all 0.25s cubic-bezier(0.4, 0, 0.2, 1)',
  });

const createExpandableHeader = (
  config: ExpandableConfig,
): { header: HTMLDivElement; expandButton: HTMLButtonElement } => {
  const header = mk('div', config.className.includes('system') ? 'function-name system-header' : 'function-name');
  const left = mk('div', 'function-name-left');
  const nameText = mk('div', 'function-name-text');
  nameText.textContent = config.headerText;
  left.appendChild(nameText);

  const right = mk('div', 'function-name-right');
  if (config.callId) {
    const callIdEl = mk('div', 'call-id');
    callIdEl.textContent = config.callId;
    right.appendChild(callIdEl);
  }
  const expandButton = mk('button', 'expand-button');
  expandButton.innerHTML =
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M8 10l4 4 4-4" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  expandButton.title = config.expandTitle;
  right.appendChild(expandButton);
  header.append(left, right);
  return { header, expandButton };
};

const setupExpandCollapse = (
  container: HTMLDivElement,
  expandableContent: HTMLDivElement,
  expandButton: HTMLButtonElement,
  config: ExpandableConfig,
  header?: HTMLDivElement,
): void => {
  const toggle = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const expandIcon = expandButton.querySelector('svg path');
    const collapsing = container.classList.contains('expanded');

    if (collapsing) {
      container.classList.remove('expanded');
      expandableContent.style.maxHeight = `${expandableContent.scrollHeight}px`;
      void expandableContent.offsetHeight;
    } else {
      container.classList.add('expanded');
      Object.assign(expandableContent.style, {
        display: 'block',
        maxHeight: '0px',
        opacity: '0',
        paddingTop: '0',
        paddingBottom: '0',
      });
    }
    const targetHeight = collapsing ? 0 : expandableContent.scrollHeight + 24;
    requestAnimationFrame(() => {
      Object.assign(expandableContent.style, {
        maxHeight: `${targetHeight}px`,
        opacity: collapsing ? '0' : '1',
        paddingTop: collapsing ? '0' : '12px',
        paddingBottom: collapsing ? '0' : '12px',
      });
      expandIcon?.setAttribute('d', collapsing ? 'M8 10l4 4 4-4' : 'M16 14l-4-4-4 4');
      expandButton.title = collapsing ? config.expandTitle : config.collapseTitle;
    });
  };
  onDelegatedClick(expandButton, toggle);
  if (header) onDelegatedClick(header, toggle);
};

const createExpandableBlock = (config: ExpandableConfig, contentArea: HTMLDivElement): HTMLDivElement => {
  const container = mk('div', `function-block ${config.className}`, { width: '100%', boxSizing: 'border-box' });
  container.setAttribute('data-block-id', config.blockId);
  if (CONFIG.useHostTheme) applyThemeClass(container);

  const { header, expandButton } = createExpandableHeader(config);
  const expandableContent = createExpandableContent();
  expandableContent.appendChild(contentArea);
  setupExpandCollapse(container, expandableContent, expandButton, config, header);
  container.append(header, expandableContent);
  return container;
};

const replaceBlockContent = (block: HTMLElement, newContent: HTMLElement): void => {
  block.replaceChildren(newContent);
};

const makeBlockId = (prefix: string): string => `${prefix}-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;

const renderSystemMessageBox = (block: HTMLElement, content: string): void => {
  try {
    const blockId = makeBlockId('system');
    block.setAttribute('data-block-id', blockId);

    const contentArea = createThemedContentArea('param-value system-message-content');
    Object.assign(contentArea.style, {
      overflowWrap: 'break-word',
      fontFamily: 'var(--font-system), -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    });

    // Chip flush sends "<user text>\n\n---\n<instructions/context>"; keep user text visible.
    const sysIdx = content.search(/\[SuperAssistant tools|\[Dreamwalk tools|<system>/i);
    const sep = sysIdx < 0 ? content.indexOf('\n---\n') : content.lastIndexOf('\n---\n', sysIdx);
    const userText = sep > 0 ? content.slice(0, sep).trim() : '';
    contentArea.textContent = userText ? content.slice(sep + 5).trim() : content;

    const systemContainer = createExpandableBlock(
      {
        blockId,
        className: 'system-message-container',
        headerText: 'Dreamwalk MCP context',
        expandTitle: 'Expand system message',
        collapseTitle: 'Collapse system message',
      },
      contentArea,
    );
    const systemHost = createCardHost(blockId, block, systemContainer).host;
    if (userText) {
      const wrapper = mk('div');
      const text = mk('div', 'system-message-user-text');
      text.textContent = userText;
      wrapper.append(text, systemHost);
      replaceBlockContent(block, wrapper);
    } else {
      replaceBlockContent(block, systemHost);
    }
  } catch (e) {
    logger.error('[renderSystemMessageBox] Error rendering system message:', e);
  }
};

const isSafeImageDataUrl = (url: unknown): url is string =>
  typeof url === 'string' && /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i.test(url.trim());

const renderFunctionResultContent = (resultContent: string, contentArea: HTMLDivElement): void => {
  try {
    const jsonResult = JSON.parse(resultContent);
    if (!jsonResult || !Array.isArray(jsonResult.content)) {
      contentArea.appendChild(mkPre(JSON.stringify(jsonResult, null, 2)));
      return;
    }
    for (const item of jsonResult.content) {
      if (item.type === 'text') {
        const textDiv = mk('div', 'function-result-text', { margin: '0 0 10px 0', ...WRAP_STYLE });
        textDiv.textContent = item.text;
        contentArea.appendChild(textDiv);
      } else if (item.type === 'image' && item.url) {
        if (isSafeImageDataUrl(item.url)) {
          const imgContainer = mk('div', 'function-result-image', { margin: '10px 0' });
          const img = mk('img', undefined, { maxWidth: '100%', borderRadius: '4px' });
          img.src = item.url.trim();
          img.alt = item.alt || 'Image';
          imgContainer.appendChild(img);
          contentArea.appendChild(imgContainer);
        } else {
          const blockedDiv = mk('div', 'function-result-blocked-image');
          blockedDiv.textContent = `[Blocked external image: ${String(item.url)}]`;
          contentArea.appendChild(blockedDiv);
        }
      } else if (item.type === 'code' && item.code) {
        const codeContainer = mk('div', 'function-result-code', {
          margin: '10px 0',
          backgroundColor: 'var(--ma-muted)',
          borderRadius: '4px',
          padding: '10px',
        });
        codeContainer.appendChild(mkPre(item.code));
        contentArea.appendChild(codeContainer);
      } else {
        const unknownDiv = mk('div', 'function-result-unknown', {
          margin: '5px 0',
          fontFamily: 'monospace',
          fontSize: '12px',
        });
        unknownDiv.textContent = JSON.stringify(item, null, 2);
        contentArea.appendChild(unknownDiv);
      }
    }
  } catch {
    Object.assign(contentArea.style, WRAP_STYLE);
    contentArea.textContent = resultContent;
  }
};

export const renderFunctionResult = (block: HTMLElement, isProcessingRef: { current: boolean }): boolean => {
  try {
    if (processedResultElements.has(block)) return false;
    processedResultElements.add(block);
    const content = block.textContent || '';

    if (/<\/?(?:SYSTEM|system)>/.test(content)) {
      renderSystemMessageBox(block, content.trim());
      return true;
    }
    if (!content.includes('<function_result') && !content.includes('</function_result>')) return false;

    const blockId = makeBlockId('result');
    block.setAttribute('data-block-id', blockId);

    // Slice from the outer opening tag to the final closing tag so literal </function_result> inside payload survives.
    let resultContent = '';
    const openMatch = content.match(/<function_result[^>]*>/);
    const closeIndex = content.lastIndexOf('</function_result>');
    if (openMatch && openMatch.index !== undefined) {
      const start = openMatch.index + openMatch[0].length;
      if (closeIndex >= start) resultContent = content.slice(start, closeIndex).trim();
    }

    const callId = content.match(/call_id="([^"]*)"/)?.[1] ?? '';
    const contentArea = createThemedContentArea('param-value function-result-content');
    renderFunctionResultContent(resultContent, contentArea);

    const resultContainer = createExpandableBlock(
      {
        blockId,
        className: 'function-result-container',
        headerText: 'Tool result',
        expandTitle: 'Expand function result',
        collapseTitle: 'Collapse function result',
        callId,
      },
      contentArea,
    );
    replaceBlockContent(block, createCardHost(blockId, block, resultContainer).host);
    renderedFunctionResults.set(blockId, resultContainer);
    return true;
  } catch (e) {
    logger.error('Error rendering function result:', e);
    return false;
  } finally {
    isProcessingRef.current = false;
  }
};
