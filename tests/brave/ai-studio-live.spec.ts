import { chromium, expect, test } from '@playwright/test';
import { isFirefox } from './fixture';
import { resolve } from 'node:path';

// No routes, saved identities, prompts, file uploads or Delete actions on Google's site.
test('live AI Studio lets a signed-out visitor open Dreamwalk settings', async ({}) => {
  test.skip(isFirefox, 'Standalone chromium.launchPersistentContext + Chromium-only APIs');
  test.skip(process.env.DW_LIVE_STUDIO !== '1', 'Opt in to a network request to Google AI Studio');
  const dist = resolve('dist');
  const context = await chromium.launchPersistentContext('', {
    executablePath: process.env.BRAVE_PATH || '/usr/bin/brave-browser',
    headless: false,
    args: [
      '--ozone-platform=headless',
      '--disable-gpu',
      '--disable-brave-update',
      '--disable-extensions-except=' + dist,
      '--load-extension=' + dist,
      '--host-resolver-rules=MAP localhost ~NOTFOUND',
    ],
  });
  try {
    const page = context.pages()[0];
    await page.goto('https://aistudio.google.com/prompts/new_chat', { waitUntil: 'domcontentloaded' });
    const settings = page.getByRole('button', { name: /MCP Settings -/ });
    const signIn = page.getByText(/sign in to continue|sign in to google ai studio/i).first();
    await expect
      .poll(
        async () => {
          if (new URL(page.url()).hostname === 'accounts.google.com' || (await signIn.isVisible())) return 'login';
          return (await settings.isVisible()) ? 'ready' : '';
        },
        { timeout: 15000 },
      )
      .toBeTruthy();
    test.skip(
      new URL(page.url()).hostname === 'accounts.google.com' || (await signIn.isVisible()),
      'Google requires sign-in. No live cleanup interaction verified.',
    );
    await settings.click();
    await expect(page.locator('.mcp-popover')).toBeVisible();
    await page.getByRole('button', { name: 'Context management' }).click();
    await expect(page.getByRole('button', { name: 'Delete oldest exchange' })).toHaveCount(0);
    await page.keyboard.press('Escape');
  } finally {
    await context.close();
  }
});
