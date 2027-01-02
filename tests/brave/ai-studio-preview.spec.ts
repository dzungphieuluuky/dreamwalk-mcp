import { expect } from '@playwright/test';
import { attachmentPrompt, call, isFirefox, test, turn, turnAndRun } from './fixture';

const url = 'https://aistudio.google.com/prompts/disposable-preview';

test('release preview preserves history, drafts, focus and numeric preferences at 200% zoom', async ({ lab }, info) => {
  const { page, worker } = lab;
  await page.route(url, route => route.fulfill({ path: 'tests/brave/ai-studio-cleanup.html' }));
  await page.goto(url);
  const settings = page.getByRole('button', { name: /MCP Settings -/ });
  const context = page.getByRole('button', { name: 'Context management' });
  const show = async () => {
    await settings.press('Enter');
    await context.press('Space');
  };
  const draft = page.getByLabel('Enter a prompt');
  await draft.fill('keep this draft');
  await show();
  const preview = page.getByRole('button', { name: 'Preview cleanup' });
  const trigger = page.getByLabel('Trigger tokens');
  await expect(preview).toBeDisabled();
  await trigger.pressSequentially('250000');
  await trigger.press('Control+a');
  await trigger.press('Control+c');
  await trigger.press('Tab');
  await page.keyboard.press('Control+v');
  await expect(page.getByLabel('Target tokens')).toHaveValue('250000');
  await expect(preview).toBeDisabled();
  await page.keyboard.press('Shift+Tab');
  await expect(trigger).toBeFocused();
  await page.getByLabel('Target tokens').fill('200000');
  const recent = page.getByLabel('Keep recent exchanges');
  await recent.fill('9');
  await preview.click();
  await expect(page.getByText(/No eligible exchange/)).toBeVisible();
  await recent.fill('5');
  await preview.click();
  await page.keyboard.press('Tab');
  await expect(page.getByText('Preview cancelled.')).toBeVisible();
  const initial = await page.locator('main').evaluate(el => el.scrollTop);
  await preview.press('Enter');
  const warning = page.getByText(/cannot undo/);
  await expect(warning).toBeVisible();
  await expect(page.locator('main')).toHaveJSProperty('scrollTop', initial);
  await expect(page.getByRole('button', { name: /Delete oldest|Enable for this conversation/ })).toHaveCount(0);
  await expect(page.getByText('Exchange 2 · 5 parts')).toBeVisible();
  await page.screenshot({ path: info.outputPath('preview-light.png') });
  await page.setViewportSize({ width: 900, height: 760 });
  await worker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ url: 'https://aistudio.google.com/*' });
    await chrome.tabs.setZoom(tab.id!, 2);
  });
  try {
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.evaluate(() => {
      document.body.style.backgroundColor = '#181818';
      document.body.style.color = 'white';
    });
    await expect(page.locator('html')).toHaveAttribute('data-ma-theme', 'dark');
    await expect(warning).toHaveCSS('color', 'rgb(255, 153, 10)');
    await warning.scrollIntoViewIfNeeded();
    await expect(warning).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath('preview-dark.png') });
    await page.evaluate(() => (window as any).finishReply(260000));
    await expect(page.getByText(/Conversation changed/)).toBeVisible();
    if (isFirefox) {
      // Playwright Juggler does not scale synthetic mouse click coordinates by chrome.tabs.setZoom(2);
      // DOM elementFromPoint confirms `← Settings` is unobstructed on top.
      await page.getByRole('button', { name: /← Settings/ }).press('Enter');
    } else {
      await page.getByRole('button', { name: /← Settings/ }).click();
    }
    await expect(context).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(settings).toBeFocused();
    await expect(draft).toHaveValue('keep this draft');
    await page.reload();
    await show();
    await expect(trigger).toHaveValue('250000');
    await expect(warning).toHaveCount(0);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem(location.pathname)!).clicks)).toEqual([]);
  } finally {
    await worker.evaluate(async () => {
      const [tab] = await chrome.tabs.query({ url: 'https://aistudio.google.com/*' });
      if (tab?.id) await chrome.tabs.setZoom(tab.id, 1);
    });
  }
});

test('release preview rejects missing boundaries, duplicate IDs and ambiguous counters', async ({ lab }) => {
  const { page } = lab;
  await page.route(url, route => route.fulfill({ path: 'tests/brave/ai-studio-cleanup.html' }));
  await page.goto(url);
  await page.getByRole('button', { name: /MCP Settings -/ }).press('Enter');
  await page.getByRole('button', { name: 'Context management' }).click();
  await page.getByLabel('Trigger tokens').fill('250000');
  await page.getByLabel('Target tokens').fill('200000');
  const preview = page.getByRole('button', { name: 'Preview cleanup' });
  await page.locator('[data-exchange-id="exchange-2"]').evaluate(el => el.classList.add('has-pinned-prompt'));
  await preview.click();
  await expect(page.getByText('Exchange 3 · 2 parts')).toBeVisible();
  await expect(page.getByText('Exchange 2 · 5 parts')).toHaveCount(0);
  await page.locator('.first-exchange').evaluate(el => el.classList.remove('first-exchange'));
  await preview.click();
  await expect(page.getByText(/Cannot verify the beginning/)).toBeVisible();
  await page.evaluate(() => {
    document.querySelector('.chat-turn-exchange')!.classList.add('first-exchange');
    document.querySelector('#turn-3-text')!.id = 'turn-2-text';
  });
  await preview.click();
  await expect(page.getByText(/missing or duplicated/)).toBeVisible();
  await page.locator('.v3-token-count-value').evaluate(el => el.after(el.cloneNode(true)));
  await expect(preview).toBeDisabled();
  await expect(page.getByText(/Cannot verify the conversation token count/)).toBeVisible();
});

test.describe('release tool delivery', () => {
  test.use({ automation: { autoExecute: true, autoInsert: true, autoSubmit: true, resultDelivery: 'attachment' } });
  test('a preview never submits or interferes with recovery after a failed tool', async ({ lab }) => {
    await lab.connect();
    const { page } = lab;
    await page.route(url, route => route.fulfill({ path: 'tests/brave/ai-studio-cleanup.html' }));
    await page.goto(url);
    await page.getByRole('button', { name: /MCP Settings -/ }).press('Enter');
    await page.getByRole('button', { name: 'Context management' }).click();
    await page.getByLabel('Trigger tokens').fill('240000');
    await page.getByLabel('Target tokens').fill('200000');
    await page.getByRole('button', { name: 'Preview cleanup' }).click();
    await expect(page.getByText(/Trigger reached/)).toBeVisible();
    await page.keyboard.press('Escape');
    expect(await page.evaluate(() => [window.submissions, window.uploads])).toEqual([[], []]);
    await turnAndRun(page, call('fail', 71, 'test failure'));
    await expect.poll(() => page.evaluate(() => window.submissions.length)).toBe(1);
    await turn(page, call('echo', 72, 'recovered'));
    await expect.poll(() => page.evaluate(() => window.submissions.length)).toBe(2);
    const [failed, recovered] = await page.evaluate(() => window.submissions);
    expect(attachmentPrompt(recovered)).not.toBe(attachmentPrompt(failed));
    const uploads = await page.evaluate(() => Promise.all(window.uploads.map(file => file.text())));
    expect(uploads).toEqual([expect.stringContaining('Fixture rejected'), expect.stringContaining('recovered')]);
    expect(lab.calls().map(c => c.name)).toEqual(['fail', 'echo']);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem(location.pathname)!).clicks)).toEqual([]);
  });
});
