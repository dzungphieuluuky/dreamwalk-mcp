import { onDelegatedClick } from './delegatedEvents';

const CODE_ICON =
  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" xmlns="[http://www.w3.org/2000/svg](http://www.w3.org/2000/svg)"><path d="M9.4 16.6L4.8 12l4.6-4.6L8 6l-6 6 6 6 1.4-1.4zm5.2 0l4.6-4.6-4.6-4.6L16 6l6 6-6 6-1.4-1.4z" fill="currentColor"/></svg>';

export type PreviewView = 'raw' | 'code' | 'args';

export interface PreviewOptions {
  isStreaming?: boolean;
  isPreExistingIncomplete?: boolean;
  isComplete?: boolean;
  validatedArgs?: Record<string, unknown> | null;
}

interface ExtractedViews {
  raw: string;
  code: string | null;
  args: string | null;
  filePath: string | null;
}

interface LivePreviewState {
  card: HTMLDivElement;
  toggleBtn: HTMLButtonElement;
  toggleLabel: HTMLSpanElement;
  panel: HTMLDivElement;
  metaBar: HTMLDivElement;
  pathEl: HTMLSpanElement;
  tabsEl: HTMLDivElement;
  tabButtons: Record<PreviewView, HTMLButtonElement>;
  viewport: HTMLDivElement;
  gutterText: Text;
  pre: HTMLPreElement;
  textNode: Text;
  statsEl: HTMLSpanElement;
  followBtn: HTMLButtonElement;
  copyBtn: HTMLButtonElement;
  liveStatus: HTMLDivElement;
  isVisible: boolean;
  userToggledRaw: boolean;
  openedForLive: boolean;
  following: boolean;
  lastScrollTop: number;
  lastProgrammaticTop: number;
  lastProgrammaticAt: number;
  selectedView: PreviewView;
  userSelectedView: boolean;
  rawContent: string;
  displayedText: string;
  lastLineCount: number;
  isComplete: boolean;
  validatedArgs: Record<string, unknown> | null;
  copyTimer: number | null;
  cleanup: () => void;
}

const NEAR_BOTTOM_PX = 24;
const UNSAFE_DISPLAY_CHARS_RE = /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const previewStates = new WeakMap<HTMLDivElement, LivePreviewState>();
const previewByCard = new WeakMap<HTMLDivElement, LivePreviewState>();

const sanitizeDisplayLabel = (value: string): string => value.replace(UNSAFE_DISPLAY_CHARS_RE, '').trim();

const countLines = (text: string): number => {
  if (text.length === 0) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lines++;
  }
  return lines;
};

const utf8ByteLength = (text: string): number => {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
};

const formatBytes = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

const stripTrailingEnvelopeEnd = (lines: string[], isComplete: boolean): string[] => {
  if (!isComplete || lines.length === 0) return lines;
  let end = lines.length;
  while (end > 0 && lines[end - 1].trim() === '') end--;
  if (end > 0 && /^~{3,}\s*$/.test(lines[end - 1].trim())) end--;
  if (end > 0 && /^@@DW_END\s+/.test(lines[end - 1].trim())) end--;
  return lines.slice(0, end);
};

