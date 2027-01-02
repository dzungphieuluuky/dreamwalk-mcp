import { writeFile } from 'node:fs/promises';
import { expect } from '@playwright/test';
import { call, test, turn, turnAndRun } from './fixture';

test.use({ automation: { autoExecute: true } });

const runBlock = (token: string, id: number, body: string, opts?: Record<string, unknown>) =>
  [
    '```js',
    `// @dw:run ${token} #${id}${opts ? ' ' + JSON.stringify(opts) : ''}`,
    body,
    `// @dw:end ${token} #${id}`,
    '```',
  ].join('\n');

test('only a real approval writes the file, and the next write needs its own approval', async ({ lab }, info) => {
  const { page, calls, note } = lab;
  await lab.connect();
  const arm = await turnAndRun(page, call('echo', 990, 'arm-session'));
  await expect(arm.getByRole('status')).toHaveText('dreamwalk.run finished');
  await page
    .locator('main > div')
    .first()
    .evaluate(el => el.remove());
  const nonArmCalls = () => calls().filter(c => c.args.message !== 'arm-session');
  await page.getByRole('button', { name: /MCP Settings -/ }).click();
  await page.getByText('Command Guardrail', { exact: true }).click();
  await expect(page.locator('#command-guardrail-toggle')).toBeChecked();
  await page.locator('.mcp-close-button').click();
  for (const [index, text] of ['first draft', 'second draft'].entries()) {
    const card = await turn(page, call('write', index + 1, text));
    await expect(card).toContainText('requires manual approval');
    const run = card.getByRole('button', { name: 'Run', exact: true });
    await run.evaluate(button => (button as HTMLButtonElement).click());
    await expect(card).toContainText('requires manual approval');
    expect(nonArmCalls()).toHaveLength(index);
    expect(note()).toBe(index ? 'first draft' : undefined);
    if (index === 0) {
      await page.screenshot({ path: info.outputPath('approval.png') });
      await run.click();
    } else await run.press('Enter');
    await expect(card.getByRole('status')).toHaveText('dreamwalk.run finished');
    expect(note()).toBe(text);
  }
  const read = await turn(page, runBlock('BRVTST', 3, `return await mcp.sample.read({ path: 'note.txt' });`));
  await expect(read).toContainText('requires manual approval');
  await read.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(read.getByRole('status')).toHaveText('dreamwalk.run finished');
  await read.getByRole('button', { name: 'Show details', exact: true }).click();
  await expect(read.locator('.result-pre')).toHaveText('second draft');
  expect(nonArmCalls().map(c => c.name)).toEqual(['write', 'write', 'read']);
});

test('a manual read recovers after two automated failures and a blocked retry', async ({ lab }, info) => {
  const { page } = lab;
  await lab.connect();
  const arm = await turnAndRun(page, call('echo', 990, 'arm-session'));
  await expect(arm.getByRole('status')).toHaveText('dreamwalk.run finished');
  const path = info.outputPath('recovery.txt');
  const read = (id: number) =>
    turn(page, runBlock('BRVTST', id, `return await mcp.fs.read({ path: ${JSON.stringify(path)} });`));
  for (const id of [1, 2, 3]) {
    const card = await read(id);
    await expect(card.getByRole('status')).toHaveText('dreamwalk.run failed');
    await expect(card).toContainText(id === 3 ? 'Loop broken' : 'Cannot read');
  }
  await page.getByRole('button', { name: /MCP Settings -/ }).click();
  await page.getByText('Auto Execute', { exact: true }).click();
  await page.locator('.mcp-close-button').click();
  await writeFile(path, 'repaired');
  const manual = await read(4);
  await manual.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(manual.getByRole('status')).toHaveText('dreamwalk.run finished');
  await manual.getByRole('button', { name: 'Show details', exact: true }).click();
  await expect(manual.locator('.result-pre')).toContainText('repaired');
  expect(await page.evaluate(() => window.submissions)).toEqual([]);
});

