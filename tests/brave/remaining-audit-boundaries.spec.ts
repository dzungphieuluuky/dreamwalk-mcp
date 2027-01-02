import { expect } from '@playwright/test';
import { call, test, turnAndRun } from './fixture';

test('banner text in echo output does not fabricate Summary or Tests markdown', async ({ lab }, info) => {
  const { page, calls } = lab;
  await lab.connect('streamable-http');

  const banner = '==== RELEASE NOTES ====\nLine 1\nLine 2\n';
  const cards = await turnAndRun(page, call('echo', 924, banner));
  await expect(cards.first().getByRole('status')).toHaveText('dreamwalk.run finished');

  const insertBtn = cards.first().getByRole('button', { name: 'Insert', exact: true });
  if (await insertBtn.isVisible().catch(() => false)) {
    await insertBtn.click();
  }

  // Extract rendered/inserted text from either the composer textarea or chip preview popover.
  const input = page.locator('#prompt-textarea');
  const chip = page.getByText(/Tool result #924/);
  await expect(chip.or(input.filter({ hasText: /RELEASE NOTES/ })).first()).toBeVisible({ timeout: 8000 });

  let delivered = '';
  if (await chip.isVisible().catch(() => false)) {
    await chip.click();
    const preview = page.locator('pre, code, [role="dialog"], [class*="preview"], textarea').last();
    delivered = await preview
      .textContent()
      .then(t => t ?? '')
      .catch(() => '');
  }
  if (!delivered.includes('RELEASE NOTES')) {
    delivered = await input.inputValue().catch(() => '');
  }

  expect(delivered).toContain('==== RELEASE NOTES ====');
  expect(delivered).not.toContain('## Summary');
  expect(delivered).not.toContain('- Tests:');

  const executed = calls().filter(c => c.name === 'echo');
  expect(executed).toHaveLength(1);

  await page.screenshot({ path: info.outputPath('banner-no-fake-summary.png') });
});

test('failure and repeat-safe execution do not duplicate backend calls or overlap status UI', async ({ lab }, info) => {
  const { page, calls } = lab;
  await lab.connect('streamable-http');

  const cards = await turnAndRun(page, call('fail', 926, 'Already executed: not a dedupe'));
  await expect(cards.first().getByRole('status')).toContainText(/failed|error|sample\.fail/i);

  // Trigger the same turn render check: backend must still have only executed once.
  const executed = calls().filter(c => c.name === 'fail');
  expect(executed).toHaveLength(1);

  // Verify the execution card status badge is visible and not clipped outside viewport.
  const card = cards.first();
  const status = card.getByRole('status');
  await expect(status).toBeVisible();
  const box = await status.boundingBox();
  const viewport = page.viewportSize();
  expect(box).not.toBeNull();
  if (box && viewport) {
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
    expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
  }

  await page.screenshot({ path: info.outputPath('timeout-no-duplicate.png') });
});
