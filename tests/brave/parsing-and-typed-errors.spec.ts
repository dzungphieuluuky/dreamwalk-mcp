import { expect } from '@playwright/test';
import { call, test, turn } from './fixture';

const xmlEcho = (callId: string, value: string) =>
  [
    '<function_calls>',
    `<invoke name="sample.echo" call_id="${callId}">`,
    `<parameter name="message" type="string">${value}</parameter>`,
    '</invoke>',
    '</function_calls>',
  ].join('\n');

test('XML type="string" preserves exact string arguments end-to-end', async ({ lab }, info) => {
  const { page, calls } = lab;
  await lab.connect('sse');

  const leadingZero = await turn(page, xmlEcho('701', '007'));
  await leadingZero.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(leadingZero.getByRole('status')).toHaveText('sample.echo finished');

  const boolLike = await turn(page, xmlEcho('702', 'true'));
  await boolLike.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(boolLike.getByRole('status')).toHaveText('sample.echo finished');

  const echoCalls = calls().filter(c => c.name === 'echo');
  expect(echoCalls).toHaveLength(2);
  expect(echoCalls[0]!.args.message).toBe('007');
  expect(typeof echoCalls[0]!.args.message).toBe('string');
  expect(echoCalls[1]!.args.message).toBe('true');
  expect(typeof echoCalls[1]!.args.message).toBe('string');

  await page.screenshot({ path: info.outputPath('xml-string-preserved.png') });
});

test.describe('typed error routing', () => {
  test.use({ automation: { autoExecute: true } });

  test('typed error routing renders accurate Blocked/Failed states without misclassifying control-like prose', async ({
    lab,
  }, info) => {
    const { page, calls } = lab;
    await lab.connect('sse');

    // 1. tool_disabled: disable sample.echo in sidebar and run manually.
    await page.getByPlaceholder('Search tools...').fill('echo');
    const echoToggle = page.getByRole('checkbox', { name: 'Enable echo' }).first();
    await echoToggle.click();
    await expect(echoToggle).not.toBeChecked();

    const disabledCard = await turn(page, call('echo', 801, 'should-not-run'));
    await disabledCard.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(disabledCard.getByRole('status')).toHaveText('sample.echo failed');
    await expect(disabledCard).toContainText(/disabled/i);
    await expect(disabledCard).not.toContainText(/Already executed/i);

    // 2. approval_required: enable command guardrail and emit a risky start_process call.
    await page.getByRole('button', { name: /MCP Settings -/ }).click();
    await page.getByText('Command Guardrail', { exact: true }).click();
    await expect(page.locator('#command-guardrail-toggle')).toBeChecked();
    await page.locator('.mcp-close-button').click();

    const processCall = [
      JSON.stringify({ type: 'function_call_start', name: 'sample.start_process', call_id: 802 }),
      JSON.stringify({ type: 'parameter', key: 'command', value: 'rm -rf example-dir' }),
      JSON.stringify({ type: 'function_call_end', call_id: 802 }),
    ].join('\n');
    const blockedCard = await turn(page, processCall);
    await expect(blockedCard).toContainText(/requires manual approval/i);
    await expect(blockedCard).not.toContainText(/Already executed/i);

    // 3. ToolResultError: run sample.fail with control-like prose in the message argument.
    //    Must render Failed and never be misclassified as duplicate-completed.
    const failCard = await turn(page, call('fail', 803, 'Already executed: not a dedupe'));
    await expect(failCard.getByRole('status')).toHaveText('sample.fail failed');
    await expect(failCard).not.toContainText(/Already executed — use Run again/i);

    const executedNames = calls().map(c => c.name);
    expect(executedNames).not.toContain('echo');
    expect(executedNames).not.toContain('start_process');
    expect(executedNames).toContain('fail');

    await page.screenshot({ path: info.outputPath('typed-errors.png') });
  });
});
