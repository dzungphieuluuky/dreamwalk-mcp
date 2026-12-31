import { expect } from '@playwright/test';
import { call, test, turn } from './fixture';

// Recording harness for the README demo GIF. Excluded from normal suites:
//   DW_DEMO=1 DW_DEMO_DIR=/tmp/opencode/demo-video \
//     pnpm exec playwright test --config tests/brave/playwright.config.ts tests/brave/demo-record.spec.ts
// Uses the simulated chat page with a real extension and local proxy (no account).
if (process.env.DW_DEMO) {
  test.use({
    automation: {
      autoExecute: false,
      autoInsert: false,
      autoSubmit: false,
      resultDelivery: 'inline',
    },
  });

  test('records the first-run demo loop', async ({ lab }) => {
    test.setTimeout(120000);
    const page = lab.page;
    await lab.connect();
    await page.bringToFront();
    await page.waitForTimeout(800);

    const composer = page.locator('#prompt-textarea');
    await composer.click();
    await composer.pressSequentially('Use the local echo tool to say hello, then report the output.', {
      delay: 28,
    });
    await page.waitForTimeout(700);
    await page.getByTestId('send-button').click();
    await page.waitForTimeout(900);

    const cards = await turn(page, call('echo', 1, 'Hello from Dreamwalk'));
    const card = cards.first();
    await expect(card).toBeVisible();
    await page.waitForTimeout(1400);

    await card.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(card.getByRole('status')).toHaveText('sample.echo finished');
    await page.waitForTimeout(1200);

    await card.getByRole('button', { name: 'Insert', exact: true }).click();
    await expect(
      page
        .getByText(/Tool result #1/)
        .or(composer.filter({ hasText: /Hello from Dreamwalk/ }))
        .first(),
    ).toBeVisible();
    await page.waitForTimeout(1400);

    await page.getByTestId('send-button').click();
    await page.waitForTimeout(1800);
  });
}