test('serial calls survive a slow tool and replay of the same assistant block', async ({ lab }) => {
  await lab.connect();
  const arm = await turnAndRun(lab.page, call('echo', 991, 'arm-session'));
  await expect(arm.getByRole('status')).toHaveText('dreamwalk.run finished');
  await lab.page
    .locator('main > div')
    .first()
    .evaluate(el => el.remove());
  const callsList = [call('slow', 1, 'one'), call('echo', 2, 'two')];
  const cards = await turn(lab.page, callsList);
  await expect(cards).toHaveCount(2);
  await expect(cards.first().locator('.execute-button')).toBeDisabled();
  await expect(cards.first().getByRole('status')).toHaveText('dreamwalk.run finished');
  await expect(cards.last().getByRole('status')).toHaveText('dreamwalk.run finished');
  await lab.page
    .locator('main > div')
    .last()
    .evaluate((div, blocks) => {
      for (const text of blocks) {
        const pre = document.createElement('pre');
        pre.textContent = text;
        div.append(pre);
      }
    }, callsList);
  await lab.page.waitForTimeout(1500);
  const calls = lab.calls().filter(c => c.args.message !== 'arm-session');
  expect(calls.map(c => c.args.message)).toEqual(['one', 'two']);
  expect(calls[1].start - calls[0].start).toBeGreaterThanOrEqual(1000);
});

test('fragmented Unicode JSON waits for completion and preserves the exact argument', async ({ lab }) => {
  const { page, calls } = lab;
  await lab.connect();
  const arm = await turnAndRun(page, call('echo', 999, 'arm-session'));
  await expect(arm.getByRole('status')).toHaveText('dreamwalk.run finished');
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
  await expect(card.getByRole('status')).toHaveText('dreamwalk.run finished');
  expect(
    calls()
      .filter(c => c.args.message !== 'arm-session')
      .map(c => c.args.message),
  ).toEqual([message]);
});

test('literal command remains data, embedded calls and incomplete syntax never execute', async ({ lab }) => {
  await lab.connect();
  const arm = await turnAndRun(lab.page, call('echo', 992, 'arm-session'));
  await expect(arm.getByRole('status')).toHaveText('dreamwalk.run finished');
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
    '```js',
    '// @dw:run AUTOT1 #1 {"timeout_ms":5000}',
    `return await mcp.sample.start_process({ command: ${JSON.stringify(command)}, timeout_ms: 5000 });`,
  ].join('\n');
  const card = await turn(lab.page, partial);
  await lab.page.waitForTimeout(1400);
  expect(lab.calls().filter(c => c.args.message !== 'arm-session')).toEqual([]);
  await lab.page
    .locator('main > div > pre')
    .first()
    .evaluate(pre => {
      pre.textContent += '\n// @dw:end AUTOT1 #1\n```';
    });
  await expect(card).toContainText('requires manual approval');
  expect(lab.calls().filter(c => c.args.message !== 'arm-session')).toEqual([]);
  await card.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(card.getByRole('status')).toHaveText('dreamwalk.run finished');
  expect(
    lab
      .calls()
      .filter(c => c.args.message !== 'arm-session')
      .map(c => c.args),
  ).toEqual([{ command, timeout_ms: 5000 }]);
  expect(lab.note()).toBeUndefined();
});

test('streaming // @dw:run waits for // @dw:end and delivers Unicode exactly once', async ({ lab }, info) => {
  const { page, calls } = lab;
  await lab.connect();
  const arm = await turnAndRun(page, call('echo', 998, 'arm-session'));
  await expect(arm.getByRole('status')).toHaveText('dreamwalk.run finished');
  await page
    .locator('main > div')
    .first()
    .evaluate(el => el.remove());
  const message = 'Xin chào 🦀  two words';
  const card = await turn(
    page,
    ['```js', '// @dw:run AUTOX1 #9', `return await mcp.sample.echo({ message: ${JSON.stringify(message)} });`].join(
      '\n',
    ),
  );
  await expect(card).toBeVisible();
  await page.waitForTimeout(1200);
  expect(calls().filter(c => c.args.message !== 'arm-session')).toEqual([]);
  await page
    .locator('main > div > pre')
    .first()
    .evaluate(pre => {
      pre.textContent += '\n// @dw:end AUTOX1 #9\n```';
    });
  await expect(card.getByRole('status')).toHaveText('dreamwalk.run finished');
  await page.screenshot({ path: info.outputPath('xml.png') });
  expect(
    calls()
      .filter(c => c.args.message !== 'arm-session')
      .map(c => c.args.message),
  ).toEqual([message]);
});

