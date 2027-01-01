import { expect } from '@playwright/test';
import { test, turn } from './fixture';

test.use({ automation: { autoExecute: false, autoInsert: true, autoSubmit: true, resultDelivery: 'inline' } });

for (const action of ['read', 'cancel', 'recover']) {
  test('Commander ' + action, async ({ lab }, info) => {
    const { page } = lab;
    await lab.connect();
    await page
      .getByRole('radio', { name: 'Instructions' })
      .or(page.getByRole('tab', { name: 'Instructions' }))
      .click();
    const instructions = page.getByRole('tabpanel', { name: 'Instructions' }).locator('pre');
    await expect(instructions).toContainText('dreamwalk.sh');
    const prompt = await instructions.innerText();
    const token = prompt.match(/@@DW_CALL ([A-HJ-NP-Z2-9]{6}) /)![1];
    async function run(id: number, args: Record<string, unknown>, command?: string) {
      const card = await turn(
        page,
        [
          '~~~text',
          '@@DW_CALL ' + token + ' ' + JSON.stringify({ id, ...args }),
          ...(command ? [command] : []),
          '@@DW_END ' + token + ' ' + id,
          '~~~',
        ].join('\n'),
      );
      await expect(card).toBeVisible();
      await expect(card).not.toContainText('Unrunnable tool call');
      await card.getByRole('button', { name: 'Run', exact: true }).click();
      await expect.poll(() => page.evaluate(() => window.submissions.length)).toBe(id);
      await page.screenshot({ path: info.outputPath('step-' + id + '.png') });
      return { card, text: await page.evaluate(i => window.submissions[i]!, id - 1) };
    }
    if (action === 'recover') {
      const line = 'abcdefghijklmno123456789';
      const result = await run(
        1,
        { tool: 'dreamwalk.sh', timeout_ms: 5000 },
        `node -e "console.log('${line}\\n'.repeat(100))"`,
      );
      expect(result.text).toContain('99 identical lines omitted');
      const recovered = await run(2, { tool: 'get_tool_result_range', call_id: '1', start_line: 2, end_line: 101 });
      expect(recovered.text.split(line)).toHaveLength(101);
      return;
    }
    const started = await run(
      1,
      { tool: 'dreamwalk.sh', timeout_ms: 15000, background: true },
      action === 'read' ? 'printf JOB_OK' : 'node -e "setTimeout(()=>{},12000)"',
    );
    const job_id = started.text.match(/job_[a-f0-9]{32}/)?.[0];
    expect(job_id).toBeTruthy();
    await expect.soft(started.card).toContainText('Job started', { timeout: 1000 });
    expect.soft(prompt).toContain('dreamwalk.job');
    if (action === 'read') {
      await page.getByTitle('Server settings', { exact: true }).click();
      await page.getByRole('button', { name: 'Save & Reconnect' }).click();
      await expect(page.getByText('Connected', { exact: true })).toBeVisible();
      await page
        .getByRole('radio', { name: 'Instructions' })
        .or(page.getByRole('tab', { name: 'Instructions' }))
        .click();
    }
    const out = await run(2, {
      tool: 'dreamwalk.job',
      action,
      job_id,
      ...(action === 'read' ? { cursor: 0, wait_ms: 1000 } : {}),
    });
    expect(out.text).toContain(action === 'read' ? 'JOB_OK' : 'canceled');
  });
}
