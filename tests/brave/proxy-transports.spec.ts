import { readFileSync } from 'node:fs';
import { expect } from '@playwright/test';
import { call, isFirefox, test, turn } from './fixture';

const TRANSPORTS = ['streamable-http'] as const;

for (const transport of TRANSPORTS) {
  test(`Options pairs a session token with the local ${transport} proxy`, async ({ lab }, info) => {
    test.skip(
      isFirefox,
      'Playwright Firefox cannot drive moz-extension:// pages (Juggler skips them; BiDi stalls and crashes on close)',
    );
    const { page, worker } = lab;
    const token = 'fixture-only-token-123';
    const endpoint = await lab.startProxy(transport, token);
    const options = await page.context().newPage();
    await options.goto(new URL('/options/index.html', worker.url()).href);
    const url = options.getByPlaceholder('http://localhost:3006/mcp');
    const save = options.getByRole('button', { name: 'Save', exact: true });
    await expect(url).not.toHaveValue('');
    await options.getByLabel('Transport', { exact: true }).selectOption(transport);
    await url.fill('http://example.org/');
    await save.click();
    await expect(options.getByRole('alert')).toContainText('loopback');
    await url.fill(endpoint);
    const field = options.getByLabel('Proxy token');
    await field.fill(token);
    await save.click();
    await expect(options.getByText('Connected', { exact: true })).toBeVisible({ timeout: 15000 });
    await options.reload();
    await expect(field).toHaveValue(token);
    await expect(url).toHaveValue(endpoint);
    expect(JSON.stringify(await worker.evaluate(() => chrome.storage.local.get(null)))).not.toContain(token);
    await options.screenshot({ path: info.outputPath('paired.png') });
    await page.bringToFront();
    await expect(page.getByText('Connected', { exact: true })).toBeVisible();
    const card = await turn(page, call('echo', 1, 'paired'));
    await card.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(card.getByRole('status')).toHaveText('dreamwalk.run finished');
    expect(lab.calls().map(c => c.name)).toEqual(['echo']);
    expect(readFileSync(info.outputPath('proxy.log'), 'utf8')).not.toContain(token);
    await field.clear();
    await save.click();
    await expect.poll(() => worker.evaluate(() => chrome.storage.session.get('mcpProxyAuth'))).toEqual({});
    await expect(options.getByText('Disconnected', { exact: true })).toBeVisible({ timeout: 15000 });
    await options.reload();
    await expect(field).toHaveValue('');
  });

  test(`owned proxy handles ${transport} discovery, execution, failure recovery, and log hygiene`, async ({
    lab,
  }, info) => {
    const { page, calls } = lab;
    const echoSecret = `dw-secret-${transport}-echo-987654`;
    const failSecret = `dw-secret-${transport}-fail-123456`;
    const recoverySecret = `dw-secret-${transport}-recovery-456789`;

    await lab.connect(transport);
    await page.screenshot({ path: info.outputPath(`${transport}-connected.png`) });

    const first = await turn(page, call('echo', 1, echoSecret));
    await first.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(first.getByRole('status')).toHaveText('dreamwalk.run finished');

    const failed = await turn(page, call('fail', 2, failSecret));
    await failed.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(failed.getByRole('status')).toHaveText('dreamwalk.run failed');
    await expect(failed).toContainText('Fixture rejected');

    const recovery = await turn(page, call('echo', 3, recoverySecret));
    await recovery.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(recovery.getByRole('status')).toHaveText('dreamwalk.run finished');

    expect(calls().map(c => c.name)).toEqual(['echo', 'fail', 'echo']);

    const log = readFileSync(info.outputPath('proxy.log'), 'utf8');
    expect(log).toContain('DREAMWALK MCP');
    expect(log).toMatch(/RUN +dreamwalk\.run/);
    expect(log).toMatch(/OK +dreamwalk\.run +[\d.]+m?s/);
    expect(log).toMatch(/ERROR +dreamwalk\.run/);
    expect(log).not.toMatch(/jsonrpc|mcp-superassistant-proxy|Fixture rejected|\x1b/);
    expect(log).not.toContain(echoSecret);
    expect(log).not.toContain(failSecret);
    expect(log).not.toContain(recoverySecret);
  });
}

test('content-script world cannot change proxyToken via mcp:update-server-config', async ({ lab }) => {
  test.skip(isFirefox, 'Chromium CDP-only: Playwright Firefox does not expose Runtime.enable / Performance.getMetrics');
  const { page, worker } = lab;
  const endpoint = await lab.startProxy('streamable-http');
  const session = await page.context().newCDPSession(page);
  try {
    let contextId = 0;
    session.on('Runtime.executionContextCreated', ({ context }) => {
      if (context.origin.startsWith('chrome-extension://')) contextId = context.id;
    });
    await session.send('Runtime.enable');
    await expect.poll(() => contextId).toBeGreaterThan(0);
    const result = await session.send('Runtime.evaluate', {
      contextId,
      awaitPromise: true,
      returnByValue: true,
      expression: `chrome.runtime.sendMessage({
        type: 'mcp:update-server-config',
        payload: { config: { uri: ${JSON.stringify(endpoint)}, connectionType: 'streamable-http', proxyToken: 'stolen-token' } }
      })`,
    });
    expect(result.exceptionDetails).toBeUndefined();
    expect(result.result.value).toMatchObject({
      success: false,
      error: expect.stringMatching(/options/i),
    });
  } finally {
    await session.detach();
  }
  expect(await worker.evaluate(() => chrome.storage.session.get('mcpProxyAuth'))).toEqual({});
});

test('Options preserves saved proxy token during same-origin URL edits and clears it on cross-origin save', async ({
  lab,
}, info) => {
  test.skip(
    isFirefox,
    'Playwright Firefox cannot drive moz-extension:// pages (Juggler skips them; BiDi stalls and crashes on close)',
  );
  const { page, worker } = lab;
  const token = 'fixture-only-token-123';
  const endpoint = await lab.startProxy('streamable-http', token);
  const options = await page.context().newPage();
  await options.goto(new URL('/options/index.html', worker.url()).href);
  const url = options.getByPlaceholder('http://localhost:3006/mcp');
  const field = options.getByLabel('Proxy token');
  const save = options.getByRole('button', { name: 'Save', exact: true });

  await expect(url).not.toHaveValue('');
  await options.getByLabel('Transport', { exact: true }).selectOption('streamable-http');
  await url.fill(endpoint);
  await field.fill(token);
  await save.click();
  await expect(options.getByText('Connected', { exact: true })).toBeVisible({ timeout: 15000 });

  await options.reload();
  await expect(url).toHaveValue(endpoint);
  await expect(field).toHaveValue(token);

  await url.fill(endpoint.replace('/mcp', '/mc'));
  await expect(field).toHaveValue(token);
  await url.fill(endpoint);
  await expect(field).toHaveValue(token);
  await save.click();
  await expect(options.getByText('Connected', { exact: true })).toBeVisible({ timeout: 15000 });
  await expect
    .poll(() => worker.evaluate(() => chrome.storage.session.get('mcpProxyAuth')))
    .toEqual({ mcpProxyAuth: { uri: endpoint, token } });
  await options.screenshot({ path: info.outputPath('url-edit-token-preserved.png') });

  const other = new URL(endpoint);
  other.port = String(Number(other.port) === 65000 ? 64999 : Number(other.port) + 1);
  await url.fill(other.href);
  await save.click();
  await expect.poll(() => worker.evaluate(() => chrome.storage.session.get('mcpProxyAuth'))).toEqual({});
  await expect(field).toHaveValue('');
});
