import { expect } from '@playwright/test';
import { test, turn } from './fixture';

function literalCall(id: number, command: string, delimiter: string, closingLine = delimiter, fence = '````jsonl') {
  const ticks = fence.match(/^`+/)![0];
  return [
    fence,
    JSON.stringify({ type: 'function_call_start', name: 'sample.start_process', call_id: id }),
    JSON.stringify({ type: 'parameter', key: 'timeout_ms', value: 30000 }),
    JSON.stringify({ type: 'parameter_start', key: 'command', delimiter }),
    command,
    closingLine,
    JSON.stringify({ type: 'function_call_end', call_id: id }),
    ticks,
  ].join('\n');
}

async function readSessionSentinel(page: import('@playwright/test').Page): Promise<{
  sentinel: string;
  text: string;
}> {
  await page.getByRole('tab', { name: 'Instructions' }).click();
  const pre = page.getByRole('tabpanel', { name: 'Instructions' }).locator('pre');
  await expect(pre).toBeVisible();
  await expect(pre).toContainText(/DW_END_[A-HJ-NP-Z2-9]{6}/);
  const text = (await pre.textContent()) ?? '';
  const match = text.match(/DW_END_[A-HJ-NP-Z2-9]{6}/);
  expect(match?.[0]).toBeTruthy();
  return { sentinel: match![0], text };
}

test.describe('per-session sentinel delimiter', () => {
  test.use({ automation: { autoExecute: false } });

  test('sidebar Instructions tab emits a stable per-session DW_END_* sentinel (not END_COMMAND_1)', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect();

    const { sentinel, text } = await readSessionSentinel(page);
    expect(text).not.toContain('END_COMMAND_1');

    const exampleMatch = text.match(/^````jsonl\n[\s\S]*?\n````$/m);
    expect(exampleMatch?.[0]).toBeTruthy();
    const exampleLines = exampleMatch![0].split('\n');
    expect(exampleLines).toContainEqual(expect.stringContaining(`"delimiter":"${sentinel}"`));
    const endIdx = exampleLines.findIndex(line => line.includes('"type":"function_call_end"'));
    expect(exampleLines[endIdx - 1]).toBe(sentinel);

    // Switching tabs away and back keeps the exact same session sentinel.
    await page.getByRole('tab', { name: /^Tools/ }).click();
    await expect(page.getByRole('tabpanel', { name: /^Tools/ })).toBeVisible();
    const second = await readSessionSentinel(page);
    expect(second.sentinel).toBe(sentinel);

    await page.screenshot({ path: info.outputPath('session-sentinel-instructions.png') });
  });

  test('executes session sentinel, indented closing sentinel, historical sentinel, and fails closed on EOF', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect();

    const { sentinel } = await readSessionSentinel(page);

    // Turn 1: embedded END_COMMAND_1, EOF, and ```rust closed by indented + trailing-spaced sentinel.
    const turn1Command = ["cat <<'EOF'", 'END_COMMAND_1', '```rust', 'let x = 0.0;', '```', 'EOF'].join('\n');
    const card1 = await turn(page, literalCall(1, turn1Command, sentinel, `  ${sentinel}  `));
    await expect(card1).toBeVisible();
    await card1.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(card1.getByRole('status')).toHaveText('sample.start_process finished');
    await expect.poll(() => lab.calls().length).toBe(1);
    expect(lab.calls()[0]).toMatchObject({
      name: 'start_process',
      args: { command: turn1Command, timeout_ms: 30000 },
    });

    // Turn 2: reuse the exact same session sentinel.
    const turn2Command = 'echo "second turn reusing session sentinel"';
    const card2 = await turn(page, literalCall(2, turn2Command, sentinel));
    await expect(card2).toBeVisible();
    await card2.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(card2.getByRole('status')).toHaveText('sample.start_process finished');
    await expect.poll(() => lab.calls().length).toBe(2);
    expect(lab.calls()[1]).toMatchObject({
      name: 'start_process',
      args: { command: turn2Command, timeout_ms: 30000 },
    });

    // Turn 3: historical reloaded turn with a different past sentinel DW_END_OLD99X.
    const turn3Command = 'echo "historical sentinel still parses"';
    const card3 = await turn(page, literalCall(3, turn3Command, 'DW_END_OLD99X'));
    await expect(card3).toBeVisible();
    await card3.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(card3.getByRole('status')).toHaveText('sample.start_process finished');
    await expect.poll(() => lab.calls().length).toBe(3);
    expect(lab.calls()[2]).toMatchObject({
      name: 'start_process',
      args: { command: turn3Command, timeout_ms: 30000 },
    });

    await page.screenshot({ path: info.outputPath('session-sentinel-executed.png') });

    // Turn 4: truncated at EOF before closing sentinel — must never become runnable.
    const truncated = [
      '````jsonl',
      JSON.stringify({ type: 'function_call_start', name: 'sample.start_process', call_id: 4 }),
      JSON.stringify({ type: 'parameter', key: 'timeout_ms', value: 30000 }),
      JSON.stringify({ type: 'parameter_start', key: 'command', delimiter: sentinel }),
      'echo "missing closing sentinel"',
    ].join('\n');
    const card4 = await turn(page, truncated);
    await expect(card4).toBeVisible();
    await expect(card4.locator('.execute-button')).toHaveCount(0);
    expect(lab.calls()).toHaveLength(3);
  });
});
