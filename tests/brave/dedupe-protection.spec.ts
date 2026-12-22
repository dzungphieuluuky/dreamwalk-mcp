import { expect } from '@playwright/test';
import { call, openTrace, restartWorker, test, turn, turnAndRun } from './fixture';

test.use({ automation: { autoExecute: true } });

test('1. worker restart + page reload does not re-execute a completed call', async ({ lab }, info) => {
  const { page, worker } = lab;
  await lab.connect();
  const card = await turnAndRun(page, call('echo', 1, 'persist-once'));
  await expect(card.getByRole('status')).toHaveText('sample.echo finished');
  expect(lab.calls()).toHaveLength(1);

  const ext = await page.context().newPage();
  await ext.goto(new URL('/options/index.html', worker.url()).href);
  await restartWorker(ext, worker);
  await ext.close();

  await page.reload();
  await expect(
    page
      .getByTitle('Server settings', { exact: true })
      .or(page.getByTitle('Expand sidebar', { exact: true }))
      .filter({ visible: true }),
  ).toBeVisible();
  const replayed = await turn(page, call('echo', 1, 'persist-once'));
  await expect(replayed).toContainText(/Already executed/i);
  await page.waitForTimeout(1200);
  await page.screenshot({ path: info.outputPath('completed-reload.png') });
  expect(lab.calls()).toHaveLength(1);
});

test('2. DOM rerender + reconnect + replay preserves draft and never duplicates calls or submissions', async ({
  lab,
}) => {
  const { page } = lab;
  await lab.connect();
  const draft = page.getByPlaceholder('Message');
  await draft.fill('keep my draft');
  const text = call('echo', 2, 'replay-safe');
  const card = await turnAndRun(page, text);
  await expect(card.getByRole('status')).toHaveText('sample.echo finished');
  expect(lab.calls()).toHaveLength(1);

  await page.getByTitle('Server settings', { exact: true }).click();
  await page.getByRole('button', { name: 'Save & Reconnect' }).click();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();

  await page
    .locator('main > div')
    .last()
    .evaluate((div, body) => {
      const pre = document.createElement('pre');
      pre.textContent = body;
      div.append(pre);
    }, text);
  await page.waitForTimeout(1200);
  expect(lab.calls()).toHaveLength(1);
  await expect(draft).toHaveValue('keep my draft');
  expect(await page.evaluate(() => window.submissions)).toEqual([]);
});

test('3. repeated model-generated mutating command with new call_id requires manual approval', async ({
  lab,
}, info) => {
  const { page } = lab;
  await lab.connect();
  const panel = await openTrace(lab);
  await page.getByRole('button', { name: /MCP Settings -/ }).click();
  await expect(page.locator('#command-guardrail-toggle')).not.toBeChecked();
  await page.locator('.mcp-close-button').click();

  const cmd = (id: number) => call('start_process', id, 'rm temp-demo').replace('"message"', '"command"');
  const first = await turnAndRun(page, cmd(1));
  await expect(first.getByRole('status')).toHaveText('sample.start_process finished');
  expect(lab.calls()).toHaveLength(1);

  const second = await turn(page, cmd(2));
  await expect(second).toContainText('requires manual approval');
  await expect(panel.locator('summary').filter({ hasText: /Repeated model call/ })).toBeVisible();
  await page.screenshot({ path: info.outputPath('blocked-repeat.png') });
  expect(lab.calls()).toHaveLength(1);

  await second.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(second.getByRole('status')).toHaveText('sample.start_process finished');
  expect(lab.calls()).toHaveLength(2);
});

