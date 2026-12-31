import { logMessage } from './helpers';

const clsRule = (m: string, names: string[], decl: string) =>
  `${names.map(n => `:host(.${m}) [class*="${n}"]`).join(',')}{${decl}!important}`;
const buildThemeCss = (m: string, vars: string, groups: Array<[string[], string]>, bg: string, bd: string) =>
  `:host{${vars}}` +
  groups.map(([n, d]) => clsRule(m, n, d)).join('') +
  `:host(.${m}) .hover\\:bg-slate-100:hover,:host(.${m}) .hover\\:bg-slate-200:hover{background-color:var(--hover-bg)!important}` +
  `:host(.${m}) textarea,:host(.${m}) input[type="text"],:host(.${m}) .input-area{background-color:${bg}!important;color:var(--text-primary)!important;border-color:${bd}!important}`;

const DARK_THEME_CSS = buildThemeCss(
  'dark',
  '--bg-primary:#000;--bg-secondary:#0a0a0a;--bg-tertiary:#111;--text-primary:#ededed;--text-secondary:#a1a1a1;--text-tertiary:#d9d9d9;--border-primary:#2e2e2e;--border-secondary:#454545;--hover-bg:#1f1f1f;--hover-bg-light:#292929;--shadow-color:rgba(0,0,0,.3)',
  [
    [
      ['bg-white', 'bg-slate-50', 'bg-slate-100', 'bg-slate-900', 'bg-neutral-900', 'bg-neutral-950'],
      'background-color:var(--bg-primary)',
    ],
    [['bg-slate-800', 'bg-neutral-800'], 'background-color:var(--bg-secondary)'],
    [['bg-neutral-700'], 'background-color:var(--bg-tertiary)'],
    [
      ['text-slate-900', 'text-slate-300', 'text-slate-200', 'text-slate-100', 'text-neutral-100', 'text-neutral-50'],
      'color:var(--text-primary)',
    ],
    [['text-slate-700', 'text-slate-600', 'text-neutral-300', 'text-neutral-200'], 'color:var(--text-tertiary)'],
    [['text-slate-500', 'text-slate-400', 'text-neutral-400', 'text-neutral-500'], 'color:var(--text-secondary)'],
    [['border-slate-200', 'border-neutral-700', 'border-neutral-800'], 'border-color:var(--border-primary)'],
    [['border-slate-300'], 'border-color:var(--border-secondary)'],
  ],
  'var(--bg-secondary)',
  'var(--border-primary)',
);

const LIGHT_THEME_CSS = buildThemeCss(
  'light',
  '--bg-primary:#fff;--bg-secondary:#fafafa;--bg-tertiary:#f2f2f2;--text-primary:#171717;--text-secondary:#4d4d4d;--text-tertiary:#666;--border-primary:#ebebeb;--border-secondary:#c9c9c9;--hover-bg:#f2f2f2;--shadow-color:rgba(0,0,0,.1)',
  [
    [['bg-white', 'bg-card'], 'background-color:var(--bg-primary)'],
    [['bg-slate-50', 'bg-neutral-50'], 'background-color:var(--bg-secondary)'],
    [['bg-slate-100', 'bg-neutral-100'], 'background-color:var(--bg-tertiary)'],
    [['text-slate-900', 'text-slate-800', 'text-neutral-900', 'text-neutral-800'], 'color:var(--text-primary)'],
    [['text-slate-700', 'text-slate-600', 'text-neutral-700', 'text-neutral-600'], 'color:var(--text-secondary)'],
    [['text-slate-500', 'text-slate-400', 'text-neutral-500', 'text-neutral-400'], 'color:var(--text-tertiary)'],
    [['border-slate-200', 'border-neutral-200'], 'border-color:var(--border-primary)'],
    [['border-slate-300', 'border-neutral-300'], 'border-color:var(--border-secondary)'],
  ],
  'var(--bg-primary)',
  'var(--border-secondary)',
);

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
