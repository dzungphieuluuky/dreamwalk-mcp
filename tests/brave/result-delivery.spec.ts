import { expect, type Page } from '@playwright/test';
import { call, test, turnAndRun } from './fixture';

test.use({ automation: { autoInsert: true, autoSubmit: true } });

async function deliverySetting(page: Page) {
  await page.getByRole('radio', { name: 'Settings', exact: true }).click();
  const select = page.getByRole('combobox', { name: 'Result delivery' });
  await expect(select).toBeVisible();
  return select;
}

const submissions = (page: Page) => page.evaluate(() => window.submissions);
const uploads = (page: Page) => page.evaluate(() => Promise.all(window.uploads.map(file => file.text())));

test('existing profiles attach by default and remember adaptive delivery across reload', async ({ lab }, info) => {
  const { page } = lab;
  await lab.connect();
  const select = await deliverySetting(page);
  await expect(select).toHaveValue('attachment');
  await turnAndRun(page, call('echo', 1, 'legacy result'));
  await expect.poll(() => submissions(page)).toEqual([expect.stringContaining('dw-result-001-sample-echo.txt')]);
  expect(await uploads(page)).toEqual([expect.stringContaining('legacy result')]);

  await select.selectOption('adaptive');
  await page.reload();
  await expect(await deliverySetting(page)).toHaveValue('adaptive');
  await page.screenshot({ path: info.outputPath('adaptive-settings.png'), animations: 'disabled' });
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  const boundary = '🦀'.repeat(1024);
  await turnAndRun(page, call('echo', 2, boundary));
  await expect.poll(() => submissions(page)).toEqual([expect.stringContaining(boundary)]);
  expect(await uploads(page)).toEqual([]);
  const larger = '雪'.repeat(1365) + 'ab';
  await turnAndRun(page, call('echo', 3, larger));
  await expect.poll(() => submissions(page)).toHaveLength(2);
  expect(await uploads(page)).toEqual([expect.stringContaining(larger)]);
  expect((await submissions(page))[1]).toMatch(/dw-result-\d+-sample-echo\.txt/);
  expect(lab.calls().map(c => c.args.message)).toEqual(['legacy result', boundary, larger]);
});

test('adaptive sends a failure and recovery inline and inline mode skips large uploads', async ({ lab }, info) => {
  const { page } = lab;
  await lab.connect();
  const select = await deliverySetting(page);
  await select.selectOption('adaptive');
  const failed = await turnAndRun(page, call('fail', 1, 'fail once'));
  await expect(failed.getByRole('status')).toHaveText('sample.fail failed');
  await expect.poll(() => submissions(page)).toEqual([expect.stringContaining('Fixture rejected')]);
  await turnAndRun(page, call('echo', 2, 'recovered'));
  await expect.poll(() => submissions(page)).toHaveLength(2);
  await select.selectOption('inline');
  const larger = 'inline result '.repeat(340) + 'END_MARKER';
  await turnAndRun(page, call('echo', 3, larger));
  await expect.poll(() => submissions(page)).toHaveLength(3);
  await page.waitForTimeout(2600);
  const sent = await submissions(page);
  expect(sent).toEqual(['Fixture rejected', 'recovered', larger].map(text => expect.stringContaining(text)));
  expect(sent.join('')).not.toMatch(/dw-result-\d+/);
  expect(await uploads(page)).toEqual([]);
  expect(lab.calls().map(c => c.name)).toEqual(['fail', 'echo', 'echo']);
  await page.screenshot({ path: info.outputPath('inline-recovery.png'), animations: 'disabled' });
});

test('inline delivery protects an existing draft and respects Auto Attach being switched off', async ({ lab }) => {
  const { page } = lab;
  await lab.connect();
  await (await deliverySetting(page)).selectOption('inline');
  const draft = page.getByPlaceholder('Message');
  await draft.pressSequentially('Private draft');
  const first = await turnAndRun(page, call('echo', 1, 'draft protected'));
  await expect(first.getByRole('status')).toHaveText('sample.echo finished');
  await page.waitForTimeout(2600);
  await expect(draft).toHaveValue('Private draft');
  expect(await submissions(page)).toEqual([]);

  await page.getByRole('button', { name: /MCP Settings -/ }).click();
  const attach = page.getByRole('checkbox', { name: 'Auto Attach' });
  await expect(attach).toBeChecked();
  await attach.press('Space');
  await expect(attach).not.toBeChecked();
  await page.keyboard.press('Escape');
  await draft.fill('');
  const second = await turnAndRun(page, call('echo', 2, 'should stay on card'));
  await expect(second.getByRole('status')).toHaveText('sample.echo finished');
  await page.waitForTimeout(2600);
  await expect(draft).toHaveValue('');
  expect(await submissions(page)).toEqual([]);
  expect(await uploads(page)).toEqual([]);
  expect(lab.calls().map(c => c.args.message)).toEqual(['draft protected', 'should stay on card']);
});
