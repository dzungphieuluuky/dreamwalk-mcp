import { expect, type Page } from '@playwright/test';
import { call, test, turn } from './fixture';

function trackErrors(page: Page) {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on('pageerror', err => pageErrors.push(err.message));
  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  return { pageErrors, consoleErrors };
}

test('Sidebar and Options expose one-click Dashboard links', async ({ lab }) => {
  await lab.connect('sse');
  const expectedDashboardUrl = new URL('/dashboard', lab.origin).href;
  const context = lab.page.context();

  // Sidebar one-click link.
  const sidebarLink = lab.page.getByRole('link', { name: /open dashboard/i });
  await expect(sidebarLink).toBeVisible();
  await expect(sidebarLink).toHaveAttribute('href', expectedDashboardUrl);

  const sidebarErrors = { pageErrors: [] as string[], consoleErrors: [] as string[] };
  const sidebarOpened = context.waitForEvent('page');
  const onSidebarPage = (newPage: Page) => {
    newPage.on('pageerror', err => sidebarErrors.pageErrors.push(err.message));
    newPage.on('console', msg => {
      if (msg.type() === 'error') sidebarErrors.consoleErrors.push(msg.text());
    });
  };
  context.once('page', onSidebarPage);
  await sidebarLink.click();
  const sidebarDashboard = await sidebarOpened;
  await sidebarDashboard.waitForLoadState('domcontentloaded');
  expect(new URL(sidebarDashboard.url()).pathname).toBe('/dashboard');
  await expect(sidebarDashboard.getByText('Live', { exact: true })).toBeVisible({ timeout: 10_000 });
  expect(sidebarErrors.pageErrors).toEqual([]);
  expect(sidebarErrors.consoleErrors).toEqual([]);
  await sidebarDashboard.close();

  // Options one-click button.
  const options = await context.newPage();
  await options.goto(new URL('/options/index.html', lab.worker.url()).href);
  const openDashboardButton = options.getByRole('button', { name: 'Open Dashboard', exact: true });
  await expect(openDashboardButton).toBeVisible();
  await expect(openDashboardButton).toBeEnabled();

  const optionsOpened = context.waitForEvent('page');
  await openDashboardButton.click();
  const optionsDashboard = await optionsOpened;
  await optionsDashboard.waitForLoadState('domcontentloaded');
  expect(new URL(optionsDashboard.url()).pathname).toBe('/dashboard');
  await expect(optionsDashboard.getByText('Live', { exact: true })).toBeVisible({ timeout: 10_000 });
  await optionsDashboard.close();
  await options.close();
});

