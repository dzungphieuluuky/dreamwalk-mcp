import { expect, test } from '@playwright/test';
import { build } from 'esbuild';

test('only real clicks and keyboard activation carry manual approval through the visible card', async ({ page }) => {
  const bundle = await build({
    stdin: {
      contents: `
        import { createCardHost } from './packages/ui-cards/src/card-host';
        window.__createCardHost = createCardHost;
      `,
      resolveDir: process.cwd(),
      loader: 'ts',
    },
    bundle: true,
    write: false,
    format: 'iife',
  });
  await page.setContent(`<div class="source"></div><output></output>`);
  await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
  await page.evaluate(() => {
    const source = document.querySelector('.source')!;
    const card = document.createElement('div');
    card.className = 'function-block';
    card.innerHTML =
      '<button class="execute-button">Run</button><button class="function-reexecute-button">Run again</button>';
    const { host } = (window as any).__createCardHost('manual-approval-test', source, card);
    document.body.appendChild(host);
    document.addEventListener('click', event => {
      const path = event.composedPath();
      const btn = path.find(node => node instanceof HTMLButtonElement) as HTMLButtonElement | undefined;
      if (!btn || !event.isTrusted) return;
      document.querySelector('output')!.append(btn.textContent!);
    });
  });
  const run = page.getByRole('button', { name: 'Run', exact: true });
  await run.evaluate(button => (button as HTMLButtonElement).click());
  const clicks = page.locator('output');
  await expect(clicks).toBeEmpty();
  await run.click();
  await expect(clicks).toHaveText('Run');
  await page.getByRole('button', { name: 'Run again' }).press('Enter');
  await expect(clicks).toHaveText('RunRun again');
});
