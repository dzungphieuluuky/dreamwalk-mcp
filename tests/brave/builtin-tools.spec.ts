import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { isFirefox, test, turn } from './fixture';

function runBlock(token: string, id: number, body: string, opts?: Record<string, unknown>) {
  return [
    '```js',
    `// @dw:run ${token} #${id}${opts ? ' ' + JSON.stringify(opts) : ''}`,
    body,
    `// @dw:end ${token} #${id}`,
    '```',
  ].join('\n');
}

test.describe('built-in Code Mode workflow (read / edit / sh)', () => {
  test.use({ automation: { autoExecute: false } });

  test('displays Code Mode instructions and completes write, read, edit, and sh verification', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect();

    await page
      .getByRole('radio', { name: 'Instructions' })
      .or(page.getByRole('tab', { name: 'Instructions' }))
      .click();
    const pre = page.getByRole('tabpanel', { name: 'Instructions' }).locator('pre');
    await expect(pre).toBeVisible();
    await expect(pre).toContainText('mcp.fs.read');
    await expect(pre).toContainText('mcp.fs.edit');
    await expect(pre).toContainText('mcp.sh');
    await expect(pre).toContainText('// @dw:run');

    const text = (await pre.textContent()) ?? '';
    const token = text.match(/\/\/ @dw:run ([A-HJ-NP-Z2-9]{6}) #1/)![1]!;
    expect(token).toBeTruthy();

    const dir = mkdtempSync(join(tmpdir(), 'dreamwalk-e2e-3tool-'));
    const targetFile = join(dir, 'sample.md');
    const initialContent = ['```bash', 'echo "$HOME" \'single\' "double" \\n', '```', 'BEFORE_EDIT'].join('\n');

    try {
      // 1. Write file via mcp.fs.edit (mode: "write").
      const writeCard = await turn(
        page,
        runBlock(
          token,
          1,
          `return await mcp.fs.edit(${JSON.stringify({ path: targetFile, mode: 'write', content: initialContent })});`,
        ),
      );
      await expect(writeCard).toBeVisible();
      await expect(writeCard).toContainText('Modifies state');
      await writeCard.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(writeCard.getByRole('status')).toHaveText('dreamwalk.run finished');
      expect(readFileSync(targetFile, 'utf8')).toBe(initialContent);

      // 2. Read file via mcp.fs.read with hashline: true.
      const readCard = await turn(
        page,
        runBlock(token, 2, `return await mcp.fs.read(${JSON.stringify({ path: targetFile, hashline: true })});`),
      );
      await expect(readCard).toBeVisible();
      await readCard.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(readCard.getByRole('status')).toHaveText('dreamwalk.run finished');
      await readCard.getByRole('button', { name: 'Show details', exact: true }).click();
      const readOut = (await readCard.locator('.result-pre').textContent()) ?? '';
      expect(readOut).toContain('BEFORE_EDIT');
      const snapshot = readOut.match(/#([A-F0-9]{12})/)?.[1]!;
      expect(snapshot).toMatch(/^[A-F0-9]{12}$/);

      const binaryPath = join(dir, 'binary.dat');
      const binary = Buffer.from('BEFORE_EDIT\0');
      writeFileSync(binaryPath, binary);
      const draft = page.getByPlaceholder('Message');
      await draft.fill('Keep this draft');
      const hashlineEdit = (id: number, path: string, tag: string) =>
        turn(
          page,
          runBlock(
            token,
            id,
            `return await mcp.fs.edit(${JSON.stringify({
              path,
              mode: 'hashline',
              snapshot: tag,
              patch: 'PUT 4.=4:\n+AFTER_EDIT',
            })});`,
          ),
        );
      const rejected = await hashlineEdit(3, binaryPath, snapshot);
      await rejected.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(rejected.getByRole('status')).toHaveText('dreamwalk.run failed');
      expect(readFileSync(binaryPath).equals(binary)).toBe(true);
      await expect(draft).toHaveValue('Keep this draft');

      const editCard = await hashlineEdit(4, targetFile, snapshot);
      await editCard.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(editCard.getByRole('status')).toHaveText('dreamwalk.run finished');
      expect(readFileSync(targetFile, 'utf8')).toContain('AFTER_EDIT');

      const stalled = await turn(
        page,
        runBlock(
          token,
          40,
          `return await mcp.sh({ command: 'printf started; sleep 2', timeout_ms: 5000, stall_timeout_ms: 150 });`,
          { timeout_ms: 5000 },
        ),
      );
      await stalled.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(stalled.getByRole('status')).toHaveText('dreamwalk.run failed');
      await stalled.getByRole('button', { name: 'Show details', exact: true }).click();
      await expect(stalled.getByRole('note')).toContainText('no output for 150ms');
      await expect(stalled.getByRole('note')).toContainText('started');
      await expect(draft).toHaveValue('Keep this draft');
      await page.screenshot({ path: info.outputPath('shell-stall.png') });

      // 4. Verify edited file via mcp.fs.read and shell execution via mcp.sh in one Code Mode turn.
      const shCard = await turn(
        page,
        runBlock(
          token,
          5,
          `const f = await mcp.fs.read({ path: ${JSON.stringify(targetFile)} });\nconsole.log(f.content[0].text);\nreturn await mcp.sh({ command: 'printf "shell-ok"', timeout_ms: 15000 });`,
          { timeout_ms: 15000 },
        ),
      );
      await shCard.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(shCard.getByRole('status')).toHaveText('dreamwalk.run finished');
      await shCard.getByRole('button', { name: 'Show details', exact: true }).click();
      await expect(shCard.locator('.result-pre')).toContainText('AFTER_EDIT');
      await expect(shCard.locator('.result-pre')).toContainText('echo "$HOME"');
      await expect(shCard.locator('.result-pre')).toContainText('shell-ok');

      await expect(draft).toHaveValue('Keep this draft');
      expect(await page.evaluate(() => window.submissions)).toEqual([]);
      await page.screenshot({ path: info.outputPath('builtin-3tools-workflow.png') });

      const source = join(dir, 'app.ts');
      writeFileSync(source, 'export const label = "BEFORE_EDIT";');
      const srcRead = await turn(
        page,
        runBlock(token, 60, `return await mcp.fs.read(${JSON.stringify({ path: source, hashline: true })});`),
      );
      await srcRead.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(srcRead.getByRole('status')).toHaveText('dreamwalk.run finished');
      await srcRead.getByRole('button', { name: 'Show details', exact: true }).click();
      const srcTag = ((await srcRead.locator('.result-pre').textContent()) ?? '').match(/#([A-F0-9]{12})/)![1]!;
      const codeEdit = await turn(
        page,
        runBlock(
          token,
          6,
          `return await mcp.fs.edit(${JSON.stringify({
            path: source,
            mode: 'hashline',
            snapshot: srcTag,
            patch: 'PUT 1.=1:\n+export const label = "AFTER_EDIT";',
          })});`,
        ),
      );
      await codeEdit.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(codeEdit.getByRole('status')).toHaveText('dreamwalk.run finished');
      expect(readFileSync(source, 'utf8')).toContain('AFTER_EDIT');
      await expect(draft).toHaveValue('Keep this draft');
      await codeEdit.getByRole('button', { name: 'Insert', exact: true }).click();
      await page.locator('.chip').filter({ hasText: 'Tool result #6' }).click();
      const preview = await page.locator('.preview-body').innerText();
      expect(preview).toContain('AFTER_EDIT');
      await expect(draft).toHaveValue('Keep this draft');
      expect(await page.evaluate(() => window.submissions)).toEqual([]);
      await page.screenshot({ path: info.outputPath('edit-guidance.png') });
      await page.keyboard.press('Escape');
      const editedTag = preview.match(/#([A-F0-9]{12})/)![1]!;
      const undo = await turn(
        page,
        runBlock(
          token,
          7,
          `return await mcp.fs.edit(${JSON.stringify({ path: source, mode: 'undo', snapshot: editedTag })});`,
        ),
      );
      await undo.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(undo.getByRole('status')).toHaveText('dreamwalk.run finished');
      await expect(undo).toContainText(/restored snapshot/i);
      expect(readFileSync(source, 'utf8')).toBe('export const label = "BEFORE_EDIT";');
      await expect(draft).toHaveValue('Keep this draft');
      expect(await page.evaluate(() => window.submissions)).toEqual([]);
      await page.screenshot({ path: info.outputPath('undo.png') });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('mcp.fs.read defaults to 250 lines with continuation hint and mcp.sh scrubs proxy secrets', async ({
    lab,
  }, info) => {
    test.skip(
      isFirefox,
      'Playwright Firefox cannot drive moz-extension:// pages (Juggler skips them; BiDi stalls and crashes on close)',
    );
    const { page, worker } = lab;
    const secret = 'brave-secret-token-999';
    const endpoint = await lab.startProxy('streamable-http', secret);

    const options = await page.context().newPage();
    await options.goto(new URL('/options/index.html', worker.url()).href);
    const url = options.getByPlaceholder('http://localhost:3006/mcp');
    await expect(url).not.toHaveValue('');
    await options.getByLabel('Transport', { exact: true }).selectOption('streamable-http');
    await url.fill(endpoint);
    await options.getByLabel('Proxy token').fill(secret);
    await options.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(options.getByText('Connected', { exact: true })).toBeVisible({ timeout: 15000 });
    await options.close();

    await page.bringToFront();
    await expect(page.getByText('Connected', { exact: true })).toBeVisible({ timeout: 15000 });
    await page
      .getByRole('radio', { name: 'Instructions' })
      .or(page.getByRole('tab', { name: 'Instructions' }))
      .click();
    const pre = page.getByRole('tabpanel', { name: 'Instructions' }).locator('pre');
    await expect(pre).toContainText('mcp.fs.read');
    const text = (await pre.textContent()) ?? '';
    const token = text.match(/\/\/ @dw:run ([A-HJ-NP-Z2-9]{6}) #1/)![1]!;

    const dir = mkdtempSync(join(tmpdir(), 'dreamwalk-e2e-read-env-'));
    const file300 = join(dir, 'three-hundred.txt');
    writeFileSync(file300, Array.from({ length: 300 }, (_, i) => `row-${i + 1}`).join('\n') + '\n');

    try {
      const firstRead = await turn(
        page,
        runBlock(token, 1, `return await mcp.fs.read(${JSON.stringify({ path: file300 })});`),
      );
      await firstRead.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(firstRead.getByRole('status')).toHaveText('dreamwalk.run finished');
      await firstRead.getByRole('button', { name: 'Show details', exact: true }).click();
      const firstPre = firstRead.locator('.result-pre');
      await expect(firstPre).toContainText('lines 1-250 of 300');
      await expect(firstPre).toContainText('[truncated at 250 lines — continue with start: 251]');
      await expect(firstPre).not.toContainText('251:');

      const fullRead = await turn(
        page,
        runBlock(token, 2, `return await mcp.fs.read(${JSON.stringify({ path: file300, start: 1, end: 300 })});`),
      );
      await fullRead.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(fullRead.getByRole('status')).toHaveText('dreamwalk.run finished');
      await fullRead.getByRole('button', { name: 'Show details', exact: true }).click();
      const fullPre = fullRead.locator('.result-pre');
      await expect(fullPre).toContainText('lines 1-300 of 300');
      await expect(fullPre).toContainText('300:');

      const shCard = await turn(
        page,
        runBlock(
          token,
          3,
          `return await mcp.sh({ command: 'printf "TOKEN=[%s] HOME=[%s]\\\\n" "$DREAMWALK_TOKEN" "$HOME"', timeout_ms: 15000 });`,
          { timeout_ms: 15000 },
        ),
      );
      await shCard.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(shCard.getByRole('status')).toHaveText('dreamwalk.run finished');
      await shCard.getByRole('button', { name: 'Show details', exact: true }).click();
      const shPre = shCard.locator('.result-pre');
      await expect(shPre).toContainText('TOKEN=[]');
      await expect(shPre).toContainText('HOME=[/');

      await page.screenshot({ path: info.outputPath('read-window-and-env-scrub.png') });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test.describe('edit retry limit pause', () => {
  test.use({ automation: { autoExecute: true, autoInsert: true, autoSubmit: true } });

  test('3 consecutive failed dreamwalk.edit calls on the same file auto-submit cleanly', async ({ lab }) => {
    const { page } = lab;
    await lab.connect();

    await page
      .getByRole('radio', { name: 'Instructions' })
      .or(page.getByRole('tab', { name: 'Instructions' }))
      .click();
    const pre = page.getByRole('tabpanel', { name: 'Instructions' }).locator('pre');
    await expect(pre).toContainText('mcp.fs.edit');
    const text = (await pre.textContent()) ?? '';
    const token = text.match(/\/\/ @dw:run ([A-HJ-NP-Z2-9]{6}) #1/)![1]!;

    const dir = mkdtempSync(join(tmpdir(), 'dreamwalk-e2e-edit-retry-'));
    const targetFile = join(dir, 'target.ts');
    writeFileSync(targetFile, 'export const x = 1;\n');

    const failEdit = (id: number, label: string) =>
      turn(
        page,
        runBlock(
          token,
          id,
          `return await mcp.fs.edit(${JSON.stringify({
            path: targetFile,
            mode: 'hashline',
            snapshot: '000000000000',
            patch: `PUT 1.=1:\n+${label}`,
          })});`,
        ),
      );

    try {
      const armCard = await turn(
        page,
        runBlock(token, 1, `return await mcp.fs.read(${JSON.stringify({ path: targetFile })});`),
      );
      await armCard.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(armCard.getByRole('status')).toHaveText('dreamwalk.run finished');
      await expect.poll(() => page.evaluate(() => window.submissions.length)).toBe(1);
      await page.evaluate(() => {
        window.submissions.length = 0;
        window.uploads.length = 0;
      });

      const fail1 = await failEdit(2, 'MISSING_ONE');
      await expect(fail1.getByRole('status')).toHaveText('dreamwalk.run failed', { timeout: 10000 });
      await expect.poll(() => page.evaluate(() => window.submissions.length), { timeout: 10000 }).toBe(1);

      const fail2 = await failEdit(3, 'MISSING_TWO');
      await expect(fail2.getByRole('status')).toHaveText('dreamwalk.run failed', { timeout: 10000 });
      await expect.poll(() => page.evaluate(() => window.submissions.length), { timeout: 10000 }).toBe(2);

      const fail3 = await failEdit(4, 'MISSING_THREE');
      await expect(fail3.getByRole('status')).toHaveText('dreamwalk.run failed', { timeout: 10000 });
      await expect.poll(() => page.evaluate(() => window.submissions.length), { timeout: 10000 }).toBe(3);
      expect(await page.evaluate(() => window.submissions[2])).toContain('EDIT_UNKNOWN_SNAPSHOT');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test.describe('built-in search workflow', () => {
  test.use({ automation: { autoExecute: false } });

  test('displays mcp.fs.search in instructions and executes bounded search with overflow truncation and draft preservation', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect();

    await page
      .getByRole('radio', { name: 'Instructions' })
      .or(page.getByRole('tab', { name: 'Instructions' }))
      .click();
    const pre = page.getByRole('tabpanel', { name: 'Instructions' }).locator('pre');
    await expect(pre).toBeVisible();
    await expect(pre).toContainText('mcp.fs.read');
    await expect(pre).toContainText('mcp.fs.edit');
    await expect(pre).toContainText('mcp.sh');
    await expect(pre).toContainText('mcp.fs.search');

    const text = (await pre.textContent()) ?? '';
    const token = text.match(/\/\/ @dw:run ([A-HJ-NP-Z2-9]{6}) #1/)![1]!;
    expect(token).toBeTruthy();

    const dir = mkdtempSync(join(tmpdir(), 'dreamwalk-e2e-search-'));
    const tsFile = join(dir, 'matches.ts');
    const jsFile = join(dir, 'ignored.js');
    writeFileSync(
      tsFile,
      Array.from({ length: 65 }, (_, i) => `export const m${i + 1} = 'needle$value "q"';`).join('\n') + '\n',
    );
    writeFileSync(jsFile, `export const ignored = 'needle$value "q"';\n`);

    const draft = page.getByPlaceholder('Message');
    await draft.fill('Keep search draft');

    try {
      const searchCard = await turn(
        page,
        runBlock(
          token,
          1,
          `return await mcp.fs.search(${JSON.stringify({
            query: 'needle$value "q"',
            path: dir,
            glob: '*.ts',
            fixed_strings: true,
          })});`,
        ),
      );
      await expect(searchCard).toBeVisible();
      await searchCard.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(searchCard.getByRole('status')).toHaveText('dreamwalk.run finished');
      await searchCard.getByRole('button', { name: 'Show details', exact: true }).click();
      const resultPre = searchCard.locator('.result-pre');
      await expect(resultPre).toContainText('50 of 65');
      await expect(resultPre).toContainText('truncated at 50 of 65');
      await expect(resultPre).toContainText('narrow query, path, or glob');
      await expect(resultPre).toContainText('matches.ts:1:');
      await expect(resultPre).not.toContainText('ignored.js:');

      await expect(draft).toHaveValue('Keep search draft');
      expect(await page.evaluate(() => window.submissions)).toEqual([]);
      await page.screenshot({ path: info.outputPath('search-bounded-results.png') });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test.describe('built-in search with Command Guardrail', () => {
  test.use({ automation: { autoExecute: true } });

  test('gates mcp.fs.search under Command Guardrail until manually approved', async ({ lab }, info) => {
    const { page } = lab;
    await lab.connect();

    await page
      .getByRole('radio', { name: 'Instructions' })
      .or(page.getByRole('tab', { name: 'Instructions' }))
      .click();
    const pre = page.getByRole('tabpanel', { name: 'Instructions' }).locator('pre');
    await expect(pre).toContainText('mcp.fs.search');
    const text = (await pre.textContent()) ?? '';
    const token = text.match(/\/\/ @dw:run ([A-HJ-NP-Z2-9]{6}) #1/)![1]!;

    await page.getByRole('button', { name: /MCP Settings -/ }).click();
    const guardrail = page.locator('#command-guardrail-toggle');
    if (!(await guardrail.isChecked())) {
      await page.getByText('Command Guardrail', { exact: true }).click();
    }
    await expect(guardrail).toBeChecked();
    await page.locator('.mcp-close-button').click();

    const dir = mkdtempSync(join(tmpdir(), 'dreamwalk-e2e-search-guard-'));
    const targetFile = join(dir, 'calc.ts');
    writeFileSync(targetFile, 'export const expr = "price$*total";\n');

    try {
      const searchCard = await turn(
        page,
        runBlock(
          token,
          2,
          `return await mcp.fs.search(${JSON.stringify({
            query: 'price$*total',
            path: dir,
            glob: '*.ts',
            fixed_strings: true,
          })});`,
        ),
      );
      await expect(searchCard).toContainText('Paused · Click Run');
      await searchCard.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(searchCard.getByRole('status')).toHaveText('dreamwalk.run finished', { timeout: 10000 });
      await searchCard.getByRole('button', { name: 'Show details', exact: true }).click();
      await expect(searchCard.locator('.result-pre')).toContainText('price$*total');
      await page.screenshot({ path: info.outputPath('search-guardrail-autorun.png') });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
