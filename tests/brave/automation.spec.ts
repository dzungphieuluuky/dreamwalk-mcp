import { expect } from '@playwright/test';
import { openTrace, call, test, turn, turnAndRun } from './fixture';

test.use({ automation: { autoExecute: true } });

test('only a real approval writes the file, and the next write needs its own approval', async ({ lab }, info) => {
  const { page, calls, note } = lab;
  await lab.connect();
  const arm = await turnAndRun(page, call('echo', 990, 'arm-session'));
  await expect(arm.getByRole('status')).toHaveText('sample.echo finished');
  await page
    .locator('main > div')
    .first()
    .evaluate(el => el.remove());
  const nonArmCalls = () => calls().filter(c => c.args.message !== 'arm-session');
  for (const [index, text] of ['first draft', 'second draft'].entries()) {
    const card = await turn(page, call('write', index + 1, text));
    await expect(card).toContainText('requires manual approval');
    const run = card.getByRole('button', { name: 'Run', exact: true });
    await run.evaluate(button => (button as HTMLButtonElement).click());
    await page
      .locator('main > div')
      .last()
      .locator('.function-block:not(:visible)')
      .evaluate(model => {
        model.querySelector<HTMLButtonElement>('.execute-button')!.click();
      });
    await expect(card).toContainText('requires manual approval');
    expect(nonArmCalls()).toHaveLength(index);
    expect(note()).toBe(index ? 'first draft' : undefined);
    if (index === 0) {
      await page.screenshot({ path: info.outputPath('approval.png') });
      await run.click();
    } else await run.press('Enter');
    await expect(card.getByRole('status')).toHaveText('sample.write finished');
    expect(note()).toBe(text);
  }
  const read = await turn(page, call('read', 3, ''));
  await expect(read.locator('.result-pre')).toHaveText('second draft');
  expect(nonArmCalls().map(c => c.name)).toEqual(['write', 'write', 'read']);
});

test('serial calls survive a slow tool and replay of the same assistant block', async ({ lab }) => {
  await lab.connect();
  const arm = await turnAndRun(lab.page, call('echo', 991, 'arm-session'));
  await expect(arm.getByRole('status')).toHaveText('sample.echo finished');
  await lab.page
    .locator('main > div')
    .first()
    .evaluate(el => el.remove());
  const text = [call('slow', 1, 'one'), call('echo', 2, 'two')].join('\n');
  const cards = await turn(lab.page, text);
  await expect(cards).toHaveCount(2);
  await expect(cards.first().locator('.execute-button')).toBeDisabled();
  await expect(cards.first().getByRole('status')).toHaveText('sample.slow finished');
  await expect(cards.last().getByRole('status')).toHaveText('sample.echo finished');
  await lab.page
    .locator('main > div')
    .last()
    .evaluate((div, text) => {
      const pre = document.createElement('pre');
      pre.textContent = text;
      div.append(pre);
    }, text);
  // Allow the 500 ms auto-run delay to elapse on the replayed block.
  await lab.page.waitForTimeout(1500);
  const calls = lab.calls().filter(c => c.args.message !== 'arm-session');
  expect(calls.map(c => c.args.message)).toEqual(['one', 'two']);
  expect(calls[1].start - calls[0].start).toBeGreaterThanOrEqual(1000);
});

test('fragmented Unicode JSON waits for completion and preserves the exact argument', async ({ lab }) => {
  const { page, calls } = lab;
  await lab.connect();
  const arm = await turnAndRun(page, call('echo', 999, 'arm-session'));
  await expect(arm.getByRole('status')).toHaveText('sample.echo finished');
  await page
    .locator('main > div')
    .first()
    .evaluate(el => el.remove());
  const message = 'Xin chào 🦀  "escaped" \\dir\\file\n```json\n{}\n```';
  const text = call('echo', 1, message);
  const end = text.lastIndexOf('\n');
  const card = await turn(page, text.slice(0, 17));
  const source = page.locator('main > div > pre').first();
  await source.evaluate(
    async (pre, partial) => {
      for (let i = 0; i < partial.length; i += 7) {
        pre.textContent += partial.slice(i, i + 7);
        await new Promise(requestAnimationFrame);
      }
    },
    text.slice(17, end),
  );
  await page.waitForTimeout(1200);
  expect(calls().filter(c => c.args.message !== 'arm-session')).toEqual([]);
  await source.evaluate((pre, tail) => {
    pre.textContent += tail;
  }, text.slice(end));
  await expect(card.getByRole('status')).toHaveText('sample.echo finished');
  expect(
    calls()
      .filter(c => c.args.message !== 'arm-session')
      .map(c => c.args.message),
  ).toEqual([message]);
});

