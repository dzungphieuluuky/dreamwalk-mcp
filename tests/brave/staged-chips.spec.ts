import { expect } from '@playwright/test';
import { call, test, turnAndRun } from './fixture';

test.use({ automation: { autoSubmit: false, autoInsert: true, autoExecute: true, resultDelivery: 'attachment' } });

test('staged chips persist across reload and chat switches and clear after submit', async ({ lab }, info) => {
  const { page, worker } = lab;
  await page.route('https://chatgpt.com/c/chat-b', route => route.fulfill({ path: 'tests/brave/chat.html' }));
  await lab.connect();

  await turnAndRun(page, call('echo', 1, 'persisted-chip-payload'));
  const chips = page.locator('#mcp-input-chips-host .chip');
  await expect(chips).toHaveCount(1);

  await expect
    .poll(async () =>
      worker.evaluate(async () => {
        const res = await chrome.storage.local.get('dreamwalk.stagedChips.v1');
        return typeof res['dreamwalk.stagedChips.v1'] === 'string' && res['dreamwalk.stagedChips.v1'].length > 0;
      }),
    )
    .toBe(true);

  // Reload Chat A -> staged chip reappears automatically
  await page.reload();
  await expect(chips).toHaveCount(1);
  await page.screenshot({ path: info.outputPath('staged-chips-reloaded.png') });

  // Switch to Chat B -> chip is shelved (0 chips visible)
  await page.evaluate(() => history.pushState({}, '', '/c/chat-b'));
  await expect(chips).toHaveCount(0);

  // Switch back to Chat A -> chip is restored
  await page.evaluate(() => history.pushState({}, '', '/c/dreamwalk-local'));
  await expect(chips).toHaveCount(1);

  // Type message and click Send -> submission includes both user text and staged chip receipt
  await page.locator('#prompt-textarea').fill('continue');
  await page.locator('[data-testid="send-button"]').click();
  await expect
    .poll(() => page.evaluate(() => window.submissions))
    .toEqual([expect.stringMatching(/continue[\s\S]*dw-result-001-dreamwalk-run\.txt/)]);

  // Reload Chat A again -> no stale chips remain
  await page.reload();
  await expect(page.getByRole('button', { name: /MCP Settings -/ })).toBeVisible();
  await expect(chips).toHaveCount(0);
});

test('previewing and removing the middle staged chip keeps it absent across reload and send', async ({ lab }, info) => {
  const { page } = lab;
  await lab.connect();

  await turnAndRun(page, call('echo', 1, 'chip-first'));
  await turnAndRun(page, call('echo', 2, 'chip-middle'));
  await turnAndRun(page, call('echo', 3, 'chip-third'));

  const chips = page.locator('#mcp-input-chips-host .chip');
  await expect(chips).toHaveCount(3);

  // Preview middle chip and verify its contents
  await chips.nth(1).click();
  const preview = page.locator('#mcp-input-chips-overlay .preview-body');
  await expect(preview).toBeVisible();
  await expect(preview).toContainText('dw-result-002');
  await page.keyboard.press('Escape');

  // Remove middle chip
  await chips.nth(1).locator('.chip-x').click();
  await expect(chips).toHaveCount(2);
  await page.screenshot({ path: info.outputPath('staged-chips-middle-removed.png') });

  // Reload -> middle chip stays absent
  await page.reload();
  await expect(chips).toHaveCount(2);

  // Manual send includes only first and third
  await page.locator('#prompt-textarea').fill('done');
  await page.locator('[data-testid="send-button"]').click();
  await expect
    .poll(() => page.evaluate(() => window.submissions))
    .toEqual([expect.stringMatching(/dw-result-001[\s\S]*dw-result-003/)]);
  const [submitted] = await page.evaluate(() => window.submissions);
  expect(submitted).not.toContain('dw-result-002');
});
