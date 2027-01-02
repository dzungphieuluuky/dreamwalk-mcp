import { expect } from '@playwright/test';
import { estimateTextTokens } from '../../pages/content/src/services/token-ledger';
import { call, isFirefox, openTrace, test, turn } from './fixture';

interface MetricsApiSnapshot {
  totals: {
    tokensSavedEst: number;
    [key: string]: unknown;
  };
  ttft: {
    count: number;
    latestMs: number;
    latestTokensPerSec: number;
    [key: string]: unknown;
  };
  events: Array<{
    kind?: string;
    [key: string]: unknown;
  }>;
}

test('live LLM TTFT and streaming throughput flow from chat page to /dashboard without reload', async ({
  lab,
}, info) => {
  const { page } = lab;
  await lab.connect('streamable-http');

  const dashboardUrl = new URL('/dashboard', lab.origin).href;
  const metricsUrl = new URL('/metrics', lab.origin).href;
  const resetUrl = new URL('/metrics/reset', lab.origin).href;
  const dashboard = await page.context().newPage();
  await dashboard.request.post(resetUrl);

  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  dashboard.on('pageerror', err => pageErrors.push(err.message));
  dashboard.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });

  await dashboard.goto(dashboardUrl);
  await expect(dashboard.getByText('Live', { exact: true })).toBeVisible({ timeout: 10_000 });

  const ttftCard = dashboard.getByText('TTFT', { exact: true }).locator('..');
  await expect(ttftCard).toContainText('—');

  // Trigger a real user submit on the chat page so T0 is recorded.
  await page.bringToFront();
  await page.locator('#prompt-textarea').fill('Hello MCP');
  await page.locator('[data-testid="send-button"]').click();

  // Simulate a streaming assistant reply with two chunks ~120ms apart (~160 chars total).
  await page.waitForTimeout(150);
  await page.evaluate(() => {
    const main = document.querySelector('main')!;
    const msg = document.createElement('div');
    msg.dataset.messageAuthorRole = 'assistant';
    msg.textContent = 'Streaming chunk one from the simulated assistant response for TTFT verification.';
    main.appendChild(msg);
    setTimeout(() => {
      msg.textContent += ' Streaming chunk two finishes the simulated reply with throughput measurement.';
    }, 120);
  });

  // Switch back to dashboard WITHOUT reloading and assert live TTFT update.
  await dashboard.bringToFront();

  await expect
    .poll(async () => (await ttftCard.innerText()).replace(/\s+/g, ' '), { timeout: 10_000 })
    .toMatch(/\d+(?:\.\d+)?\s*(?:ms|s)/);
  await expect(ttftCard).toContainText('p50');
  await expect(ttftCard).toContainText('tok/s');

  const activity = dashboard.getByRole('region', { name: /activity/i });
  await dashboard.getByRole('button', { name: 'LLM', exact: true }).click();
  await expect(activity).toContainText(/llm_turn/i);

  const metricsRes = await dashboard.request.get(metricsUrl);
  expect(metricsRes.status()).toBe(200);
  const snapshot = (await metricsRes.json()) as MetricsApiSnapshot;
  expect(snapshot.totals.deliveredTokensEst).toBe(estimateTextTokens('Hello MCP'));
  expect(snapshot.totals.deliveryCount).toBe(1);
  expect(JSON.stringify(snapshot)).not.toContain('Hello MCP');
  expect(snapshot.ttft.count).toBeGreaterThanOrEqual(1);
  expect(snapshot.ttft.latestMs).toBeGreaterThan(0);
  expect(snapshot.events.some(e => e.kind === 'llm_turn')).toBe(true);

  for (const scheme of ['light', 'dark'] as const) {
    await dashboard.emulateMedia({ colorScheme: scheme });
    const overflow = await dashboard.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);
    await dashboard.screenshot({ path: info.outputPath(`dashboard-phase2-${scheme}.png`), fullPage: true });
  }

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('manual attachment counts the draft and file after Send', async ({ lab }) => {
  const { page } = lab;
  await lab.connect();
  const metrics = new URL('/metrics', lab.origin).href;
  await page.request.post(metrics + '/reset');
  await page.locator('#prompt-textarea').fill('My draft');
  const card = await turn(page, call('echo', 1, '手動テスト'.repeat(12)));
  await card.getByRole('button', { name: 'Run', exact: true }).click();
  await card.getByRole('button', { name: 'Attach File' }).click();
  await expect(page.locator('#mcp-input-chips-host .chip')).toHaveCount(1);
  await page.locator('[data-testid="send-button"]').click();
  await expect.poll(() => page.evaluate(() => window.submissions.length)).toBe(1);
  const [prompt, file] = await page.evaluate(async () => [window.submissions[0], await window.uploads[0].text()]);
  expect(prompt).toContain('My draft');
  await expect
    .poll(async () => (await (await page.request.get(metrics)).json()).totals.deliveredTokensEst)
    .toBe(estimateTextTokens(prompt) + estimateTextTokens(file));
});

