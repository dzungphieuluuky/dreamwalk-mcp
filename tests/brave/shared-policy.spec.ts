import { expect } from '@playwright/test';
import { call, test, turn, turnAndRun } from './fixture';

test.use({ automation: { autoExecute: true } });

test('script eligibility, effect badges and repeat protection agree across short and full names', async ({
  lab,
}, info) => {
  const { page } = lab;
  await lab.connect();
  const command = (id: number, value: string, tool = 'sample.start_process') =>
    [`@@DW_CALL SHRPOL ${JSON.stringify({ id, tool, timeout_ms: 30000 })}`, value, `@@DW_END SHRPOL ${id}`].join('\n');
  const arm = await turnAndRun(page, call('echo', 1, 'ready'));
  await expect(arm.getByRole('status')).toHaveText('sample.echo finished');
  await page.getByRole('button', { name: /MCP Settings -/ }).click();
  await page.getByText('Command Guardrail', { exact: true }).click();
  await expect(page.locator('#command-guardrail-toggle')).toBeChecked();
  await page.locator('.mcp-close-button').click();
  const script = await turn(page, command(2, 'npm test', 'start_process'));
  await expect(script.locator('.dw-risk-badge')).toContainText('Shell command');
  await expect(script).toContainText('requires manual approval');
  await expect(script.locator('.dw-lifecycle-pill')).toHaveText('Blocked');
  await script.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(script.getByRole('status')).toHaveText('start_process finished');
  const repeat = await turn(page, command(3, 'npm test'));
  await expect(repeat).toContainText('requires manual approval');
  await expect(repeat.locator('.dw-lifecycle-pill')).toHaveText('Blocked');
  expect(lab.calls().map(c => c.name)).toEqual(['echo', 'start_process']);
  await page.screenshot({ path: info.outputPath('blocked-script.png') });
  await repeat.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(repeat.getByRole('status')).toHaveText('sample.start_process finished');
  await expect(repeat.locator('.dw-lifecycle-pill')).toContainText('Completed');
  for (const id of [4, 5]) {
    const inspect = await turn(page, command(id, 'pwd'));
    await expect(inspect.locator('.dw-risk-badge')).toContainText('Read-only');
    await expect(inspect.getByRole('status')).toHaveText('sample.start_process finished');
  }
  expect(
    lab
      .calls()
      .slice(1)
      .map(c => c.args.command),
  ).toEqual(['npm test', 'npm test', 'pwd', 'pwd']);
});

test('shows a discovered read-only hint even when the short name says nothing about effects', async ({ lab }) => {
  await lab.connect();
  const card = await turn(lab.page, call('slow', 1, 'preview').replace('sample.slow', 'slow'));
  await expect(card.locator('.dw-risk-badge')).toContainText('Read-only');
  expect(lab.calls()).toEqual([]);
});

test('manual approval is single-use and scoped to canonical arguments', async ({ lab }) => {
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
