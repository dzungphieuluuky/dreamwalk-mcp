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

    // Programmatic untrusted click on card 1 must NOT run or arm
    await card1.getByRole('button', { name: 'Run', exact: true }).evaluate(btn => (btn as HTMLButtonElement).click());
    await page.waitForTimeout(800);
    expect(calls()).toEqual([]);
    expect(await submissions(page)).toEqual([]);

    // Genuine user click on card 2 runs it, auto-attaches & auto-submits it, and arms the conversation
    await card2.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(card2.getByRole('status')).toHaveText('dreamwalk.run finished');
    await expect.poll(() => submissions(page)).toHaveLength(1);
    // Card 1 above must NOT retroactively execute
    expect(calls().map(c => c.args.message)).toEqual(['old-turn-2']);

    // Turn 3 arriving after arming auto-executes, auto-attaches, and auto-submits without clicking Run
    const card3 = await turn(page, call('echo', 3, 'armed-turn-3'));
    await expect(card3.getByRole('status')).toHaveText('dreamwalk.run finished');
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
    await expect(card1.getByRole('status')).toHaveText('dreamwalk.run finished');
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
    await expect(card1.getByRole('status')).toHaveText('dreamwalk.run finished');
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
    await expect(card1.getByRole('status')).toHaveText('dreamwalk.run finished');
    await expect.poll(() => submissions(page)).toHaveLength(1);

    // Promote /new -> /c/promoted-chat
    await page.evaluate(() => {
      history.replaceState({}, '', '/c/promoted-chat');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });

    const card2 = await turn(page, call('echo', 2, 'promoted-turn-2'));
    await expect(card2.getByRole('status')).toHaveText('dreamwalk.run finished');
    await expect.poll(() => submissions(page)).toHaveLength(2);
    expect(calls().map(c => c.args.message)).toEqual(['new-chat-turn-1', 'promoted-turn-2']);
  });

  test('lazy-loaded and remounted past turns in an old chat never auto-rerun after running the first tool call', async ({
    lab,
  }, info) => {
    test.setTimeout(45000);
    const { page, calls } = lab;
    await lab.connect();

    await turn(page, call('echo', 301, 'PAST_TURN_1'));
    await turn(page, call('echo', 302, 'PAST_TURN_2'));
    await page.locator('main').evaluate(main => {
      const u = document.createElement('article');
      u.dataset.messageAuthorRole = 'user';
      u.textContent = 'thanks, run next';
      main.append(u);
    });
    const card3 = await turn(page, call('echo', 303, 'CURRENT_TURN_3'));

    await page.waitForTimeout(1000);
    expect(calls()).toEqual([]);

    await card3.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(card3.getByRole('status')).toHaveText('dreamwalk.run finished');
    await expect.poll(() => submissions(page)).toHaveLength(1);

    // Simulate both real-world DOM mutations in an old chat session:
    // (a) prepend a lazy-loaded older assistant turn at the top of <main>
    // (b) remount Turn 2's <pre> node in place
    await page.locator('main').evaluate(
      (main, { lazyText, remountText }) => {
        const turns = main.querySelectorAll('[data-message-author-role="assistant"]');
        const turn2 = turns[1];
        if (turn2) {
          turn2.innerHTML = '';
          const freshPre = document.createElement('pre');
          freshPre.textContent = remountText;
          turn2.append(freshPre);
        }

        const older = document.createElement('div');
        older.dataset.messageAuthorRole = 'assistant';
        const olderPre = document.createElement('pre');
        olderPre.textContent = lazyText;
        older.append(olderPre);
        main.prepend(older);
      },
      {
        lazyText: call('echo', 300, 'LAZY_LOADED_PAST_TURN_0'),
        remountText: call('echo', 302, 'PAST_TURN_2'),
      },
    );

    await page.waitForTimeout(2500);
    expect(calls().map(c => c.args.message)).toEqual(['CURRENT_TURN_3']);
    expect(await submissions(page)).toHaveLength(1);
    await page.screenshot({ path: info.outputPath('old-chat-no-past-rerun.png') });
  });

  test('switching from an armed /new chat to an old chat disarms and does not auto-run old calls', async ({
    lab,
  }, info) => {
    test.setTimeout(45000);
    const { page, calls } = lab;
    await page.context().route('https://chatgpt.com/new', route => route.fulfill({ path: 'tests/brave/chat.html' }));
    await page.goto('https://chatgpt.com/new');
    const expand = page.getByTitle('Expand sidebar', { exact: true });
    const settings = page.getByTitle('Server settings', { exact: true });
    await expect(expand.or(settings).filter({ visible: true })).toBeVisible();
    if (await expand.isVisible()) await expand.click();
    await lab.connect();

    const card1 = await turn(page, call('echo', 310, 'NEW_CHAT_ARM'));
    await card1.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(card1.getByRole('status')).toHaveText('dreamwalk.run finished');
    await expect.poll(() => submissions(page)).toHaveLength(1);

    // Simulate SPA navigation from armed /new to an old chat whose DOM replaces the arming card.
    await page.evaluate(
      ({ old1, old2 }) => {
        history.pushState({}, '', '/c/old-history-chat');
        window.dispatchEvent(new PopStateEvent('popstate'));
        const main = document.querySelector('main')!;
        main.innerHTML = '<h2>Old Chat</h2>';
        for (const text of [old1, old2]) {
          const assistant = document.createElement('div');
          assistant.dataset.messageAuthorRole = 'assistant';
          const pre = document.createElement('pre');
          pre.textContent = text;
          assistant.append(pre);
          main.append(assistant);
        }
      },
      {
        old1: call('echo', 311, 'OLD_HISTORY_1'),
        old2: call('echo', 312, 'OLD_HISTORY_2'),
      },
    );

    await page.waitForTimeout(2500);
    expect(calls().map(c => c.args.message)).toEqual(['NEW_CHAT_ARM']);
    expect(await submissions(page)).toHaveLength(1);
    await page.screenshot({ path: info.outputPath('ephemeral-to-old-chat-disarmed.png') });
  });

  test('ephemeral /new -> /c/promoted-history stores execution history under the promoted chat URL', async ({
    lab,
  }, info) => {
    test.setTimeout(45000);
    const { page } = lab;
    await page.context().route('https://chatgpt.com/new', route => route.fulfill({ path: 'tests/brave/chat.html' }));
    await page.goto('https://chatgpt.com/new');
    const expand = page.getByTitle('Expand sidebar', { exact: true });
    const settings = page.getByTitle('Server settings', { exact: true });
    await expect(expand.or(settings).filter({ visible: true })).toBeVisible();
    if (await expand.isVisible()) await expand.click();
    await lab.connect();

    const card1 = await turn(page, call('slow', 320, 'PROMOTED_HISTORY_CALL'));
    await card1.getByRole('button', { name: 'Run', exact: true }).click();

    await page.waitForTimeout(500);
    await page.evaluate(() => {
      history.replaceState({}, '', '/c/promoted-history');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });

    await expect(card1.getByRole('status')).toHaveText('dreamwalk.run finished');
    await expect.poll(() => submissions(page)).toHaveLength(1);

    await expect
      .poll(async () => {
        return lab.worker.evaluate(async () => {
          const data = await chrome.storage.local.get('mcp_url_based_function_history');
          const raw = data.mcp_url_based_function_history;
          const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw && typeof raw === 'object' ? raw : {};
          return Object.keys(parsed);
        });
      })
      .toContain('https://chatgpt.com/c/promoted-history');

    await page.screenshot({ path: info.outputPath('promoted-history-bucket.png') });
  });
});
