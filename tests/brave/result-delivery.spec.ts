import { expect, type Page } from '@playwright/test';
import { call, test, turn, turnAndRun } from './fixture';

test.use({ automation: { autoInsert: true, autoSubmit: true } });

async function deliverySetting(page: Page) {
  await page.getByRole('radio', { name: 'Settings', exact: true }).click();
  const select = page.getByRole('combobox', { name: 'Result delivery' });
  await expect(select).toBeVisible();
  return select;
}

const submissions = (page: Page) => page.evaluate(() => window.submissions);
const uploads = (page: Page) => page.evaluate(() => Promise.all(window.uploads.map(file => file.text())));

test('adaptive is the default and explicit delivery modes persist across reload', async ({ lab }, info) => {
  const { page } = lab;
  await lab.connect();
  const select = await deliverySetting(page);
  await expect(select).toHaveValue('adaptive');
  await select.selectOption('attachment');
  await page.reload();
  await expect(await deliverySetting(page)).toHaveValue('attachment');
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  await turnAndRun(page, call('echo', 1, 'legacy result'));
  await expect.poll(() => submissions(page)).toEqual([expect.stringContaining('dw-result-001-dreamwalk-run.txt')]);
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
  expect((await submissions(page))[1]).toMatch(/dw-result-\d+-dreamwalk-run\.txt/);
  expect(lab.calls().map(c => c.args.message)).toEqual(['legacy result', boundary, larger]);
});

test('adaptive sends a failure and recovery inline and inline mode skips large uploads', async ({ lab }, info) => {
  const { page } = lab;
  await lab.connect();
  const select = await deliverySetting(page);
  await expect(select).toHaveValue('adaptive');
  const failed = await turnAndRun(page, call('fail', 1, 'fail once'));
  await expect(failed.getByRole('status')).toHaveText('dreamwalk.run failed');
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

for (const mode of ['adaptive', 'inline']) {
  test(`${mode} protects a draft and respects Auto Attach being switched off`, async ({ lab }) => {
    const { page } = lab;
    await lab.connect();
    const select = await deliverySetting(page);
    if (mode === 'inline') await select.selectOption(mode);
    await expect(select).toHaveValue(mode);
    const draft = page.getByPlaceholder('Message');
    await draft.pressSequentially('Private ');
    await page.keyboard.insertText('draft');
    const first = await turnAndRun(page, call('echo', 1, 'draft protected'));
    await expect(first.getByRole('status')).toHaveText('dreamwalk.run finished');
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
    await expect(second.getByRole('status')).toHaveText('dreamwalk.run finished');
    await page.waitForTimeout(2600);
    await expect(draft).toHaveValue('');
    expect(await submissions(page)).toEqual([]);
    expect(await uploads(page)).toEqual([]);
    expect(lab.calls().map(c => c.args.message)).toEqual(['draft protected', 'should stay on card']);
  });
}

test('event-driven submit dispatches without the 1s startup delay and remains cancellable', async ({ lab }, info) => {
  const { page } = lab;
  await lab.connect();
  await page.evaluate(() => {
    const form = document.querySelector('form')!;
    const timings: { countdownAt: number | null; submitAt: number | null }[] = [];
    (window as any).__p5Timings = timings;
    let current: { countdownAt: number | null; submitAt: number | null } = { countdownAt: null, submitAt: null };
    const findBar = () => {
      const light = document.querySelector('.dw-countdown-bar[data-phase="submit"]');
      if (light) return light;
      for (const el of document.querySelectorAll('*')) {
        if (el.shadowRoot?.querySelector('.dw-countdown-bar[data-phase="submit"]')) return el;
      }
      return null;
    };
    const check = () => {
      if (current.countdownAt === null && findBar()) current.countdownAt = performance.now();
    };
    const poll = window.setInterval(check, 16);
    const obs = new MutationObserver(check);
    obs.observe(document.body, { childList: true, subtree: true, attributes: true });
    form.addEventListener(
      'submit',
      () => {
        current.submitAt = performance.now();
        timings.push(current);
        current = { countdownAt: null, submitAt: null };
        window.clearInterval(poll);
        obs.disconnect();
      },
      true,
    );
  });

  await turnAndRun(page, call('echo', 1, 'fast submit'));
  await expect.poll(() => submissions(page)).toEqual([expect.stringContaining('fast submit')]);
  const [firstTiming] = await page.evaluate(
    () => (window as any).__p5Timings as { countdownAt: number | null; submitAt: number | null }[],
  );
  expect(firstTiming?.countdownAt).not.toBeNull();
  expect(firstTiming?.submitAt).not.toBeNull();
  const insertToSubmitMs = firstTiming!.submitAt! - firstTiming!.countdownAt!;
  expect(insertToSubmitMs).toBeGreaterThanOrEqual(750);
  expect(insertToSubmitMs).toBeLessThan(1600);
  // Verify the Cancel button works during the shortened window and a fresh turn still submits.
  const secondCard = await turnAndRun(page, call('echo', 2, 'cancel me'));
  const cancelBtn = secondCard.locator('.dw-cancel-button');
  await expect(cancelBtn).toBeVisible({ timeout: 2000 });
  await cancelBtn.click();
  await page.screenshot({ path: info.outputPath('p5-cancelled-countdown.png'), animations: 'disabled' });
  await page.waitForTimeout(1600);
  expect(await submissions(page)).toHaveLength(1);

  await page.locator('#prompt-textarea').fill('');
  await turnAndRun(page, call('echo', 3, 'after cancel'));
  await expect.poll(() => submissions(page)).toHaveLength(2);
  expect((await submissions(page))[1]).toContain('after cancel');
});

test('batches an 8-call inline burst into one submission with preserved order', async ({ lab }, info) => {
  const { page } = lab;
  await lab.connect();
  const blocks = Array.from({ length: 8 }, (_, i) => call('echo', i + 1, `burst-item-${i + 1}`));
  const cards = await turn(page, blocks);
  await expect(cards).toHaveCount(8, { timeout: 10_000 });
  await expect(cards).toHaveCount(8, { timeout: 10_000 });
  for (let i = 0; i < 8; i++) {
    const btn = cards.nth(i).getByRole('button', { name: 'Run', exact: true });
    await expect(btn).toBeVisible();
    await btn.click();
  }
  await expect.poll(() => submissions(page), { timeout: 15_000 }).toHaveLength(1);
  await page.waitForTimeout(1600);
  const sent = await submissions(page);
  expect(sent).toHaveLength(1);
  expect(await uploads(page)).toEqual([]);
  let lastIdx = -1;
  for (let i = 1; i <= 8; i++) {
    const idx = sent[0]!.indexOf(`burst-item-${i}`);
    expect(idx, `burst-item-${i} present in order`).toBeGreaterThan(lastIdx);
    lastIdx = idx;
  }
  expect(lab.calls().map(c => c.args.message)).toEqual(Array.from({ length: 8 }, (_, i) => `burst-item-${i + 1}`));
  await page.screenshot({ path: info.outputPath('p6-burst-8.png'), animations: 'disabled' });
});
