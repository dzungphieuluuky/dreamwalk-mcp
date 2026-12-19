// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://gemini.google.com/app/test"}
import { afterAll, expect, it, vi } from 'vitest';
import {
  addThemeChangeListener, detectTheme, forceThemeRedetection, removeThemeChangeListener, stopThemeMonitoring,
} from '../../pages/content/src/render_prescript/src/utils/themeDetector';

vi.mock('../../pages/content/src/render_prescript/src/renderer/functionBlock', () => ({
  renderedFunctionBlocks: new Map(),
}));

afterAll(stopThemeMonitoring);

it('applies live Gemini changes to existing tool, system and result cards', async () => {
  document.body.className = 'light-theme';
  document.body.innerHTML = ['tool', 'system-message-container', 'function-result-container']
    .map(kind => `<div class="function-block ${kind} theme-light"></div>`).join('');
  expect(forceThemeRedetection()).toBe('light');
  const changed = vi.fn();
  addThemeChangeListener(changed);
  try {
    for (const theme of ['dark', 'light']) {
      document.body.className = theme + '-theme';
      await vi.waitFor(() => expect(changed).toHaveBeenLastCalledWith(theme === 'dark'));
      expect(detectTheme()).toBe(theme);
      expect(document.querySelectorAll(`.function-block.theme-${theme}[data-theme="${theme}"]`)).toHaveLength(3);
    }
  } finally {
    removeThemeChangeListener(changed);
    document.body.className = '';
  }
});

it.each([['dark', 'white'], ['light', 'black']])('prefers the %s html class over the body background', (theme, bg) => {
  document.body.style.backgroundColor = bg;
  document.documentElement.className = theme + '-theme';
  expect(forceThemeRedetection()).toBe(theme);
  document.documentElement.className = '';
  expect(forceThemeRedetection()).toBe(bg === 'white' ? 'light' : 'dark');
});

it('tracks the Gemini root background when the body is transparent', async () => {
  document.body.style.backgroundColor = 'transparent';
  document.documentElement.style.backgroundColor = 'white';
  expect(forceThemeRedetection()).toBe('light');
  document.documentElement.style.backgroundColor = 'black';
  await vi.waitFor(() => expect(detectTheme()).toBe('dark'));
  document.documentElement.style.backgroundColor = 'white';
  await vi.waitFor(() => expect(detectTheme()).toBe('light'));
});