test('literal command remains data, embedded calls and incomplete syntax never execute', async ({ lab }) => {
  await lab.connect();
  const arm = await turnAndRun(lab.page, call('echo', 992, 'arm-session'));
  await expect(arm.getByRole('status')).toHaveText('sample.echo finished');
  await lab.page
    .locator('main > div')
    .first()
    .evaluate(el => el.remove());
  await lab.page.getByRole('button', { name: /MCP Settings -/ }).click();
  await lab.page.getByText('Command Guardrail', { exact: true }).click();
  await expect(lab.page.locator('#command-guardrail-toggle')).toBeChecked();
  await lab.page.locator('.mcp-close-button').click();
  const command = ['printf "%s\\n" "$HOME"', call('write', 9, 'never'), '  echo 🦀'].join('\n');
  const partial = [
    '{"type":"function_call_start","name":"sample.start_process","call_id":1}',
    '{"type":"parameter","key":"timeout_ms","value":5000}',
    '{"type":"parameter_start","key":"command","delimiter":"END_ONE"}',
    command,
  ].join('\n');
  const card = await turn(lab.page, partial);
  await lab.page.waitForTimeout(1400);
  expect(lab.calls().filter(c => c.args.message !== 'arm-session')).toEqual([]);
  await lab.page
    .locator('main > div > pre')
    .first()
    .evaluate(pre => {
      pre.textContent += '\nEND_ONE\n{"type":"function_call_end","call_id":1}';
    });
  await expect(card).toContainText('requires manual approval');
  expect(lab.calls().filter(c => c.args.message !== 'arm-session')).toEqual([]);
  await card.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(card.getByRole('status')).toHaveText('sample.start_process finished');
  expect(
    lab
      .calls()
      .filter(c => c.args.message !== 'arm-session')
      .map(c => c.args),
  ).toEqual([{ command, timeout_ms: 5000 }]);
  expect(lab.note()).toBeUndefined();
});

test('streaming XML waits for the closing tags and delivers Unicode exactly once', async ({ lab }, info) => {
  const { page, calls } = lab;
  await lab.connect();
  const arm = await turnAndRun(page, call('echo', 998, 'arm-session'));
  await expect(arm.getByRole('status')).toHaveText('sample.echo finished');
  await page
    .locator('main > div')
    .first()
    .evaluate(el => el.remove());
  const message = 'Xin chào 🦀  two words';
  const card = await turn(
    page,
    `<function_calls><invoke name="sample.echo" call_id="9"><parameter name="message">${message}`,
  );
  await expect(card).toBeVisible();
  await page.waitForTimeout(1200);
  expect(calls().filter(c => c.args.message !== 'arm-session')).toEqual([]);
  await page
    .locator('main > div > pre')
    .first()
    .evaluate(pre => {
      pre.textContent += '</parameter></invoke></function_calls>';
    });
  await expect(card.getByRole('status')).toHaveText('sample.echo finished');
  await page.screenshot({ path: info.outputPath('xml.png') });
  expect(
    calls()
      .filter(c => c.args.message !== 'arm-session')
      .map(c => c.args.message),
  ).toEqual([message]);
});

test('XML calls preserve text and a disabled tool stays blocked', async ({ lab }) => {
  await lab.connect();
  const { page, calls } = lab;
  const arm = await turnAndRun(page, call('echo', 993, 'arm-session'));
  await expect(arm.getByRole('status')).toHaveText('sample.echo finished');
  await page
    .locator('main > div')
    .first()
    .evaluate(el => el.remove());
  const box = page.getByRole('checkbox', { name: 'Enable echo' });
  await box.click();
  await expect(box).not.toBeChecked();
  const xml = (id: number) =>
    `<function_calls><invoke name="sample.echo" call_id="${id}"><parameter name="message">two words 🦀</parameter></invoke></function_calls>`;
  const blocked = await turn(page, xml(7));
  await expect(blocked).toContainText('disabled');
  expect(calls().filter(c => c.args.message !== 'arm-session')).toEqual([]);
  await box.click();
  await expect(box).toBeChecked();
  const allowed = await turn(page, xml(8));
  await expect(allowed.getByRole('status')).toHaveText('sample.echo finished');
  expect(
    calls()
      .filter(c => c.args.message !== 'arm-session')
      .map(c => c.args.message),
  ).toEqual(['two words 🦀']);
});