test('4. unknown outcome after proxy disconnect blocks auto-retry and requires two-step confirm rerun', async ({
  lab,
}, info) => {
  const { page } = lab;
  await lab.connect();
  const panel = await openTrace(lab);
  const block = call('slow', 9, 'mid-disconnect');
  const card = await turnAndRun(page, block);
  await expect.poll(lab.calls).toHaveLength(1);
  await lab.stopProxy();
  await expect(panel.locator('summary')).toContainText('Execution unknown');

  await lab.startProxy();
  await page.reload();
  await expect(
    page
      .getByTitle('Server settings', { exact: true })
      .or(page.getByTitle('Expand sidebar', { exact: true }))
      .filter({ visible: true }),
  ).toBeVisible();
  const replayed = await turn(page, block);
  await expect(replayed).toContainText(/Outcome unknown/i);
  await page.waitForTimeout(1200);
  expect(lab.calls()).toHaveLength(1);

  const runBtn = replayed.getByRole('button', { name: 'Run', exact: true });
  await runBtn.click();
  const confirmBtn = replayed.getByRole('button', { name: 'Confirm rerun', exact: true });
  await expect(confirmBtn).toBeVisible();
  await expect(replayed).toContainText(/Confirm rerun/i);
  await page.screenshot({ path: info.outputPath('confirm-rerun.png') });
  expect(lab.calls()).toHaveLength(1);

  await confirmBtn.click();
  await expect(replayed.getByRole('status')).toHaveText('sample.slow finished');
  expect(lab.calls()).toHaveLength(2);
});

test('5. worker killed mid-call sweeps record to unknown and never auto-re-executes on reload', async ({ lab }) => {
  const { page, worker } = lab;
  await lab.connect();
  const block = call('slow', 11, 'kill-mid-flight');
  await turnAndRun(page, block);
  await expect.poll(lab.calls).toHaveLength(1);

  const ext = await page.context().newPage();
  await ext.goto(new URL('/options/index.html', worker.url()).href);
  await restartWorker(ext, worker);
  await ext.close();

  await page.reload();
  await expect(
    page
      .getByTitle('Server settings', { exact: true })
      .or(page.getByTitle('Expand sidebar', { exact: true }))
      .filter({ visible: true }),
  ).toBeVisible();
  const replayed = await turn(page, block);
  await expect(replayed).toContainText(/Outcome unknown/i);
  await page.waitForTimeout(1200);
  expect(lab.calls()).toHaveLength(1);
});

test('6. intentional manual rerun via Run again executes cleanly and Trace marks Rerun', async ({ lab }) => {
  const { page } = lab;
  await lab.connect();
  const panel = await openTrace(lab);
  const card = await turnAndRun(page, call('echo', 15, 'run-twice'));
  await expect(card.getByRole('status')).toHaveText('sample.echo finished');
  expect(lab.calls()).toHaveLength(1);

  await card.locator('.function-name').click();
  await card.getByRole('button', { name: 'Run again', exact: true }).click();
  await expect.poll(() => lab.calls().length).toBe(2);
  await panel.locator('summary').last().click();
  await expect(panel.getByText(/Rerun · Started/)).toBeVisible();
});

test('7. privacy check keeps secrets out of execution ledger, session trace, Trace UI, and copied diagnostics', async ({
  lab,
}) => {
  const { page, worker } = lab;
  await lab.connect();
  const panel = await openTrace(lab);
  const sentinel = 'SECRET_LEDGER_SENTINEL';
  const card = await turnAndRun(page, call('echo', 21, sentinel));
  await expect(card.getByRole('status')).toHaveText('sample.echo finished');

  const localDump = JSON.stringify(await worker.evaluate(() => chrome.storage.local.get('mcp_execution_ledger_v1')));
  const sessionDump = JSON.stringify(await worker.evaluate(() => chrome.storage.session.get('automationTrace')));
  expect(localDump).toContain('scopeHash');
  expect(localDump).not.toContain(sentinel);
  expect(localDump).not.toContain('sample.echo');
  expect(localDump).not.toContain('chatgpt.com');
  expect(sessionDump).not.toContain(sentinel);
  await expect(panel.locator('body')).not.toContainText(sentinel);

  await panel.bringToFront();
  await panel.evaluate(() =>
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          window.name = text;
        },
      },
    }),
  );
  await panel.getByRole('button', { name: 'Copy diagnostics' }).click();
  await expect(panel.getByText('Diagnostics copied.')).toBeVisible();
  expect(await panel.evaluate(() => window.name)).not.toContain(sentinel);
});
