import { expect } from '@playwright/test';
import { appendFileSync } from 'node:fs';
import { call, isFirefox, test, turn } from './fixture';

test('setup, failure and recovery preserve the draft and expose accurate status', async ({ lab }, info) => {
  const { page } = lab;
  const capture = (name: string) => page.screenshot({ path: info.outputPath(name + '.png'), animations: 'disabled' });
  await expect(page.getByRole('button', { name: 'Copy', exact: true })).toBeVisible();
  await expect(page.getByText(/config.json with built-in tools/)).toBeVisible();
  await page.getByTitle('Server settings', { exact: true }).click();
  await page.getByText('Setup help', { exact: true }).click();
  await expect(page.getByText('http://localhost:3006/mcp', { exact: true })).toBeVisible();
  await capture('setup');
  await page.getByTitle('Server settings', { exact: true }).click();
  await lab.connect();
  await capture('connected');
  const draft = page.getByPlaceholder('Message');
  await draft.fill('Unsent 你好 🦀');
  for (const [id, tool, status] of [
    [1, 'fail', 'failed'],
    [2, 'echo', 'finished'],
  ] as const) {
    const card = await turn(page, call(tool, id, '你好 🦀'));
    await card.getByRole('button', { name: 'Run', exact: true }).press('Enter');
    await expect(card.getByRole('status')).toHaveText('dreamwalk.run ' + status);
    await expect(draft).toHaveValue('Unsent 你好 🦀');
    await capture(status);
  }
  expect(lab.calls().map(c => c.name)).toEqual(['fail', 'echo']);
  expect(await page.evaluate(() => window.submissions)).toEqual([]);
});

test('keyboard guardrail confirmation and theme changes preserve the warning', async ({ lab }, info) => {
  test.setTimeout(90000);
  const { page, worker } = lab;
  // The disconnected catalog now fits without scrolling. Exercise Page Down with real instructions.
  await lab.connect();
  const trigger = page.getByRole('button', { name: /MCP Settings -/ });
  await trigger.press('Enter');
  const toggle = page.getByRole('checkbox', { name: 'Command Guardrail' });
  await expect(toggle).not.toBeChecked();
  const warning = page.getByText(/Manual approval is off/);
  await expect(warning).toBeVisible();
  await expect(page.locator('.mcp-close-button')).toBeFocused();
  for (const id of ['mcp-toggle', 'auto-execute-toggle', 'command-guardrail-toggle']) {
    await page.keyboard.press('Tab');
    await expect(page.locator('#' + id)).toBeFocused();
  }
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  await expect(toggle).toBeFocused();
  const shot = (name: string) => page.screenshot({ path: info.outputPath(name + '.png'), animations: 'disabled' });
  await shot('keyboard-focus');
  await expect(page.locator('#command-guardrail-toggle + .mcp-toggle-slider')).toHaveCSS('outline-style', 'solid');
  await page.keyboard.press('Space');
  await expect(toggle).toBeChecked();
  await expect(warning).toHaveCount(0);
  await expect(toggle).toBeEnabled();
  await toggle.press('Space');
  await page.getByRole('button', { name: 'Disable guardrail' }).click();
  await expect(warning).toBeVisible();
  const tabId = await worker.evaluate(async () => (await chrome.tabs.query({ url: 'https://chatgpt.com/*' }))[0].id!);
  const sizes = process.env.DW_MATRIX
    ? [
        [1280, 720],
        [1366, 768],
        [1440, 900],
        [1920, 1080],
      ]
    : [[1280, 720]];
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    for (const zoom of process.env.DW_MATRIX ? [0.8, 1, 1.25, 1.5, 2] : [1, 2]) {
      await worker.evaluate(({ tabId, zoom }) => chrome.tabs.setZoom(tabId, zoom), { tabId, zoom });
      await expect.poll(() => page.evaluate(() => innerWidth)).toBeCloseTo(width / zoom, -1);
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme });
        await page.evaluate(dark => {
          document.body.style.backgroundColor = dark ? '#181818' : '#fff';
          document.body.style.color = dark ? '#fff' : '#181818';
        }, colorScheme === 'dark');
        await expect(page.locator('html')).toHaveAttribute('data-ma-theme', colorScheme);
        await expect(toggle).not.toBeChecked();
        const name = [width, height, zoom, colorScheme].join('-');
        await shot(name);
        const metrics = await warning.evaluate(el => {
          const rect = el.getBoundingClientRect();
          const panel = el.closest('.mcp-popover')!.getBoundingClientRect();
          const inside = (r: DOMRect) => r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight;
          const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
          return {
            viewport: [innerWidth, innerHeight],
            panel: inside(panel),
            warning: inside(rect) && el.contains(hit),
          };
        });
        appendFileSync(info.outputPath('geometry.jsonl'), JSON.stringify({ name, ...metrics }) + '\n');
        expect.soft(metrics, name).toMatchObject({ panel: true, warning: true });
      }
    }
  }
  await worker.evaluate(id => chrome.tabs.setZoom(id, 1), tabId);
  await toggle.press('Space');
  await expect(toggle).toBeChecked();
  await expect(warning).toHaveCount(0);
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  const instructions = page.getByRole('region', { name: 'Instructions' });
  await expect.poll(() => instructions.evaluate(el => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0);
  await instructions.press('PageDown');
  await expect.poll(() => instructions.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  expect(lab.calls()).toEqual([]);
});

test.describe('fresh install defaults', () => {
  test.use({ automation: { freshDefaults: true } });

  test('hides sidebar and turns off all autos and command guardrail by default', async ({ lab }, info) => {
    const { page } = lab;
    const trigger = page.getByRole('button', { name: /MCP Settings -/ });
    await expect(trigger).toBeVisible();
    await expect(page.locator('#mcp-sidebar-shadow-host')).not.toBeVisible();

    await trigger.click();
    await expect(page.getByRole('checkbox', { name: 'Auto Attach' })).not.toBeChecked();
    await expect(page.getByRole('checkbox', { name: 'Auto Submit' })).not.toBeChecked();
    await expect(page.getByRole('checkbox', { name: 'Auto Execute' })).not.toBeChecked();
    await expect(page.getByRole('checkbox', { name: 'Command Guardrail' })).not.toBeChecked();
    await expect(page.getByText(/Manual approval is off/)).toBeVisible();
    await page.screenshot({ path: info.outputPath('fresh-defaults-popover.png'), animations: 'disabled' });

    if (!isFirefox) {
      const cdp = await page.context().newCDPSession(page);
      const contextIds: number[] = [];
      cdp.on('Runtime.executionContextCreated', ({ context }) => {
        if (context.origin.startsWith('chrome-extension://')) contextIds.push(context.id);
      });
      await cdp.send('Runtime.enable');
      let autoDiscovery: unknown;
      for (const contextId of contextIds) {
        const res = await cdp.send('Runtime.evaluate', {
          contextId,
          expression: 'window.__mcpAutomationState?.autoDiscovery',
          returnByValue: true,
        });
        if (typeof res.result.value === 'boolean') autoDiscovery = res.result.value;
      }
      await cdp.detach();
      expect(autoDiscovery).toBe(false);
    }

    await page.locator('.mcp-close-button').click();
    await trigger.hover();
    const showSidebar = page.getByRole('button', { name: /Show Sidebar/i });
    await expect(showSidebar).toBeVisible();
    await showSidebar.click();
    await expect(
      page
        .getByTitle('Server settings', { exact: true })
        .or(page.getByTitle('Expand sidebar', { exact: true }))
        .filter({ visible: true }),
    ).toBeVisible();
  });
});