test('a mismatched literal end ID stays inert, then a new turn executes', async ({ lab }) => {
  await lab.connect();
  await turn(
    lab.page,
    [
      '{"type":"function_call_start","name":"sample.start_process","call_id":5}',
      '{"type":"parameter","key":"timeout_ms","value":5000}',
      '{"type":"parameter_start","key":"command","delimiter":"END_BAD"}',
      'not a command',
      'END_BAD',
      '{"type":"function_call_end","call_id":6}',
    ].join('\n'),
  );
  await expect(lab.page.locator('.literal-error:visible')).toBeVisible();
  await expect(lab.page.getByRole('button', { name: 'Run', exact: true })).toHaveCount(0);
  const valid = await turnAndRun(lab.page, call('echo', 7, 'fresh call'));
  await expect(valid.getByRole('status')).toHaveText('sample.echo finished');
  expect(lab.calls().map(c => c.name)).toEqual(['echo']);
});

test('AI Studio resolves short tool names before checking permissions and manual approval', async ({ lab }, info) => {
  const { page, calls } = lab;
  await lab.connect();
  await page.route('https://aistudio.google.com/**', route =>
    route.fulfill({ path: 'tests/brave/ai-studio-cleanup.html' }),
  );
  await page.goto('https://aistudio.google.com/prompts/short-name');
  await page.getByRole('button', { name: /MCP Settings -/ }).click();
  await page.getByText('Command Guardrail', { exact: true }).click();
  await expect(page.locator('#command-guardrail-toggle')).toBeChecked();
  await page.locator('.mcp-close-button').click();
  const panel = await openTrace(lab);
  const command = (id: number, text: string) =>
    call('start_process', id, text).replace('sample.start_process', 'start_process').replace('"message"', '"command"');
  await page.getByPlaceholder('Search tools...').fill('start_process');
  const toggle = page.getByRole('checkbox', { name: 'Enable start_process' });
  await expect(toggle).toBeChecked();
  await expect((await turnAndRun(page, command(1, 'pwd'))).getByRole('status')).toHaveText('start_process finished');
  await expect(panel.getByText(/Unique short name/)).toBeVisible();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await expect(await turn(page, command(2, 'pwd'))).toContainText('Tool "sample.start_process" is disabled');
  await expect(panel.locator('summary')).toContainText('Tool disabled');
  await toggle.click();
  await expect(toggle).toBeChecked();
  const risky = await turn(page, command(3, 'bash script.sh'));
  await expect(risky).toContainText('requires manual approval');
  await expect(panel.locator('summary')).toContainText('Manual approval required');
  expect(calls().map(c => c.args.command)).toEqual(['pwd']);
  await risky.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(risky.getByRole('status')).toHaveText('start_process finished');
  await expect(panel.locator('summary').last()).toContainText('Execution succeeded');
  await panel.screenshot({ path: info.outputPath('approval-trace.png') });
  await page.screenshot({ path: info.outputPath('short-name.png') });
  expect(calls().map(c => c.args.command)).toEqual(['pwd', 'bash script.sh']);
});

