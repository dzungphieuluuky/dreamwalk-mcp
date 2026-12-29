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

async function findVisibleProseSentences(page: Page, excludeSelectors: string[]): Promise<string[]> {
  return page.evaluate(excluded => {
    const excludeQuery = excluded.join(', ');
    const isExcluded = (el: Element | null): boolean => {
      if (!el) return true;
      if (excludeQuery && el.closest(excludeQuery)) return true;
      let cur: Element | null = el;
      while (cur) {
        const style = getComputedStyle(cur);
        if (style.display === 'none' || style.visibility === 'hidden' || Number.parseFloat(style.opacity) === 0) {
          return true;
        }
        if (cur.hasAttribute('hidden')) return true;
        cur = cur.parentElement;
      }
      return false;
    };

    const hits: string[] = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const parent = node.parentElement;
      if (!parent || ['SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG'].includes(parent.tagName.toUpperCase())) continue;
      if (isExcluded(parent)) continue;
      const text = (node.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const candidates = text.match(/[^.?!;\n·|]+\.(?=\s|$)/g) ?? [];
      for (const candidate of candidates) {
        const trimmed = candidate.trim();
        const words = trimmed.slice(0, -1).split(/\s+/).filter(Boolean);
        const alphaWords = words.filter(w => /^[A-Za-z]/.test(w));
        if (words.length >= 6 && alphaWords.length >= 4) {
          hits.push(trimmed);
        }
      }
    }
    return hits;
  }, excludeSelectors);
}

interface ContrastFailure {
  label: string;
  ratio: number;
  fg: string;
  bg: string;
}

async function checkContrastTargets(
  page: Page,
  targets: Array<{ label: string; selector: string; all?: boolean }>,
  scheme: 'light' | 'dark',
): Promise<ContrastFailure[]> {
  return page.evaluate(
    ({ items, mode }) => {
      type Rgba = [number, number, number, number];
      const parseRgba = (raw: string): Rgba | null => {
        const m =
          /rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)(?:\s*[,/]\s*(\d+(?:\.\d+)?))?\s*\)/.exec(
            raw,
          );
        if (!m) return null;
        return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] !== undefined ? Number(m[4]) : 1];
      };
      const composite = (top: Rgba, bottom: Rgba): Rgba => {
        const a = top[3] + bottom[3] * (1 - top[3]);
        if (a === 0) return [0, 0, 0, 0];
        return [
          (top[0] * top[3] + bottom[0] * bottom[3] * (1 - top[3])) / a,
          (top[1] * top[3] + bottom[1] * bottom[3] * (1 - top[3])) / a,
          (top[2] * top[3] + bottom[2] * bottom[3] * (1 - top[3])) / a,
          a,
        ];
      };
      const lum = ([r, g, b]: Rgba): number => {
        const ch = (v: number) => {
          const s = v / 255;
          return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
        };
        return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
      };
      const ratio = (c1: Rgba, c2: Rgba): number => {
        const l1 = lum(c1);
        const l2 = lum(c2);
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      };
      const effectiveBg = (el: Element): Rgba => {
        const fallback: Rgba = mode === 'dark' ? [10, 10, 10, 1] : [255, 255, 255, 1];
        const stack: Rgba[] = [];
        let cur: Element | null = el;
        while (cur) {
          const bg = parseRgba(getComputedStyle(cur).backgroundColor);
          if (bg && bg[3] > 0) {
            stack.push(bg);
            if (bg[3] >= 0.999) break;
          }
          cur = cur.parentElement;
        }
        let acc = fallback;
        for (let i = stack.length - 1; i >= 0; i -= 1) {
          acc = composite(stack[i], acc);
        }
        return acc;
      };
      const fmt = (c: Rgba) => `rgb(${Math.round(c[0])}, ${Math.round(c[1])}, ${Math.round(c[2])})`;
      const failures: Array<{ label: string; ratio: number; fg: string; bg: string }> = [];

      for (const item of items) {
        const els = item.all
          ? Array.from(document.querySelectorAll(item.selector))
          : Array.from(document.querySelectorAll(item.selector)).slice(0, 1);
        for (const el of els) {
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) continue;
          if (el instanceof HTMLButtonElement && el.disabled) continue;
          const style = getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden') continue;
          const fgRaw = parseRgba(style.color);
          if (!fgRaw) continue;
          const bg = effectiveBg(el);
          const fg = fgRaw[3] < 1 ? composite(fgRaw, bg) : fgRaw;
          const r = ratio(fg, bg);
          if (r < 4.5) {
            failures.push({
              label: `${item.label} (${(el.textContent ?? '').trim().slice(0, 24)})`,
              ratio: Number(r.toFixed(2)),
              fg: fmt(fg),
              bg: fmt(bg),
            });
          }
        }
      }
      return failures;
    },
    { items: targets, mode: scheme },
  );
}

