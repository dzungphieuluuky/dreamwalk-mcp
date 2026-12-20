import { expect } from '@playwright/test';
import { call, test, turn } from './fixture';

if (process.env.DW_STRESS) {
  test('50 command guardrail cycles leave no exceptions', async ({ lab }, info) => {
    test.setTimeout(120000);
    const { page } = lab;
    await page.getByRole('button', { name: /MCP Settings -/ }).click();
    const label = page.getByText('Command Guardrail', { exact: true });
    const box = page.getByRole('checkbox', { name: 'Command Guardrail' });
    page.on('dialog', dialog => dialog.accept());
    for (let i = 0; i < 50; i++) {
      await label.click();
      await expect(box).not.toBeChecked();
      await label.click();
      await expect(box).toBeChecked();
    }
    await page.screenshot({ path: info.outputPath('protected.png'), animations: 'disabled' });
    expect(
      await lab.worker.evaluate(async () =>
        Object.keys(await chrome.storage.session.get()).filter(k => k.startsWith('commandGuardrailOff:')),
      ),
    ).toEqual([]);
    expect(lab.calls()).toEqual([]);
  });

  test('five concurrent tabs deliver 100 unique manual echoes exactly once', async ({ lab }, info) => {
    test.setTimeout(180000);
    await lab.connect();
    const { page } = lab;
    const pages = [page, ...(await Promise.all(Array.from({ length: 4 }, () => page.context().newPage())))];
    const expected = await Promise.all(
      pages.map(async (tab, index) => {
        if (tab !== page) await tab.goto(page.url());
        await expect(tab.getByRole('button', { name: /MCP Settings -/ })).toBeVisible();
        const draft = tab.getByPlaceholder('Message');
        await draft.fill('draft ' + index);
        const messages = [];
        for (let i = 1; i <= 20; i++) {
          const text = index + '-' + i;
          messages.push(text);
          const card = await turn(tab, call('echo', i, text));
          await card.getByRole('button', { name: 'Run', exact: true }).click();
          await expect(card.getByRole('status')).toHaveText('sample.echo finished');
        }
        await tab.screenshot({ path: info.outputPath('tab-' + index + '.png') });
        await expect(draft).toHaveValue('draft ' + index);
        expect(await tab.evaluate(() => window.submissions)).toEqual([]);
        return messages;
      }),
    );
    expect(
      lab
        .calls()
        .map(c => c.args.message)
        .sort(),
    ).toEqual(expected.flat().sort());
  });

  test('a worker restart preserves the tab exception and a double click runs once', async ({ lab }, info) => {
    const { page, worker } = lab;
    await lab.connect();
    const trigger = page.getByRole('button', { name: /MCP Settings -/ });
    await trigger.click();
    const box = page.getByRole('checkbox', { name: 'Command Guardrail' });
    await expect(box).toBeChecked();
    page.once('dialog', dialog => dialog.accept());
    await page.getByText('Command Guardrail', { exact: true }).click();
    await expect(box).not.toBeChecked();
    await page.locator('.mcp-close-button').click();

    const extension = await page.context().newPage();
    await extension.goto(new URL('/options/index.html', worker.url()).href);
    const cdp = await page.context().newCDPSession(extension);
    const registration = new Promise<string>(resolve => {
      cdp.on('ServiceWorker.workerVersionUpdated', ({ versions }) => {
        const current = versions.find(v => v.scriptURL === worker.url() && v.runningStatus === 'running');
        if (current) resolve(current.versionId);
      });
    });
    await cdp.send('ServiceWorker.enable');
    const versionId = await registration;
    const stopped = new Promise<void>(resolve => {
      cdp.on('ServiceWorker.workerVersionUpdated', ({ versions }) => {
        if (versions.some(v => v.versionId === versionId && v.runningStatus === 'stopped')) resolve();
      });
    });
    await cdp.send('ServiceWorker.stopWorker', { versionId });
    await stopped;
    await extension.close();
    await trigger.click();
    await expect(box).not.toBeChecked();
    await page.getByText('Command Guardrail', { exact: true }).click();
    await expect(box).toBeChecked();
    await page.locator('.mcp-close-button').click();
    const card = await turn(page, call('slow', 1, 'once'));
    await card.getByRole('button', { name: 'Run', exact: true }).dblclick();
    await expect(card.getByRole('status')).toHaveText('sample.slow finished');
    await page.screenshot({ path: info.outputPath('recovered.png') });
    expect(lab.calls().map(c => c.args.message)).toEqual(['once']);
  });
}

if (process.env.DW_SOAK) {
  test.describe('continuous delivery', () => {
    test.use({ automation: { autoExecute: true, autoInsert: true, autoSubmit: true } });
    test('30 minutes of automatic calls deliver one attachment and submission per turn', async ({ lab }, info) => {
      test.setTimeout(32 * 60_000);
      await lab.connect();
      const { page } = lab;
      const start = Date.now();
      for (let i = 0; i <= 60; i++) {
        const wait = start + i * 30_000 - Date.now();
        if (wait > 0) await page.waitForTimeout(wait);
        const text = 'echo turn ' + i + ' complete';
        await turn(page, call('echo', i + 1, text));
        await expect.poll(() => page.evaluate(() => window.submissions.length), { timeout: 15000 }).toBe(i + 1);
        expect(lab.calls()).toHaveLength(i + 1);
        expect(await page.evaluate(() => window.uploads.length)).toBe(i + 1);
        expect(await page.evaluate(() => window.uploads.at(-1)!.text())).toContain(text);
        if (i % 10 === 0) {
          await page.screenshot({ path: info.outputPath('minute-' + i / 2 + '.png') });
          console.log('Completed turn', i + 1, 'elapsed seconds', Math.round((Date.now() - start) / 1000));
        }
      }
      expect(lab.calls().map(c => c.args.message)).toEqual(
        Array.from({ length: 61 }, (_, i) => 'echo turn ' + i + ' complete'),
      );
    });
  });
}
