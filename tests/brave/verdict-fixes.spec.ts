import { expect } from '@playwright/test';
import { test } from './fixture';

test('MCP hover overlay stays inside viewport and does not overlap trigger at 1280x720', async ({ lab }, info) => {
  const { page } = lab;
  await page.setViewportSize({ width: 1280, height: 720 });

  const trigger = page.getByRole('button', { name: /MCP Settings -/ });
  await expect(trigger).toBeVisible();
  await trigger.hover();

  const overlay = page.locator('.mcp-hover-overlay.visible');
  await expect(overlay).toBeVisible();

  const buttonBox = await trigger.boundingBox();
  const overlayBox = await overlay.boundingBox();
  const viewport = await page.evaluate(() => ({ innerWidth: window.innerWidth, innerHeight: window.innerHeight }));

  await page.screenshot({ path: info.outputPath('hover-no-overlap.png'), animations: 'disabled' });

  expect(buttonBox).not.toBeNull();
  expect(overlayBox).not.toBeNull();
  const button = {
    top: buttonBox!.y,
    bottom: buttonBox!.y + buttonBox!.height,
    left: buttonBox!.x,
    right: buttonBox!.x + buttonBox!.width,
  };
  const ov = {
    top: overlayBox!.y,
    bottom: overlayBox!.y + overlayBox!.height,
    left: overlayBox!.x,
    right: overlayBox!.x + overlayBox!.width,
  };
  expect(ov.left).toBeGreaterThanOrEqual(0);
  expect(ov.right).toBeLessThanOrEqual(viewport.innerWidth);
  expect(ov.top).toBeGreaterThanOrEqual(0);
  expect(ov.bottom).toBeLessThanOrEqual(viewport.innerHeight);
  expect(ov.bottom <= button.top || ov.top >= button.bottom).toBe(true);
});

test('MCP hover overlay fits short 1280x360 viewport with all 5 hover buttons reachable', async ({ lab }, info) => {
  const { page } = lab;
  await page.setViewportSize({ width: 1280, height: 360 });

  const trigger = page.getByRole('button', { name: /MCP Settings -/ });
  await expect(trigger).toBeVisible();
  await trigger.hover();

  const overlay = page.locator('.mcp-hover-overlay.visible');
  await expect(overlay).toBeVisible();

  const metrics = await overlay.evaluate(el => {
    const o = el.getBoundingClientRect();
    return {
      innerHeight: window.innerHeight,
      top: o.top,
      bottom: o.bottom,
      buttonCount: el.querySelectorAll('button').length,
    };
  });

  await page.screenshot({ path: info.outputPath('hover-short-viewport.png'), animations: 'disabled' });

  expect(metrics.top).toBeGreaterThanOrEqual(0);
  expect(metrics.bottom).toBeLessThanOrEqual(metrics.innerHeight);
  expect(metrics.buttonCount).toBe(5);

  const buttons = overlay.locator('button');
  for (let i = 0; i < 5; i += 1) {
    const btn = buttons.nth(i);
    await btn.scrollIntoViewIfNeeded();
    await expect(btn).toBeVisible();
  }
});
