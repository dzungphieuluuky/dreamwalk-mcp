import { expect } from '@playwright/test';
import { test, turnAndRun } from './fixture';

async function readInstructionsText(page: import('@playwright/test').Page): Promise<string> {
  await page
    .getByRole('radio', { name: 'Instructions' })
    .or(page.getByRole('tab', { name: 'Instructions' }))
    .click();
  const pre = page.getByRole('tabpanel', { name: 'Instructions' }).locator('pre');
  await expect(pre).toBeVisible();
  await expect(pre).toContainText(/@@DW_CALL [A-HJ-NP-Z2-9]{6} /);
  return (await pre.textContent()) ?? '';
}

test.describe('discovery-first prompt, enabled-only lookup, and compact signatures', () => {
  test.use({ automation: { autoExecute: false } });

  test('prompt plugins toggle independently, persist and preserve the live call format', async ({ lab }, info) => {
    const { page } = lab;
    await lab.connect();
    const text = await readInstructionsText(page);
    expect(text).toContain('# Code principles:');
    expect(text).toContain('# Anti-slop code:');
    const panel = page.getByRole('tabpanel', { name: 'Instructions' });
    const toggle = panel.getByRole('checkbox', { name: 'Anti-slop code' });
    const preview = panel.locator('pre').last();
    await toggle.focus();
    await toggle.press('Space');
    await expect(toggle).not.toBeChecked();
    await expect(preview).not.toContainText('# Anti-slop code');
    await expect(preview).toContainText('# Performance optimization');
    await expect(preview).toContainText(text.match(/@@DW_CALL \w+/)![0]);
    await page.screenshot({ path: info.outputPath('plugins.png') });
    await page.reload();
    expect(await readInstructionsText(page)).not.toContain('# Anti-slop code');
    await toggle.check();
    await expect(preview).toContainText('# Anti-slop code');
    await expect(preview).toContainText('Here are the user requests:');
  });

  test('advertises tool_lookup and get_tool_schema with shared session token and excludes disabled tools', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect();

    const text = await readInstructionsText(page);
    expect(text).toContain('· 4 tools');
    expect(text).not.toContain('Brave test');
    expect(text).not.toContain('start_process');
    const tokens = [...text.matchAll(/@@DW_CALL ([A-HJ-NP-Z2-9]{6}) /g)].map(m => m[1]!);
    expect(tokens.length).toBeGreaterThanOrEqual(3);
    const token = tokens[0]!;
    expect(new Set(tokens).size).toBe(1);

    const blocks = [...text.matchAll(/^~~~text\n([\s\S]*?)\n~~~$/gm)].map(m => m[0]);
    const lookupBlock = blocks.find(b => b.includes('"tool":"tool_lookup"'));
    const schemaBlock = blocks.find(b => b.includes('"tool":"get_tool_schema"'));
    expect(lookupBlock).toBeTruthy();
    expect(schemaBlock).toBeTruthy();
    expect(lookupBlock).toContain(`@@DW_CALL ${token} `);
    expect(schemaBlock).toContain(`@@DW_CALL ${token} `);
    expect(lookupBlock).toContain(`@@DW_END ${token} 5`);
    expect(schemaBlock).toContain(`@@DW_END ${token} 6`);

    await page.screenshot({ path: info.outputPath('instructions-discovery.png') });

    // Extract and execute the tool_lookup example with query "echo" while sample.echo is enabled.
    const echoLookup = lookupBlock!
      .replace('"id":5', '"id":1')
      .replace('"query":"keyword"', '"query":"echo"')
      .replace(`@@DW_END ${token} 5`, `@@DW_END ${token} 1`);
    const lookupCard1 = await turnAndRun(page, echoLookup);
    await expect(lookupCard1.getByRole('status')).toHaveText('tool_lookup finished');
    await lookupCard1.getByRole('button', { name: 'Show details', exact: true }).click();
    await expect(lookupCard1.locator('.result-pre')).toContainText('sample.echo');

    const schema = await turnAndRun(page, schemaBlock!.replace('provider.tool', 'sample.echo'));
    await expect(schema.getByRole('status')).toHaveText('get_tool_schema finished');
    await schema.getByRole('button', { name: 'Show details', exact: true }).click();
    await expect(schema.locator('.result-pre')).toContainText('Brave test echo');
    const draft = page.getByPlaceholder('Message');
    await draft.fill('Preserve this draft');
    const echo = await turnAndRun(
      page,
      [
        '~~~text',
        `@@DW_CALL ${token} {"id":7,"tool":"sample.echo","message":"on demand"}`,
        `@@DW_END ${token} 7`,
        '~~~',
      ].join('\n'),
    );
    await expect(echo.getByRole('status')).toHaveText('sample.echo finished');
    await echo.getByRole('button', { name: 'Show details', exact: true }).click();
    await expect(echo.locator('.result-pre')).toContainText('on demand');
    await expect(draft).toHaveValue('Preserve this draft');
    expect(await page.evaluate(() => window.submissions)).toEqual([]);
    await page.screenshot({ path: info.outputPath('deferred-call.png') });

    // Disable sample.echo in the sidebar Tools tab and confirm tool_lookup excludes it.
    await page
      .getByRole('radio', { name: /^Tools/ })
      .or(page.getByRole('tab', { name: /^Tools/ }))
      .click();
    await page.getByPlaceholder('Search tools...').fill('echo');
    const echoCheckbox = page.getByRole('checkbox', { name: 'Enable echo' }).first();
    await expect(echoCheckbox).toBeChecked();
    await echoCheckbox.uncheck();
    await expect(echoCheckbox).not.toBeChecked();

    const echoLookup2 = lookupBlock!
      .replace('"id":5', '"id":2')
      .replace('"query":"keyword"', '"query":"echo"')
      .replace(`@@DW_END ${token} 5`, `@@DW_END ${token} 2`);
    const lookupCard2 = await turnAndRun(page, echoLookup2);
    await expect(lookupCard2.getByRole('status')).toHaveText('tool_lookup finished');
    await lookupCard2.getByRole('button', { name: 'Show details', exact: true }).click();
    await expect(lookupCard2.locator('.result-pre')).not.toContainText('sample.echo');

    expect(lab.calls().map(call => call.name)).toEqual(['echo']);
  });

  test.describe('explicit pins', () => {
    test.use({ eagerTools: ['sample.echo'] });
    test('lists only the selected upstream tool alongside built-ins', async ({ lab }) => {
      await lab.connect();
      const prompt = await readInstructionsText(lab.page);
      expect(prompt).toContain('· 5 tools');
      expect(prompt).toContain('sample.echo');
      expect(prompt).not.toContain('start_process');
    });
  });

  test('shows compact Expected signature (not pretty JSON) on non-EDIT_* dreamwalk.edit validation error', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect();

    const invalidWrite = [
      '~~~text',
      '@@DW_CALL DSCSIG {"id":1,"tool":"dreamwalk.edit","path":"   ","mode":"write"}',
      '@@DW_PART DSCSIG content',
      'hello',
      '@@DW_END DSCSIG 1',
      '~~~',
    ].join('\n');

    const card = await turnAndRun(page, invalidWrite);
    await expect(card.getByRole('status')).toHaveText('dreamwalk.edit failed');
    await card.getByRole('button', { name: 'Show details', exact: true }).click();
    const resultPre = card.locator('.function-result-error');
    await expect(resultPre).toContainText('Expected signature: dreamwalk.edit(');
    await expect(resultPre).toContainText('(hashline|write|append|undo)');
    await expect(resultPre).not.toContainText('Expected input_schema');
    await expect(resultPre).not.toContainText('"properties": {');

    await page.screenshot({ path: info.outputPath('compact-signature-error.png') });
  });
});
