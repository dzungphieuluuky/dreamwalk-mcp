import { expect } from '@playwright/test';
import { call, test, turn } from './fixture';

test('// @dw:run preserves exact string arguments end-to-end', async ({ lab }, info) => {
  const { page, calls } = lab;
  await lab.connect('streamable-http');

  const leadingZero = await turn(page, call('echo', 701, '007'));
  await leadingZero.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(leadingZero.getByRole('status')).toHaveText('dreamwalk.run finished');

  const boolLike = await turn(page, call('echo', 702, 'true'));
  await boolLike.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(boolLike.getByRole('status')).toHaveText('dreamwalk.run finished');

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
    await lab.connect('streamable-http');

    // 1. tool_disabled: disable dreamwalk.run in sidebar and run manually.
    await page.getByPlaceholder('Search tools...').fill('run');
    const runToggle = page.getByRole('checkbox', { name: 'Enable run' }).first();
    await runToggle.click();
    await expect(runToggle).not.toBeChecked();

    const disabledCard = await turn(page, call('echo', 801, 'should-not-run'));
    await disabledCard.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(disabledCard.getByRole('status')).toHaveText('dreamwalk.run failed');
    await expect(disabledCard).toContainText(/disabled/i);
    await expect(disabledCard).not.toContainText(/Already executed/i);

    // Re-enable dreamwalk.run for the remaining checks.
    await runToggle.click();
    await expect(runToggle).toBeChecked();

    // 2. Disallowed header option (sandboxMode): must fail closed as non-runnable without running.
    const disallowedRun = [
      '```js',
      '// @dw:run TYPERR #802 {"sandboxMode":"unsandboxed"}',
      'return await mcp.sample.start_process({ command: "rm -rf example-dir", timeout_ms: 30000 });',
      '// @dw:end TYPERR #802',
      '```',
    ].join('\n');
    const blockedCard = await turn(page, disallowedRun);
    await expect(blockedCard).toContainText(/disallowed option "sandboxMode"/i);
    await expect(blockedCard).not.toContainText(/Already executed/i);
    await expect(blockedCard.getByRole('button', { name: 'Run', exact: true })).toHaveCount(0);

    // 3. ToolResultError: run sample.fail with control-like prose thrown inside dreamwalk.run.
    //    Must render Failed and never be misclassified as duplicate-completed.
    const failScript = [
      '// @dw:run TYPERR #803',
      'const res = await mcp.sample.fail({ message: "Already executed: not a dedupe" });',
      'if (res?.isError) throw new Error(res.content?.[0]?.text ?? "sample.fail failed");',
      'return res;',
      '// @dw:end TYPERR #803',
    ].join('\n');
    const failCard = await turn(page, failScript);
    await expect(failCard.getByRole('status')).toHaveText('dreamwalk.run failed');
    await expect(failCard).not.toContainText(/Already executed — use Run again/i);

    const executedNames = calls().map(c => c.name);
    expect(executedNames).not.toContain('echo');
    expect(executedNames).not.toContain('start_process');
    expect(executedNames).toContain('fail');

    await page.screenshot({ path: info.outputPath('typed-errors.png') });
  });
});
