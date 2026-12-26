import { expect } from '@playwright/test';
import { call, test, turnAndRun } from './fixture';

test.use({ automation: { autoSubmit: false, autoInsert: true, autoExecute: true } });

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
    .toEqual([expect.stringMatching(/continue[\s\S]*dw-result-001-sample-echo\.txt/)]);

  // Reload Chat A again -> no stale chips remain
  await page.reload();
  await expect(page.getByRole('button', { name: /MCP Settings -/ })).toBeVisible();
  await expect(chips).toHaveCount(0);
});
