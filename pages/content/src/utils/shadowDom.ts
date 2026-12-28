import { logMessage } from './helpers';
import { createLogger } from '@extension/shared/lib/logger';

const logger = createLogger('ShadowDomUtils');

const transformCSSForShadowDOM = (css: string): string => {
  const scoped = css.replace(/:root/g, ':host').replace(/(^|\})([^{}]+)\{/gm, '$1:host $2 {');
  return `:host { display: block; font-family: inherit; color: inherit; }\n* { box-sizing: border-box; }\n${scoped}`;
};

export const injectShadowDomCSS = async (shadowRoot: ShadowRoot, cssPath: string): Promise<void> => {
  if (!shadowRoot) throw new Error('Shadow root is not available for style injection');
  try {
    const cssUrl = chrome.runtime.getURL(cssPath);
    const response = await fetch(cssUrl);
    if (!response.ok) throw new Error(`Failed to fetch CSS: ${response.statusText} (URL: ${cssUrl})`);
    const cssText = await response.text();
    if (!cssText.length) throw new Error('CSS content is empty');
    const styleEl = document.createElement('style');
    styleEl.textContent = transformCSSForShadowDOM(cssText);
    shadowRoot.appendChild(styleEl);
    logMessage('Successfully injected CSS into Shadow DOM');
  } catch (error) {
    logMessage(`Error injecting CSS into Shadow DOM: ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  }
};

const DARK_THEME_CSS = [
  ':host { --bg-primary: #000000; --bg-secondary: #0a0a0a; --bg-tertiary: #111111; --text-primary: #ededed; --text-secondary: #a1a1a1; --text-tertiary: #d9d9d9; --border-primary: #2e2e2e; --border-secondary: #454545; --hover-bg: #1f1f1f; --hover-bg-light: #292929; --shadow-color: rgba(0, 0, 0, 0.3); }',
  ':host(.dark) .bg-white, :host(.dark) [class*="bg-white"], :host(.dark) .bg-slate-50, :host(.dark) [class*="bg-slate-50"], :host(.dark) .bg-slate-100, :host(.dark) [class*="bg-slate-100"], :host(.dark) .bg-slate-900, :host(.dark) [class*="bg-slate-900"], :host(.dark) .bg-neutral-900, :host(.dark) [class*="bg-neutral-900"], :host(.dark) .bg-neutral-950, :host(.dark) [class*="bg-neutral-950"] { background-color: var(--bg-primary) !important; }',
  ':host(.dark) .bg-slate-800, :host(.dark) [class*="bg-slate-800"], :host(.dark) .bg-neutral-800, :host(.dark) [class*="bg-neutral-800"] { background-color: var(--bg-secondary) !important; }',
  ':host(.dark) .bg-neutral-700, :host(.dark) [class*="bg-neutral-700"] { background-color: var(--bg-tertiary) !important; }',
  ':host(.dark) .text-slate-900, :host(.dark) [class*="text-slate-900"], :host(.dark) .text-slate-300, :host(.dark) [class*="text-slate-300"], :host(.dark) .text-slate-200, :host(.dark) [class*="text-slate-200"], :host(.dark) .text-slate-100, :host(.dark) [class*="text-slate-100"], :host(.dark) .text-neutral-100, :host(.dark) [class*="text-neutral-100"], :host(.dark) .text-neutral-50, :host(.dark) [class*="text-neutral-50"] { color: var(--text-primary) !important; }',
  ':host(.dark) .text-slate-700, :host(.dark) [class*="text-slate-700"], :host(.dark) .text-slate-600, :host(.dark) [class*="text-slate-600"], :host(.dark) .text-neutral-300, :host(.dark) [class*="text-neutral-300"], :host(.dark) .text-neutral-200, :host(.dark) [class*="text-neutral-200"] { color: var(--text-tertiary) !important; }',
  ':host(.dark) .text-slate-500, :host(.dark) [class*="text-slate-500"], :host(.dark) .text-slate-400, :host(.dark) [class*="text-slate-400"], :host(.dark) .text-neutral-400, :host(.dark) [class*="text-neutral-400"], :host(.dark) .text-neutral-500, :host(.dark) [class*="text-neutral-500"] { color: var(--text-secondary) !important; }',
  ':host(.dark) .border-slate-200, :host(.dark) [class*="border-slate-200"], :host(.dark) .border-neutral-700, :host(.dark) [class*="border-neutral-700"], :host(.dark) .border-neutral-800, :host(.dark) [class*="border-neutral-800"] { border-color: var(--border-primary) !important; }',
  ':host(.dark) .border-slate-300, :host(.dark) [class*="border-slate-300"] { border-color: var(--border-secondary) !important; }',
  ':host(.dark) .hover\\:bg-slate-100:hover, :host(.dark) .hover\\:bg-slate-200:hover { background-color: var(--hover-bg) !important; }',
  ':host(.dark) textarea, :host(.dark) input[type="text"], :host(.dark) .input-area { background-color: var(--bg-secondary) !important; color: var(--text-primary) !important; border-color: var(--border-primary) !important; }',
].join('\n');

const LIGHT_THEME_CSS = [
  ':host { --bg-primary: #ffffff; --bg-secondary: #fafafa; --bg-tertiary: #f2f2f2; --text-primary: #171717; --text-secondary: #4d4d4d; --text-tertiary: #666666; --border-primary: #ebebeb; --border-secondary: #c9c9c9; --hover-bg: #f2f2f2; --shadow-color: rgba(0, 0, 0, 0.1); }',
  ':host(.light) .bg-white, :host(.light) [class*="bg-white"], :host(.light) .bg-card, :host(.light) [class*="bg-card"] { background-color: var(--bg-primary) !important; }',
  ':host(.light) .bg-slate-50, :host(.light) [class*="bg-slate-50"], :host(.light) .bg-neutral-50, :host(.light) [class*="bg-neutral-50"] { background-color: var(--bg-secondary) !important; }',
  ':host(.light) .bg-slate-100, :host(.light) [class*="bg-slate-100"], :host(.light) .bg-neutral-100, :host(.light) [class*="bg-neutral-100"] { background-color: var(--bg-tertiary) !important; }',
  ':host(.light) .text-slate-900, :host(.light) [class*="text-slate-900"], :host(.light) .text-slate-800, :host(.light) [class*="text-slate-800"], :host(.light) .text-neutral-900, :host(.light) [class*="text-neutral-900"], :host(.light) .text-neutral-800, :host(.light) [class*="text-neutral-800"] { color: var(--text-primary) !important; }',
  ':host(.light) .text-slate-700, :host(.light) [class*="text-slate-700"], :host(.light) .text-slate-600, :host(.light) [class*="text-slate-600"], :host(.light) .text-neutral-700, :host(.light) [class*="text-neutral-700"], :host(.light) .text-neutral-600, :host(.light) [class*="text-neutral-600"] { color: var(--text-secondary) !important; }',
  ':host(.light) .text-slate-500, :host(.light) [class*="text-slate-500"], :host(.light) .text-slate-400, :host(.light) [class*="text-slate-400"], :host(.light) .text-neutral-500, :host(.light) [class*="text-neutral-500"], :host(.light) .text-neutral-400, :host(.light) [class*="text-neutral-400"] { color: var(--text-tertiary) !important; }',
  ':host(.light) .border-slate-200, :host(.light) [class*="border-slate-200"], :host(.light) .border-neutral-200, :host(.light) [class*="border-neutral-200"] { border-color: var(--border-primary) !important; }',
  ':host(.light) .border-slate-300, :host(.light) [class*="border-slate-300"], :host(.light) .border-neutral-300, :host(.light) [class*="border-neutral-300"] { border-color: var(--border-secondary) !important; }',
  ':host(.light) .hover\\:bg-slate-100:hover, :host(.light) .hover\\:bg-slate-200:hover { background-color: var(--hover-bg) !important; }',
  ':host(.light) textarea, :host(.light) input[type="text"], :host(.light) .input-area { background-color: var(--bg-primary) !important; color: var(--text-primary) !important; border-color: var(--border-secondary) !important; }',
].join('\n');

function applyTheme(shadowRoot: ShadowRoot, mode: 'dark' | 'light'): void {
  if (!shadowRoot) {
    logMessage(`[apply${mode === 'dark' ? 'Dark' : 'Light'}Mode] Shadow root is not available`);
    return;
  }
  const other = mode === 'dark' ? 'light' : 'dark';
  shadowRoot.host?.classList.remove(other);
  shadowRoot.host?.classList.add(mode);
  let styleEl = shadowRoot.querySelector('#theme-variables') as HTMLStyleElement | null;
  if (!styleEl) {
    styleEl = document.createElement('style');
    styleEl.id = 'theme-variables';
    shadowRoot.appendChild(styleEl);
  }
  styleEl.textContent = mode === 'dark' ? DARK_THEME_CSS : LIGHT_THEME_CSS;
}

export const applyDarkMode = (shadowRoot: ShadowRoot): void => applyTheme(shadowRoot, 'dark');
export const applyLightMode = (shadowRoot: ShadowRoot): void => applyTheme(shadowRoot, 'light');

export const debugShadowDomStyling = (shadowRoot: ShadowRoot): void => {
  try {
    if (!shadowRoot) return logger.error('Cannot debug: Shadow DOM not available');
    logger.debug(`Found ${shadowRoot.querySelectorAll('style').length} style elements in Shadow DOM`);
    const container = shadowRoot.querySelector('#sidebar-container');
    if (container) logger.debug('[Debug] Sidebar container styles:', window.getComputedStyle(container));
    logger.debug('[Debug] Shadow host classes:', shadowRoot.host.className);
  } catch (error) {
    logger.error('Error debugging Shadow DOM styles:', error);
  }
};

const buildShadowPropertyFallback = (cssText: string): string => {
  const decls: string[] = [];
  const propRe = /@property\s+(--tw-[\w-]+)\s*\{([^}]*)\}/g;
  let match: RegExpExecArray | null;
  while ((match = propRe.exec(cssText)) !== null) {
    const init = /initial-value\s*:\s*([^;}]+)/.exec(match[2]);
    decls.push(`${match[1]}:${init ? init[1].trim() : 'initial'}`);
  }
  return decls.length ? `@layer properties{*,::before,::after,::backdrop{${decls.join(';')};}}` : '';
};

export const injectTailwindToShadowDom = async (shadowRoot: ShadowRoot): Promise<void> => {
  if (!shadowRoot) throw new Error('Shadow root is not available for style injection');
  try {
    const response = await fetch(chrome.runtime.getURL('content/sidebar.css'));
    if (!response.ok) throw new Error(`Failed to fetch CSS: ${response.statusText}`);
    const cssText = await response.text();
    const propsFallback = buildShadowPropertyFallback(cssText);
    try {
      const sheets: CSSStyleSheet[] = [];
      if (propsFallback) {
        const propsSheet = new CSSStyleSheet();
        await propsSheet.replace(propsFallback);
        sheets.push(propsSheet);
      }
      const sheet = new CSSStyleSheet();
      await sheet.replace(cssText);
      sheets.push(sheet);
      shadowRoot.adoptedStyleSheets = sheets;
    } catch {
      if (propsFallback) {
        const propsEl = document.createElement('style');
        propsEl.textContent = propsFallback;
        shadowRoot.appendChild(propsEl);
      }
      const styleEl = document.createElement('style');
      styleEl.textContent = cssText;
      shadowRoot.appendChild(styleEl);
    }
    const resetEl = document.createElement('style');
    resetEl.textContent = ':host { display: block; } *, :host { box-sizing: border-box; }';
    shadowRoot.appendChild(resetEl);
  } catch (error) {
    logMessage(`Error injecting Tailwind CSS: ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  }
};
