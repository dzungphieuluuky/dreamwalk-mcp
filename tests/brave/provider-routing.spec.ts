import { expect } from '@playwright/test';
import { call, test, turnAndRun } from './fixture';

test.use({ provider: 'browser_lab.team', automation: { autoExecute: false } });

test('a dotted, browser-prefixed provider stays remote from discovery through delivery', async ({ lab }, info) => {
  const { page } = lab;
  await lab.connect();
  await expect(page.getByText('browser_lab.team', { exact: true })).toBeVisible();
  const draft = page.getByPlaceholder('Message');
  await draft.fill('Keep this draft');
  const failed = await turnAndRun(
    page,
    [
      '// @dw:run BRVTST #2',
      `return await mcp.call('browser_lab.team.fail', { message: 'rejected' });`,
      '// @dw:end BRVTST #2',
    ].join('\n'),
  );
  await expect(failed).toContainText('Fixture rejected');
  const card = await turnAndRun(
    page,
    [
      '// @dw:run BRVTST #1',
      `return await mcp.call('browser_lab.team.echo', { message: 'routed once' });`,
      '// @dw:end BRVTST #1',
    ].join('\n'),
  );
  await expect(card.getByRole('status')).toHaveText('dreamwalk.run finished');
  await card.getByRole('button', { name: 'Attach File' }).click();
  await expect.poll(() => page.evaluate(() => window.uploads[0]?.text())).toBe('routed once');
  await expect(draft).toHaveValue('Keep this draft');
  expect(lab.calls().map(c => c.name)).toEqual(['fail', 'echo']);
  expect(await page.evaluate(() => [window.uploads.length, window.submissions.length])).toEqual([1, 0]);
  await page.screenshot({ path: info.outputPath('provider.png') });
});
