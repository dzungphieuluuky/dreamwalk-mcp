import { expect, test } from '@playwright/test';
import { build } from 'esbuild';

test('only real clicks and keyboard activation carry manual approval through the visible card', async ({ page }) => {
  const bundle = await build({
    entryPoints: ['packages/ui-cards/src/legacy-card-view.ts'],
    bundle: true, write: false, format: 'iife', globalName: 'cards',
    footer: { js: 'cards.startLegacyViews();' },
  });
  await page.setContent(`<div class="function-block">
    <button class="execute-button">Run</button>
    <button class="function-reexecute-button">Run again</button>
  </div><output></output>`);
  await page.evaluate(() => {
    for (const button of document.querySelectorAll('button')) {
      button.onclick = event => document.querySelector('output')!.append(event.isTrusted ? button.textContent! : 'untrusted');
    }
  });
  await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
  const run = page.getByRole('button', { name: 'Run', exact: true });
  await run.evaluate(button => (button as HTMLButtonElement).click());
  const clicks = page.locator('output');
  await expect(clicks).toBeEmpty();
  await run.click();
  await expect(clicks).toHaveText('Run');
  await page.getByRole('button', { name: 'Run again' }).press('Enter');
  await expect(clicks).toHaveText('RunRun again');
});
