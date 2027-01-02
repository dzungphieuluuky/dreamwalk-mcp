import { expect, type Page } from '@playwright/test';
import { call, isFirefox, test, turn } from './fixture';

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
  await lab.connect('streamable-http');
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

  if (isFirefox) return;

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
