import { expect } from '@playwright/test';
import { test, turn } from './fixture';

test.describe('outer fence survival', () => {
  test.use({ automation: { autoExecute: false } });

  test('executes // @dw:run with stray dot and exposes View raw on conflicting trailing block', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect();

    const token = '7K2M9Q';
    const cleanCmd = [
      "gh pr review 5810 --body \"$(cat << 'REVEOF'",
      '```bash',
      'pytest tests/ -v',
      '```',
      'REVEOF',
      ')"',
    ].join('\n');
    const cleanCall = [
      '~~~js',
      `// @dw:run ${token} #20 {"timeout_ms":30000}`,
      `return await mcp.sample.start_process({ command: ${JSON.stringify(cleanCmd)}, timeout_ms: 30000 });`,
      `// @dw:end ${token} #20.`,
      '',
      '~~~',
    ].join('\n');

    const okCard = await turn(page, cleanCall);
    await expect(okCard).toBeVisible();
    await okCard.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(okCard.getByRole('status')).toHaveText('dreamwalk.run finished');
    await expect.poll(() => lab.calls().length).toBe(1);
    expect(lab.calls()[0]).toMatchObject({
      name: 'start_process',
      args: { command: cleanCmd, timeout_ms: 30000 },
    });

    const conflictingBlock = [
      '```js',
      `// @dw:run ${token} #21 {"timeout_ms":30000}`,
      'return await mcp.sample.start_process({ command: "echo \\"PRs:${prs}\\"", timeout_ms: 30000 });',
      `// @dw:end ${token} #21`,
      '```sig',
      'Let me fix spacing and emit it again.',
      `// @dw:run ${token} #21 {"timeout_ms":30000}`,
      'return await mcp.sample.start_process({ command: "echo \\"PRs: ${prs}\\"", timeout_ms: 30000 });',
      `// @dw:end ${token} #21`,
      '```',
    ].join('\n');

    const rejectedCard = await turn(page, conflictingBlock);
    await expect(rejectedCard).toBeVisible();
    await expect(rejectedCard.locator('.literal-error')).toHaveText(
      'Not runnable. Conflicting calls detected in this block. Resend the corrected block.',
    );
    await expect(rejectedCard.locator('.execute-button')).toHaveCount(0);
    await expect(rejectedCard.getByRole('button', { name: 'Run', exact: true })).toHaveCount(0);

    await rejectedCard.locator('.expand-button').click();
    const rawToggle = rejectedCard.locator('.raw-toggle');
    await expect(rawToggle).toBeVisible();
    await expect(rawToggle).toContainText('View raw');
    await rawToggle.click();
    await rejectedCard.getByRole('button', { name: 'Raw', exact: true }).click();

    const rawPre = rejectedCard.locator('.xml-results-panel pre');
    await expect(rawPre).toBeVisible();
    await expect(rawPre).toContainText('```sig');
    await expect(rawPre).toHaveText(conflictingBlock);
    expect(lab.calls()).toHaveLength(1);

    await page.screenshot({ path: info.outputPath('v3-conflicting-card-raw-view.png') });
  });

  test('executes // @dw:run with hostile JS tokens (backticks, triple tildes, quotes) verbatim', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect();

    const token = '8B4K2P';
    const payload = ['printf "%s\\n" "parts[2] [] parsed.name"', 'echo "```bash"', 'echo "~~~text"'].join('\n');
    const callText = [
      '~~~js',
      `// @dw:run ${token} #30 {"timeout_ms":30000}`,
      `return await mcp.sample.start_process({ command: ${JSON.stringify(payload)}, timeout_ms: 30000 });`,
      `// @dw:end ${token} #30`,
      '~~~',
    ].join('\n');

    const card = await turn(page, callText);
    await expect(card).toBeVisible();
    await expect(card.locator('.function-params')).toContainText('parts[2] [] parsed.name');

    await card.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(card.getByRole('status')).toHaveText('dreamwalk.run finished');
    await expect.poll(() => lab.calls().length).toBe(1);
    expect(lab.calls()[0]).toMatchObject({
      name: 'start_process',
      args: { command: payload, timeout_ms: 30000 },
    });

    await page.screenshot({ path: info.outputPath('v3-hostile-tokens-card.png') });
  });

  test('auto-reassembles host-split // @dw:run, hides consumed siblings, and executes verbatim', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect();

    const token = '9C5M7R';
    const first = [`// @dw:run ${token} #31 {"timeout_ms":30000}`, 'const cmd = [', '  \'echo "line-one"\','].join(
      '\n',
    );
    const middle = '  \'echo "line-middle"\',';
    const tail = `  'echo "line-end"',\n].join('\\n');\nreturn await mcp.sample.start_process({ command: cmd, timeout_ms: 30000 });\n// @dw:end ${token} #31`;

    await page.locator('main').evaluate(
      (main, { first, middle, tail }) => {
        const assistant = document.createElement('div');
        assistant.dataset.messageAuthorRole = 'assistant';
        const pre1 = document.createElement('pre');
        pre1.textContent = first;
        const p = document.createElement('p');
        p.textContent = middle;
        const pre2 = document.createElement('pre');
        pre2.textContent = tail;
        assistant.append(pre1, p, pre2);
        main.append(assistant);
      },
      { first, middle, tail },
    );

    const card = page.locator('main > div').last().locator('.function-block:visible');
    await expect(card).toBeVisible();
    await expect(card).toHaveAttribute('data-split-reassembled', 'true');
    const blockId = await card.getAttribute('data-block-id');
    expect(blockId).toBeTruthy();

    const merged = page.locator(`main > div [data-dw-merged-into="${blockId}"]`);
    await expect(merged).toHaveCount(2);
    for (let i = 0; i < 2; i++) {
      await expect(merged.nth(i)).toBeHidden();
    }

    await card.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(card.getByRole('status')).toHaveText('dreamwalk.run finished');
    await expect.poll(() => lab.calls().length).toBe(1);
    expect(lab.calls()[0]).toMatchObject({
      name: 'start_process',
      args: { command: 'echo "line-one"\necho "line-middle"\necho "line-end"', timeout_ms: 30000 },
    });

    await page.screenshot({ path: info.outputPath('v3-split-reassembled-card.png') });
  });

  test('strips injected citation nodes and ZWSP inside <pre><code> before execution', async ({ lab }) => {
    const { page } = lab;
    await lab.connect();

    const token = '4D6N8T';
    await page.locator('main').evaluate((main, token) => {
      const assistant = document.createElement('div');
      assistant.dataset.messageAuthorRole = 'assistant';
      const pre = document.createElement('pre');
      pre.innerHTML =
        `<code>// @dw:run ${token} #32 {"timeout_ms":30000}\u200B<sup data-turn-source-index="1">[1]</sup>\n` +
        `return await mcp.sample.start_process({ command: 'echo "clean"', timeout_ms: 30000 });\u200B<span class="citation">[2]</span><button>Copy</button>\n` +
        `// @dw:end ${token} #32</code>`;
      assistant.append(pre);
      main.append(assistant);
    }, token);

    const card = page.locator('main > div').last().locator('.function-block:visible');
    await expect(card).toBeVisible();
    await card.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(card.getByRole('status')).toHaveText('dreamwalk.run finished');
    await expect.poll(() => lab.calls().length).toBe(1);
    expect(lab.calls()[0]).toMatchObject({
      name: 'start_process',
      args: { command: 'echo "clean"', timeout_ms: 30000 },
    });
  });
});
