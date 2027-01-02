import { expect } from '@playwright/test';
import { test, turn, turnAndRun } from './fixture';

async function readInstructionsText(page: import('@playwright/test').Page): Promise<string> {
  await page
    .getByRole('radio', { name: 'Instructions' })
    .or(page.getByRole('tab', { name: 'Instructions' }))
    .click();
  const pre = page.getByRole('tabpanel', { name: 'Instructions' }).locator('pre');
  await expect(pre).toBeVisible();
  await expect(pre).toContainText(/\/\/ @dw:run [A-HJ-NP-Z2-9]{6} #1/);
  return (await pre.textContent()) ?? '';
}

test.describe('Code-Mode-first prompt, discovery via mcp.find/mcp.schema, and header validation', () => {
  test.use({ automation: { autoExecute: false } });

  test('prompt plugins toggle independently, persist and preserve the live call format', async ({ lab }, info) => {
    const { page } = lab;
    await lab.connect();
    const text = await readInstructionsText(page);
    expect(text).toContain('# Code principles:');
    expect(text).toContain('# Anti-slop code:');
    expect(text).toContain('# Performance optimization:');
    const panel = page.getByRole('tabpanel', { name: 'Instructions' });
    const toggle = panel.getByRole('checkbox', { name: 'Anti-slop code' });
    const preview = panel.locator('pre').last();
    await toggle.focus();
    await toggle.press('Space');
    await expect(toggle).not.toBeChecked();
    await expect(preview).not.toContainText('# Anti-slop code');
    await expect(preview).toContainText('# Performance optimization');
    await expect(preview).toContainText(text.match(/\/\/ @dw:run \w+ #1/)![0]);
    await page.screenshot({ path: info.outputPath('plugins.png') });
    await page.reload();
    expect(await readInstructionsText(page)).not.toContain('# Anti-slop code');
    await toggle.check();
    await expect(preview).toContainText('# Anti-slop code');
    await expect(preview).toContainText('Here are the user requests:');
  });

  test('advertises slim Code-Mode API with session token and runs mcp.find, mcp.schema, and upstream call in one script', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect();

    const text = await readInstructionsText(page);
    expect(text).toContain('· 1 tools');
    expect(text).toContain('mcp.find(query)');
    expect(text).toContain('mcp.schema(names)');
    expect(text).toContain('Providers:');
    expect(text).not.toContain('Brave test');
    expect(text).not.toContain('start_process');
    const tokens = [...text.matchAll(/\/\/ @dw:run ([A-HJ-NP-Z2-9]{6}) #1/g)].map(m => m[1]!);
    expect(tokens.length).toBeGreaterThanOrEqual(1);
    const token = tokens[0]!;
    expect(new Set(tokens).size).toBe(1);
    expect(text).toContain(`// @dw:end ${token} #1`);

    await page.screenshot({ path: info.outputPath('instructions-discovery.png') });

    const draft = page.getByPlaceholder('Message');
    await draft.fill('Preserve this draft');
    const scriptBlock = [
      '```js',
      `// @dw:run ${token} #7`,
      `const found = await mcp.find('echo');`,
      `const schemas = await mcp.schema(['sample.echo']);`,
      `const echoed = await mcp.sample.echo({ message: 'on demand' });`,
      `return { found, schemas, echoed };`,
      `// @dw:end ${token} #7`,
      '```',
    ].join('\n');
    const card = await turnAndRun(page, scriptBlock);
    await expect(card.getByRole('status')).toHaveText('dreamwalk.run finished');
    await card.getByRole('button', { name: 'Show details', exact: true }).click();
    await expect(card.locator('.result-pre')).toContainText('sample.echo');
    await expect(card.locator('.result-pre')).toContainText('Brave test echo');
    await expect(card.locator('.result-pre')).toContainText('on demand');
    await expect(draft).toHaveValue('Preserve this draft');
    expect(await page.evaluate(() => window.submissions)).toEqual([]);
    await page.screenshot({ path: info.outputPath('deferred-call.png') });

    expect(lab.calls().map(call => call.name)).toEqual(['echo']);

    // Disable sample.echo in the sidebar Tools tab and confirm daemon policy hides & blocks it live.
    await page
      .getByRole('radio', { name: /^Tools/ })
      .or(page.getByRole('tab', { name: /^Tools/ }))
      .click();
    await page.getByPlaceholder('Search tools...').fill('echo');
    const echoCheckbox = page.getByRole('checkbox', { name: 'Enable echo' }).first();
    await expect(echoCheckbox).toBeChecked();
    await echoCheckbox.uncheck();
    await expect(echoCheckbox).not.toBeChecked();

    const blockedBlock = [
      '```js',
      `// @dw:run ${token} #8`,
      `const found = await mcp.find('echo');`,
      `let blockedErr = '';`,
      `try { await mcp.sample.echo({ message: 'blocked' }); } catch (e) { blockedErr = String(e?.message || e); }`,
      `return { found, blockedErr };`,
      `// @dw:end ${token} #8`,
      '```',
    ].join('\n');
    const blockedCard = await turnAndRun(page, blockedBlock);
    await expect(blockedCard.getByRole('status')).toHaveText('dreamwalk.run finished');
    await blockedCard.getByRole('button', { name: 'Show details', exact: true }).click();
    const blockedText = (await blockedCard.locator('.result-pre').textContent()) ?? '';
    const blockedJson = JSON.parse(blockedText) as { found: unknown[]; blockedErr: string };
    expect(blockedJson.found).toEqual([]);
    expect(blockedJson.blockedErr).toContain('Tool "sample.echo" is disabled by policy.');
    expect(lab.calls().map(call => call.name)).toEqual(['echo']);
  });

  test.describe('explicit pins', () => {
    test.use({ eagerTools: ['sample.echo'] });
    test('counts pinned upstream tool alongside dreamwalk.run without bloating the prompt', async ({ lab }) => {
      await lab.connect();
      const prompt = await readInstructionsText(lab.page);
      expect(prompt).toContain('· 2 tools');
      expect(prompt).toContain('Providers:');
      expect(prompt).not.toContain('start_process');
    });
  });

  test('rejects disallowed // @dw:run sandboxMode option as non-runnable header error', async ({ lab }, info) => {
    const { page } = lab;
    await lab.connect();

    const invalidRun = [
      '```js',
      '// @dw:run DSCSIG #1 {"sandboxMode":"unsandboxed"}',
      'return await mcp.fs.edit({ path: "   ", mode: "write", content: "hello" });',
      '// @dw:end DSCSIG #1',
      '```',
    ].join('\n');

    const cards = await turn(page, invalidRun);
    const card = cards.first();
    await expect(card).toContainText('Not runnable.');
    await expect(card).toContainText('disallowed option "sandboxMode"');
    await expect(card.getByRole('button', { name: 'Run', exact: true })).toHaveCount(0);
    await page.screenshot({ path: info.outputPath('compact-signature-error.png') });
  });
});
