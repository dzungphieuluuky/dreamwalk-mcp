import { expect, type Page } from '@playwright/test';
import { createKnownTotalsFixture, QA_NOW, type QaMetricsSnapshot } from '../fixtures/dashboard-qa-fixture';
import { call, test, turn } from './fixture';

function trackErrors(page: Page, allowHttpCodes: number[] = []) {
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on('pageerror', err => pageErrors.push(err.message));
  page.on('console', msg => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    const isAllowedHttp =
      allowHttpCodes.length > 0 &&
      text.includes('Failed to load resource') &&
      allowHttpCodes.some(code => text.includes(String(code)));
    if (!isAllowedHttp) consoleErrors.push(text);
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

async function checkNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);
}

function createTinyDataSnapshot(): QaMetricsSnapshot {
  return {
    startedAt: QA_NOW - 120_000,
    now: QA_NOW,
    upstreams: [
      {
        name: 'dreamwalk',
        connected: true,
        tools: 1,
        pending: 0,
        reconnectAttempts: 0,
        builtin: true,
        status: 'connected',
      },
    ],
    tools: [
      {
        name: 'sample.tiny',
        provider: 'sample',
        builtin: false,
        calls: 2,
        ok: 1,
        toolErrors: 1,
        rpcErrors: 0,
        errorRate: 0.5,
        totalDurationMs: 180,
        avgMs: 90,
        p50Ms: 85,
        p95Ms: 95,
        p99Ms: 95,
        maxMs: 95,
        inputChars: 180,
        outputChars: 360,
        inputTokensEst: 60,
        outputTokensEst: 120,
      },
    ],
    totals: {
      requests: 2,
      toolCalls: 2,
      errors: 1,
      toolErrors: 1,
      rpcErrors: 0,
      httpErrors: 0,
      policyBlocks: 0,
      errorRate: 0.5,
      inputChars: 180,
      outputChars: 360,
      inputTokensEst: 60,
      outputTokensEst: 120,
      llmOutputTokensEst: 0,
      totalTokensEst: 180,
      tokensSavedEst: 0,
    },
    latency: {
      avgMs: 90,
      p50Ms: 85,
      p95Ms: 95,
      p99Ms: 95,
      maxMs: 95,
      combinedMaxMs: 95,
      count: 2,
    },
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
    buckets: [
      {
        ts: QA_NOW - 90_000,
        requests: 2,
        toolCalls: 2,
        errors: 0,
        httpErrors: 0,
        latencySumMs: 180,
        latencyCount: 2,
        inputTokensEst: 60,
        outputTokensEst: 120,
        llmOutputTokensEst: 0,
        tokensSavedEst: 0,
        ttftSumMs: 0,
        ttftCount: 0,
      },
      {
        ts: QA_NOW - 30_000,
        requests: 2,
        toolCalls: 2,
        errors: 1,
        httpErrors: 0,
        latencySumMs: 180,
        latencyCount: 2,
        inputTokensEst: 60,
        outputTokensEst: 120,
        llmOutputTokensEst: 0,
        tokensSavedEst: 0,
        ttftSumMs: 0,
        ttftCount: 0,
      },
    ],
    events: [
      {
        ts: QA_NOW - 30_000,
        kind: 'tool',
        id: 1,
        method: 'tools/call',
        name: 'sample.tiny',
        provider: 'sample',
        builtin: false,
        status: 'tool_error',
        errorCode: 'TOOL_ERROR',
        exitCode: 1,
        durationMs: 95,
        inputChars: 90,
        outputChars: 180,
        inputTokensEst: 30,
        outputTokensEst: 60,
        site: 'chatgpt.com',
        adapter: 'ChatGPTAdapter',
        preview: '',
        reason: 'TOOL_ERROR',
      },
      {
        ts: QA_NOW - 20_000,
        kind: 'tool',
        id: 2,
        method: 'tools/call',
        name: 'sample.tiny',
        provider: 'sample',
        builtin: false,
        status: 'ok',
        durationMs: 85,
        inputChars: 90,
        outputChars: 180,
        inputTokensEst: 30,
        outputTokensEst: 60,
        site: 'chatgpt.com',
        adapter: 'ChatGPTAdapter',
        preview: '',
      },
    ],
  };
}

