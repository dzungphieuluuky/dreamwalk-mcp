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
    await expect(diagnostic).toContainText('4-backtick');
    await expect(card).toHaveAttribute('data-split-fence', 'true');
    await expect(card.locator('.execute-button')).toHaveCount(0);
    await expect(card.locator('.stalled-indicator')).toHaveCount(0);
    expect(lab.calls()).toHaveLength(0);

    await page.screenshot({ path: info.outputPath('split-fence-diagnostic.png') });
  });
});
