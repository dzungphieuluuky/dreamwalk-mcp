import { expect } from '@playwright/test';
import { call, isFirefox, test, turn, turnAndRun } from './fixture';

test.use({ automation: { autoExecute: true } });

test('Command Guardrail gates dreamwalk.run calls and shows Modifies state badge', async ({ lab }, info) => {
  const { page } = lab;
  await lab.connect();
  const arm = await turnAndRun(page, call('echo', 1, 'ready'));
  await expect(arm.getByRole('status')).toHaveText('dreamwalk.run finished');
  await page.getByRole('button', { name: /MCP Settings -/ }).click();
  await page.getByText('Command Guardrail', { exact: true }).click();
  await expect(page.locator('#command-guardrail-toggle')).toBeChecked();
  await page.locator('.mcp-close-button').click();

  const command = (id: number, value: string) =>
    [
      '```js',
      `// @dw:run SHRPOL #${id} {"timeout_ms":30000}`,
      `return await mcp.sample.start_process({ command: ${JSON.stringify(value)}, timeout_ms: 30000 });`,
      `// @dw:end SHRPOL #${id}`,
      '```',
    ].join('\n');

  const script = await turn(page, command(2, 'npm test'));
  await expect(script.locator('.dw-risk-badge')).toContainText('Modifies state');
  await expect(script).toContainText('requires manual approval');
  await expect(script.locator('.dw-lifecycle-pill')).toHaveText('Blocked');
  await script.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(script.getByRole('status')).toHaveText('dreamwalk.run finished');

  const repeat = await turn(page, command(3, 'npm test'));
  await expect(repeat).toContainText('requires manual approval');
  await expect(repeat.locator('.dw-lifecycle-pill')).toHaveText('Blocked');
  expect(lab.calls().map(c => c.name)).toEqual(['echo', 'start_process']);
  await page.screenshot({ path: info.outputPath('blocked-script.png') });

  await repeat.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(repeat.getByRole('status')).toHaveText('dreamwalk.run finished');
  await expect(repeat.locator('.dw-lifecycle-pill')).toContainText('Completed');
  expect(
    lab
      .calls()
      .slice(1)
      .map(c => c.args.command),
  ).toEqual(['npm test', 'npm test']);
});

test('shows Modifies state badge on Code Mode dreamwalk.run blocks', async ({ lab }) => {
  await lab.connect();
  const card = await turn(lab.page, call('slow', 1, 'preview'));
  await expect(card.locator('.dw-risk-badge')).toContainText('Modifies state');
  expect(lab.calls()).toEqual([]);
});

test('manual approval is single-use and scoped to canonical arguments', async ({ lab }) => {
  test.skip(isFirefox, 'Chromium CDP-only: Playwright Firefox does not expose Runtime.enable / Performance.getMetrics');
  await lab.connect();
  const session = await lab.page.context().newCDPSession(lab.page);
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
    expression: `(async () => {
      const toolName = 'sample.echo';
      const args = { message: 'reviewed', timeout_ms: 10 };
      const mint = async () => (await chrome.runtime.sendMessage({
        type: 'mcp:mint-manual-approval', payload: { toolName, args }
      })).token;
      const run = async (manualApprovalToken, args) => (await chrome.runtime.sendMessage({
        type: 'mcp:call-tool', payload: { toolName, args, manualApprovalToken }
      })).success;
      const changed = await run(await mint(), { ...args, message: 'changed' });
      const token = await mint();
      const accepted = await run(token, { timeout_ms: 10, message: 'reviewed' });
      const replay = await run(token, args);
      const stale = await mint();
      const config = await chrome.runtime.sendMessage({ type: 'mcp:get-server-config' });
      const updated = await chrome.runtime.sendMessage({
        type: 'mcp:update-server-config', payload: { config: { uri: config.payload.uri + '?next=1' } }
      });
      const rejected = await chrome.runtime.sendMessage({
        type: 'mcp:call-tool', payload: { toolName, args, manualApprovalToken: stale }
      });
      return { changed, accepted, replay, updated: updated.success, staleError: rejected.error };
    })()`,
  });
  await session.detach();
  expect(result.exceptionDetails).toBeUndefined();
  expect(result.result.value).toEqual({
    changed: false,
    accepted: true,
    replay: false,
    updated: true,
    staleError: expect.stringMatching(/approval/i),
  });
  expect(lab.calls().map(c => c.args.message)).toEqual(['reviewed']);
});
