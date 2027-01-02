import { expect } from '@playwright/test';
import { call, isFirefox, test, turn } from './fixture';

test('live proxy dashboard streams metrics, redacts secrets, supports controls, and renders light/dark cleanly', async ({
  lab,
}, info) => {
  const { page } = lab;
  await lab.connect('streamable-http');

  const dashboardUrl = new URL('/dashboard', lab.origin).href;
  const dashboard = await page.context().newPage();

  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  dashboard.on('pageerror', err => pageErrors.push(err.message));
  dashboard.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });

  expect((await dashboard.request.post(new URL('/metrics/reset', lab.origin).href)).ok()).toBe(true);
  await dashboard.goto(dashboardUrl);

  // Live status badge, KPI cards, and connected upstream server.
  await expect(dashboard.getByText('Live', { exact: true })).toBeVisible({ timeout: 10_000 });
  for (const label of ['Requests', 'Error rate', 'Execution time', 'TTFT', 'Tokens']) {
    await expect(dashboard.getByText(label, { exact: true })).toBeVisible();
  }
  await expect(dashboard.getByText('sample', { exact: true }).first()).toBeVisible();
  await expect(dashboard.getByText(/connected/i).first()).toBeVisible();

  // Trigger one successful call with a secret and one failing call from the extension page.
  await page.bringToFront();
  const secret = 'sk-testSecretToken123456';

  const echoCard = await turn(page, call('echo', 1, secret));
  await echoCard.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(echoCard.getByRole('status')).toHaveText('dreamwalk.run finished');

  const discovery = await dashboard.request.post(new URL('/mcp', lab.origin).href, {
    data: { jsonrpc: '2.0', id: 900, method: 'unknown/list' },
  });
  expect((await discovery.json()).error.code).toBe(-32601);
  await expect(dashboard.locator('#card-error-rate')).toHaveAttribute('title', /^0 of 1 tool calls/);

  const failCard = await turn(page, call('fail', 2, 'expected failure'));
  await failCard.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(failCard.getByRole('status')).toHaveText('dreamwalk.run failed');

  await expect(dashboard.locator('#model-call-rate')).toHaveText('0%');
  await expect(dashboard.locator('#model-call-count')).toHaveText('0 of 2 invalid');

  // Switch back WITHOUT reloading and verify live updates.
  await dashboard.bringToFront();

  const requestsCard = dashboard.getByText('Requests', { exact: true }).locator('..');
  const errorRateCard = dashboard.getByText('Error rate', { exact: true }).locator('..');

  await expect
    .poll(async () => {
      const text = await requestsCard.innerText();
      const match = /\b(\d+)\b/.exec(text);
      return match ? Number(match[1]) : 0;
    })
    .toBeGreaterThanOrEqual(2);

  await expect
    .poll(async () => {
      const text = await errorRateCard.innerText();
      const match = /(\d+(?:\.\d+)?)%/.exec(text);
      return match ? Number(match[1]) : 0;
    })
    .toBeGreaterThan(0);

  await expect(dashboard.locator('#footer-streams')).toHaveText(/^\d+ HTTP · [1-9]\d* dashboard$/);
  const table = dashboard.getByRole('table');
  await expect(table).toContainText('dreamwalk.run');

  const activity = dashboard.getByRole('region', { name: /activity/i });
  await expect(activity).toContainText('dreamwalk.run');

  // Secret must never appear in visible text or HTML source.
  expect(await dashboard.evaluate(() => document.body.innerText)).not.toContain(secret);
  expect(await dashboard.content()).not.toContain(secret);

  // Filter activity feed to Errors, then back to All.
  await dashboard.getByRole('button', { name: 'Errors', exact: true }).click();
  await expect(activity).toContainText('dreamwalk.run');
  await expect(activity.locator('.activity-row').filter({ hasText: 'dreamwalk.run' })).toHaveCount(1);
  await dashboard.getByRole('button', { name: 'All', exact: true }).click();
  await expect(activity).toContainText('dreamwalk.run');

  for (const id of [901, 902]) {
    const response = await dashboard.request.post(new URL('/mcp', lab.origin).href, {
      data: { jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'missing.' + id } },
    });
    expect((await response.json()).error.code).toBe(-32601);
  }
  const other = table.getByRole('button', { name: '(other tools)' });
  await other.click();
  await expect(activity).toContainText('missing.901');
  await expect(activity).toContainText('missing.902');
  await expect(activity).not.toContainText('dreamwalk.run');
  await other.click();

  // Pause and resume stream.
  await dashboard.getByRole('button', { name: 'Pause', exact: true }).click();
  await expect(dashboard.getByText(/paused/i).first()).toBeVisible();
  await dashboard.getByRole('button', { name: 'Resume', exact: true }).click();
  await expect(dashboard.getByText('Live', { exact: true })).toBeVisible();

  // Reset returns Requests to 0.
  await dashboard.getByRole('button', { name: 'Reset', exact: true }).click();
  await expect
    .poll(async () => {
      const text = await requestsCard.innerText();
      const match = /\b(\d+)\b/.exec(text);
      return match ? Number(match[1]) : -1;
    })
    .toBe(0);

  // Verify light and dark color schemes have zero horizontal overflow and capture screenshots.
  for (const scheme of ['light', 'dark'] as const) {
    await dashboard.emulateMedia({ colorScheme: scheme });
    const overflow = await dashboard.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth);
    await dashboard.screenshot({ path: info.outputPath(`dashboard-${scheme}.png`), fullPage: true });
  }

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test.describe('model call error rate', () => {
  test.use({ automation: { autoExecute: true, autoInsert: true } });

  test('model call error rate tracks schema rejection and recovery across both views', async ({ lab }, info) => {
    test.skip(
      isFirefox,
      'Playwright Firefox cannot drive moz-extension:// pages (Juggler skips them; BiDi stalls and crashes on close)',
    );
    await lab.connect('streamable-http');
    const { page } = lab;
    const panel = await page.context().newPage();
    await panel.setViewportSize({ width: 360, height: 780 });
    await panel.request.post(new URL('/metrics/reset', lab.origin).href);
    await panel.goto(new URL('/options/trace.html', lab.worker.url()).href);
    await panel.getByRole('tab', { name: 'Metrics' }).click();
    const model = panel.locator('.mp-kpi').filter({ hasText: 'Model call error rate' });
    await expect(model.locator('.mp-kpi-value')).toHaveText('—');
    await page.bringToFront();
    await page
      .getByRole('radio', { name: 'Instructions' })
      .or(page.getByRole('tab', { name: 'Instructions' }))
      .click();
    const instPre = page.getByRole('tabpanel', { name: 'Instructions' }).locator('pre');
    await expect(instPre).toContainText(/\/\/ @dw:run [A-HJ-NP-Z2-9]{6} #1/);
    const token = ((await instPre.textContent()) ?? '').match(/\/\/ @dw:run ([A-HJ-NP-Z2-9]{6}) #1/)![1]!;
    const invalid = await turn(
      page,
      [
        `// @dw:run ${token} #71 {"timeout_ms":5000,"bogus":1}`,
        'return await mcp.sample.validated_action({ message: "private" });',
        `// @dw:end ${token} #71`,
      ].join('\n'),
    );
    await expect(invalid).toContainText('disallowed option');
    await expect(model).toContainText('1 of 1 invalid');
    expect(lab.calls()).toHaveLength(0);
    const fixed = await turn(page, call('echo', 72, 'recovered'));
    await fixed.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(fixed.getByRole('status')).toHaveText('dreamwalk.run finished');
    await expect(model).toContainText('1 of 2 invalid');
    expect(lab.calls()).toHaveLength(1);
    await panel.reload();
    await panel.getByRole('tab', { name: 'Metrics' }).click();
    await expect(model).toContainText('50.0%');
    await panel.screenshot({ path: info.outputPath('model-panel.png') });
    await panel.goto(new URL('/dashboard', lab.origin).href);
    for (const range of ['1m', '5m', 'session']) {
      await panel.locator('[data-range="' + range + '"]').click();
      await expect(panel.locator('#model-call-count')).toHaveText('1 of 2 invalid');
    }
    await panel.screenshot({ path: info.outputPath('model-dashboard.png') });
    await panel.request.post(new URL('/metrics/reset', lab.origin).href);
    await expect(panel.locator('#model-call-rate')).toHaveText('—');
  });
});

test('tool error rate survives ping traffic, range changes, reload and reset', async ({ lab }, info) => {
  test.skip(
    isFirefox,
    'Playwright Firefox cannot drive moz-extension:// pages (Juggler skips them; BiDi stalls and crashes on close)',
  );
  await lab.connect('streamable-http');
  const dashboard = await lab.page.context().newPage();
  const panel = await lab.page.context().newPage();
  await panel.setViewportSize({ width: 360, height: 780 });
  const reset = () => dashboard.request.post(new URL('/metrics/reset', lab.origin).href);
  await reset();
  await dashboard.goto(new URL('/dashboard', lab.origin).href);
  await panel.goto(new URL('/options/trace.html', lab.worker.url()).href);
  const metrics = panel.getByRole('tab', { name: 'Metrics' });
  await metrics.click();
  const errorCard = panel.locator('.mp-kpi-action').filter({ hasText: 'Error rate' });
  const value = errorCard.locator('.mp-kpi-value');
  let id = 0;
  const rpc = (method: string, name?: string) =>
    dashboard.request.post(new URL('/mcp', lab.origin).href, {
      data: { jsonrpc: '2.0', id: ++id, method, params: name ? { name, arguments: {} } : {} },
    });
  await rpc('ping');
  await rpc('unknown/list');
  await expect(dashboard.locator('#card-error-rate')).toHaveAttribute('title', /1 rpc/);
  await panel.screenshot({ path: info.outputPath('panel-empty.png') });
  await expect(dashboard.locator('#kpi-error-rate')).toHaveText('—');
  await expect(value).toHaveText('—');
  await rpc('tools/call', 'sample.echo');
  await rpc('tools/call', 'missing');
  await rpc('ping');
  for (const range of ['1m', '5m', 'session']) {
    await dashboard.locator('[data-range="' + range + '"]').click();
    await expect(dashboard.locator('#kpi-error-rate')).toHaveText('1/2 (50.0%)');
    await expect(dashboard.locator('#card-error-rate')).toHaveAttribute('title', /^1 of 2 tool calls/);
  }
  await expect(dashboard.locator('#card-error-rate')).toHaveAccessibleDescription(/^1 of 2 tool calls .*50\.0%/);
  await expect(value).toHaveText('1/2 (50.0%)');
  await expect(errorCard).toHaveAttribute('title', /^1 of 2 tool calls .*all requests/);
  await panel.screenshot({ path: info.outputPath('panel-mixed.png') });
  await panel.setViewportSize({ width: 640, height: 900 });
  await panel.evaluate(() => (document.body.style.zoom = '2'));
  await expect.poll(() => errorCard.evaluate(card => card.scrollWidth <= card.clientWidth)).toBe(true);
  await panel.screenshot({ path: info.outputPath('panel-zoom.png') });
  await errorCard.press('Space');
  await expect(errorCard).toHaveAttribute('aria-pressed', 'true');
  await errorCard.press('Enter');
  await expect(errorCard).toHaveAttribute('aria-pressed', 'false');
  await dashboard.locator('#card-error-rate').screenshot({ path: info.outputPath('rate.png') });
  await panel.reload();
  await metrics.click();
  await expect(value).toHaveText('1/2 (50.0%)');
  await reset();
  await expect(value).toHaveText('—');
  await expect(dashboard.locator('#kpi-error-rate')).toHaveText('—');
});