test('Step 4-6 dashboard comparison line, big-value tooltip, keyboard scrub, table drill-through, pause ARIA, and reduced motion', async ({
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

  await expect(kpiCard(dashboard, 'Requests')).toContainText(/\b20\b/, { timeout: 10_000 });

  // #btn-pause must not expose aria-pressed before or after toggling Pause/Resume (leave paused).
  const pauseBtn = dashboard.locator('#btn-pause');
  expect(await pauseBtn.getAttribute('aria-pressed')).toBeNull();
  await pauseBtn.click();
  await expect(pauseBtn).toHaveText('Resume');
  expect(await pauseBtn.getAttribute('aria-pressed')).toBeNull();
  await pauseBtn.click();
  await expect(pauseBtn).toHaveText('Pause');
  expect(await pauseBtn.getAttribute('aria-pressed')).toBeNull();
  await pauseBtn.click();
  await expect(pauseBtn).toHaveText('Resume');

  // Switch to 1m: comparison line & delta pill visible; hover shows big headline + Prev period.
  await dashboard.getByRole('button', { name: '1m', exact: true }).click();
  const chartSvg = dashboard.locator('#chart-container svg').first();
  await expect(chartSvg.locator('[data-testid="chart-prev-line"]')).toBeVisible();
  await expect(dashboard.locator('#kpi-requests-delta')).toBeVisible();

  const box = await chartSvg.boundingBox();
  expect(box).not.toBeNull();
  if (box) {
    await dashboard.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.5);
  }
  const tooltip = dashboard.locator('[data-testid="chart-tooltip"]');
  const headline = dashboard.locator('[data-testid="chart-tooltip-headline"]');
  await expect(tooltip).toBeVisible();
  await expect(headline).toBeVisible();
  await expect(tooltip).toContainText('Prev period');

  // Keyboard scrub: ArrowLeft, Home, End update visible tooltip; Escape hides it.
  await chartSvg.focus();
  await dashboard.keyboard.press('ArrowLeft');
  await expect(tooltip).toBeVisible();
  await expect(headline).toBeVisible();
  await dashboard.keyboard.press('Home');
  await expect(tooltip).toBeVisible();
  await expect(headline).toBeVisible();
  const homeHeadline = (await headline.innerText()).trim();
  const homeTip = (await tooltip.innerText()).trim();
  await dashboard.keyboard.press('End');
  await expect(tooltip).toBeVisible();
  await expect(headline).toBeVisible();
  const endHeadline = (await headline.innerText()).trim();
  const endTip = (await tooltip.innerText()).trim();
  expect(endHeadline !== homeHeadline || endTip !== homeTip).toBe(true);
  await dashboard.keyboard.press('Escape');
  await expect(tooltip).toBeHidden();

  // Table keyboard drill-through: Enter filters activity to sample.flaky; Escape clears.
  const activityList = dashboard.locator('#activity-list');
  const flakyBtn = dashboard.locator('#tools-table tbody tr', { hasText: 'sample.flaky' }).locator('.tool-filter-btn');
  await expect(flakyBtn).toBeVisible();
  await flakyBtn.focus();
  await dashboard.keyboard.press('Enter');
  await expect(flakyBtn).toHaveAttribute('aria-pressed', 'true');
  await expect(activityList).toContainText('sample.flaky');
  await expect(activityList).not.toContainText('sample.fast');
  await dashboard.keyboard.press('Escape');
  await expect(activityList).toContainText('sample.fast');
  await expect(flakyBtn).toHaveAttribute('aria-pressed', 'false');

  await checkNoHorizontalOverflow(dashboard);
  await dashboard.screenshot({ path: info.outputPath('step4-6-1440-1m-comparison-light.png'), fullPage: true });

  // Reduced motion + dark mode settled check.
  await dashboard.locator('#btn-theme').click();
  await dashboard.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  const runningAnimations = await dashboard.evaluate(() => document.getAnimations().length);
  expect(runningAnimations).toBe(0);
  await checkNoHorizontalOverflow(dashboard);
  await dashboard.screenshot({ path: info.outputPath('step4-6-1440-reduced-motion-dark.png'), fullPage: true });

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('Step 4-6 dashboard states: Loading, Stale, HTTP 500 Error + Retry, Auth 401, and Tiny Data', async ({
  lab,
}, info) => {
  await lab.connect('sse');
  const dashboardUrl = new URL('/dashboard', lab.origin).href;
  const fixture = createKnownTotalsFixture();
  const allPageErrors: string[] = [];
  const allConsoleErrors: string[] = [];

  const collectFrom = (page: Page, allowHttpCodes: number[] = []) => {
    const tracker = trackErrors(page, allowHttpCodes);
    return () => {
      allPageErrors.push(...tracker.pageErrors);
      allConsoleErrors.push(...tracker.consoleErrors);
    };
  };

  // 1) Loading state
  const loadingPage = await lab.page.context().newPage();
  const finishLoadingErrors = collectFrom(loadingPage);
  try {
    await loadingPage.route(
      url => url.origin === lab.origin && (url.pathname === '/metrics/stream' || url.pathname === '/metrics'),
      async route => {
        await new Promise(resolveDelay => setTimeout(resolveDelay, 500));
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
    await loadingPage.setViewportSize({ width: 1440, height: 900 });
    await loadingPage.goto(dashboardUrl, { waitUntil: 'domcontentloaded' });
    await expect(loadingPage.locator('#main-content')).toHaveAttribute('aria-busy', 'true', { timeout: 2_000 });
    await expect(loadingPage.locator('#main-content')).toHaveAttribute('data-loading', 'true');
    await expect(loadingPage.locator('#chart-container .skeleton').first()).toBeVisible();
    await loadingPage.screenshot({ path: info.outputPath('step4-6-loading.png'), fullPage: true });
    await expect(kpiCard(loadingPage, 'Requests')).toContainText(/\b20\b/, { timeout: 10_000 });
    expect(await loadingPage.locator('#main-content').getAttribute('aria-busy')).toBeNull();
    await expect(loadingPage.locator('.skeleton')).toHaveCount(0);
  } finally {
    finishLoadingErrors();
    await loadingPage.close();
  }

  // 2) Stale state
  const stalePage = await lab.page.context().newPage();
  const finishStaleErrors = collectFrom(stalePage);
  try {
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
    await stalePage.setViewportSize({ width: 1440, height: 900 });
    await stalePage.goto(dashboardUrl);
    await expect(kpiCard(stalePage, 'Requests')).toContainText(/\b20\b/, { timeout: 10_000 });
    await expect(stalePage.locator('main[data-stale="true"]')).toBeVisible({ timeout: 10_000 });
    await expect(stalePage.locator('#live-status')).toContainText('Stale · Reconnecting');
    await expect(stalePage.locator('#btn-retry')).toBeVisible();
    await stalePage.screenshot({ path: info.outputPath('step4-6-stale.png'), fullPage: true });
  } finally {
    finishStaleErrors();
    await stalePage.close();
  }

  // 3) HTTP 500 Error + Retry
  const errorPage = await lab.page.context().newPage();
  const finishErrorPageErrors = collectFrom(errorPage, [500]);
  try {
    let streamHits = 0;
    await errorPage.route(
      url => url.origin === lab.origin && (url.pathname === '/metrics/stream' || url.pathname === '/metrics'),
      async route => {
        const reqUrl = new URL(route.request().url());
        if (reqUrl.pathname === '/metrics/stream') {
          streamHits += 1;
          if (streamHits === 1) {
            await route.fulfill({
              status: 500,
              contentType: 'application/json',
              body: JSON.stringify({ error: 'Internal Server Error' }),
            });
            return;
          }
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
    await errorPage.setViewportSize({ width: 1440, height: 900 });
    await errorPage.goto(dashboardUrl);
    const errorBanner = errorPage.locator('[data-testid="error-banner"]');
    await expect(errorBanner).toBeVisible({ timeout: 10_000 });
    await expect(errorBanner).toContainText('500');
    const retryBtn = errorBanner.getByRole('button', { name: 'Retry', exact: true });
    await expect(retryBtn).toBeVisible();
    await errorPage.screenshot({ path: info.outputPath('step4-6-error.png'), fullPage: true });
    await retryBtn.click();
    await expect(kpiCard(errorPage, 'Requests')).toContainText(/\b20\b/, { timeout: 10_000 });
    await expect(errorBanner).toBeHidden();
  } finally {
    finishErrorPageErrors();
    await errorPage.close();
  }

  // 4) Auth 401 state
  const authPage = await lab.page.context().newPage();
  const finishAuthErrors = collectFrom(authPage, [401]);
  try {
    await authPage.route(
      url => url.origin === lab.origin && url.pathname === '/metrics/stream',
      async route => {
        await route.fulfill({
          status: 401,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Unauthorized' }),
        });
      },
    );
    await authPage.setViewportSize({ width: 1440, height: 900 });
    await authPage.goto(dashboardUrl);
    await expect(authPage.locator('#auth-banner')).toBeVisible({ timeout: 10_000 });
    await expect(authPage.locator('#auth-token-input')).toHaveAttribute('aria-describedby', 'auth-error');
    await expect(authPage.locator('header.topbar')).toBeVisible();
    await expect(authPage.locator('#main-content')).toBeVisible();
    await authPage.screenshot({ path: info.outputPath('step4-6-auth.png'), fullPage: true });
  } finally {
    finishAuthErrors();
    await authPage.close();
  }

  // 5) Tiny data state
  const tinyPage = await lab.page.context().newPage();
  const finishTinyErrors = collectFrom(tinyPage);
  try {
    const tinySnap = createTinyDataSnapshot();
    await tinyPage.route(
      url => url.origin === lab.origin && (url.pathname === '/metrics/stream' || url.pathname === '/metrics'),
      async route => {
        const reqUrl = new URL(route.request().url());
        if (reqUrl.pathname === '/metrics/stream') {
          await route.fulfill({
            status: 200,
            contentType: 'text/event-stream',
            headers: { 'Cache-Control': 'no-cache' },
            body: sseSnapshotBody(tinySnap),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(tinySnap),
        });
      },
    );
    await tinyPage.setViewportSize({ width: 1440, height: 900 });
    await tinyPage.goto(dashboardUrl);
    await expect(kpiCard(tinyPage, 'Requests')).toContainText(/\b2\b/, { timeout: 10_000 });
    const pauseBtn = tinyPage.getByRole('button', { name: 'Pause', exact: true });
    if (await pauseBtn.isVisible()) await pauseBtn.click();
    await expect(tinyPage.locator('#kpi-error-rate')).toHaveText('1/2 (50.0%)');
    await expect(tinyPage.locator('#kpi-error-rate')).toHaveAttribute('data-tone', 'muted');
    await expect(tinyPage.locator('[data-testid="attention-strip"]')).toBeHidden();
    await tinyPage.getByRole('button', { name: '1m', exact: true }).click();
    const delta = tinyPage.locator('#kpi-requests-delta');
    await expect(delta).toBeVisible();
    await expect(delta).toContainText('was 2');
    await expect(delta).toHaveAttribute('data-tone', 'muted');
    await tinyPage.screenshot({ path: info.outputPath('step4-6-tiny.png'), fullPage: true });
  } finally {
    finishTinyErrors();
    await tinyPage.close();
  }

  expect(allPageErrors).toEqual([]);
  expect(allConsoleErrors).toEqual([]);
});

test('Step 4-6 sidepanel tokens, quiet connected upstreams, keyboard drill-through, and loading/stale/retry states', async ({
  lab,
}, info) => {
  await lab.connect('sse');
  const resetResponse = await fetch(new URL('/metrics/reset', lab.origin), { method: 'POST' });
  expect(resetResponse.ok).toBe(true);

  await lab.page.bringToFront();
  const echoCard = await turn(lab.page, call('echo', 1, 'echo-s46'));
  await echoCard.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(echoCard.getByRole('status')).toHaveText('sample.echo finished');

  const failCard = await turn(lab.page, call('fail', 2, 'fail-s46'));
  await failCard.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(failCard.getByRole('status')).toHaveText('sample.fail failed');

  const panel = await lab.page.context().newPage();
  const { pageErrors, consoleErrors } = trackErrors(panel);
  await panel.setViewportSize({ width: 360, height: 780 });
  await panel.emulateMedia({ colorScheme: 'light' });
  await panel.goto(new URL('/options/trace.html', lab.worker.url()).href);

  await panel.getByRole('tab', { name: 'Metrics', exact: true }).click();
  const liveBadge = panel.locator('.mp-toolbar .mp-badge', { hasText: 'Live' });
  await expect(liveBadge).toBeVisible({ timeout: 10_000 });
  await expect(liveBadge).toHaveAttribute('data-tone', 'neutral-live');
  await expect(panel.getByText('sample.echo').first()).toBeVisible({ timeout: 10_000 });
  await expect(panel.getByText('sample.fail').first()).toBeVisible({ timeout: 10_000 });

  // Quiet connected upstream badge: data-tone="neutral" and neutral grey dot.
  const upstreamsSection = panel.locator('section', {
    has: panel.getByRole('heading', { name: 'Upstreams', exact: true }),
  });
  const upstreamRow = upstreamsSection.locator('.mp-row', { hasText: /dreamwalk|sample/i }).first();
  const upstreamBadge = upstreamRow.locator('.mp-badge');
  await expect(upstreamBadge).toHaveAttribute('data-tone', 'neutral');
  const dotBg = await upstreamBadge.locator('.mp-dot').evaluate(el => getComputedStyle(el).backgroundColor);
  const dotRgb = parseRgb(dotBg);
  expect(dotRgb).not.toBeNull();
  if (dotRgb) {
    const [r, g, b] = dotRgb;
    expect(g - r).toBeLessThanOrEqual(30);
    expect(g - b).toBeLessThanOrEqual(30);
  }

  // Click Error rate KPI card -> filters Recent activity to errors; Escape clears.
  const activitySection = panel.locator('section', {
    has: panel.getByRole('heading', { name: 'Recent activity', exact: true }),
  });
  await kpiCard(panel, 'Error rate').click();
  await expect(activitySection).toContainText('sample.fail');
  await expect(activitySection).not.toContainText('sample.echo');
  await panel.keyboard.press('Escape');
  await expect(activitySection).toContainText('sample.echo');

  await checkNoHorizontalOverflow(panel);
  await panel.screenshot({ path: info.outputPath('step4-6-sidepanel-states-light.png'), fullPage: true });

  await panel.emulateMedia({ colorScheme: 'dark' });
  await checkNoHorizontalOverflow(panel);
  await panel.screenshot({ path: info.outputPath('step4-6-sidepanel-states-dark.png'), fullPage: true });

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);

  // Fresh options/trace.html tab with intercepted /metrics/stream for loading and stale/retry states.
  const fixture = createKnownTotalsFixture();
  const statePanel = await lab.page.context().newPage();
  const stateErrors = trackErrors(statePanel);
  const traceUrl = new URL('/options/trace.html', lab.worker.url()).href;
  let streamMode: 'loading' | 'stale' = 'loading';
  let staleHits = 0;

  await statePanel.route(
    url => url.origin === lab.origin && url.pathname === '/metrics/stream',
    async route => {
      if (streamMode === 'loading') {
        await new Promise(resolveDelay => setTimeout(resolveDelay, 500));
        await route.fulfill({
          status: 200,
          contentType: 'text/event-stream',
          headers: {
            'Cache-Control': 'no-cache',
            'Access-Control-Allow-Origin': '*',
          },
          body: sseSnapshotBody(fixture),
        });
        return;
      }
      staleHits += 1;
      if (staleHits === 1) {
        await route.fulfill({
          status: 200,
          contentType: 'text/event-stream',
          headers: {
            'Cache-Control': 'no-cache',
            'Access-Control-Allow-Origin': '*',
          },
          body: sseSnapshotBody(fixture),
        });
        return;
      }
      await route.abort('connectionreset');
    },
  );

  await statePanel.setViewportSize({ width: 360, height: 780 });

  // (a) Loading state: aria-busy + skeleton placeholders, no premature empty state.
  await statePanel.goto(traceUrl);
  await statePanel.getByRole('tab', { name: 'Metrics', exact: true }).click();
  await expect(statePanel.locator('.mp-root[aria-busy="true"]')).toBeVisible({ timeout: 2_000 });
  await expect(statePanel.locator('.mp-skel').first()).toBeVisible();
  await expect(statePanel.getByText('No tool calls recorded yet.')).toHaveCount(0);
  await expect(statePanel.getByText('sample.fast').first()).toBeVisible({ timeout: 10_000 });

  // (b) Stale state: returns snapshot then aborts -> data-stale, Stale · Reconnecting, Retry button.
  streamMode = 'stale';
  staleHits = 0;
  await statePanel.reload();
  await statePanel.getByRole('tab', { name: 'Metrics', exact: true }).click();
  await expect(statePanel.getByText('sample.fast').first()).toBeVisible({ timeout: 10_000 });
  await expect(statePanel.locator('.mp-root[data-stale="true"]')).toBeVisible({ timeout: 10_000 });
  await expect(statePanel.locator('.mp-status .mp-badge')).toContainText('Stale · Reconnecting');
  await expect(statePanel.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();

  expect(stateErrors.pageErrors).toEqual([]);
  expect(stateErrors.consoleErrors).toEqual([]);
});