test.describe('confirmed token totals', () => {
  test.use({ automation: { autoInsert: true, autoSubmit: true, resultDelivery: 'inline' } });

  test('counts the submitted recovery prompt once and agrees with the side panel', async ({ lab }, info) => {
    test.skip(
      isFirefox,
      'Playwright Firefox cannot drive moz-extension:// pages (Juggler skips them; BiDi stalls and crashes on close)',
    );
    const { page } = lab;
    await lab.connect();
    const panel = await openTrace(lab);
    await panel.getByText('Metrics', { exact: true }).first().click();
    const metrics = new URL('/metrics', lab.origin).href;
    await panel.request.post(metrics + '/reset');
    await page.bringToFront();
    const card = await turn(page, call('fail', 1, 'oops'));
    await card.getByRole('button', { name: 'Run', exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.submissions.length)).toBe(1);
    const prompt = await page.evaluate(() => window.submissions[0]);
    expect(prompt).toContain('AUTO RECOVERY');
    const tokens = estimateTextTokens(prompt);
    await panel.bringToFront();
    await panel.setViewportSize({ width: 380, height: 780 });
    await expect.poll(async () => (await (await panel.request.get(metrics)).json()).totals.totalTokensEst).toBe(tokens);
    const kpi = panel.locator('.mp-kpi').filter({ hasText: 'Tokens' }).first();
    await expect(kpi.locator('strong')).toHaveText('~' + tokens);
    await expect(kpi).toContainText('input ' + tokens);
    await panel.screenshot({ path: info.outputPath('metrics.png') });
    expect(lab.calls()).toHaveLength(1);
  });
});

test.describe('delivery savings metrics with autoInsert', () => {
  test.use({ automation: { autoInsert: true, resultDelivery: 'attachment' } });

  test('reports real delivery savings when large sample.echo output is capped and attached', async ({ lab }) => {
    const { page } = lab;
    await lab.connect('streamable-http');

    const dashboardUrl = new URL('/dashboard', lab.origin).href;
    const metricsUrl = new URL('/metrics', lab.origin).href;
    const resetUrl = new URL('/metrics/reset', lab.origin).href;
    const dashboard = await page.context().newPage();
    await dashboard.request.post(resetUrl);
    await dashboard.goto(dashboardUrl);
    await expect(dashboard.getByText('Live', { exact: true })).toBeVisible({ timeout: 10_000 });

    await page.bringToFront();
    const echoCard = await turn(page, call('echo', 1, 'x'.repeat(40_000)));
    await echoCard.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(echoCard.getByRole('status')).toHaveText('dreamwalk.run finished');

    await expect
      .poll(async () => page.evaluate(() => (window as unknown as { uploads: unknown[] }).uploads.length), {
        timeout: 10_000,
      })
      .toBeGreaterThanOrEqual(1);

    await expect(page.locator('#mcp-input-chips-host .chip')).toHaveCount(1);
    const pending = await (await dashboard.request.get(metricsUrl)).json();
    expect(pending.totals.deliveryCount).toBe(0);
    expect(pending.totals.totalTokensEst).toBe(0);
    await page.locator('[data-testid="send-button"]').click();
    await expect.poll(() => page.evaluate(() => window.submissions.length)).toBe(1);

    await expect
      .poll(
        async () => {
          const res = await dashboard.request.get(metricsUrl);
          if (res.status() !== 200) return { hasPositiveSavings: false, hasDelivery: false };
          const snap = (await res.json()) as MetricsApiSnapshot;
          return {
            hasPositiveSavings: snap.totals.tokensSavedEst > 0,
            hasDelivery: snap.events.some(e => e.kind === 'delivery'),
          };
        },
        { timeout: 10_000 },
      )
      .toEqual({ hasPositiveSavings: true, hasDelivery: true });

    const finalSnap = (await (await dashboard.request.get(metricsUrl)).json()) as MetricsApiSnapshot;
    expect(finalSnap.totals.tokensSavedEst).toBeGreaterThan(0);
    const [prompt, file] = await page.evaluate(async () => [window.submissions[0], await window.uploads[0].text()]);
    expect(finalSnap.totals.totalTokensEst).toBe(estimateTextTokens(prompt) + estimateTextTokens(file));
    expect(finalSnap.totals.deliveryCount).toBe(1);

    await dashboard.bringToFront();
    const tokensCard = dashboard.getByText('Tokens', { exact: true }).locator('..');
    await expect
      .poll(async () => (await tokensCard.innerText()).replace(/\s+/g, ' '), { timeout: 10_000 })
      .toMatch(/[1-9][\d,.kKmM]*\s*saved/i);
  });
});
