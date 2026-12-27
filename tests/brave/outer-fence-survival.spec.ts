import { expect } from '@playwright/test';
import { test, turn } from './fixture';

function literalCall(id: number, command: string, delimiter: string, fence = '````jsonl') {
  const ticks = fence.match(/^`+/)![0];
  return [
    fence,
    JSON.stringify({ type: 'function_call_start', name: 'sample.start_process', call_id: id }),
    JSON.stringify({ type: 'parameter', key: 'timeout_ms', value: 30000 }),
    JSON.stringify({ type: 'parameter_start', key: 'command', delimiter }),
    command,
    delimiter,
    JSON.stringify({ type: 'function_call_end', call_id: id }),
    ticks,
  ].join('\n');
}

test.describe('outer fence survival', () => {
  test.use({ automation: { autoExecute: false } });

  test('executes a 4-backtick call containing an embedded triple-backtick rust fence verbatim', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect();

    const reviewCommand = [
      "gh pr review 42 --comment --body \"$(cat <<'EOF'",
      'Looks good overall, one minor note:',
      '```rust',
      'let x = 0.0;',
      '```',
      'EOF',
      ')"',
    ].join('\n');

    const card = await turn(page, literalCall(1, reviewCommand, 'END_REVIEW_1', '````jsonl'));
    await expect(card).toBeVisible();

    const runButton = card.getByRole('button', { name: 'Run', exact: true });
    await expect(runButton).toBeVisible();
    await runButton.click();

    await expect(card.getByRole('status')).toHaveText('sample.start_process finished');
    await expect.poll(() => lab.calls().length).toBe(1);
    expect(lab.calls()[0]).toMatchObject({
      name: 'start_process',
      args: { command: reviewCommand, timeout_ms: 30000 },
    });
    expect(lab.calls()[0]?.args.command).toContain('```rust\nlet x = 0.0;\n```');

    await page.screenshot({ path: info.outputPath('four-backtick-executed.png') });
  });

  test('executes language-tag-agnostic outer fences (````text and bare ````)', async ({ lab }) => {
    const { page } = lab;
    await lab.connect();

    const textCmd = 'echo "from text fence"';
    const bareCmd = 'echo "from bare fence"';

    const textCard = await turn(page, literalCall(2, textCmd, 'END_TEXT_2', '````text'));
    await textCard.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(textCard.getByRole('status')).toHaveText('sample.start_process finished');

    const bareCard = await turn(page, literalCall(3, bareCmd, 'END_BARE_3', '````'));
    await bareCard.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(bareCard.getByRole('status')).toHaveText('sample.start_process finished');

    await expect.poll(() => lab.calls().length).toBe(2);
    expect(lab.calls().map(c => ({ name: c.name, command: c.args.command }))).toEqual([
      { name: 'start_process', command: textCmd },
      { name: 'start_process', command: bareCmd },
    ]);
  });

  test('diagnoses a host-split literal block after Stop button clears without executing', async ({ lab }, info) => {
    const { page } = lab;
    await lab.connect();

    await page.locator('main').evaluate(main => {
      const stop = document.createElement('button');
      stop.setAttribute('data-testid', 'stop-button');
      stop.textContent = 'Stop generating';
      main.appendChild(stop);
    });

    const firstPreText = [
      JSON.stringify({ type: 'function_call_start', name: 'sample.start_process', call_id: 3 }),
      JSON.stringify({ type: 'parameter', key: 'timeout_ms', value: 30000 }),
      JSON.stringify({ type: 'parameter_start', key: 'command', delimiter: 'END_SPLIT' }),
      "gh pr review 7 --body \"$(cat <<'EOF'",
      '```rust',
    ].join('\n');
    const tailPreText = ['END_SPLIT', JSON.stringify({ type: 'function_call_end', call_id: 3 })].join('\n');

    await page.locator('main').evaluate(
      (main, { first, tail }) => {
        const assistant = document.createElement('div');
        assistant.dataset.messageAuthorRole = 'assistant';
        const pre1 = document.createElement('pre');
        pre1.textContent = first;
        const prose = document.createElement('p');
        prose.textContent = 'let x = 0.0;';
        const pre2 = document.createElement('pre');
        pre2.textContent = tail;
        assistant.append(pre1, prose, pre2);
        main.append(assistant);
      },
      { first: firstPreText, tail: tailPreText },
    );

    const card = page.locator('main > div').last().locator('.function-block:visible');
    await expect(card).toBeVisible();

    // While Stop button is visible, split-fence diagnostic must stay suppressed.
    await page.waitForTimeout(1_500);
    await expect(card).not.toHaveAttribute('data-split-fence', 'true');
    await expect(card.locator('[data-split-fence="true"]')).toHaveCount(0);
    await expect(card.locator('.execute-button')).toHaveCount(0);

    // Removing the Stop button allows monitorNode's 1s interval to surface the diagnostic within 3s.
    await page.locator('[data-testid="stop-button"]').evaluate(el => el.remove());

    const diagnostic = card.locator('.literal-error[data-split-fence="true"]');
    await expect(diagnostic).toBeVisible({ timeout: 3_000 });
    await expect(diagnostic).toHaveAttribute('role', 'status');
    await expect(diagnostic).toContainText('~~~text');
    await expect(card).toHaveAttribute('data-split-fence', 'true');
    await expect(card.locator('.execute-button')).toHaveCount(0);
    await expect(card.locator('.stalled-indicator')).toHaveCount(0);
    expect(lab.calls()).toHaveLength(0);

    await page.screenshot({ path: info.outputPath('split-fence-diagnostic.png') });
  });

  test('executes trailing-blank-line fence and exposes View raw on Gemini-style rejected block', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect();

    const blankLineCmd = 'echo "blank line before closing fence"';
    const blankLineCall = [
      '````jsonl',
      JSON.stringify({ type: 'function_call_start', name: 'sample.start_process', call_id: 10 }),
      JSON.stringify({ type: 'parameter', key: 'timeout_ms', value: 30000 }),
      JSON.stringify({ type: 'parameter_start', key: 'command', delimiter: 'END_BLANK_10' }),
      blankLineCmd,
      'END_BLANK_10',
      JSON.stringify({ type: 'function_call_end', call_id: 10 }),
      '',
      '````',
    ].join('\n');

    const okCard = await turn(page, blankLineCall);
    await expect(okCard).toBeVisible();
    await okCard.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(okCard.getByRole('status')).toHaveText('sample.start_process finished');
    await expect.poll(() => lab.calls().length).toBe(1);
    expect(lab.calls()[0]).toMatchObject({
      name: 'start_process',
      args: { command: blankLineCmd, timeout_ms: 30000 },
    });

    const geminiRejectedBlock = [
      '````jsonl',
      JSON.stringify({ type: 'function_call_start', name: 'sample.start_process', call_id: 11 }),
      JSON.stringify({ type: 'parameter', key: 'timeout_ms', value: 30000 }),
      JSON.stringify({ type: 'parameter_start', key: 'command', delimiter: 'END_GEMINI_11' }),
      'echo "first"',
      'END_GEMINI_11',
      JSON.stringify({ type: 'function_call_end', call_id: 11 }),
      '````sig',
      'Let me double-check and repeat that call.',
      JSON.stringify({ type: 'function_call_start', name: 'sample.start_process', call_id: 11 }),
      JSON.stringify({ type: 'parameter', key: 'timeout_ms', value: 30000 }),
      JSON.stringify({ type: 'parameter_start', key: 'command', delimiter: 'END_GEMINI_11' }),
      'echo "repeat"',
      'END_GEMINI_11',
      JSON.stringify({ type: 'function_call_end', call_id: 11 }),
      '````',
    ].join('\n');

    const rejectedCard = await turn(page, geminiRejectedBlock);
    await expect(rejectedCard).toBeVisible();
    await expect(rejectedCard.locator('.literal-error')).toHaveText(
      'Not runnable. Expected only one call in this block. Resend the corrected block.',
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
    await expect(rawPre).toContainText('````sig');
    await expect(rawPre).toHaveText(geminiRejectedBlock);
    expect(lab.calls()).toHaveLength(1);

    await page.screenshot({ path: info.outputPath('rejected-card-raw-view.png') });
  });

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