function createSubMsSnapshot(): QaMetricsSnapshot {
  return {
    startedAt: QA_NOW - 60_000,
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
        name: 'sample.fast',
        provider: 'sample',
        builtin: false,
        calls: 2,
        ok: 2,
        toolErrors: 0,
        rpcErrors: 0,
        errorRate: 0,
        totalDurationMs: 1.4,
        avgMs: 0.7,
        p50Ms: 0.6,
        p95Ms: 0.8,
        p99Ms: 0.8,
        maxMs: 0.8,
        inputChars: 10,
        outputChars: 10,
        inputTokensEst: 3,
        outputTokensEst: 3,
      },
    ],
    totals: {
      requests: 2,
      toolCalls: 2,
      errors: 0,
      toolErrors: 0,
      rpcErrors: 0,
      httpErrors: 0,
      policyBlocks: 0,
      errorRate: 0,
      inputChars: 10,
      outputChars: 10,
      inputTokensEst: 3,
      outputTokensEst: 3,
      llmOutputTokensEst: 0,
      totalTokensEst: 6,
      tokensSavedEst: 0,
    },
    latency: {
      avgMs: 0.7,
      p50Ms: 0.6,
      p95Ms: 0.8,
      p99Ms: 0.8,
      maxMs: 0.8,
      combinedMaxMs: 0.8,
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
    buckets: [],
    events: [
      {
        ts: QA_NOW - 1000,
        kind: 'tool',
        id: 1,
        method: 'tools/call',
        name: 'sample.fast',
        provider: 'sample',
        builtin: false,
        status: 'ok',
        durationMs: 0.7,
        site: 'chatgpt.com',
        adapter: 'ChatGPTAdapter',
        preview: '',
      },
    ],
  };
}

