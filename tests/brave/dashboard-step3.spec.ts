import { expect, type Page } from '@playwright/test';
import { createKnownTotalsFixture, type QaMetricsSnapshot } from '../fixtures/dashboard-qa-fixture';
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

function sseSnapshotBody(snapshot: QaMetricsSnapshot): string {
  return `event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`;
}

function kpiCard(page: Page, label: string) {
  return page.getByText(label, { exact: true }).locator('..');
}

function parseRgb(color: string): [number, number, number] | null {
  const match = /rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)/.exec(color);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

test('Step 3 dashboard polish: in-flight strip, expandable activity detail, data-tone cells, neutral ticks, KPI tooltips, tab keyboard nav, and responsive chart width', async ({
  lab,
}, info) => {
  await lab.connect('sse');
  const fixture = createKnownTotalsFixture();
  const dashboardUrl = new URL('/dashboard', lab.origin).href;
  const dashboard = await lab.page.context().newPage();
  const { pageErrors, consoleErrors } = trackErrors(dashboard);

  await dashboard.route(
    url => url.origin === lab.origin && (url.pathname === '/metrics/stream' || url.pathname === '/metrics'),
    async route => {
      const reqUrl = new URL(route.request().url());
      if (reqUrl.pathname === '/metrics/stream') {
        await route.fulfill({
          status: 200,
          contentType: 'text/event-stream',
          headers: { 'Cache-Control': 'no-cache' },
          body: sseSnapshotBody(fixture),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(fixture),
      });
    },
  );

  await dashboard.setViewportSize({ width: 1440, height: 900 });
  await dashboard.emulateMedia({ colorScheme: 'light' });
  await dashboard.goto(dashboardUrl);

  const requestsCard = kpiCard(dashboard, 'Requests');
  await expect(requestsCard).toContainText(/\b20\b/, { timeout: 10_000 });

  const pauseBtn = dashboard.getByRole('button', { name: 'Pause', exact: true });
  if (await pauseBtn.isVisible()) {
    await pauseBtn.click();
  }

  // Dedicated in-flight strip with stalled call sample.slow (15 s).
  const inflightStrip = dashboard.locator('[data-testid="inflight-strip"]');
  await expect(inflightStrip).toBeVisible();
  await expect(inflightStrip).toContainText('sample.slow');
  await expect(inflightStrip).toContainText(/stalled/i);
  await expect(inflightStrip).toContainText('15 s');

  // Clicking "View in-flight" highlights or focuses the in-flight strip/item.
  await dashboard.getByRole('button', { name: 'View in-flight', exact: true }).click();
  const highlighted = inflightStrip.locator('[data-highlighted="true"]');
  const stripHighlighted = (await inflightStrip.getAttribute('data-highlighted')) === 'true';
  const itemHighlighted = (await highlighted.count()) > 0;
  const stripHasFocus = await inflightStrip.evaluate(
    el => el === document.activeElement || el.contains(document.activeElement),
  );
  expect(stripHighlighted || itemHighlighted || stripHasFocus).toBe(true);

  // Activity row expands inline detail on click and collapses on Escape.
  const activityList = dashboard.locator('#activity-list');
  const flakyEventRow = activityList.locator('.activity-row', { hasText: 'sample.flaky' }).first();
  await flakyEventRow.click();
  const activityDetail = dashboard.locator('[data-testid="activity-detail"]');
  await expect(activityDetail).toBeVisible();
  await expect(activityDetail).toContainText('TOOL_ERROR');
  await expect(activityDetail).toContainText('sample.flaky');
  await dashboard.keyboard.press('Escape');
  await expect(activityDetail).toBeHidden();

  // Semantic data-tone attributes on #tools-table Error and p95 cells.
  const toolsTable = dashboard.locator('#tools-table');
  const flakyRow = toolsTable.locator('tbody tr', { hasText: 'sample.flaky' });
  const tinyRow = toolsTable.locator('tbody tr', { hasText: 'sample.tiny' });
  const fastRow = toolsTable.locator('tbody tr', { hasText: 'sample.fast' });
  // Columns: Tool(0), Calls(1), Error(2), Avg(3), p95(4), Est. tokens(5)
  await expect(flakyRow.locator('td').nth(2)).toHaveAttribute('data-tone', 'error');
  await expect(flakyRow.locator('td').nth(4)).toHaveAttribute('data-tone', 'warn');
  await expect(tinyRow.locator('td').nth(2)).toHaveAttribute('data-tone', 'muted');
  await expect(fastRow.locator('td').nth(2)).toHaveAttribute('data-tone', 'muted');

  // Compact saved token label in #activity-list.
  const activityText = await activityList.innerText();
  expect(activityText).toContain('1.5k saved');
  expect(activityText).not.toContain('1500t saved');

  // Neutral grey ticks for healthy upstream; down state for broken-mcp.
  const upstreamsList = dashboard.locator('#upstreams-list');
  const dreamwalkTick = upstreamsList
    .locator('.upstream-row', { hasText: 'dreamwalk' })
    .locator('[data-state="up"]')
    .first();
  await expect(dreamwalkTick).toBeVisible();
  const tickFill = await dreamwalkTick.evaluate(el => getComputedStyle(el).fill);
  const tickRgb = parseRgb(tickFill);
  expect(tickRgb).not.toBeNull();
  if (tickRgb) {
    const [r, g, b] = tickRgb;
    expect(g - r).toBeLessThanOrEqual(30);
    expect(g - b).toBeLessThanOrEqual(30);
  }
  const brokenDownTick = upstreamsList
    .locator('.upstream-row', { hasText: 'broken-mcp' })
    .locator('[data-state="down"]')
    .first();
  await expect(brokenDownTick).toBeVisible();

  // KPI card title tooltips with raw counts.
  const tokensTitle = await kpiCard(dashboard, 'Tokens').getAttribute('title');
  expect(tokensTitle ?? '').toContain('2,000');
  expect(tokensTitle ?? '').toContain('1,500');
  const errorRateTitle = await kpiCard(dashboard, 'Error rate').getAttribute('title');
  expect(errorRateTitle ?? '').toContain('3');
  expect(errorRateTitle ?? '').toContain('20');

  // Chart tablist keyboard navigation.
  const requestsTab = dashboard.getByRole('tab', { name: 'Requests', exact: true });
  const latencyTab = dashboard.getByRole('tab', { name: 'Latency', exact: true });
  const tokensTab = dashboard.getByRole('tab', { name: 'Tokens', exact: true });
  await requestsTab.focus();
  await dashboard.keyboard.press('ArrowRight');
  await expect(latencyTab).toHaveAttribute('aria-selected', 'true');
  await dashboard.keyboard.press('End');
  await expect(tokensTab).toHaveAttribute('aria-selected', 'true');

  // Capture 1440 light and dark screenshots with overflow checks.
  const checkOverflow = async () => {
    const overflow = await dashboard.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);
  };

  await checkOverflow();
  await dashboard.screenshot({ path: info.outputPath('step3-1440-light.png'), fullPage: true });

  await dashboard.locator('#btn-theme').click();
  await dashboard.emulateMedia({ colorScheme: 'dark' });
  await checkOverflow();
  await dashboard.screenshot({ path: info.outputPath('step3-1440-dark.png'), fullPage: true });

  // Switch back to light at 900x900 and verify chart fills container width.
  await dashboard.locator('#btn-theme').click();
  await dashboard.emulateMedia({ colorScheme: 'light' });
  await dashboard.setViewportSize({ width: 900, height: 900 });
  const chartBody = dashboard.locator('#chart-container');
  const chartSvg = chartBody.locator('svg').first();
  await expect(chartSvg).toBeVisible();
  const bodyBox = await chartBody.boundingBox();
  const svgBox = await chartSvg.boundingBox();
  expect(bodyBox).not.toBeNull();
  expect(svgBox).not.toBeNull();
  expect((svgBox?.width ?? 0) / (bodyBox?.width ?? 1)).toBeGreaterThanOrEqual(0.9);

  await checkOverflow();
  await dashboard.screenshot({ path: info.outputPath('step3-900-light.png'), fullPage: true });

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('Step 3 sidepanel polish: honest empty TTFT card, sub-ms fast RPC duration, and screenshots', async ({
  lab,
}, info) => {
  await lab.connect('sse');
  const resetResponse = await fetch(new URL('/metrics/reset', lab.origin), { method: 'POST' });
  expect(resetResponse.ok).toBe(true);

  await lab.page.bringToFront();
  const echoCard = await turn(lab.page, call('echo', 1, 'echo-step3'));
  await echoCard.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(echoCard.getByRole('status')).toHaveText('sample.echo finished');

  const failCard = await turn(lab.page, call('fail', 2, 'fail-step3'));
  await failCard.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(failCard.getByRole('status')).toHaveText('sample.fail failed');

  const panel = await lab.page.context().newPage();
  const { pageErrors, consoleErrors } = trackErrors(panel);
  await panel.setViewportSize({ width: 360, height: 780 });
  await panel.emulateMedia({ colorScheme: 'light' });
  await panel.goto(new URL('/options/trace.html', lab.worker.url()).href);

  await panel.getByRole('tab', { name: 'Metrics', exact: true }).click();
  await expect(panel.getByText('Live', { exact: true })).toBeVisible({ timeout: 10_000 });
  await expect(panel.getByText('sample.echo').first()).toBeVisible({ timeout: 10_000 });
  await expect(panel.getByText('sample.fail').first()).toBeVisible({ timeout: 10_000 });

  // Empty TTFT card shows a single em-dash and "no turns" sub-label (not stacked em-dashes).
  const ttftCard = kpiCard(panel, 'TTFT');
  await expect(ttftCard.locator('.mp-kpi-value')).toHaveText('—');
  await expect(ttftCard.locator('.mp-kpi-sub')).toContainText(/no turns/i);
  const ttftText = await ttftCard.innerText();
  expect((ttftText.match(/—/g) ?? []).length).toBe(1);

  // Fast ping/RPC row must not display "0 ms".
  const activitySection = panel.locator('section', {
    has: panel.getByRole('heading', { name: 'Recent activity', exact: true }),
  });
  const activityText = await activitySection.innerText();
  expect(activityText).not.toMatch(/\b0 ms\b/);

  const pingRow = activitySection.locator('li', { hasText: /ping|tools\/list|initialize/i }).first();
  if ((await pingRow.count()) > 0) {
    const pingText = await pingRow.innerText();
    expect(pingText).not.toMatch(/\b0 ms\b/);
    expect(pingText).toMatch(/<1 ms|\d+(?:\.\d+)?\s*(?:ms|s)/);
  }

  expect(await panel.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(
    true,
  );
  await panel.screenshot({ path: info.outputPath('step3-sidepanel-light.png'), fullPage: true });

  await panel.emulateMedia({ colorScheme: 'dark' });
  expect(await panel.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(
    true,
  );
  await panel.screenshot({ path: info.outputPath('step3-sidepanel-dark.png'), fullPage: true });

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
