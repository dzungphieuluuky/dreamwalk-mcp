import { expect } from '@playwright/test';
import { test, turn } from './fixture';

function runCall(id: number, body: string, token: string, closingLine = `// @dw:end ${token} #${id}`, fence = '```js') {
  const ticks = fence.match(/^`+/)![0];
  return [fence, `// @dw:run ${token} #${id} {"timeout_ms":30000}`, body, closingLine, ticks].join('\n');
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
  await expect(pre).toContainText(/\/\/ @dw:run [A-HJ-NP-Z2-9]{6} #1/);
  const text = (await pre.textContent()) ?? '';
  const match = text.match(/\/\/ @dw:run ([A-HJ-NP-Z2-9]{6}) #1/);
  expect(match?.[1]).toBeTruthy();
  return { token: match![1]!, text };
}

test.describe('first-turn header recovery', () => {
  test.use({ automation: { autoExecute: true, autoInsert: true, autoSubmit: true } });

  const invalid = (token: string) =>
    [
      '~~~js',
      `// @dw:run ${token} #1 {"timeout_ms":5000,"stall_timeout_mss":150}`,
      'return await mcp.sh({ command: "printf should-not-run" });',
      `// @dw:end ${token} #1`,
      '~~~',
    ].join('\n');

  test('sends the current header error once without starting tool execution', async ({ lab }, info) => {
    const { page } = lab;
    await lab.connect();
    const { token } = await readSessionSentinel(page);
    const card = await turn(page, invalid(token));
    await expect(card).toContainText('disallowed option "stall_timeout_mss"');
    await page.screenshot({ path: info.outputPath('header.png') });
    await expect.poll(() => page.evaluate(() => window.submissions.length)).toBe(1);
    const [report] = await page.evaluate(() => window.submissions);
    expect(report).toContain('Invalid // @dw:run header: disallowed option "stall_timeout_mss"');
    expect(report).not.toContain('should-not-run');
    const next = await turn(
      page,
      runCall(2, 'return await mcp.sample.start_process({ command: "pwd", timeout_ms: 30000 });', token),
    );
    await expect(next).toContainText('Paused · Click Run');
    expect(lab.calls()).toEqual([]);
    expect(await page.evaluate(() => window.submissions.length)).toBe(1);
    await page.screenshot({ path: info.outputPath('recovered.png') });
  });

  test('stages the error for review when Auto Submit is off', async ({ lab }) => {
    const { page } = lab;
    await lab.connect();
    const { token } = await readSessionSentinel(page);
    await page.getByRole('button', { name: /MCP Settings -/ }).click();
    await page.locator('#auto-submit-toggle').press('Space');
    await expect(page.locator('#auto-submit-toggle')).not.toBeChecked();
    await page.keyboard.press('Escape');
    await turn(page, invalid(token));
    await expect(page.locator('#mcp-input-chips-host .chip')).toHaveCount(1);
    expect(await page.evaluate(() => window.submissions)).toEqual([]);
    await page.locator('[data-testid=send-button]').click();
    await expect.poll(() => page.evaluate(() => window.submissions)).toHaveLength(1);
    expect(await page.evaluate(() => window.submissions[0])).toContain('disallowed option "stall_timeout_mss"');
  });

  test('leaves historical headers and a user draft alone', async ({ lab }) => {
    const { page } = lab;
    await lab.connect();
    const { token } = await readSessionSentinel(page);
    await expect(await turn(page, invalid('OLD99X'))).toContainText('Not runnable');
    await page.waitForTimeout(1800);
    expect(await page.evaluate(() => window.submissions)).toEqual([]);
    const partial = invalid(token).split('// @dw:end')[0]!;
    await expect(await turn(page, partial)).toContainText('Not runnable');
    await page.waitForTimeout(1800);
    expect(await page.evaluate(() => window.submissions)).toEqual([]);
    const draft = page.getByPlaceholder('Message');
    await draft.pressSequentially('keep my draft');
    await expect(await turn(page, invalid(token))).toContainText('Not runnable');
    await page.waitForTimeout(1800);
    await expect(draft).toHaveValue('keep my draft');
    expect(await page.evaluate(() => window.submissions)).toEqual([]);
    expect(lab.calls()).toEqual([]);
  });
});

test.describe('per-session sentinel delimiter', () => {
  test.use({ automation: { autoExecute: false } });

  test('sidebar Instructions tab emits a stable per-session // @dw:run token (not END_COMMAND_1)', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect();

    const { token, text } = await readSessionSentinel(page);
    expect(text).not.toContain('END_COMMAND_1');
    expect(text).not.toContain('````jsonl');
    expect(text).not.toContain('@@DW_CALL');

    const exampleMatch = text.match(/```js\n[\s\S]*?\n```/);
    expect(exampleMatch?.[0]).toBeTruthy();
    const exampleLines = exampleMatch![0].split('\n');
    expect(exampleLines[1]).toBe(`// @dw:run ${token} #1`);
    expect(exampleLines[exampleLines.length - 2]).toBe(`// @dw:end ${token} #1`);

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

  test('executes // @dw:run, indented/stray-dot // @dw:end, historical OLD99X token, and fails closed on EOF', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect();

    const { token } = await readSessionSentinel(page);

    // Turn 1: embedded END_COMMAND_1, EOF, and ```rust closed by indented + stray-dot // @dw:end.
    const turn1Command = ["cat <<'EOF'", 'END_COMMAND_1', '```rust', 'let x = 0.0;', '```', 'EOF'].join('\n');
    const card1 = await turn(
      page,
      [
        '~~~js',
        `// @dw:run ${token} #1 {"timeout_ms":30000}`,
        `return await mcp.sample.start_process({ command: ${JSON.stringify(turn1Command)}, timeout_ms: 30000 });`,
        `  // @dw:end ${token} #1.`,
        '~~~',
      ].join('\n'),
    );
    await expect(card1).toBeVisible();
    await card1.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(card1.getByRole('status')).toHaveText('dreamwalk.run finished');
    await expect.poll(() => lab.calls().length).toBe(1);
    expect(lab.calls()[0]).toMatchObject({
      name: 'start_process',
      args: { command: turn1Command, timeout_ms: 30000 },
    });

    // Turn 2: reuse the exact same session token.
    const turn2Command = 'echo "second turn reusing session token"';
    const card2 = await turn(
      page,
      runCall(
        2,
        `return await mcp.sample.start_process({ command: ${JSON.stringify(turn2Command)}, timeout_ms: 30000 });`,
        token,
      ),
    );
    await expect(card2).toBeVisible();
    await card2.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(card2.getByRole('status')).toHaveText('dreamwalk.run finished');
    await expect.poll(() => lab.calls().length).toBe(2);
    expect(lab.calls()[1]).toMatchObject({
      name: 'start_process',
      args: { command: turn2Command, timeout_ms: 30000 },
    });

    // Turn 3: historical reloaded turn with self-declared OLD99X token still works.
    const turn3Command = 'echo "historical sentinel still parses"';
    const card3 = await turn(
      page,
      runCall(
        3,
        `return await mcp.sample.start_process({ command: ${JSON.stringify(turn3Command)}, timeout_ms: 30000 });`,
        'OLD99X',
      ),
    );
    await expect(card3).toBeVisible();
    await card3.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(card3.getByRole('status')).toHaveText('dreamwalk.run finished');
    await expect.poll(() => lab.calls().length).toBe(3);
    expect(lab.calls()[2]).toMatchObject({
      name: 'start_process',
      args: { command: turn3Command, timeout_ms: 30000 },
    });

    await page.screenshot({ path: info.outputPath('session-sentinel-executed.png') });

    // Turn 4: truncated // @dw:run block at EOF before // @dw:end — must never become runnable.
    const truncated = [
      '```js',
      `// @dw:run ${token} #4 {"timeout_ms":30000}`,
      'return await mcp.sample.start_process({ command: "missing closing // @dw:end", timeout_ms: 30000 });',
    ].join('\n');
    const card4 = await turn(page, truncated);
    await expect(card4).toBeVisible();
    await expect(card4.locator('.execute-button')).toHaveCount(0);
    expect(lab.calls()).toHaveLength(3);
  });
});