export const extractPreviewViews = (
  rawContent: string,
  isComplete: boolean,
  validatedArgs?: Record<string, unknown> | null,
): ExtractedViews => {
  const argsText =
    isComplete && validatedArgs && Object.keys(validatedArgs).length > 0
      ? JSON.stringify(validatedArgs, null, 2)
      : null;

  const lines = rawContent.split(/\r?\n/);
  let callIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('@@DW_CALL ')) {
      callIdx = i;
      break;
    }
  }
  if (callIdx === -1) {
    return { raw: rawContent, code: null, args: argsText, filePath: null };
  }

  const headerLine = lines[callIdx];
  const jsonStart = headerLine.indexOf('{');
  if (jsonStart === -1) {
    return { raw: rawContent, code: null, args: argsText, filePath: null };
  }

  let header: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(headerLine.slice(jsonStart));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      header = parsed as Record<string, unknown>;
    }
  } catch {
    return { raw: rawContent, code: null, args: argsText, filePath: null };
  }
  if (!header) {
    return { raw: rawContent, code: null, args: argsText, filePath: null };
  }

  const rawPath = typeof header.path === 'string' ? sanitizeDisplayLabel(header.path) : '';
  const filePath = rawPath.length > 0 ? rawPath : null;
  const tool = typeof header.tool === 'string' ? header.tool : '';
  const isBase64 = header.encoding === 'base64';

  let code: string | null = null;
  if (!isBase64 || isComplete) {
    if (tool === 'dreamwalk.sh' || tool === 'sh') {
      const bodyLines = stripTrailingEnvelopeEnd(lines.slice(callIdx + 1), isComplete);
      const joined = bodyLines.join('\n');
      if (joined.length > 0) code = joined;
    } else if (tool === 'dreamwalk.edit' || tool === 'edit') {
      let partIdx = -1;
      for (let i = callIdx + 1; i < lines.length; i++) {
        if (/^@@DW_PART\s+\S+\s+(patch|content)\s*$/.test(lines[i])) {
          partIdx = i;
          break;
        }
      }
      if (partIdx !== -1) {
        const bodyLines = stripTrailingEnvelopeEnd(lines.slice(partIdx + 1), isComplete);
        const joined = bodyLines.join('\n');
        if (joined.length > 0) code = joined;
      }
    }
  }

  return { raw: rawContent, code, args: argsText, filePath };
};

const getActiveSelection = (viewport: HTMLElement): Selection | null => {
  const root = viewport.getRootNode();
  if (root && typeof (root as ShadowRoot & { getSelection?: () => Selection | null }).getSelection === 'function') {
    const sel = (root as ShadowRoot & { getSelection: () => Selection | null }).getSelection();
    if (sel) return sel;
  }
  return typeof document !== 'undefined' ? document.getSelection() : null;
};

const hasSelectionInside = (viewport: HTMLElement): boolean => {
  const sel = getActiveSelection(viewport);
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return false;
  const root = viewport.getRootNode();
  const selWithComposed = sel as Selection & {
    getComposedRanges?: (opts: { shadowRoots: ShadowRoot[] }) => Array<{
      startContainer: Node;
      endContainer: Node;
      collapsed: boolean;
    }>;
  };
  if (
    typeof ShadowRoot !== 'undefined' &&
    root instanceof ShadowRoot &&
    typeof selWithComposed.getComposedRanges === 'function'
  ) {
    try {
      const composed = selWithComposed.getComposedRanges({ shadowRoots: [root] });
      if (composed.length > 0 && !composed[0].collapsed) {
        return viewport.contains(composed[0].startContainer) || viewport.contains(composed[0].endContainer);
      }
    } catch {
      /* fall through to standard range check */
    }
  }
  try {
    const range = sel.getRangeAt(0);
    return (
      viewport.contains(range.commonAncestorContainer) ||
      (sel.anchorNode !== null && viewport.contains(sel.anchorNode)) ||
      (sel.focusNode !== null && viewport.contains(sel.focusNode))
    );
  } catch {
    return false;
  }
};

const setFollowing = (state: LivePreviewState, follow: boolean): void => {
  if (state.following === follow) return;
  state.following = follow;
  state.followBtn.hidden = follow;
};

const setPanelVisible = (state: LivePreviewState, visible: boolean): void => {
  state.isVisible = visible;
  state.panel.style.display = visible ? 'flex' : 'none';
  state.toggleBtn.setAttribute('aria-expanded', String(visible));
  state.toggleLabel.textContent = visible ? 'Hide raw' : 'View raw';
};

const scrollViewportToBottom = (state: LivePreviewState): void => {
  const { viewport } = state;
  viewport.scrollTop = viewport.scrollHeight;
  state.lastScrollTop = viewport.scrollTop;
  state.lastProgrammaticTop = viewport.scrollTop;
  state.lastProgrammaticAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
};

const updateGutter = (state: LivePreviewState, lineCount: number): void => {
  if (lineCount === state.lastLineCount) return;
  if (lineCount === 0) {
    state.gutterText.data = '';
    state.lastLineCount = 0;
    return;
  }
  if (state.lastLineCount > 0 && lineCount > state.lastLineCount) {
    let chunk = '';
    for (let i = state.lastLineCount + 1; i <= lineCount; i++) {
      chunk += `\n${i}`;
    }
    state.gutterText.appendData(chunk);
  } else {
    let text = '1';
    for (let i = 2; i <= lineCount; i++) {
      text += `\n${i}`;
    }
    state.gutterText.data = text;
  }
  state.lastLineCount = lineCount;
};