test('Side Panel Metrics tab streams live updates, resets, opens Dashboard, and reflows at 200% zoom', async ({
  lab,
}, info) => {
  await lab.connect('sse');
  const resetResponse = await fetch(new URL('/metrics/reset', lab.origin), { method: 'POST' });
  expect(resetResponse.ok).toBe(true);

  const context = lab.page.context();
  const panel = await context.newPage();
  const { pageErrors, consoleErrors } = trackErrors(panel);
  await panel.setViewportSize({ width: 360, height: 780 });
  await panel.goto(new URL('/options/trace.html', lab.worker.url()).href);

  // Default view shows Automation trace with Trace tab selected.
  await expect(panel.getByRole('heading', { name: 'Automation trace' })).toBeVisible();
  const traceTab = panel.getByRole('tab', { name: 'Trace', exact: true });
  await expect(traceTab).toHaveAttribute('aria-selected', 'true');

  // Switch to Metrics tab.
  const metricsTab = panel.getByRole('tab', { name: 'Metrics', exact: true });
  await metricsTab.click();
  await expect(metricsTab).toHaveAttribute('aria-selected', 'true');
  await expect(panel.getByRole('heading', { name: 'Live metrics' })).toBeVisible();
  await expect(panel.getByText('Live', { exact: true })).toBeVisible({ timeout: 10_000 });
  for (const label of ['Requests', 'Error rate', 'Latency', 'TTFT', 'Tokens']) {
    await expect(panel.getByText(label, { exact: true })).toBeVisible();
  }
  await expect(panel.getByText('sample', { exact: true }).first()).toBeVisible();
  await expect(panel.getByText(/connected/i).first()).toBeVisible();

  // Execute one succeeding and one failing call from the extension page.
  await lab.page.bringToFront();
  const echoCard = await turn(lab.page, call('echo', 1, 'echo-phase3'));
  await echoCard.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(echoCard.getByRole('status')).toHaveText('sample.echo finished');

  const failCard = await turn(lab.page, call('fail', 2, 'fail-phase3'));
  await failCard.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(failCard.getByRole('status')).toHaveText('sample.fail failed');

  // Switch back WITHOUT reloading and verify live updates.
  await panel.bringToFront();
  const requestsCard = panel.getByText('Requests', { exact: true }).locator('..');
  const errorRateCard = panel.getByText('Error rate', { exact: true }).locator('..');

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

  await expect(panel.getByText('sample.echo').first()).toBeVisible();
  await expect(panel.getByText('sample.fail').first()).toBeVisible();

  // Reset returns Requests to 0.
  await panel.getByRole('button', { name: 'Reset', exact: true }).click();
  await expect
    .poll(async () => {
      const text = await requestsCard.innerText();
      const match = /\b(\d+)\b/.exec(text);
      return match ? Number(match[1]) : -1;
    })
    .toBe(0);

  // Open Dashboard button launches the live proxy dashboard.
  const openedDashboard = context.waitForEvent('page');
  await panel.getByRole('button', { name: 'Open Dashboard', exact: true }).click();
  const dashboard = await openedDashboard;
  await dashboard.waitForLoadState('domcontentloaded');
  expect(new URL(dashboard.url()).pathname).toBe('/dashboard');
  await expect(dashboard.getByText('Live', { exact: true })).toBeVisible({ timeout: 10_000 });
  await dashboard.close();

  // Light and dark screenshots at 360x780 with zero horizontal overflow.
  for (const scheme of ['light', 'dark'] as const) {
    await panel.emulateMedia({ colorScheme: scheme });
    await panel.setViewportSize({ width: 360, height: 780 });
    expect(await panel.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await panel.screenshot({ path: info.outputPath(`sidepanel-metrics-${scheme}.png`), fullPage: true });
  }

  // Verify 200% zoom reflow at 400x840 with zero horizontal overflow.
  await panel.setViewportSize({ width: 400, height: 840 });
  await panel.evaluate(() => {
    document.body.style.zoom = '2';
  });
  expect(await panel.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('Authenticated proxy token pairing streams automatically in Side Panel Metrics tab', async ({ lab }) => {
  const token = 'phase3-secret-token-789';
  const endpoint = await lab.startProxy('sse', token);
  const context = lab.page.context();

  const options = await context.newPage();
  await options.goto(new URL('/options/index.html', lab.worker.url()).href);
  const urlInput = options.getByPlaceholder('http://localhost:3006/sse');
  await expect(urlInput).not.toHaveValue('');
  await urlInput.fill(endpoint);
  await options.getByLabel('Proxy token').fill(token);
  await options.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(options.getByText('Connected', { exact: true })).toBeVisible({ timeout: 15_000 });

  const panel = await context.newPage();
  await panel.setViewportSize({ width: 360, height: 780 });
  await panel.goto(new URL('/options/trace.html', lab.worker.url()).href);
  await panel.getByRole('tab', { name: 'Metrics', exact: true }).click();

  await expect(panel.getByText('Live', { exact: true })).toBeVisible({ timeout: 10_000 });
  await expect(panel.getByText('sample', { exact: true }).first()).toBeVisible();
  await expect(panel.getByText(/connected/i).first()).toBeVisible();

  expect(await panel.evaluate(() => document.body.innerText)).not.toContain(token);
  expect(await panel.content()).not.toContain(token);
});
