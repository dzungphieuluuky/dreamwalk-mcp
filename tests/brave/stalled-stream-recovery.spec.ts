import { expect } from '@playwright/test';
import { test, turn } from './fixture';

const INCOMPLETE_ECHO = [
  { type: 'function_call_start', name: 'sample.echo', call_id: 1 },
  { type: 'parameter', key: 'message', value: 'hello-stream' },
]
  .map(row => JSON.stringify(row))
  .join('\n');

const END_ECHO = JSON.stringify({ type: 'function_call_end', call_id: 1 });

test.describe('stalled stream recovery', () => {
  test.use({ automation: { autoExecute: false } });

  test('active host pause (4s) while Stop button is visible never shows stalled banner', async ({ lab }) => {
    const { page } = lab;
    await lab.connect();

    await page.locator('main').evaluate(main => {
      const stop = document.createElement('button');
      stop.setAttribute('data-testid', 'stop-button');
      stop.textContent = 'Stop generating';
      main.appendChild(stop);
    });

    const card = await turn(page, INCOMPLETE_ECHO);
    await expect(card).toBeVisible();

    await page.waitForTimeout(4_500);
    await expect(card.locator('.stalled-indicator')).toHaveCount(0);
    await expect(card).not.toContainText('Stream ended abruptly');

    await page.locator('main').evaluate((_, endLine) => {
      document.querySelector('[data-testid="stop-button"]')?.remove();
      const pre = document.querySelector('main > div:last-of-type > pre');
      if (pre) pre.textContent = `${pre.textContent}\n${endLine}`;
    }, END_ECHO);

    const runButton = card.getByRole('button', { name: 'Run', exact: true });
    await expect(runButton).toBeVisible();
    await runButton.click();

    await expect(card.getByRole('status')).toHaveText('sample.echo finished');
    await expect(card.locator('.stalled-indicator')).toHaveCount(0);
  });

  test('genuine abrupt stall (>8s idle without Stop button) shows banner, then auto-clears when block completes & executes', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect();

    const card = await turn(page, INCOMPLETE_ECHO);
    await expect(card).toBeVisible();

    // No premature 3s false positive
    await page.waitForTimeout(3_500);
    await expect(card.locator('.stalled-indicator')).toHaveCount(0);

    // Wait for genuine abrupt-stall banner (>8s idle)
    const banner = card.locator('.stalled-indicator');
    await expect(banner).toBeVisible({ timeout: 10_000 });
    await expect(banner).toContainText('Stream ended abruptly');
    await page.screenshot({ path: info.outputPath('stalled-before-resume.png') });

    // Append closing JSONL line and verify banner auto-clears
    await page.locator('main').evaluate((_, endLine) => {
      const pre = document.querySelector('main > div:last-of-type > pre');
      if (pre) pre.textContent = `${pre.textContent}\n${endLine}`;
    }, END_ECHO);

    await expect(card.locator('.stalled-indicator')).toHaveCount(0);
    await expect(card).not.toHaveClass(/function-stalled/);

    const runButton = card.getByRole('button', { name: 'Run', exact: true });
    await expect(runButton).toBeVisible();
    await runButton.click();

    await expect(card.getByRole('status')).toHaveText('sample.echo finished');
    await expect(card.locator('.result-header')).toBeVisible();
    await expect(card.locator('.result-pre')).toHaveText('hello-stream');
    await expect(card.locator('.stalled-indicator')).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('recovered-after-complete.png') });
  });
});
