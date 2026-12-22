import { expect, type Locator, type Page } from '@playwright/test';
import { call, restartWorker, test, turn } from './fixture';

type Rect = { x: number; y: number; width: number; height: number };

function rectsOverlap(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

function rectInside(inner: Rect, outer: Rect, tolerance = 1): boolean {
  return (
    inner.x >= outer.x - tolerance &&
    inner.y >= outer.y - tolerance &&
    inner.x + inner.width <= outer.x + outer.width + tolerance &&
    inner.y + inner.height <= outer.y + outer.height + tolerance
  );
}

async function openHoverItem(page: Page, name: string | RegExp): Promise<Locator> {
  const item = page.getByRole('button', { name, exact: typeof name === 'string' });
  if (await item.isVisible()) return item;
  const trigger = page.getByRole('button', { name: /MCP Settings -/ });
  await expect(trigger).toBeVisible({ timeout: 5_000 });
  await trigger.hover({ timeout: 5_000 });
  await expect(item).toBeVisible({ timeout: 5_000 });
  return item;
}

test('card risk badges, lifecycle pill, and single role=status', async ({ lab }, info) => {
  const { page } = lab;
  await lab.connect();

  const card = await turn(page, call('echo', 1, 'hello step4a'));
  const badge = card.locator('.dw-risk-badge');
  const pill = card.locator('.dw-lifecycle-pill');

  await expect(badge).toBeVisible();
  await expect(badge).toContainText('Read-only');
  await expect(pill).toBeVisible();
  await expect(pill).toContainText('Ready');
  await expect(card.getByRole('status')).toHaveCount(1);

  await card.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(pill).toContainText(/Completed\s*\(\d+(?:\.\d+)?s\)/);
  await expect(card.getByRole('status')).toHaveCount(1);
  await expect(card.getByRole('status')).toHaveText('sample.echo finished');

  await page.screenshot({ path: info.outputPath('step4a-card-light.png'), animations: 'disabled' });

  await page.emulateMedia({ colorScheme: 'dark' });
  await page.evaluate(() => {
    document.documentElement.classList.add('dark');
    document.body.style.backgroundColor = '#181818';
    document.body.style.color = '#fff';
  });
  await expect(card).toHaveClass(/theme-dark/);
  await expect(page.locator('html')).toHaveAttribute('data-ma-theme', 'dark');
  await page.screenshot({ path: info.outputPath('step4a-card-dark.png'), animations: 'disabled' });
});

test.describe('auto-execute countdown bar & cancel', () => {
  // fixture.ts does not expose autoExecuteDelay on Automation, so we seed delay=3 via worker storage below.
  test.use({ automation: { autoExecute: true } });

  test('auto-execute countdown bar & Cancel stops execution', async ({ lab }, info) => {
    const { page, worker } = lab;

    await worker.evaluate(async () => {
      const delays = { autoExecuteDelay: 3, autoInsertDelay: 0, autoSubmitDelay: 0 };
      const existing = await chrome.storage.local.get('dreamwalk-ui-store');
      const rawStore = existing['dreamwalk-ui-store'];
      const parsed = typeof rawStore === 'string' ? JSON.parse(rawStore) : { version: 0, state: {} };
      parsed.state = {
        ...parsed.state,
        preferences: {
          ...parsed.state?.preferences,
          autoExecute: true,
          ...delays,
        },
      };
      await chrome.storage.local.set({
        mcpDelaySettings: JSON.stringify(delays),
        'dreamwalk-ui-store': JSON.stringify(parsed),
      });
    });

    await page.reload();
    const expand = page.getByTitle('Expand sidebar', { exact: true });
    const settings = page.getByTitle('Server settings', { exact: true });
    await expect(expand.or(settings).filter({ visible: true })).toBeVisible();
    if (await expand.isVisible()) await expand.click();

    await lab.connect();

    // Arm the session via a real manual Run click so the next turn triggers auto-execute countdown.
    const armCard = await turn(page, call('echo', 999, 'arm-session'));
    await armCard.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(armCard.getByRole('status')).toHaveText('sample.echo finished');

    const card = await turn(page, call('echo', 1, 'should-be-cancelled'));
    const bar = card.locator('.dw-countdown-bar');
    const progress = bar.locator('progress.dw-countdown-progress');
    const cancelBtn = bar.getByRole('button', { name: 'Cancel', exact: true });

    await expect(bar).toBeVisible({ timeout: 3_000 });
    await expect(progress).toBeVisible();
    await expect(cancelBtn).toBeVisible();
    await page.screenshot({ path: info.outputPath('step4a-countdown.png'), animations: 'disabled' });

    await cancelBtn.click();
    await expect(bar).toHaveCount(0);
    await expect(card.locator('.dw-lifecycle-pill')).toContainText('Cancelled');
    await page.waitForTimeout(800);
    expect(lab.calls().filter(c => c.args.message !== 'arm-session')).toEqual([]);

    await page.screenshot({ path: info.outputPath('step4a-cancelled.png'), animations: 'disabled' });
  });
});

test.describe('self-sufficient popover status bar', () => {
  test.use({ automation: { sidebarVisible: false } });

  test('self-sufficient MCP popover status bar & narrow viewport', async ({ lab }, info) => {
    const { page } = lab;
    const pageErrors: string[] = [];
    page.on('pageerror', err => pageErrors.push(err.message));

    const endpoint = await lab.startProxy();
    await lab.worker.evaluate(async (url: string) => {
      await chrome.storage.local.set({ mcpServerUrl: url, mcpConnectionType: 'sse' });
    }, endpoint);
    await restartWorker(page, lab.worker);
    await page.reload();

    const configureBtn = await openHoverItem(page, 'Configure');
    await configureBtn.click();

    const popover = page.locator('#mcp-popover-portal .mcp-popover');
    await expect(popover).toBeVisible({ timeout: 5_000 });

    const statusBar = popover.locator('.dw-popover-status');
    await expect(statusBar).toBeVisible({ timeout: 10_000 });
    await expect(statusBar).toContainText(/\bConnected\b/i, { timeout: 10_000 });
    await expect(statusBar).toContainText(/\d+\s*tools?/i);

    const closeBtn = popover.locator('.mcp-close-button');
    const reconnectBtn = statusBar.getByRole('button', { name: 'Reconnect', exact: true });
    const traceBtn = statusBar.getByRole('button', { name: 'Trace', exact: true });
    const showSidebarBtn = statusBar.getByRole('button', { name: /Show Sidebar/i });

    for (const btn of [reconnectBtn, traceBtn, showSidebarBtn]) {
      await expect(btn).toBeVisible();
    }

    const assertNoOverlapOrClip = async () => {
      const popoverRect = (await popover.boundingBox())!;
      const closeRect = (await closeBtn.boundingBox())!;
      const btnRects: Array<{ name: string; rect: Rect }> = [];
      for (const [name, loc] of [
        ['Reconnect', reconnectBtn],
        ['Trace', traceBtn],
        ['Show Sidebar', showSidebarBtn],
      ] as const) {
        const rect = (await loc.boundingBox())!;
        expect(rectInside(rect, popoverRect), `${name} clipped outside popover`).toBe(true);
        expect(rectsOverlap(rect, closeRect), `${name} overlaps close button`).toBe(false);
        btnRects.push({ name, rect });
      }
      for (let i = 0; i < btnRects.length; i++) {
        for (let j = i + 1; j < btnRects.length; j++) {
          expect(
            rectsOverlap(btnRects[i]!.rect, btnRects[j]!.rect),
            `${btnRects[i]!.name} overlaps ${btnRects[j]!.name}`,
          ).toBe(false);
        }
      }
    };

    await assertNoOverlapOrClip();
    await page.screenshot({ path: info.outputPath('step4a-popover.png'), animations: 'disabled' });

    await page.setViewportSize({ width: 900, height: 800 });
    if (!(await popover.isVisible())) {
      await (await openHoverItem(page, 'Configure')).click();
      await expect(popover).toBeVisible({ timeout: 5_000 });
    }
    for (const btn of [reconnectBtn, traceBtn, showSidebarBtn]) {
      await expect(btn).toBeVisible();
    }
    await assertNoOverlapOrClip();
    await page.screenshot({ path: info.outputPath('step4a-popover-narrow.png'), animations: 'disabled' });

    const newPagePromise = page
      .context()
      .waitForEvent('page', { timeout: 3_000 })
      .catch(() => null);
    await traceBtn.click();
    const openedPage = await newPagePromise;
    if (openedPage) {
      await expect(openedPage).toHaveURL(/trace\.html/i);
      await openedPage.close();
    }
    expect(pageErrors).toEqual([]);
  });
});
