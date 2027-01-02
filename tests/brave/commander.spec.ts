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
    await expect(instructions).toContainText('mcp.sh');
    const prompt = await instructions.innerText();
    const token = prompt.match(/\/\/ @dw:run ([A-HJ-NP-Z2-9]{6}) #1/)![1];
    async function run(id: number, body: string, opts?: Record<string, unknown>) {
      const header = `// @dw:run ${token} #${id}${opts ? ' ' + JSON.stringify(opts) : ''}`;
      const card = await turn(page, ['```js', header, body, `// @dw:end ${token} #${id}`, '```'].join('\n'));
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
        `return await mcp.sh({ command: ${JSON.stringify(`i=1; while [ $i -le 100 ]; do echo ${line}; i=$((i+1)); done`)}, timeout_ms: 5000 });`,
      );
      expect(result.text).toContain('×100');
      const spilled = await run(
        2,
        `const rows = Array.from({ length: 1200 }, (_, i) => 'ROW_' + (i + 1) + '_' + 'x'.repeat(20));\nconsole.log(rows.join('\\n'));\nreturn 'done';`,
      );
      const artifactId = spilled.text.match(/artifact "([^"]+)"/)?.[1];
      expect(artifactId).toBeTruthy();
      const recovered = await run(3, `return await mcp.artifact(${JSON.stringify(artifactId)}, 500, 502);`);
      expect(recovered.text).toContain('ROW_500_');
      expect(recovered.text).toContain('ROW_502_');
      return;
    }
    const scopeUrl = page.url();
    const policyRes = await fetch(`${lab.origin}/v1/policies/${encodeURIComponent(scopeUrl)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sandboxMode: 'strict' }),
    });
    expect(policyRes.status).toBe(200);
    try {
      const started = await run(
        1,
        `return await mcp.sh({ command: ${JSON.stringify(action === 'read' ? 'printf JOB_OK' : '/opt/dw-runtime/node -e "setTimeout(()=>{},12000)"')}, timeout_ms: 15000, background: true });`,
      );
      // Sandboxed Code Mode explicitly rejects background jobs so no process outlives the sandbox.
      expect(started.text).toContain('Background shell jobs are not supported inside a sandboxed Code Mode run');
    } finally {
      await fetch(`${lab.origin}/v1/policies/${encodeURIComponent(scopeUrl)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sandboxMode: null }),
      }).catch(() => {});
    }
  });
}