test('/dashboard Final QA Pass: Known-Totals Parity, Words Audit, Contrast, Salience, Forced Colors & 6-shot Multi-Width Matrix', async ({
  lab,
}, testInfo) => {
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
  const errorRateCard = kpiCard(dashboard, 'Error rate');
  const execTimeCard = kpiCard(dashboard, 'Execution time');
  const ttftCard = kpiCard(dashboard, 'TTFT');
  const tokensCard = kpiCard(dashboard, 'Tokens');

  await expect(requestsCard).toContainText(/\b20\b/, { timeout: 10_000 });
  const pauseBtn = dashboard.getByRole('button', { name: 'Pause', exact: true });
  if (await pauseBtn.isVisible()) await pauseBtn.click();

  // Full-screen known-totals KPI parity.
  await expect(requestsCard).toContainText(/\b20\b/);
  await expect(errorRateCard).toContainText('15.0%');
  await expect(execTimeCard).toContainText('2.4 s');
  await expect(ttftCard).toContainText('1.85 s');
  await expect(tokensCard).toContainText('~2k');
  await expect(tokensCard).toContainText('1.5k saved');

  // Latency tab: max 2.5 s and Y-axis bottom tick text is '0' (NOT '<1 ms').
  await dashboard.getByRole('tab', { name: 'Latency', exact: true }).click();
  await expect(dashboard.locator('#chart-meta')).toContainText('max 2.5 s');
  const bottomTickText = await dashboard
    .locator('#chart-container svg text.chart-axis-text[text-anchor="end"]')
    .first()
    .textContent();
  expect(bottomTickText?.trim()).toBe('0');

  // Tokens tab: #chart-meta shows 1.5k saved matching KPI card and #activity-list.
  await dashboard.getByRole('tab', { name: 'Tokens', exact: true }).click();
  await expect(dashboard.locator('#chart-meta')).toContainText('1.5k saved');
  await expect(tokensCard).toContainText('1.5k saved');
  await expect(dashboard.locator('#activity-list')).toContainText('1.5k saved');

  // Return to Requests tab for screenshots & layout checks.
  await dashboard.getByRole('tab', { name: 'Requests', exact: true }).click();

  // #tools-table tones match KPI tones.
  const flakyRow = dashboard.locator('#tools-table tbody tr', { hasText: 'sample.flaky' });
  const tinyRow = dashboard.locator('#tools-table tbody tr', { hasText: 'sample.tiny' });
  await expect(flakyRow.locator('td').nth(2)).toHaveAttribute('data-tone', 'error');
  await expect(flakyRow.locator('td').nth(4)).toHaveAttribute('data-tone', 'warn');
  await expect(tinyRow.locator('td').nth(2)).toHaveAttribute('data-tone', 'muted');

  // Runtime words audit.
  const proseHits = await findVisibleProseSentences(dashboard, [
    '[hidden]',
    '#auth-banner',
    '#error-banner',
    '[title]',
    '.empty-state',
    '.sr-only',
  ]);
  expect(proseHits).toEqual([]);

  // Salience check: dreamwalk healthy badge/tick is neutral grey; broken-mcp & sample.flaky error are red.
  const dreamwalkRow = dashboard.locator('.upstream-row', { hasText: 'dreamwalk' });
  const dreamwalkDotColor = await dreamwalkRow
    .locator('.badge-dot')
    .evaluate(el => getComputedStyle(el).backgroundColor);
  const dreamwalkDotRgb = parseRgb(dreamwalkDotColor);
  expect(dreamwalkDotRgb).not.toBeNull();
  if (dreamwalkDotRgb) {
    const [r, g, b] = dreamwalkDotRgb;
    expect(g - r).toBeLessThanOrEqual(30);
    expect(g - b).toBeLessThanOrEqual(30);
  }
  const dreamwalkTickFill = await dreamwalkRow
    .locator('rect.tick-up')
    .first()
    .evaluate(el => getComputedStyle(el).fill);
  const dreamwalkTickRgb = parseRgb(dreamwalkTickFill);
  expect(dreamwalkTickRgb).not.toBeNull();
  if (dreamwalkTickRgb) {
    const [r, g, b] = dreamwalkTickRgb;
    expect(g - r).toBeLessThanOrEqual(30);
    expect(g - b).toBeLessThanOrEqual(30);
  }

  const brokenRow = dashboard.locator('.upstream-row', { hasText: 'broken-mcp' });
  const brokenDotColor = await brokenRow.locator('.badge-dot').evaluate(el => getComputedStyle(el).backgroundColor);
  const brokenDotRgb = parseRgb(brokenDotColor);
  expect(brokenDotRgb).not.toBeNull();
  if (brokenDotRgb) {
    expect(brokenDotRgb[0] - brokenDotRgb[1]).toBeGreaterThan(30);
  }

  const flakyErrColor = await flakyRow.locator('td[data-tone="error"]').evaluate(el => getComputedStyle(el).color);
  const flakyErrRgb = parseRgb(flakyErrColor);
  expect(flakyErrRgb).not.toBeNull();
  if (flakyErrRgb) {
    expect(flakyErrRgb[0] - flakyErrRgb[1]).toBeGreaterThan(30);
  }

  // Contrast audit in Light and Dark (>= 4.5:1).
  const contrastTargets = [
    { label: 'KPI value', selector: '.kpi-value', all: true },
    { label: 'KPI label', selector: '.kpi-label', all: true },
    { label: 'KPI meta', selector: '.kpi-meta', all: true },
    { label: 'sample.flaky error cell', selector: '#tools-table tbody td[data-tone="error"]', all: true },
    { label: 'Toolbar button', selector: '.topbar-actions button', all: true },
  ];

  await dashboard.emulateMedia({ colorScheme: 'light' });
  expect(await checkContrastTargets(dashboard, contrastTargets, 'light')).toEqual([]);

  await dashboard.emulateMedia({ colorScheme: 'dark' });
  expect(await checkContrastTargets(dashboard, contrastTargets, 'dark')).toEqual([]);

  // Forced Colors check.
  await dashboard.emulateMedia({ forcedColors: 'active' });
  await expect(requestsCard).toBeVisible();
  await expect(errorRateCard).toBeVisible();
  await expect(execTimeCard).toBeVisible();
  await expect(ttftCard).toBeVisible();
  await expect(tokensCard).toBeVisible();
  await expect(dashboard.locator('[data-testid="attention-strip"]')).toBeVisible();
  await expect(dashboard.locator('#chart-container svg').first()).toBeVisible();
  await checkNoHorizontalOverflow(dashboard);
  await dashboard.emulateMedia({ forcedColors: 'none' });

  // 6-shot multi-width matrix with zero horizontal overflow.
  const shots: Array<{
    width: number;
    height: number;
    scheme: 'light' | 'dark';
    reducedMotion: 'no-preference' | 'reduce';
    file: string;
  }> = [
    { width: 1440, height: 900, scheme: 'light', reducedMotion: 'no-preference', file: 'step7-1440-light.png' },
    { width: 1440, height: 900, scheme: 'dark', reducedMotion: 'no-preference', file: 'step7-1440-dark.png' },
    { width: 900, height: 900, scheme: 'light', reducedMotion: 'no-preference', file: 'step7-900-light.png' },
    { width: 900, height: 900, scheme: 'dark', reducedMotion: 'no-preference', file: 'step7-900-dark.png' },
    { width: 375, height: 812, scheme: 'light', reducedMotion: 'reduce', file: 'step7-375-light.png' },
    { width: 375, height: 812, scheme: 'dark', reducedMotion: 'reduce', file: 'step7-375-dark.png' },
  ];

  for (const shot of shots) {
    await dashboard.setViewportSize({ width: shot.width, height: shot.height });
    await dashboard.emulateMedia({ colorScheme: shot.scheme, reducedMotion: shot.reducedMotion });
    await checkNoHorizontalOverflow(dashboard);
    await dashboard.screenshot({ path: testInfo.outputPath(shot.file), fullPage: true });
  }

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('Side Panel Final QA Pass: Sub-ms Alignment, Words Audit, Contrast, Forced Colors & 360px / 200% Zoom Matrix', async ({
  lab,
}, testInfo) => {
  await lab.connect('sse');
  const resetResponse = await fetch(new URL('/metrics/reset', lab.origin), { method: 'POST' });
  expect(resetResponse.ok).toBe(true);

  await lab.page.bringToFront();
  const echoCard = await turn(lab.page, call('echo', 1, 'echo-step7'));
  await echoCard.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(echoCard.getByRole('status')).toHaveText('sample.echo finished');

  const failCard = await turn(lab.page, call('fail', 2, 'fail-step7'));
  await failCard.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(failCard.getByRole('status')).toHaveText('sample.fail failed');

  const traceUrl = new URL('/options/trace.html', lab.worker.url()).href;
  const panel = await lab.page.context().newPage();
  const { pageErrors, consoleErrors } = trackErrors(panel);

  await panel.setViewportSize({ width: 360, height: 780 });
  await panel.emulateMedia({ colorScheme: 'light' });
  await panel.goto(traceUrl);
  await panel.getByRole('tab', { name: 'Metrics', exact: true }).click();
  await expect(panel.getByText('Live', { exact: true })).toBeVisible({ timeout: 10_000 });
  await expect(panel.getByText('sample.echo').first()).toBeVisible({ timeout: 10_000 });
  await expect(panel.getByText('sample.fail').first()).toBeVisible({ timeout: 10_000 });

  // Visible real-proxy text never displays sub-ms decimal values like 0.7 ms.
  const realLatencyText = await kpiCard(panel, 'Latency').innerText();
  const realToolsText = await panel
    .locator('section', { has: panel.getByRole('heading', { name: 'Tools', exact: true }) })
    .innerText();
  const realActivityText = await panel
    .locator('section', { has: panel.getByRole('heading', { name: 'Recent activity', exact: true }) })
    .innerText();
  expect(realLatencyText).not.toMatch(/\b0\.\d+\s*ms\b/);
  expect(realToolsText).not.toMatch(/\b0\.\d+\s*ms\b/);
  expect(realActivityText).not.toMatch(/\b0\.\d+\s*ms\b/);

  // Runtime words audit on visible Side Panel text (excluding .mp-notice and .mp-empty).
  const panelProseHits = await findVisibleProseSentences(panel, ['.mp-notice', '.mp-empty']);
  expect(panelProseHits).toEqual([]);

  // Contrast audit in Light and Dark (>= 4.5:1).
  const panelContrastTargets = [
    { label: 'Side Panel KPI value', selector: '.mp-kpi-value', all: true },
    { label: 'Side Panel KPI label', selector: '.mp-kpi-label', all: true },
    { label: 'Side Panel KPI sub', selector: '.mp-kpi-sub', all: true },
    { label: 'Side Panel row meta', selector: '.mp-row-meta', all: true },
    { label: 'Side Panel toolbar button', selector: '.mp-actions button', all: true },
  ];

  await panel.emulateMedia({ colorScheme: 'light' });
  expect(await checkContrastTargets(panel, panelContrastTargets, 'light')).toEqual([]);

  await panel.emulateMedia({ colorScheme: 'dark' });
  expect(await checkContrastTargets(panel, panelContrastTargets, 'dark')).toEqual([]);

  // Forced Colors check.
  await panel.emulateMedia({ forcedColors: 'active' });
  await expect(panel.locator('.mp-root')).toBeVisible();
  await expect(kpiCard(panel, 'Requests')).toBeVisible();
  await expect(kpiCard(panel, 'Latency')).toBeVisible();
  await checkNoHorizontalOverflow(panel);
  await panel.emulateMedia({ forcedColors: 'none' });

  // 3 screenshots on the real-proxy Side Panel with zero horizontal overflow.
  await panel.setViewportSize({ width: 360, height: 780 });
  await panel.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' });
  await checkNoHorizontalOverflow(panel);
  await panel.screenshot({ path: testInfo.outputPath('step7-sidepanel-360-light.png'), fullPage: true });

  await panel.emulateMedia({ colorScheme: 'dark', reducedMotion: 'no-preference' });
  await checkNoHorizontalOverflow(panel);
  await panel.screenshot({ path: testInfo.outputPath('step7-sidepanel-360-dark.png'), fullPage: true });

  await panel.setViewportSize({ width: 400, height: 840 });
  await panel.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await panel.evaluate(() => {
    document.body.style.zoom = '2';
  });
  await checkNoHorizontalOverflow(panel);
  await panel.screenshot({ path: testInfo.outputPath('step7-sidepanel-400-zoom200-light.png'), fullPage: true });

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);

  // Deterministic sub-ms intercepted Side Panel tab.
  const subMsPanel = await lab.page.context().newPage();
  const subMsErrors = trackErrors(subMsPanel);
  const subMsSnap = createSubMsSnapshot();
  await subMsPanel.route(
    url => url.origin === lab.origin && url.pathname === '/metrics/stream',
    async route => {
      await route.fulfill({
        status: 200,
        contentType: 'text/event-stream',
        headers: {
          'Cache-Control': 'no-cache',
          'Access-Control-Allow-Origin': '*',
        },
        body: sseSnapshotBody(subMsSnap),
      });
    },
  );

  await subMsPanel.setViewportSize({ width: 360, height: 780 });
  await subMsPanel.goto(traceUrl);
  await subMsPanel.getByRole('tab', { name: 'Metrics', exact: true }).click();
  await expect(subMsPanel.getByText('sample.fast').first()).toBeVisible({ timeout: 10_000 });

  const latencyKpi = kpiCard(subMsPanel, 'Latency');
  await expect(latencyKpi.locator('.mp-kpi-value')).toHaveText('<1 ms');
  await expect(latencyKpi.locator('.mp-kpi-sub')).toHaveText('p50 <1 ms · avg <1 ms');

  const toolsSection = subMsPanel.locator('section', {
    has: subMsPanel.getByRole('heading', { name: 'Tools', exact: true }),
  });
  await expect(toolsSection).toContainText('avg <1 ms · p95 <1 ms');

  const activitySection = subMsPanel.locator('section', {
    has: subMsPanel.getByRole('heading', { name: 'Recent activity', exact: true }),
  });
  await expect(activitySection).toContainText('<1 ms');

  for (const text of [
    await latencyKpi.innerText(),
    await toolsSection.innerText(),
    await activitySection.innerText(),
  ]) {
    expect(text).not.toMatch(/\b0\.\d+\s*ms\b/);
  }

  expect(subMsErrors.pageErrors).toEqual([]);
  expect(subMsErrors.consoleErrors).toEqual([]);
});