test('// @dw:run preserves text and a disabled tool stays blocked', async ({ lab }) => {
  await lab.connect();
  const { page, calls } = lab;
  const arm = await turnAndRun(page, call('echo', 993, 'arm-session'));
  await expect(arm.getByRole('status')).toHaveText('dreamwalk.run finished');
  await page
    .locator('main > div')
    .first()
    .evaluate(el => el.remove());
  const box = page.getByRole('checkbox', { name: 'Enable echo' });
  await box.click();
  await expect(box).not.toBeChecked();
  const blocked = await turn(page, call('echo', 7, 'two words 🦀'));
  await expect(blocked.getByRole('status')).toHaveText('dreamwalk.run failed');
  await expect(blocked).toContainText(/disabled/i);
  expect(calls().filter(c => c.args.message !== 'arm-session')).toEqual([]);
  await box.click();
  await expect(box).toBeChecked();
  const allowed = await turn(page, call('echo', 8, 'two words 🦀'));
  await expect(allowed.getByRole('status')).toHaveText('dreamwalk.run finished');
  expect(
    calls()
      .filter(c => c.args.message !== 'arm-session')
      .map(c => c.args.message),
  ).toEqual(['two words 🦀']);
});

test('a mismatched // @dw:end ID stays inert, then a new turn executes', async ({ lab }) => {
  await lab.connect();
  await turn(
    lab.page,
    [
      '```js',
      '// @dw:run AUTOBD #5 {"timeout_ms":5000}',
      'return await mcp.sample.start_process({ command: "not a command", timeout_ms: 5000 });',
      '// @dw:end AUTOBD #6',
      '```',
    ].join('\n'),
  );
  await expect(lab.page.locator('.literal-error:visible')).toBeVisible();
  await expect(lab.page.getByRole('button', { name: 'Run', exact: true })).toHaveCount(0);
  const valid = await turnAndRun(lab.page, call('echo', 7, 'fresh call'));
  await expect(valid.getByRole('status')).toHaveText('dreamwalk.run finished');
  expect(lab.calls().map(c => c.name)).toEqual(['echo']);
});

test('AI Studio enforces tool enablement and Command Guardrail on Code Mode blocks', async ({ lab }, info) => {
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
  const command = (id: number, text: string) =>
    runBlock(
      'BRVTST',
      id,
      `return await mcp.sample.start_process({ command: ${JSON.stringify(text)}, timeout_ms: 5000 });`,
      {
        timeout_ms: 5000,
      },
    );
  await page.getByPlaceholder('Search tools...').fill('start_process');
  const toggle = page.getByRole('checkbox', { name: 'Enable start_process' });
  await expect(toggle).toBeChecked();
  const first = await turnAndRun(page, command(1, 'pwd'));
  await expect(first.getByRole('status')).toHaveText('dreamwalk.run finished');
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  const disabledCard = await turn(page, command(2, 'pwd'));
  await expect(disabledCard).toContainText('requires manual approval');
  await disabledCard.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(disabledCard.getByRole('status')).toHaveText('dreamwalk.run failed');
  await expect(disabledCard).toContainText(/disabled/i);
  await toggle.click();
  await expect(toggle).toBeChecked();
  const risky = await turn(page, command(3, 'bash script.sh'));
  await expect(risky).toContainText('requires manual approval');
  expect(calls().map(c => c.args.command)).toEqual(['pwd']);
  await risky.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(risky.getByRole('status')).toHaveText('dreamwalk.run finished');
  await page.screenshot({ path: info.outputPath('short-name.png') });
  expect(calls().map(c => c.args.command)).toEqual(['pwd', 'bash script.sh']);
});