const updateDisplayedText = (state: LivePreviewState, nextText: string, allowAutoScroll: boolean): void => {
  const prevText = state.displayedText;
  if (nextText === prevText) return;

  const { viewport, textNode } = state;
  const selected = hasSelectionInside(viewport);
  if (selected) setFollowing(state, false);

  const distFromBottom = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
  const wasNearBottom = distFromBottom <= NEAR_BOTTOM_PX;

  if (prevText.length > 0 && nextText.startsWith(prevText)) {
    textNode.appendData(nextText.slice(prevText.length));
  } else {
    let savedAnchor: number | null = null;
    let savedFocus: number | null = null;
    const sel = selected ? getActiveSelection(viewport) : null;
    if (sel && sel.anchorNode === textNode && sel.focusNode === textNode) {
      savedAnchor = Math.min(sel.anchorOffset, nextText.length);
      savedFocus = Math.min(sel.focusOffset, nextText.length);
    }
    textNode.data = nextText;
    if (sel && savedAnchor !== null && savedFocus !== null) {
      try {
        if (typeof sel.setBaseAndExtent === 'function') {
          sel.setBaseAndExtent(textNode, savedAnchor, textNode, savedFocus);
        } else {
          const clamped = document.createRange();
          clamped.setStart(textNode, Math.min(savedAnchor, savedFocus));
          clamped.setEnd(textNode, Math.max(savedAnchor, savedFocus));
          sel.removeAllRanges();
          sel.addRange(clamped);
        }
      } catch {
        /* ignore range restoration errors in detached or synthetic roots */
      }
    }
  }

  state.displayedText = nextText;
  const lines = countLines(nextText);
  updateGutter(state, lines);
  const bytes = utf8ByteLength(nextText);
  state.statsEl.textContent = `${lines} ${lines === 1 ? 'line' : 'lines'} · ${formatBytes(bytes)}`;

  if (allowAutoScroll && state.isVisible && state.following && wasNearBottom && !hasSelectionInside(viewport)) {
    scrollViewportToBottom(state);
  }
};

const syncViewsAndText = (state: LivePreviewState, allowAutoScroll: boolean): void => {
  const views = extractPreviewViews(state.rawContent, state.isComplete, state.validatedArgs);

  if (views.filePath) {
    state.pathEl.textContent = views.filePath;
    state.pathEl.hidden = false;
  } else {
    state.pathEl.textContent = '';
    state.pathEl.hidden = true;
  }

  const hasCode = views.code !== null;
  const hasArgs = views.args !== null;
  state.tabButtons.code.hidden = !hasCode;
  state.tabButtons.args.hidden = !hasArgs;
  const showTabs = hasCode || hasArgs;
  state.tabsEl.hidden = !showTabs;
  state.metaBar.hidden = !views.filePath && !showTabs;

  let activeView: PreviewView = state.selectedView;
  if (!state.userSelectedView) activeView = hasCode ? 'code' : hasArgs ? 'args' : 'raw';
  if (activeView === 'code' && !hasCode) activeView = 'raw';
  if (activeView === 'args' && !hasArgs) activeView = 'raw';

  for (const view of ['raw', 'code', 'args'] as const) {
    state.tabButtons[view].setAttribute('aria-pressed', String(view === activeView));
    state.tabButtons[view].classList.toggle('is-active', view === activeView);
  }

  const nextText = activeView === 'code' ? views.code! : activeView === 'args' ? views.args! : views.raw;
  updateDisplayedText(state, nextText, allowAutoScroll);
};

const targetCardParent = (container: HTMLDivElement): Element =>
  container.classList.contains('function-buttons') ? container.closest('.function-block') || container : container;

const makeToggleButton = (): { btn: HTMLButtonElement; label: HTMLSpanElement } => {
  const btn = document.createElement('button');
  btn.className = 'raw-toggle';
  btn.type = 'button';
  btn.setAttribute('aria-expanded', 'false');
  btn.innerHTML = CODE_ICON;
  const label = document.createElement('span');
  label.textContent = 'View raw';
  btn.appendChild(label);
  return { btn, label };
};

