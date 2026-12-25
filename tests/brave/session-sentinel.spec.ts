import { expect } from '@playwright/test';
import { test, turn } from './fixture';

function v2Call(
  id: number,
  command: string,
  token: string,
  closingLine = `@@DW_END ${token} ${id}`,
  fence = '```text',
) {
  const ticks = fence.match(/^`+/)![0];
  return [
    fence,
    `@@DW_CALL ${token} ${JSON.stringify({ id, tool: 'sample.start_process', timeout_ms: 30000 })}`,
    command,
    closingLine,
    ticks,
  ].join('\n');
}

function legacyLiteralCall(id: number, command: string, delimiter: string, fence = '````jsonl') {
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

async function readSessionSentinel(page: import('@playwright/test').Page): Promise<{
  token: string;
  text: string;
}> {
  await page
    .getByRole('radio', { name: 'Instructions' })
    .or(page.getByRole('tab', { name: 'Instructions' }))
    .click();
  const pre = page.getByRole('tabpanel', { name: 'Instructions' }).locator('pre');
  await expect(pre).toBeVisible();
  await expect(pre).toContainText(/@@DW_CALL [A-HJ-NP-Z2-9]{6} /);
  const text = (await pre.textContent()) ?? '';
  const match = text.match(/@@DW_CALL ([A-HJ-NP-Z2-9]{6}) /);
  expect(match?.[1]).toBeTruthy();
  return { token: match![1]!, text };
}

test.describe('per-session sentinel delimiter', () => {
  test.use({ automation: { autoExecute: false } });

  test('sidebar Instructions tab emits a stable per-session v2 @@DW_CALL token (not END_COMMAND_1)', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect();

    const { token, text } = await readSessionSentinel(page);
    expect(text).not.toContain('END_COMMAND_1');
    expect(text).not.toContain('````jsonl');

    const exampleMatch = text.match(/^~~~text\n[\s\S]*?\n~~~$/m);
    expect(exampleMatch?.[0]).toBeTruthy();
    const exampleLines = exampleMatch![0].split('\n');
    expect(exampleLines[1]).toContain(`@@DW_CALL ${token} `);
    expect(exampleLines[exampleLines.length - 2]).toBe(`@@DW_END ${token} 1`);

    // Switching tabs away and back keeps the exact same session token.
    await page
      .getByRole('radio', { name: /^Tools/ })
      .or(page.getByRole('tab', { name: /^Tools/ }))
      .click();
    await expect(page.getByRole('tabpanel', { name: /^Tools/ })).toBeVisible();
    const second = await readSessionSentinel(page);
    expect(second.token).toBe(token);

    await page.screenshot({ path: info.outputPath('session-sentinel-instructions.png') });
  });

  test('executes v2 @@DW_CALL, indented/stray-dot @@DW_END, legacy DW_END_OLD99X, and fails closed on EOF', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect();

    const { token } = await readSessionSentinel(page);

    // Turn 1: embedded END_COMMAND_1, EOF, and ```rust inside ~~~text closed by indented + stray-dot @@DW_END.
    const turn1Command = ["cat <<'EOF'", 'END_COMMAND_1', '```rust', 'let x = 0.0;', '```', 'EOF'].join('\n');
    const card1 = await turn(
      page,
      [
        '~~~text',
        `@@DW_CALL ${token} ${JSON.stringify({ id: 1, tool: 'sample.start_process', timeout_ms: 30000 })}`,
        turn1Command,
        `  @@DW_END ${token} 1.`,
        '~~~',
      ].join('\n'),
    );
    await expect(card1).toBeVisible();
    await card1.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(card1.getByRole('status')).toHaveText('sample.start_process finished');
    await expect.poll(() => lab.calls().length).toBe(1);
    expect(lab.calls()[0]).toMatchObject({
      name: 'start_process',
      args: { command: turn1Command, timeout_ms: 30000 },
    });

    // Turn 2: reuse the exact same session token.
    const turn2Command = 'echo "second turn reusing session token"';
    const card2 = await turn(page, v2Call(2, turn2Command, token));
    await expect(card2).toBeVisible();
    await card2.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(card2.getByRole('status')).toHaveText('sample.start_process finished');
    await expect.poll(() => lab.calls().length).toBe(2);
    expect(lab.calls()[1]).toMatchObject({
      name: 'start_process',
      args: { command: turn2Command, timeout_ms: 30000 },
    });

    // Turn 3: historical reloaded legacy JSONL turn with DW_END_OLD99X still works.
    const turn3Command = 'echo "historical sentinel still parses"';
    const card3 = await turn(page, legacyLiteralCall(3, turn3Command, 'DW_END_OLD99X'));
    await expect(card3).toBeVisible();
    await card3.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(card3.getByRole('status')).toHaveText('sample.start_process finished');
    await expect.poll(() => lab.calls().length).toBe(3);
    expect(lab.calls()[2]).toMatchObject({
      name: 'start_process',
      args: { command: turn3Command, timeout_ms: 30000 },
    });

    await page.screenshot({ path: info.outputPath('session-sentinel-executed.png') });

    // Turn 4: truncated v2 block at EOF before @@DW_END — must never become runnable.
    const truncated = [
      '```text',
      `@@DW_CALL ${token} ${JSON.stringify({ id: 4, tool: 'sample.start_process', timeout_ms: 30000 })}`,
      'echo "missing closing @@DW_END"',
    ].join('\n');
    const card4 = await turn(page, truncated);
    await expect(card4).toBeVisible();
    await expect(card4.locator('.execute-button')).toHaveCount(0);
    expect(lab.calls()).toHaveLength(3);
  });
});
