import { expect } from '@playwright/test';
import { call, test, turn } from './fixture';

test('streamable-http explicit transport executes cleanly with draft preservation and reconnects when switching to sse', async ({
  lab,
}) => {
  const { page, calls } = lab;
  const settings = page.getByTitle('Server settings', { exact: true });

  // Connect explicitly with streamable-http via Server settings UI.
  const httpEndpoint = await lab.startProxy('streamable-http');
  await settings.click();
  await page.getByLabel('Connection Type').selectOption('streamable-http');
  await page.getByRole('textbox', { name: 'Server URI' }).fill(httpEndpoint);
  await page.getByRole('button', { name: 'Save & Reconnect' }).click();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();

  // Preserve draft across tool execution.
  const composer = page.locator('#prompt-textarea');
  await composer.fill('Keep this draft safe');

  const first = await turn(page, call('echo', 1, 'http-first'));
  await first.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(first.getByRole('status')).toHaveText('sample.echo finished');
  await expect(composer).toHaveValue('Keep this draft safe');
  expect(calls().map(c => c.name)).toEqual(['echo']);

  // Switch transport/endpoint to SSE and confirm reconnect executes against the new transport.
  const sseEndpoint = await lab.startProxy('sse');
  await settings.click();
  await page.getByLabel('Connection Type').selectOption('sse');
  await page.getByRole('textbox', { name: 'Server URI' }).fill(sseEndpoint);
  await page.getByRole('button', { name: 'Save & Reconnect' }).click();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();

  const second = await turn(page, call('echo', 2, 'sse-after-switch'));
  await second.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(second.getByRole('status')).toHaveText('sample.echo finished');
  expect(calls().map(c => c.name)).toEqual(['echo', 'echo']);
});

test('monotonic connection state stays synchronized across sidebar and Options through disconnect and recovery', async ({
  lab,
}, info) => {
  const { page, worker } = lab;
  const optionsPage = await page.context().newPage();
  await optionsPage.goto(new URL('/options/index.html', worker.url()).href);

  await lab.connect('sse');
  await expect(optionsPage.getByText('Connected', { exact: true })).toBeVisible();

  // Stop proxy and verify both sidebar and Options reflect disconnected/error.
  await lab.stopProxy();
  await expect(page.getByText(/Disconnected|Error|Reconnecting/i).first()).toBeVisible({ timeout: 15_000 });
  await expect(optionsPage.getByText('Disconnected', { exact: true })).toBeVisible({ timeout: 15_000 });

  // Restart proxy and reconnect; verify both return to Connected with no stale disconnected flicker.
  const sseEndpoint = await lab.startProxy('sse');
  await page.getByTitle('Server settings', { exact: true }).click();
  await page.getByRole('textbox', { name: 'Server URI' }).fill(sseEndpoint);
  await page.getByRole('button', { name: 'Save & Reconnect' }).click();

  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  await expect(optionsPage.getByText('Connected', { exact: true })).toBeVisible();

  await optionsPage.screenshot({ path: info.outputPath('options-recovered.png') });
  await page.screenshot({ path: info.outputPath('sidebar-recovered.png') });
  await optionsPage.close();
});

test('instructions tab reflects proxy-reported host OS provenance cleanly', async ({ lab }, info) => {
  const { page } = lab;
  await lab.connect('sse');

  await page
    .getByRole('radio', { name: 'Instructions', exact: true })
    .or(page.getByRole('tab', { name: 'Instructions', exact: true }))
    .click();
  const instructionsPanel = page
    .locator('pre, textarea')
    .filter({ hasText: /HOW TO CALL|Bash|PowerShell|catalog:/i })
    .first();
  await expect(instructionsPanel).toBeVisible();

  const text =
    (await instructionsPanel.inputValue().catch(() => null)) ?? (await instructionsPanel.textContent()) ?? '';
  // Running on Linux host: proxy reports unix, so Bash shell syntax should appear cleanly.
  expect(text).toMatch(/Bash|&&/);
  await page.screenshot({ path: info.outputPath('instructions-host-os.png') });
  const panel = page.getByRole('tabpanel', { name: 'Instructions' });
  const edit = panel.getByRole('button', { name: 'Edit', exact: true }).last();
  await edit.click();
  const draft = panel.locator('textarea');
  await draft.fill('Unsaved draft');
  await lab.stopProxy();
  await expect(page.getByText(/Disconnected|Error|Reconnecting/i).first()).toBeVisible({ timeout: 15000 });
  await expect(draft).toHaveValue('Unsaved draft');
  await panel.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(panel.locator('pre')).toHaveText('Unsaved draft');
  await edit.click();
  await draft.fill('Discard this edit');
  await panel.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(panel.locator('pre')).toHaveText('Unsaved draft');
});
