import { DatabaseSync } from 'node:sqlite';
import { expect } from '@playwright/test';
import { call, isFirefox, restartWorker, test, turn, turnAndRun } from './fixture';

test.use({ automation: { autoExecute: true } });

test('1. worker restart + page reload does not re-execute a completed call', async ({ lab }, info) => {
  const { page, worker } = lab;
  await lab.connect();
  const card = await turnAndRun(page, call('echo', 1, 'persist-once'));
  await expect(card.getByRole('status')).toHaveText('dreamwalk.run finished');
  expect(lab.calls()).toHaveLength(1);

  if (isFirefox) {
    await restartWorker(page, worker);
  } else {
    const ext = await page.context().newPage();
    await ext.goto(new URL('/options/index.html', worker.url()).href);
    await restartWorker(ext, worker);
    await ext.close();
  }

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
  await expect(card.getByRole('status')).toHaveText('dreamwalk.run finished');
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
  await page.getByRole('button', { name: /MCP Settings -/ }).click();
  await expect(page.locator('#command-guardrail-toggle')).not.toBeChecked();
  await page.locator('.mcp-close-button').click();

  const cmd = (id: number) =>
    [
      `// @dw:run DEDUPE #${id}`,
      "return await mcp.sample.start_process({ command: 'rm temp-demo', timeout_ms: 30000 });",
      `// @dw:end DEDUPE #${id}`,
    ].join('\n');
  const first = await turnAndRun(page, cmd(1));
  await expect(first.getByRole('status')).toHaveText('dreamwalk.run finished');
  expect(lab.calls()).toHaveLength(1);

  const second = await turn(page, cmd(2));
  await expect(second).toContainText('requires manual approval');
  await page.screenshot({ path: info.outputPath('blocked-repeat.png') });
  expect(lab.calls()).toHaveLength(1);

  await second.getByRole('button', { name: 'Run', exact: true }).click();
  await expect(second.getByRole('status')).toHaveText('dreamwalk.run finished');
  expect(lab.calls()).toHaveLength(2);
});

test('4. unknown outcome after proxy disconnect blocks auto-retry and requires two-step confirm rerun', async ({
  lab,
}, info) => {
  const { page } = lab;
  await lab.connect();
  const block = call('slow', 9, 'mid-disconnect');
  const card = await turnAndRun(page, block);
  await expect.poll(lab.calls).toHaveLength(1);
  await lab.stopProxy();
  await expect(card.getByRole('status')).toContainText(/unknown|failed/i, { timeout: 15_000 });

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
  await expect(replayed.getByRole('status')).toHaveText('dreamwalk.run finished');
  expect(lab.calls()).toHaveLength(2);
});

test('5. worker killed mid-call sweeps record to unknown and never auto-re-executes on reload', async ({ lab }) => {
  const { page, worker } = lab;
  await lab.connect();
  const block = call('slow', 11, 'kill-mid-flight');
  await turnAndRun(page, block);
  await expect.poll(lab.calls).toHaveLength(1);

  if (isFirefox) {
    await restartWorker(page, worker);
  } else {
    const ext = await page.context().newPage();
    await ext.goto(new URL('/options/index.html', worker.url()).href);
    await restartWorker(ext, worker);
    await ext.close();
  }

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

test('6. intentional manual rerun via Run again executes cleanly', async ({ lab }) => {
  const { page } = lab;
  await lab.connect();
  const card = await turnAndRun(page, call('echo', 15, 'run-twice'));
  await expect(card.getByRole('status')).toHaveText('dreamwalk.run finished');
  expect(lab.calls()).toHaveLength(1);

  await card.locator('.function-name').click();
  await card.getByRole('button', { name: 'Run again', exact: true }).click();
  await expect.poll(() => lab.calls().length).toBe(2);
});

test('7. privacy check keeps secrets out of execution ledger and session trace', async ({ lab }) => {
  const { page, worker } = lab;
  await lab.connect();
  const sentinel = 'SECRET_LEDGER_SENTINEL';
  const card = await turnAndRun(page, call('echo', 21, sentinel));
  await expect(card.getByRole('status')).toHaveText('dreamwalk.run finished');

  // Clean cutover: no legacy ledger persisted in chrome.storage.local
  const localLedger = await worker.evaluate(() => chrome.storage.local.get('mcp_execution_ledger_v1'));
  expect(localLedger).toEqual({});

  // Daemon SQLite ledger stores only SHA-256 hashes (no raw secrets, tool names, or chat URLs)
  const db = new DatabaseSync(lab.stateDbPath(), { readOnly: true });
  const rows = db.prepare('SELECT * FROM execution_ledger').all();
  db.close();
  const ledgerDump = JSON.stringify(rows);
  expect(rows.length).toBeGreaterThan(0);
  expect(ledgerDump).toContain('scope_hash');
  expect(ledgerDump).not.toContain(sentinel);
  expect(ledgerDump).not.toContain('dreamwalk.run');
  expect(ledgerDump).not.toContain('sample.echo');
  expect(ledgerDump).not.toContain('chatgpt.com');

  const sessionDump = JSON.stringify(await worker.evaluate(() => chrome.storage.session.get('automationTrace')));
  expect(sessionDump).not.toContain(sentinel);
});
