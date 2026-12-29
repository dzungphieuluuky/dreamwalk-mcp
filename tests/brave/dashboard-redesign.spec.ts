import { expect, type Page } from '@playwright/test';
import { createKnownTotalsFixture, QA_NOW, type QaMetricsSnapshot } from '../fixtures/dashboard-qa-fixture';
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

function createEmptySnapshot(): QaMetricsSnapshot {
  return {
    startedAt: QA_NOW - 10_000,
    now: QA_NOW,
    upstreams: [],
    tools: [],
    totals: {
      requests: 0,
      toolCalls: 0,
      errors: 0,
      toolErrors: 0,
      rpcErrors: 0,
      httpErrors: 0,
      policyBlocks: 0,
      errorRate: 0,
      inputChars: 0,
      outputChars: 0,
      inputTokensEst: 0,
      outputTokensEst: 0,
      llmOutputTokensEst: 0,
      totalTokensEst: 0,
      tokensSavedEst: 0,
    },
    latency: { avgMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0, combinedMaxMs: 0, count: 0 },
    ttft: {
      avgMs: 0,
      p50Ms: 0,
      p95Ms: 0,
      maxMs: 0,
      count: 0,
      latestMs: 0,
      latestTokensPerSec: 0,
      latestContextTokens: 0,
    },
    inFlight: [],
    buckets: [],
    events: [],
  };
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

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const channel = (value: number) => {
    const s = value / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(c1: [number, number, number], c2: [number, number, number]): number {
  const l1 = relativeLuminance(c1);
  const l2 = relativeLuminance(c2);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

test('Option A known-totals QA, salience, tabbed hover-scrub chart, drill-through, range pills, and multi-width screenshots', async ({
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
  await dashboard.goto(dashboardUrl);

  const requestsCard = kpiCard(dashboard, 'Requests');
  const errorRateCard = kpiCard(dashboard, 'Error rate');
  const execTimeCard = kpiCard(dashboard, 'Execution time');
  const ttftCard = kpiCard(dashboard, 'TTFT');
  const tokensCard = kpiCard(dashboard, 'Tokens');

  await expect(requestsCard).toContainText(/\b20\b/, { timeout: 10_000 });
  // Freeze snapshot so immediate SSE stream completion does not trigger reconnect churn during QA checks.
  const pauseBtn = dashboard.getByRole('button', { name: 'Pause', exact: true });
  if (await pauseBtn.isVisible()) {
    await pauseBtn.click();
  }

  // Exact Known-Totals KPI assertions.
  await expect(requestsCard).toContainText(/\b20\b/);
  await expect(errorRateCard).toContainText('15.0%');
  await expect(execTimeCard).toContainText('2.4 s');
  await expect(ttftCard).toContainText('1.85 s');
  await expect(tokensCard).toContainText('~2k');
  await expect(tokensCard).toContainText('1.5k saved');

  // Attention strip salience.
  const attentionStrip = dashboard.locator('[data-testid="attention-strip"]');
  await expect(attentionStrip).toBeVisible();
  const attentionText = await attentionStrip.innerText();
  expect(attentionText).toContain('broken-mcp');
  expect(attentionText).toContain('15.0%');
  expect(attentionText).toContain('sample.flaky');
  expect(attentionText).toMatch(/slow\s+ttft/i);
  expect(attentionText).toContain('sample.slow');
  expect(attentionText).not.toContain('sample.tiny');
  expect(attentionText).not.toContain('dreamwalk');

  // 3 px tool share bars inside #tools-table.
  const toolsTable = dashboard.locator('#tools-table');
  const fastRow = toolsTable.locator('tbody tr', { hasText: 'sample.fast' });
  const tinyRow = toolsTable.locator('tbody tr', { hasText: 'sample.tiny' });
  const fastBar = fastRow.locator('[data-share-bar]').first();
  const tinyBar = tinyRow.locator('[data-share-bar]').first();
  await expect(fastBar).toBeVisible();
  await expect(tinyBar).toBeVisible();
  const fastBarBox = await fastBar.boundingBox();
  const tinyBarBox = await tinyBar.boundingBox();
  expect(fastBarBox).not.toBeNull();
  expect(tinyBarBox).not.toBeNull();
  expect(fastBarBox?.width ?? 0).toBeGreaterThan(tinyBarBox?.width ?? 0);

  // 1-click drill-through from tool row to activity list and clearable chip.
  const activityRegion = dashboard.getByRole('region', { name: /activity/i });
  const flakyRow = toolsTable.locator('tbody tr', { hasText: 'sample.flaky' });
  await flakyRow.click();
  await expect(activityRegion).toContainText('sample.flaky');
  await expect(activityRegion).not.toContainText('sample.fast');
  const filterChip = dashboard.locator('button', { hasText: 'sample.flaky' }).first();
  await expect(filterChip).toBeVisible();
  await filterChip.click();
  await expect(activityRegion).toContainText('sample.fast');

  // Tabbed interactive chart: Requests -> Latency -> Tokens + hover tooltip.
  const chartTabs = ['Requests', 'Latency', 'Tokens'] as const;
  for (const tabLabel of chartTabs) {
    const tab = dashboard.getByRole('tab', { name: tabLabel, exact: true });
    await tab.click();
    await expect(tab).toHaveAttribute('aria-selected', 'true');

    const chartSvg = dashboard.locator('.chart-panel svg, [data-testid="chart-panel"] svg').first();
    await expect(chartSvg).toBeVisible();
    await expect(chartSvg.locator('text').first()).toBeVisible();

    const box = await chartSvg.boundingBox();
    expect(box).not.toBeNull();
    if (box) {
      await dashboard.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.5);
    }
    const tooltip = dashboard.locator('[data-testid="chart-tooltip"]');
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText(/\d/);
  }

  // Time range pills: 1m -> 5m -> Session.
  await dashboard.getByRole('button', { name: '1m', exact: true }).click();
  await expect(requestsCard).toContainText(/\b12\b/);
  await dashboard.getByRole('button', { name: '5m', exact: true }).click();
  await expect(requestsCard).toContainText(/\b20\b/);
  await dashboard.getByRole('button', { name: 'Session', exact: true }).click();
  await expect(requestsCard).toContainText(/\b20\b/);

  // Wordless audit.
  const bodyText = await dashboard.evaluate(() => document.body.innerText);
  expect(bodyText.toLowerCase()).not.toContain('live observability');
  expect(bodyText).not.toContain('ChatGPTAdapter · ChatGPTAdapter');

  // Multi-width screenshots and overflow checks.
  const checkOverflowAndShot = async (
    viewport: { width: number; height: number },
    scheme: 'light' | 'dark',
    filename: string,
    reducedMotion: 'no-preference' | 'reduce' = 'no-preference',
  ) => {
    await dashboard.setViewportSize(viewport);
    await dashboard.emulateMedia({ colorScheme: scheme, reducedMotion });
    const overflow = await dashboard.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);
    await dashboard.screenshot({ path: info.outputPath(filename), fullPage: true });
  };

  await checkOverflowAndShot({ width: 1440, height: 900 }, 'light', 'option-a-1440-light.png');
  await checkOverflowAndShot({ width: 1440, height: 900 }, 'dark', 'option-a-1440-dark.png');
  await checkOverflowAndShot({ width: 900, height: 900 }, 'light', 'option-a-900-light.png');
  await checkOverflowAndShot({ width: 375, height: 812 }, 'light', 'option-a-375-light.png', 'reduce');

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('Loading skeleton, empty honest em-dashes, and stale snapshot preservation', async ({ lab }) => {
  await lab.connect('sse');
  const dashboardUrl = new URL('/dashboard', lab.origin).href;
  const fixture = createKnownTotalsFixture();
  const emptySnapshot = createEmptySnapshot();

  // 1) Loading skeleton shown before delayed snapshot arrives, then removed.
  const loadingPage = await lab.page.context().newPage();
  await loadingPage.route(
    url => url.origin === lab.origin && (url.pathname === '/metrics/stream' || url.pathname === '/metrics'),
    async route => {
      await new Promise(resolveDelay => setTimeout(resolveDelay, 400));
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
  await loadingPage.goto(dashboardUrl, { waitUntil: 'domcontentloaded' });
  const skeleton = loadingPage.locator('.skeleton, [data-loading="true"]').first();
  await expect(skeleton).toBeVisible({ timeout: 2_000 });
  await expect(kpiCard(loadingPage, 'Requests')).toContainText(/\b20\b/, { timeout: 10_000 });
  await expect(loadingPage.locator('.skeleton, [data-loading="true"]')).toHaveCount(0);
  await loadingPage.close();

  // 2) Empty snapshot displays honest em-dashes and hides attention strip.
  const emptyPage = await lab.page.context().newPage();
  await emptyPage.route(
    url => url.origin === lab.origin && (url.pathname === '/metrics/stream' || url.pathname === '/metrics'),
    async route => {
      const reqUrl = new URL(route.request().url());
      if (reqUrl.pathname === '/metrics/stream') {
        await route.fulfill({
          status: 200,
          contentType: 'text/event-stream',
          headers: { 'Cache-Control': 'no-cache' },
          body: sseSnapshotBody(emptySnapshot),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(emptySnapshot),
      });
    },
  );
  await emptyPage.goto(dashboardUrl);
  await expect(kpiCard(emptyPage, 'Requests')).toContainText(/\b0\b/, { timeout: 10_000 });
  const emptyPauseBtn = emptyPage.getByRole('button', { name: 'Pause', exact: true });
  if (await emptyPauseBtn.isVisible()) {
    await emptyPauseBtn.click();
  }
  await expect(kpiCard(emptyPage, 'Error rate')).toContainText('—');
  await expect(kpiCard(emptyPage, 'Execution time')).toContainText('—');
  await expect(kpiCard(emptyPage, 'TTFT')).toContainText('—');
  await expect(emptyPage.locator('[data-testid="attention-strip"]')).toBeHidden();
  await emptyPage.close();

  // 3) Stale snapshot preserved when stream disconnects/reconnects.
  const stalePage = await lab.page.context().newPage();
  let streamHits = 0;
  await stalePage.route(
    url => url.origin === lab.origin && (url.pathname === '/metrics/stream' || url.pathname === '/metrics'),
    async route => {
      const reqUrl = new URL(route.request().url());
      if (reqUrl.pathname === '/metrics/stream') {
        streamHits += 1;
        if (streamHits === 1) {
          await route.fulfill({
            status: 200,
            contentType: 'text/event-stream',
            headers: { 'Cache-Control': 'no-cache' },
            body: sseSnapshotBody(fixture),
          });
          return;
        }
        await route.abort('connectionreset');
        return;
      }
      await route.abort('connectionreset');
    },
  );
  await stalePage.goto(dashboardUrl);
  await expect(kpiCard(stalePage, 'Requests')).toContainText(/\b20\b/, { timeout: 10_000 });
  await expect(stalePage.locator('main')).toHaveAttribute('data-stale', 'true', { timeout: 10_000 });
  await expect(kpiCard(stalePage, 'Requests')).toContainText(/\b20\b/);
  await expect(stalePage.locator('#live-status-text, [role="status"]').first()).toContainText(/reconnecting/i);
  await stalePage.close();
});

test('Chrome Side Panel balanced 2x2 + full-width Tokens layout, share bars, filtering, and zero dark-mode flash', async ({
  lab,
}, info) => {
  await lab.connect('sse');
  const resetResponse = await fetch(new URL('/metrics/reset', lab.origin), { method: 'POST' });
  expect(resetResponse.ok).toBe(true);

  await lab.page.bringToFront();
  const echoCard = await turn(lab.page, call('echo', 1, 'echo-step2'));
  await echoCard.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(echoCard.getByRole('status')).toHaveText('sample.echo finished');

  const failCard = await turn(lab.page, call('fail', 2, 'fail-step2'));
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

  // Tokens KPI card spans full width (balanced 2x2 + full-width bottom card).
  const requestsBox = await kpiCard(panel, 'Requests').boundingBox();
  const tokensBox = await kpiCard(panel, 'Tokens').boundingBox();
  expect(requestsBox).not.toBeNull();
  expect(tokensBox).not.toBeNull();
  expect(tokensBox?.width ?? 0).toBeGreaterThan((requestsBox?.width ?? 1) * 1.5);

  // Share bars exist on tool rows and clicking a tool row filters Recent activity with a clearable chip.
  const shareBars = panel.locator('[data-share-bar]');
  await expect(shareBars.first()).toBeVisible();
  expect(await shareBars.count()).toBeGreaterThanOrEqual(2);

  const activitySection = panel.locator('section', {
    has: panel.getByRole('heading', { name: 'Recent activity', exact: true }),
  });
  await panel.locator('tr, button, [role="button"]', { hasText: 'sample.fail' }).first().click();
  await expect(activitySection).toContainText('sample.fail');
  await expect(activitySection).not.toContainText('sample.echo');

  const clearChip = panel.locator('button', { hasText: /sample\.fail|clear/i }).first();
  await expect(clearChip).toBeVisible();
  await clearChip.click();
  await expect(activitySection).toContainText('sample.echo');

  // Light screenshot first, then emulate dark and IMMEDIATELY capture + verify button contrast.
  await panel.screenshot({ path: info.outputPath('sidepanel-redesign-light.png'), fullPage: true });
  await panel.emulateMedia({ colorScheme: 'dark' });
  await panel.screenshot({ path: info.outputPath('sidepanel-redesign-dark.png'), fullPage: true });

  const buttonColors = await panel.getByRole('button', { name: 'Open Dashboard', exact: true }).evaluate(el => {
    const style = getComputedStyle(el);
    return { backgroundColor: style.backgroundColor, color: style.color };
  });
  const bgRgb = parseRgb(buttonColors.backgroundColor);
  const fgRgb = parseRgb(buttonColors.color);
  expect(bgRgb).not.toBeNull();
  expect(fgRgb).not.toBeNull();
  if (bgRgb && fgRgb) {
    expect(contrastRatio(bgRgb, fgRgb)).toBeGreaterThanOrEqual(4.5);
  }

  // Zero horizontal overflow at 360x780 and 400x840 at 200% zoom.
  expect(await panel.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(
    true,
  );
  await panel.setViewportSize({ width: 400, height: 840 });
  await panel.evaluate(() => {
    document.body.style.zoom = '2';
  });
  expect(await panel.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(
    true,
  );

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});
