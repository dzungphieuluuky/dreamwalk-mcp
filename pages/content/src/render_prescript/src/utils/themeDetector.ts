import { renderedFunctionBlocks } from '../renderer/functionBlock';
import { subscribeDomHub } from '../../../core/dom-hub';
import { getAllCardHosts } from '../../../../../../packages/ui-cards/src/card-host';

export type ThemeMode = 'light' | 'dark' | 'system';
type ThemeChangeCallback = (isDark: boolean) => void;

const DARK_RE = /(?:^|[\s_-])dark(?:[\s_-]|$)|theme-dark|dark-theme|dark-mode/i;
const LIGHT_RE = /(?:^|[\s_-])light(?:[\s_-]|$)|theme-light|light-theme|light-mode/i;
const THEME_ATTRS = ['data-theme', 'data-color-mode', 'data-mode', 'data-bs-theme', 'theme'];

let cachedTheme: { theme: ThemeMode; confidence: number } | null = null;
let lastIsDark: boolean | null = null;
let unsubscribeTheme: (() => void) | null = null;
let mediaQuery: MediaQueryList | null = null;
let mediaListener: (() => void) | null = null;
let monitoring = false;
const listeners = new Set<ThemeChangeCallback>();

function parseColorLuminance(color: string | null | undefined): number | null {
  if (!color || color === 'transparent') return null;
  const m = color.match(
    /rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)(?:\s*,\s*(\d*(?:\.\d+)?))?\s*\)/i,
  );
  if (!m) return null;
  if (m[4] !== undefined && parseFloat(m[4]) === 0) return null;
  return (0.299 * parseFloat(m[1]) + 0.587 * parseFloat(m[2]) + 0.114 * parseFloat(m[3])) / 255;
}

function detectFromElementHint(el: Element | null): ThemeMode | null {
  if (!el) return null;
  for (const attr of THEME_ATTRS) {
    const val = el.getAttribute(attr);
    if (!val) continue;
    if (DARK_RE.test(val)) return 'dark';
    if (LIGHT_RE.test(val)) return 'light';
  }
  const cls = typeof el.className === 'string' ? el.className : '';
  if (cls) {
    if (DARK_RE.test(cls)) return 'dark';
    if (LIGHT_RE.test(cls)) return 'light';
  }
  return null;
}

function detectFromBackground(el: Element | null): ThemeMode | null {
  if (!el || typeof window === 'undefined' || !window.getComputedStyle) return null;
  const lum = parseColorLuminance(window.getComputedStyle(el).backgroundColor);
  if (lum === null) return null;
  return lum < 0.5 ? 'dark' : 'light';
}

function computeTheme(): { theme: ThemeMode; confidence: number } {
  if (typeof document === 'undefined') return { theme: 'light', confidence: 0.5 };
  const html = document.documentElement;
  const body = document.body;

  // 1. Explicit theme class/attribute (html first, then body)
  const explicit = detectFromElementHint(html) ?? detectFromElementHint(body);
  if (explicit) return { theme: explicit, confidence: 0.95 };

  // 2. Computed background luminance (body first, then html when body is transparent)
  const bg = detectFromBackground(body) ?? detectFromBackground(html);
  if (bg) return { theme: bg, confidence: 0.85 };

  // 3. CSS color-scheme property
  if (typeof window !== 'undefined' && window.getComputedStyle && html) {
    const scheme = window.getComputedStyle(html).colorScheme || '';
    if (scheme.includes('dark') && !scheme.includes('light')) return { theme: 'dark', confidence: 0.75 };
    if (scheme.includes('light') && !scheme.includes('dark')) return { theme: 'light', confidence: 0.75 };
  }

  // 4. System preference fallback
  const prefersDark = typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches;
  return { theme: prefersDark ? 'dark' : 'light', confidence: 0.6 };
}

export function getThemeWithConfidence(): { theme: ThemeMode; confidence: number } {
  if (!cachedTheme) cachedTheme = computeTheme();
  return cachedTheme;
}

export function detectTheme(): ThemeMode {
  return getThemeWithConfidence().theme;
}

export function isDarkTheme(): boolean {
  const mode = detectTheme();
  if (mode === 'dark') return true;
  if (mode === 'light') return false;
  return typeof window !== 'undefined' && !!window.matchMedia?.('(prefers-color-scheme: dark)').matches;
}

export function applyThemeClass(element: HTMLElement): void {
  const dark = isDarkTheme();
  element.classList.toggle('theme-dark', dark);
  element.classList.toggle('theme-light', !dark);
  element.setAttribute('data-theme', dark ? 'dark' : 'light');
}

export function updateAllFunctionBlockThemes(): void {
  const seen = new Set<HTMLElement>();
  for (const el of renderedFunctionBlocks.values()) {
    if (el instanceof HTMLElement) {
      seen.add(el);
      applyThemeClass(el);
    }
  }
  for (const h of getAllCardHosts()) {
    if (!seen.has(h.card)) {
      seen.add(h.card);
      applyThemeClass(h.card);
    }
  }
  if (typeof document !== 'undefined') {
    document
      .querySelectorAll<HTMLElement>('.function-block, .function-result-container, .system-message-container')
      .forEach(el => {
        if (!seen.has(el)) applyThemeClass(el);
      });
  }
}

function handleThemeMutation(): void {
  cachedTheme = null;
  const dark = isDarkTheme();
  if (lastIsDark === dark) return;
  lastIsDark = dark;
  updateAllFunctionBlockThemes();
  listeners.forEach(cb => {
    try {
      cb(dark);
    } catch {
      // Ignore listener errors
    }
  });
}

export function forceThemeRedetection(): ThemeMode {
  cachedTheme = null;
  const theme = detectTheme();
  lastIsDark = theme === 'dark';
  updateAllFunctionBlockThemes();
  return theme;
}

export function startThemeMonitoring(): void {
  if (monitoring || typeof document === 'undefined') return;
  monitoring = true;
  cachedTheme = null;
  lastIsDark = isDarkTheme();
  unsubscribeTheme = subscribeDomHub(
    ({ changedTargets }) => {
      if (changedTargets.has(document.documentElement) || changedTargets.has(document.body)) {
        handleThemeMutation();
      }
    },
    {
      types: ['attributes'],
      attributeFilter: ['class', 'style', ...THEME_ATTRS],
    },
  );
  if (typeof window !== 'undefined' && window.matchMedia) {
    mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    mediaListener = () => handleThemeMutation();
    mediaQuery.addEventListener?.('change', mediaListener);
  }
}

export function stopThemeMonitoring(): void {
  monitoring = false;
  unsubscribeTheme?.();
  unsubscribeTheme = null;
  if (mediaQuery && mediaListener) {
    mediaQuery.removeEventListener?.('change', mediaListener);
  }
  mediaQuery = null;
  mediaListener = null;
}

export function addThemeChangeListener(callback: ThemeChangeCallback): void {
  listeners.add(callback);
  if (!monitoring) startThemeMonitoring();
}

export function removeThemeChangeListener(callback: ThemeChangeCallback): void {
  listeners.delete(callback);
}

export function initializeThemeDetection(): void {
  startThemeMonitoring();
  updateAllFunctionBlockThemes();
}

if (typeof document !== 'undefined' && globalThis.location?.hostname !== 'www.google.com') {
  startThemeMonitoring();
}