export const syncLiveSourcePreview = (
  container: HTMLDivElement,
  rawContent: string,
  options: PreviewOptions = {},
): LivePreviewState => {
  const targetParent = targetCardParent(container);
  const card = (container.closest<HTMLDivElement>('.function-block') ?? container) as HTMLDivElement;
  let state = previewStates.get(container) ?? previewByCard.get(card);

  if (!state) {
    const { btn: toggleBtn, label: toggleLabel } = makeToggleButton();

    const panel = document.createElement('div');
    panel.className = 'function-results-panel xml-results-panel dw-source-panel';
    panel.style.display = 'none';

    const metaBar = document.createElement('div');
    metaBar.className = 'dw-preview-meta';
    metaBar.hidden = true;

    const pathEl = document.createElement('span');
    pathEl.className = 'dw-preview-path';
    pathEl.hidden = true;

    const tabsEl = document.createElement('div');
    tabsEl.className = 'dw-preview-tabs';
    tabsEl.setAttribute('role', 'group');
    tabsEl.setAttribute('aria-label', 'Tool call view');
    tabsEl.hidden = true;

    const makeTab = (view: PreviewView, text: string, hidden = false): HTMLButtonElement => {
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.className = 'dw-preview-tab';
      tab.setAttribute('aria-pressed', String(view === 'raw'));
      tab.dataset.previewView = view;
      tab.textContent = text;
      tab.hidden = hidden;
      return tab;
    };

    const tabButtons: Record<PreviewView, HTMLButtonElement> = {
      raw: makeTab('raw', 'Raw', false),
      code: makeTab('code', 'Code', true),
      args: makeTab('args', 'Arguments', true),
    };
    tabsEl.append(tabButtons.code, tabButtons.args, tabButtons.raw);
    metaBar.append(pathEl, tabsEl);

    const viewport = document.createElement('div');
    viewport.className = 'dw-preview-viewport';
    viewport.tabIndex = 0;
    viewport.setAttribute('role', 'region');
    viewport.setAttribute('aria-label', 'Tool call source');

    const codeGrid = document.createElement('div');
    codeGrid.className = 'dw-preview-code-grid';

    const gutter = document.createElement('div');
    gutter.className = 'dw-preview-gutter';
    gutter.setAttribute('aria-hidden', 'true');
    const gutterText = document.createTextNode('');
    gutter.appendChild(gutterText);

    const pre = document.createElement('pre');
    pre.className = 'dw-preview-pre';
    const textNode = document.createTextNode('');
    pre.appendChild(textNode);

    codeGrid.append(gutter, pre);
    viewport.appendChild(codeGrid);

    const footer = document.createElement('div');
    footer.className = 'dw-preview-footer';

    const statsEl = document.createElement('span');
    statsEl.className = 'dw-preview-stats';
    statsEl.textContent = '0 lines · 0 B';

    const actionsEl = document.createElement('div');
    actionsEl.className = 'dw-preview-actions';

    const followBtn = document.createElement('button');
    followBtn.type = 'button';
    followBtn.className = 'dw-preview-btn dw-preview-follow-btn';
    followBtn.textContent = 'Follow latest';
    followBtn.hidden = true;

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'dw-preview-btn dw-preview-copy-btn';
    copyBtn.textContent = 'Copy';

    actionsEl.append(followBtn, copyBtn);
    footer.append(statsEl, actionsEl);

    const liveStatus = document.createElement('div');
    liveStatus.className = 'dw-preview-live-status';
    liveStatus.setAttribute('aria-live', 'polite');
    liveStatus.setAttribute('aria-atomic', 'true');

    panel.append(metaBar, viewport, footer, liveStatus);

    const onScroll = () => {
      const s = state!;
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      const dist = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
      const scrolledUp = viewport.scrollTop < s.lastScrollTop;
      s.lastScrollTop = viewport.scrollTop;
      if (dist > NEAR_BOTTOM_PX) {
        const isStaleProgrammatic =
          !scrolledUp && Math.abs(viewport.scrollTop - s.lastProgrammaticTop) <= 1 && now - s.lastProgrammaticAt < 100;
        if (!isStaleProgrammatic) setFollowing(s, false);
      } else if (!hasSelectionInside(viewport)) {
        setFollowing(s, true);
      }
    };

    const onSelectionCheck = () => {
      if (hasSelectionInside(viewport)) {
        setFollowing(state!, false);
      }
    };

    viewport.addEventListener('scroll', onScroll, { passive: true });
    viewport.addEventListener('pointerup', onSelectionCheck, { passive: true });
    viewport.addEventListener('keyup', onSelectionCheck, { passive: true });

    state = {
      card,
      toggleBtn,
      toggleLabel,
      panel,
      metaBar,
      pathEl,
      tabsEl,
      tabButtons,
      viewport,
      gutterText,
      pre,
      textNode,
      statsEl,
      followBtn,
      copyBtn,
      liveStatus,
      isVisible: false,
      userToggledRaw: false,
      openedForLive: false,
      following: true,
      lastScrollTop: 0,
      lastProgrammaticTop: 0,
      lastProgrammaticAt: 0,
      selectedView: 'raw',
      userSelectedView: false,
      rawContent: '',
      displayedText: '',
      lastLineCount: 0,
      isComplete: Boolean(options.isComplete),
      validatedArgs: options.validatedArgs ?? null,
      copyTimer: null,
      cleanup: () => {
        viewport.removeEventListener('scroll', onScroll);
        viewport.removeEventListener('pointerup', onSelectionCheck);
        viewport.removeEventListener('keyup', onSelectionCheck);
        if (state?.copyTimer !== null) {
          window.clearTimeout(state!.copyTimer);
          state!.copyTimer = null;
        }
      },
    };

    onDelegatedClick(toggleBtn, e => {
      e.stopPropagation();
      state!.userToggledRaw = true;
      setPanelVisible(state!, !state!.isVisible);
    });

    for (const view of ['raw', 'code', 'args'] as const) {
      onDelegatedClick(tabButtons[view], e => {
        e.stopPropagation();
        e.preventDefault();
        state!.selectedView = view;
        state!.userSelectedView = true;
        syncViewsAndText(state!, false);
      });
    }

    onDelegatedClick(followBtn, e => {
      e.stopPropagation();
      e.preventDefault();
      setFollowing(state!, true);
      scrollViewportToBottom(state!);
      viewport.focus({ preventScroll: true });
      state!.liveStatus.textContent = 'Following latest output';
    });

    onDelegatedClick(copyBtn, async e => {
      e.stopPropagation();
      e.preventDefault();
      let textToCopy = state!.displayedText;
      if (hasSelectionInside(viewport)) {
        const selectedText = getActiveSelection(viewport)?.toString() ?? '';
        if (selectedText.length > 0) textToCopy = selectedText;
      }
      if (state!.copyTimer !== null) {
        window.clearTimeout(state!.copyTimer);
        state!.copyTimer = null;
      }
      try {
        if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
          throw new Error('Clipboard unavailable');
        }
        await navigator.clipboard.writeText(textToCopy);
        copyBtn.textContent = 'Copied';
        copyBtn.classList.remove('is-error');
        copyBtn.classList.add('is-copied');
        state!.liveStatus.textContent = 'Copied tool call source';
      } catch {
        copyBtn.textContent = 'Copy failed';
        copyBtn.classList.remove('is-copied');
        copyBtn.classList.add('is-error');
        state!.liveStatus.textContent = 'Failed to copy tool call source';
      }
      state!.copyTimer = window.setTimeout(() => {
        if (!copyBtn.isConnected) return;
        copyBtn.textContent = 'Copy';
        copyBtn.classList.remove('is-copied', 'is-error');
        state!.copyTimer = null;
      }, 1600);
    });

    container.appendChild(toggleBtn);
    targetParent.appendChild(panel);
    previewStates.set(container, state);
    previewByCard.set(card, state);
  }

  state.rawContent = rawContent;
  if (options.isComplete !== undefined) state.isComplete = options.isComplete;
  if (options.validatedArgs !== undefined) state.validatedArgs = options.validatedArgs;

  if (options.isStreaming && !options.isPreExistingIncomplete && !state.openedForLive && !state.userToggledRaw) {
    state.openedForLive = true;
    setPanelVisible(state, true);
  }

  syncViewsAndText(state, Boolean(options.isStreaming || state.openedForLive));
  return state;
};

export const isLivePreviewOpen = (card: HTMLDivElement): boolean => {
  const state = previewByCard.get(card);
  return Boolean(state && state.openedForLive && state.isVisible);
};

export const cleanupLiveSourcePreview = (card: HTMLDivElement): void => {
  const state = previewByCard.get(card);
  if (!state) return;
  state.cleanup();
  previewByCard.delete(card);
};
