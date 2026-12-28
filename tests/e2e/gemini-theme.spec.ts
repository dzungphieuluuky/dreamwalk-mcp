import { expect, test } from '@playwright/test';
import { build } from 'esbuild';

test('Gemini shadow cards keep opaque surfaces across live theme changes', async ({ page }) => {
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        import { styles } from './pages/content/src/render_prescript/src/renderer/styles';
        import { applyThemeClass, startThemeMonitoring } from './pages/content/src/render_prescript/src/utils/themeDetector';
        import { cardStyle, createCardHost } from './packages/ui-cards/src/card-host';
        cardStyle('base', styles);
        document.querySelectorAll('.function-block').forEach((el, idx) => {
          applyThemeClass(el);
          const source = el.parentElement ?? el;
          const { host } = createCardHost('theme-test-' + idx, source, el);
          source.parentNode?.insertBefore(host, source);
        });
        startThemeMonitoring();
      `,
    },
    bundle: true,
    write: false,
    format: 'iife',
  });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.route('https://gemini.google.com/**', route =>
    route.fulfill({
      contentType: 'text/html',
      body: `<style>code-block, pre {background:black!important;color:black!important}</style>
      <body class="light-theme"><code-block>
        <div class="function-block expanded">
          <div class="param-value"><pre>file.txt</pre></div>
          <div class="function-results-panel xml-results-panel"><pre>{"name":"read"}</pre></div>
          <div class="function-result-success"><pre class="result-pre">done</pre></div>
        </div>
      </code-block></body>`,
    }),
  );
  await page.goto('https://gemini.google.com/app/theme');
  await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
  const card = page.locator('.function-block:visible');
  for (const theme of ['light', 'dark', 'light']) {
    const light = theme === 'light';
    await page.emulateMedia({ colorScheme: light ? 'dark' : 'light' });
    await page.evaluate(mode => {
      document.body.className = mode + '-theme';
    }, theme);
    const text = light ? 'rgb(23, 23, 23)' : 'rgb(237, 237, 237)';
    const surface = light ? 'rgb(250, 250, 250)' : 'rgb(17, 17, 17)';
    await expect(card).toHaveCSS('background-color', light ? 'rgb(255, 255, 255)' : 'rgb(26, 26, 26)');
    await expect(card).toHaveCSS('color', text);
    for (const selector of ['.param-value', '.xml-results-panel', '.result-pre']) {
      await expect(card.locator(selector)).toHaveCSS('background-color', surface);
      await expect(card.locator(selector)).toHaveCSS('color', text);
    }
    for (const selector of ['.param-value pre', '.xml-results-panel pre']) {
      await expect(card.locator(selector)).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await expect(card.locator(selector)).toHaveCSS('color', text);
    }
  }
});
