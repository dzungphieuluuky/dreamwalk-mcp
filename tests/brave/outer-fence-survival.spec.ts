import { expect } from '@playwright/test';
import { test, turn } from './fixture';

test.describe('outer fence survival', () => {
  test.use({ automation: { autoExecute: false } });

  test('executes v2 @@DW_CALL with stray dot and exposes View raw on conflicting Gemini-style v2 block', async ({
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
      '~~~text',
      `@@DW_CALL ${token} ${JSON.stringify({ id: 20, tool: 'sample.start_process', timeout_ms: 30000 })}`,
      cleanCmd,
      `@@DW_END ${token} 20.`,
      '',
      '~~~',
    ].join('\n');

    const okCard = await turn(page, cleanCall);
    await expect(okCard).toBeVisible();
    await okCard.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(okCard.getByRole('status')).toHaveText('sample.start_process finished');
    await expect.poll(() => lab.calls().length).toBe(1);
    expect(lab.calls()[0]).toMatchObject({
      name: 'start_process',
      args: { command: cleanCmd, timeout_ms: 30000 },
    });

    const conflictingV2Block = [
      '```text',
      `@@DW_CALL ${token} ${JSON.stringify({ id: 21, tool: 'sample.start_process', timeout_ms: 30000 })}`,
      'echo "PRs:${prs}"',
      `@@DW_END ${token} 21`,
      '```sig',
      'Let me fix spacing and emit it again.',
      `@@DW_CALL ${token} ${JSON.stringify({ id: 21, tool: 'sample.start_process', timeout_ms: 30000 })}`,
      'echo "PRs: ${prs}"',
      `@@DW_END ${token} 21`,
      '```',
    ].join('\n');

    const rejectedCard = await turn(page, conflictingV2Block);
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

    const rawPre = rejectedCard.locator('.xml-results-panel pre');
    await expect(rawPre).toBeVisible();
    await expect(rawPre).toContainText('```sig');
    await expect(rawPre).toHaveText(conflictingV2Block);
    expect(lab.calls()).toHaveLength(1);

    await page.screenshot({ path: info.outputPath('v2-conflicting-card-raw-view.png') });
  });

  test('executes base64-encoded v2 @@DW_CALL with hostile tokens and shows decoded plaintext', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect();

    const token = '8B4K2P';
    const payload = ['printf "%s\\n" "parts[2] [] parsed.name"', 'echo "```bash"', 'echo "~~~text"'].join('\n');
    const b64 = Buffer.from(payload, 'utf8').toString('base64');
    const wrappedB64 = b64.match(/.{1,76}/g)?.join('\n') ?? b64;
    const callText = [
      '~~~text',
      `@@DW_CALL ${token} ${JSON.stringify({ id: 30, tool: 'sample.start_process', timeout_ms: 30000, encoding: 'base64' })}`,
      wrappedB64,
      `@@DW_END ${token} 30`,
      '~~~',
    ].join('\n');

    const card = await turn(page, callText);
    await expect(card).toBeVisible();
    await expect(card.locator('.function-params')).toContainText('parts[2] [] parsed.name');
    await expect(card.locator('.function-params')).not.toContainText(b64.slice(0, 24));

    await card.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(card.getByRole('status')).toHaveText('sample.start_process finished');
    await expect.poll(() => lab.calls().length).toBe(1);
    expect(lab.calls()[0]).toMatchObject({
      name: 'start_process',
      args: { command: payload, timeout_ms: 30000 },
    });
    expect('encoding' in (lab.calls()[0]?.args ?? {})).toBe(false);

    await page.screenshot({ path: info.outputPath('v2-base64-card.png') });
  });

  test('auto-reassembles host-split v2 @@DW_CALL, hides consumed siblings, and executes verbatim', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect();

    const token = '9C5M7R';
    const first = [
      `@@DW_CALL ${token} ${JSON.stringify({ id: 31, tool: 'sample.start_process', timeout_ms: 30000 })}`,
      'echo "line-one"',
    ].join('\n');
    const middle = 'echo "line-middle"';
    const tail = `echo "line-end"\n@@DW_END ${token} 31`;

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
    await expect(card.getByRole('status')).toHaveText('sample.start_process finished');
    await expect.poll(() => lab.calls().length).toBe(1);
    expect(lab.calls()[0]).toMatchObject({
      name: 'start_process',
      args: { command: 'echo "line-one"\necho "line-middle"\necho "line-end"', timeout_ms: 30000 },
    });

    await page.screenshot({ path: info.outputPath('v2-split-reassembled-card.png') });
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
        `<code>@@DW_CALL ${token} {"id":32,"tool":"sample.start_process","timeout_ms":30000}\u200B<sup data-turn-source-index="1">[1]</sup>\n` +
        `echo "clean"\u200B<span class="citation">[2]</span><button>Copy</button>\n` +
        `@@DW_END ${token} 32</code>`;
      assistant.append(pre);
      main.append(assistant);
    }, token);

    const card = page.locator('main > div').last().locator('.function-block:visible');
    await expect(card).toBeVisible();
    await card.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(card.getByRole('status')).toHaveText('sample.start_process finished');
    await expect.poll(() => lab.calls().length).toBe(1);
    expect(lab.calls()[0]).toMatchObject({
      name: 'start_process',
      args: { command: 'echo "clean"', timeout_ms: 30000 },
    });
  });
});
