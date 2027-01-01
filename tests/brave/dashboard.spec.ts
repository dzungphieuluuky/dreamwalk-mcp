import { expect } from '@playwright/test';
import { call, test, turn } from './fixture';

test('live proxy dashboard streams metrics, redacts secrets, supports controls, and renders light/dark cleanly', async ({
  lab,
}, info) => {
  const { page } = lab;
  await lab.connect('streamable-http');

  const dashboardUrl = new URL('/dashboard', lab.origin).href;
  const dashboard = await page.context().newPage();

  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  dashboard.on('pageerror', err => pageErrors.push(err.message));
  dashboard.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });

  expect((await dashboard.request.post(new URL('/metrics/reset', lab.origin).href)).ok()).toBe(true);
  await dashboard.goto(dashboardUrl);

  // Live status badge, KPI cards, and connected upstream server.
  await expect(dashboard.getByText('Live', { exact: true })).toBeVisible({ timeout: 10_000 });
  for (const label of ['Requests', 'Error rate', 'Execution time', 'TTFT', 'Tokens']) {
    await expect(dashboard.getByText(label, { exact: true })).toBeVisible();
  }
  await expect(dashboard.getByText('sample', { exact: true }).first()).toBeVisible();
  await expect(dashboard.getByText(/connected/i).first()).toBeVisible();

  // Trigger one successful call with a secret and one failing call from the extension page.
  await page.bringToFront();
  const secret = 'sk-testSecretToken123456';

  const echoCard = await turn(page, call('echo', 1, secret));
  await echoCard.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(echoCard.getByRole('status')).toHaveText('sample.echo finished');

  const discovery = await dashboard.request.post(new URL('/mcp', lab.origin).href, {
    data: { jsonrpc: '2.0', id: 900, method: 'unknown/list' },
  });
  expect((await discovery.json()).error.code).toBe(-32601);
  await expect(dashboard.locator('#card-error-rate')).toHaveAttribute('title', /^0 of 1 tool calls/);

  const failCard = await turn(page, call('fail', 2, 'expected failure'));
  await failCard.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(failCard.getByRole('status')).toHaveText('sample.fail failed');

  // Switch back WITHOUT reloading and verify live updates.
  await dashboard.bringToFront();

  const requestsCard = dashboard.getByText('Requests', { exact: true }).locator('..');
  const errorRateCard = dashboard.getByText('Error rate', { exact: true }).locator('..');

  await expect
    .poll(async () => {
      const text = await requestsCard.innerText();
      const match = /\b(\d+)\b/.exec(text);
      return match ? Number(match[1]) : 0;
    })
    .toBeGreaterThanOrEqual(2);

  await expect
    .poll(async () => {
      const text = await errorRateCard.innerText();
      const match = /(\d+(?:\.\d+)?)%/.exec(text);
      return match ? Number(match[1]) : 0;
    })
    .toBeGreaterThan(0);

  await expect(dashboard.locator('#footer-streams')).toHaveText(/^\d+ HTTP · [1-9]\d* dashboard$/);
  const table = dashboard.getByRole('table');
  await expect(table).toContainText('sample.echo');
  await expect(table).toContainText('sample.fail');

  const activity = dashboard.getByRole('region', { name: /activity/i });
  await expect(activity).toContainText('sample.echo');
  await expect(activity).toContainText('sample.fail');

  // Secret must never appear in visible text or HTML source.
  expect(await dashboard.evaluate(() => document.body.innerText)).not.toContain(secret);
  expect(await dashboard.content()).not.toContain(secret);

  // Filter activity feed to Errors, then back to All.
  await dashboard.getByRole('button', { name: 'Errors', exact: true }).click();
  await expect(activity).toContainText('sample.fail');
  await expect(activity).not.toContainText('sample.echo');
  await dashboard.getByRole('button', { name: 'All', exact: true }).click();
  await expect(activity).toContainText('sample.echo');

  for (const id of [901, 902]) {
    const response = await dashboard.request.post(new URL('/mcp', lab.origin).href, {
      data: { jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'missing.' + id } },
    });
    expect((await response.json()).error.code).toBe(-32601);
  }
  const other = table.getByRole('button', { name: '(other tools)' });
  await other.click();
  await expect(activity).toContainText('missing.901');
  await expect(activity).toContainText('missing.902');
  await expect(activity).not.toContainText('sample.echo');
  await other.click();

  // Pause and resume stream.
  await dashboard.getByRole('button', { name: 'Pause', exact: true }).click();
  await expect(dashboard.getByText(/paused/i).first()).toBeVisible();
  await dashboard.getByRole('button', { name: 'Resume', exact: true }).click();
  await expect(dashboard.getByText('Live', { exact: true })).toBeVisible();

  // Reset returns Requests to 0.
  await dashboard.getByRole('button', { name: 'Reset', exact: true }).click();
  await expect
    .poll(async () => {
      const text = await requestsCard.innerText();
      const match = /\b(\d+)\b/.exec(text);
      return match ? Number(match[1]) : -1;
    })
    .toBe(0);

  // Verify light and dark color schemes have zero horizontal overflow and capture screenshots.
  for (const scheme of ['light', 'dark'] as const) {
    await dashboard.emulateMedia({ colorScheme: scheme });
    const overflow = await dashboard.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);
    await dashboard.screenshot({ path: info.outputPath(`dashboard-${scheme}.png`), fullPage: true });
  }

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
