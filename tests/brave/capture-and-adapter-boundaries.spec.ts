import { expect } from '@playwright/test';
import { call, test, turnAndRun } from './fixture';

test('multiple browser-bridge:insert-capture messages acknowledge and preserve FIFO order', async ({ lab }, info) => {
  const { page, worker } = lab;

  const firstText = 'First queued capture payload';
  const secondText = 'Second queued capture payload';

  const acks = await worker.evaluate(
    async ({ firstText, secondText }) => {
      const [tab] = await chrome.tabs.query({ url: 'https://chatgpt.com/c/dreamwalk-local' });
      if (!tab?.id) throw new Error('Simulated chat tab not found');
      const ack1 = await chrome.tabs.sendMessage(tab.id, {
        type: 'browser-bridge:insert-capture',
        payload: { text: firstText, autoSubmit: false },
      });
      const ack2 = await chrome.tabs.sendMessage(tab.id, {
        type: 'browser-bridge:insert-capture',
        payload: { text: secondText, autoSubmit: false },
      });
      return [ack1, ack2];
    },
    { firstText, secondText },
  );

  expect(acks).toEqual([{ success: true }, { success: true }]);

  // On adapters with chip support, captures appear as ordered chips above the composer
  // ("First queued capture payload" = 28 chars, "Second queued capture payload" = 29 chars).
  const chips = page.getByText(/Captured page/);
  const input = page.locator('#prompt-textarea');
  await expect(async () => {
    const chipCount = await chips.count();
    if (chipCount >= 2) {
      const texts = await page.locator('[class*="chip"], [data-chip], button, span, div').evaluateAll(
        (els, pair) => {
          const hits: string[] = [];
          for (const el of els) {
            const t = el.textContent?.trim() ?? '';
            if (
              t === `Captured page${pair[0]} chars` ||
              t === `Captured page${pair[1]} chars` ||
              /^Captured page\s+(28|29)\s+chars$/.test(t)
            ) {
              if (!hits.includes(t)) hits.push(t);
            }
          }
          return hits;
        },
        [firstText.length, secondText.length],
      );
      expect(texts.join(' | ')).toMatch(/28 chars.*29 chars/);
    } else {
      await expect(input).toHaveValue(new RegExp(`${firstText}[\\s\\S]*${secondText}`));
    }
  }).toPass({ timeout: 8000 });

  await page.screenshot({ path: info.outputPath('capture-ordered.png') });
});

for (const scenario of ['clean', 'draft', 'edit', 'during flush', 'navigation', 'second capture']) {
  test(`capture auto-submit protects the composer — ${scenario}`, async ({ lab }, info) => {
    const { page, worker } = lab;
    const input = page.locator('#prompt-textarea');
    const capture = (text: string) =>
      worker.evaluate(async text => {
        const [tab] = await chrome.tabs.query({ url: 'https://chatgpt.com/c/dreamwalk-local' });
        return chrome.tabs.sendMessage(tab.id!, {
          type: 'browser-bridge:insert-capture',
          payload: { text, autoSubmit: true },
        });
      }, text);
    if (scenario === 'draft') await input.pressSequentially('Private draft');
    expect(await capture('Capture fixture')).toEqual({ success: true });
    if (scenario === 'edit') await input.pressSequentially('Private draft');
    if (scenario === 'during flush') {
      await input.evaluate(el =>
        el.addEventListener(
          'input',
          () => {
            setTimeout(() => {
              (el as HTMLTextAreaElement).value += 'Private draft';
            }, 50);
          },
          { once: true },
        ),
      );
    }
    if (scenario === 'navigation') await page.evaluate(() => history.pushState({}, '', '/c/other'));
    if (scenario === 'second capture') await capture('Another capture');
    if (scenario === 'clean') await expect.poll(() => page.evaluate(() => window.submissions.length)).toBe(1);
    await page.waitForTimeout(2300);
    const sent = await page.evaluate(() => window.submissions);
    expect(sent).toHaveLength(scenario === 'clean' ? 1 : 0);
    if (scenario === 'clean') expect(JSON.stringify(sent)).toContain('Capture fixture');
    if (scenario === 'during flush') await expect(input).toHaveValue(/Private draft$/);
    if (scenario === 'draft' || scenario === 'edit') await expect(input).toHaveValue('Private draft');
    await page.screenshot({ path: info.outputPath('capture.png') });
  });
}

test('normal tool-call delivery smoke test after dead-stack removal', async ({ lab }, info) => {
  const { page, calls } = lab;
  await lab.connect('streamable-http');

  const cards = await turnAndRun(page, call('echo', 901, 'post-cleanup smoke'));
  await expect(cards.first().getByRole('status')).toHaveText('dreamwalk.run finished');

  const insertBtn = cards.first().getByRole('button', { name: 'Insert', exact: true });
  if (await insertBtn.isVisible().catch(() => false)) {
    await insertBtn.click();
  }

  // On adapters with chip support, inserted tool results appear as a chip above the composer;
  // otherwise they are inserted directly into #prompt-textarea.
  const chip = page.getByText(/Tool result #901/);
  const input = page.locator('#prompt-textarea');
  await expect(chip.or(input.filter({ hasText: /post-cleanup smoke/ })).first()).toBeVisible({ timeout: 8000 });
  if (!(await chip.isVisible().catch(() => false))) {
    await expect(input).toHaveValue(/post-cleanup smoke/);
  }

  const executed = calls().filter(c => c.name === 'echo');
  expect(executed).toHaveLength(1);
  expect(executed[0]!.args.message).toBe('post-cleanup smoke');

  await page.screenshot({ path: info.outputPath('post-cleanup-delivery.png') });
});