test('start_process checks every command, even after a manual approval', async ({ lab }, info) => {
  await lab.connect();
  await lab.page.getByRole('button', { name: /MCP Settings -/ }).click();
  await lab.page.getByText('Command Guardrail', { exact: true }).click();
  await expect(lab.page.locator('#command-guardrail-toggle')).toBeChecked();
  await lab.page.locator('.mcp-close-button').click();
  const block = (id: number, command: string) =>
    [
      JSON.stringify({ type: 'function_call_start', name: 'sample.start_process', call_id: id }),
      '{"type":"parameter","key":"timeout_ms","value":5000}',
      '{"type":"parameter_start","key":"command","delimiter":"END_SCRIPT"}',
      command,
      'END_SCRIPT',
      JSON.stringify({ type: 'function_call_end', call_id: id }),
    ].join('\n');
  const safe = "echo 'rm -rf is text'\ngit status --short && pwd";
  const first = await turnAndRun(lab.page, block(1, safe));
  await expect(first.getByRole('status')).toHaveText('sample.start_process finished');
  const risky = 'pwd && ls\nrm -rf example-dir';
  const second = await turn(lab.page, block(2, risky));
  await expect(second).toContainText('requires manual approval');
  await lab.page.screenshot({ path: info.outputPath('command-approval.png') });
  expect(lab.calls().map(c => c.args.command)).toEqual([safe]);
  await second.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(second.getByRole('status')).toHaveText('sample.start_process finished');
  const third = await turn(lab.page, block(3, 'bash script.sh'));
  await expect(third).toContainText('requires manual approval');
  const lastCommand = 'cd /tmp/evil && make';
  const last = await turn(lab.page, block(4, lastCommand));
  await expect(last).toContainText('requires manual approval');
  expect(lab.calls().map(c => c.args.command)).toEqual([safe, risky]);
  await last.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(last.getByRole('status')).toHaveText('sample.start_process finished');
  expect(lab.calls().map(c => c.args.command)).toEqual([safe, risky, lastCommand]);
});

test('Command Guardrail is off by default, requires confirmation to turn off, and only affects this tab', async ({
  lab,
}, info) => {
  await lab.connect();
  const { page, calls } = lab;
  const open = async (tab = page) => {
    await tab.getByRole('button', { name: /MCP Settings -/ }).click();
    return tab.locator('#command-guardrail-toggle');
  };
  const toggle = await open();
  await expect(toggle).not.toBeChecked();
  await expect(page.getByText(/Destructive commands may run/)).toBeVisible();
  await expect(page.locator('.mcp-hover-overlay')).toHaveCount(0);
  await page.locator('.mcp-popover').screenshot({ path: info.outputPath('guardrail-off.png'), animations: 'disabled' });
  const label = page.getByText('Command Guardrail', { exact: true });
  await toggle.evaluate((input: HTMLInputElement) => input.click());
  await expect(toggle).not.toBeChecked();
  await label.click();
  await expect(toggle).toBeChecked();
  page.once('dialog', dialog => dialog.dismiss());
  await label.click();
  await expect(toggle).toBeChecked();
  await page.reload();
  await expect(await open()).toBeChecked();
  const other = await page.context().newPage();
  await other.goto(page.url());
  await expect(await open(other)).not.toBeChecked();
  await other.getByText('Command Guardrail', { exact: true }).click();
  await expect(other.locator('#command-guardrail-toggle')).toBeChecked();
  const guardrails = () =>
    lab.worker.evaluate(
      async () =>
        Object.keys(await chrome.storage.session.get()).filter(key => key.startsWith('commandGuardrailOn:')).length,
    );
  await expect.poll(guardrails).toBe(2);
  await other.close();
  await expect.poll(guardrails).toBe(1);
  await page.locator('.mcp-close-button').click();
  const draft = page.getByPlaceholder('Message');
  await draft.pressSequentially('Draft');
  await draft.press('Control+a');
  await draft.press('Control+c');
  await draft.press('End');
  await draft.press('Control+v');
  await expect(draft).toHaveValue('DraftDraft');
  const command = (id: number) => call('start_process', id, 'rm example').replace('"message"', '"command"');
  const arm = await turnAndRun(page, call('echo', 994, 'arm-session'));
  await expect(arm.getByRole('status')).toHaveText('sample.echo finished');
  await page
    .locator('main > div')
    .first()
    .evaluate(el => el.remove());
  await expect(await turn(page, command(1))).toContainText('requires manual approval');
  await expect(await turn(page, call('write', 2, 'blocked'))).toContainText('requires manual approval');
  await open();
  page.once('dialog', dialog => dialog.accept());
  await label.click();
  await expect(toggle).not.toBeChecked();
  await page.locator('.mcp-close-button').click();
  await expect((await turn(page, command(3))).getByRole('status')).toHaveText('sample.start_process finished');
  expect(
    calls()
      .filter(c => c.args.message !== 'arm-session')
      .map(c => c.args.command),
  ).toEqual(['rm example']);
  await expect(draft).toHaveValue('DraftDraft');
  await expect.poll(guardrails).toBe(0);
  expect(await page.evaluate(() => window.submissions)).toEqual([]);
});
