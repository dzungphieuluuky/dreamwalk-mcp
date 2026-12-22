import { expect, type Page } from '@playwright/test';
import { call, test, turn } from './fixture';

const uploads = (page: Page) => page.evaluate(() => Promise.all(window.uploads.map(file => file.text())));
const submissions = (page: Page) => page.evaluate(() => window.submissions);

test.describe('manual-start gate for automation chain', () => {
  test.use({ automation: { autoExecute: true, autoInsert: true, autoSubmit: true } });

  test('old & late-hydrated calls stay paused on open, untrusted click is rejected, manual Run arms chain', async ({
    lab,
  }, info) => {
    const { page, calls } = lab;
    await lab.connect();

    // Pre-existing "old" tool call already on the page when opened
    const card1 = await turn(page, call('echo', 1, 'old-turn-1'));
    await expect(card1).toBeVisible();

    // Late-hydrated old tool call appearing shortly after open
    await page.waitForTimeout(400);
    const card2 = await turn(page, call('echo', 2, 'old-turn-2'));
    await expect(card2).toBeVisible();

    // Neither old call should auto-execute, auto-attach, or auto-submit
    await page.waitForTimeout(1800);
    expect(calls()).toEqual([]);
    expect(await uploads(page)).toEqual([]);
    expect(await submissions(page)).toEqual([]);
    await expect(card1.locator('.dw-lifecycle-pill')).toContainText('Paused · Click Run');
    await expect(card2.locator('.dw-lifecycle-pill')).toContainText('Paused · Click Run');

    await page.screenshot({ path: info.outputPath('disarmed-old-calls.png') });

    // Programmatic untrusted click on card 1 (visible Shadow DOM button AND hidden light DOM button) must NOT run or arm
    await card1.getByRole('button', { name: 'Run', exact: true }).evaluate(btn => (btn as HTMLButtonElement).click());
    await page
      .locator('main > div')
      .first()
      .locator('.function-block:not(:visible) .execute-button')
      .evaluate(btn => (btn as HTMLButtonElement).click());
    await page.waitForTimeout(800);
    expect(calls()).toEqual([]);
    expect(await submissions(page)).toEqual([]);

    // Genuine user click on card 2 runs it, auto-attaches & auto-submits it, and arms the conversation
    await card2.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(card2.getByRole('status')).toHaveText('sample.echo finished');
    await expect.poll(() => submissions(page)).toHaveLength(1);
    // Card 1 above must NOT retroactively execute
    expect(calls().map(c => c.args.message)).toEqual(['old-turn-2']);

    // Turn 3 arriving after arming auto-executes, auto-attaches, and auto-submits without clicking Run
    const card3 = await turn(page, call('echo', 3, 'armed-turn-3'));
    await expect(card3.getByRole('status')).toHaveText('sample.echo finished');
    await expect.poll(() => submissions(page)).toHaveLength(2);
    expect(calls().map(c => c.args.message)).toEqual(['old-turn-2', 'armed-turn-3']);
    // Card 1 above must still show Paused · Click Run (never misleadingly inherit Completed)
    await expect(page.locator('main > div').nth(0).locator('.function-block:visible .dw-lifecycle-pill')).toContainText(
      'Paused · Click Run',
    );

    await page.screenshot({ path: info.outputPath('armed-chain.png') });
  });

  test('page reload disarms automation again', async ({ lab }) => {
    const { page, calls } = lab;
    await lab.connect();

    const card1 = await turn(page, call('echo', 1, 'before-reload'));
    await card1.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(card1.getByRole('status')).toHaveText('sample.echo finished');
    await expect.poll(() => submissions(page)).toHaveLength(1);

    await page.reload();
    await expect(
      page
        .getByTitle('Server settings', { exact: true })
        .or(page.getByTitle('Expand sidebar', { exact: true }))
        .filter({ visible: true }),
    ).toBeVisible();

    const card2 = await turn(page, call('echo', 2, 'after-reload'));
    await expect(card2.locator('.dw-lifecycle-pill')).toContainText('Paused · Click Run');
    await page.waitForTimeout(1500);
    expect(calls().map(c => c.args.message)).toEqual(['before-reload']);
  });

  test('switching conversation URL disarms and navigating back stays disarmed', async ({ lab }) => {
    const { page, calls } = lab;
    await lab.connect();

    const card1 = await turn(page, call('echo', 1, 'chat-a-first'));
    await card1.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(card1.getByRole('status')).toHaveText('sample.echo finished');
    await expect.poll(() => submissions(page)).toHaveLength(1);

    // Switch to another concrete conversation
    await page.evaluate(() => {
      history.pushState({}, '', '/c/other-old-chat');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    const card2 = await turn(page, call('echo', 2, 'chat-b-old'));
    await expect(card2.locator('.dw-lifecycle-pill')).toContainText('Paused · Click Run');
    await page.waitForTimeout(1500);
    expect(calls().map(c => c.args.message)).toEqual(['chat-a-first']);

    // Switch back to the original conversation — must remain disarmed
    await page.evaluate(() => {
      history.pushState({}, '', '/c/dreamwalk-local');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    const card3 = await turn(page, call('echo', 3, 'chat-a-revisited'));
    await expect(card3.locator('.dw-lifecycle-pill')).toContainText('Paused · Click Run');
    await page.waitForTimeout(1500);
    expect(calls().map(c => c.args.message)).toEqual(['chat-a-first']);
  });

  test('ephemeral /new -> /c/promoted-chat preserves armed chain', async ({ lab }) => {
    const { page, calls } = lab;
    await page.context().route('https://chatgpt.com/new', route => route.fulfill({ path: 'tests/brave/chat.html' }));
    await page.goto('https://chatgpt.com/new');
    const expand = page.getByTitle('Expand sidebar', { exact: true });
    const settings = page.getByTitle('Server settings', { exact: true });
    await expect(expand.or(settings).filter({ visible: true })).toBeVisible();
    if (await expand.isVisible()) await expand.click();
    await lab.connect();

    const card1 = await turn(page, call('echo', 1, 'new-chat-turn-1'));
    await expect(card1.locator('.dw-lifecycle-pill')).toContainText('Paused · Click Run');
    await card1.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(card1.getByRole('status')).toHaveText('sample.echo finished');
    await expect.poll(() => submissions(page)).toHaveLength(1);

    // Promote /new -> /c/promoted-chat
    await page.evaluate(() => {
      history.replaceState({}, '', '/c/promoted-chat');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });

    const card2 = await turn(page, call('echo', 2, 'promoted-turn-2'));
    await expect(card2.getByRole('status')).toHaveText('sample.echo finished');
    await expect.poll(() => submissions(page)).toHaveLength(2);
    expect(calls().map(c => c.args.message)).toEqual(['new-chat-turn-1', 'promoted-turn-2']);
  });
});