test('start_process checks every Code Mode command under Command Guardrail', async ({ lab }, info) => {
  await lab.connect();
  await lab.page.getByRole('button', { name: /MCP Settings -/ }).click();
  await lab.page.getByText('Command Guardrail', { exact: true }).click();
  await expect(lab.page.locator('#command-guardrail-toggle')).toBeChecked();
  await lab.page.locator('.mcp-close-button').click();
  const block = (id: number, command: string) =>
    runBlock(
      'AUTOS2',
      id,
      `return await mcp.sample.start_process({ command: ${JSON.stringify(command)}, timeout_ms: 5000 });`,
      {
        timeout_ms: 5000,
      },
    );
  const safe = "echo 'rm -rf is text'\ngit status --short && pwd";
  const first = await turnAndRun(lab.page, block(1, safe));
  await expect(first.getByRole('status')).toHaveText('dreamwalk.run finished');
  const risky = 'pwd && ls\nrm -rf example-dir';
  const second = await turn(lab.page, block(2, risky));
  await expect(second).toContainText('requires manual approval');
  await lab.page.screenshot({ path: info.outputPath('command-approval.png') });
  expect(lab.calls().map(c => c.args.command)).toEqual([safe]);
  await second.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(second.getByRole('status')).toHaveText('dreamwalk.run finished');
  const third = await turn(lab.page, block(3, 'bash script.sh'));
  await expect(third).toContainText('requires manual approval');
  const lastCommand = 'cd /tmp/evil && make';
  const last = await turn(lab.page, block(4, lastCommand));
  await expect(last).toContainText('requires manual approval');
  expect(lab.calls().map(c => c.args.command)).toEqual([safe, risky]);
  await last.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(last.getByRole('status')).toHaveText('dreamwalk.run finished');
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
  await expect(page.getByText(/Manual approval is off/)).toBeVisible();
  await expect(page.locator('.mcp-hover-overlay')).toHaveCount(0);
  await page.locator('.mcp-popover').screenshot({ path: info.outputPath('guardrail-off.png'), animations: 'disabled' });
  const label = page.getByText('Command Guardrail', { exact: true });
  await toggle.evaluate((input: HTMLInputElement) => input.click());
  await expect(toggle).not.toBeChecked();
  await label.click();
  await expect(toggle).toBeChecked();
  await label.click();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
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
  const command = (id: number) =>
    runBlock('BRVTST', id, `return await mcp.sample.start_process({ command: 'rm example', timeout_ms: 5000 });`, {
      timeout_ms: 5000,
    });
  const arm = await turnAndRun(page, call('echo', 994, 'arm-session'));
  await expect(arm.getByRole('status')).toHaveText('dreamwalk.run finished');
  await page
    .locator('main > div')
    .first()
    .evaluate(el => el.remove());
  await expect(await turn(page, command(1))).toContainText('requires manual approval');
  await expect(await turn(page, call('write', 2, 'blocked'))).toContainText('requires manual approval');
  await open();
  await label.click();
  await page.getByRole('button', { name: 'Disable guardrail', exact: true }).click();
  await expect(toggle).not.toBeChecked();
  await page.locator('.mcp-close-button').click();
  const manual = await turn(page, command(3));
  await expect(manual.getByRole('status')).toHaveText('dreamwalk.run finished');
  expect(
    calls()
      .filter(c => c.args.message !== 'arm-session')
      .map(c => c.args.command),
  ).toEqual(['rm example']);
  await expect(draft).toHaveValue('DraftDraft');
  await expect.poll(guardrails).toBe(0);
  expect(await page.evaluate(() => window.submissions)).toEqual([]);
});
