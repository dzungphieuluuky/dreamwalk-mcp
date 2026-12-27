import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { NUDGES } from '../../pages/content/src/services/result-trailer';
import { test, turn } from './fixture';

test.describe('built-in 3-tool workflow (read / edit / sh)', () => {
  test.use({ automation: { autoExecute: false } });

  test('displays 3-tool instructions and completes write, read, edit, and sh verification with risk badges', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect();

    // Verify Instructions tab advertises dreamwalk.read, dreamwalk.edit, dreamwalk.sh with ~~~text + @@DW_CALL + @@DW_PART.
    await page
      .getByRole('radio', { name: 'Instructions' })
      .or(page.getByRole('tab', { name: 'Instructions' }))
      .click();
    const pre = page.getByRole('tabpanel', { name: 'Instructions' }).locator('pre');
    await expect(pre).toBeVisible();
    await expect(pre).toContainText('dreamwalk.read');
    await expect(pre).toContainText('dreamwalk.edit');
    await expect(pre).toContainText('dreamwalk.sh');
    await expect(pre).toContainText('~~~text');
    await expect(pre).toContainText('@@DW_CALL');
    await expect(pre).toContainText('@@DW_PART');

    const text = (await pre.textContent()) ?? '';
    const token = text.match(/@@DW_CALL ([A-HJ-NP-Z2-9]{6}) /)![1]!;
    expect(token).toBeTruthy();

    const dir = mkdtempSync(join(tmpdir(), 'dreamwalk-e2e-3tool-'));
    const targetFile = join(dir, 'sample.md');
    const initialContent = ['```bash', 'echo "$HOME" \'single\' "double" \\n', '```', 'BEFORE_EDIT'].join('\n');

    try {
      // 1. Write file via dreamwalk.edit (mode: "write") using @@DW_PART content.
      const writeCard = await turn(
        page,
        [
          '~~~text',
          `@@DW_CALL ${token} ${JSON.stringify({ id: 1, tool: 'dreamwalk.edit', path: targetFile, mode: 'write' })}`,
          `@@DW_PART ${token} content`,
          initialContent,
          `@@DW_END ${token} 1`,
          '~~~',
        ].join('\n'),
      );
      await expect(writeCard).toBeVisible();
      await expect(writeCard).toContainText('Modifies state');
      await writeCard.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(writeCard.getByRole('status')).toHaveText('dreamwalk.edit finished');
      expect(readFileSync(targetFile, 'utf8')).toBe(initialContent);

      // 2. Read file via dreamwalk.read.
      const readCard = await turn(
        page,
        [
          '~~~text',
          `@@DW_CALL ${token} ${JSON.stringify({ id: 2, tool: 'dreamwalk.read', path: targetFile })}`,
          `@@DW_END ${token} 2`,
          '~~~',
        ].join('\n'),
      );
      await expect(readCard).toBeVisible();
      await expect(readCard).toContainText('Read-only');
      await readCard.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(readCard.getByRole('status')).toHaveText('dreamwalk.read finished');
      await readCard.getByRole('button', { name: 'Show details', exact: true }).click();
      await expect(readCard.locator('.result-pre')).toContainText('BEFORE_EDIT');

      const binaryPath = join(dir, 'binary.dat');
      const binary = Buffer.from('BEFORE_EDIT\0');
      writeFileSync(binaryPath, binary);
      const draft = page.getByPlaceholder('Message');
      await draft.fill('Keep this draft');
      const replace = (id: number, path: string) =>
        turn(
          page,
          [
            '~~~text',
            `@@DW_CALL ${token} ${JSON.stringify({ id, tool: 'dreamwalk.edit', path })}`,
            `@@DW_PART ${token} old`,
            'BEFORE_EDIT',
            `@@DW_PART ${token} new`,
            'AFTER_EDIT',
            `@@DW_END ${token} ${id}`,
            '~~~',
          ].join('\n'),
        );
      const rejected = await replace(3, binaryPath);
      await rejected.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(rejected.getByRole('status')).toHaveText('dreamwalk.edit failed');
      await expect(rejected).toContainText('binary file');
      expect(readFileSync(binaryPath).equals(binary)).toBe(true);
      await expect(draft).toHaveValue('Keep this draft');

      const editCard = await replace(4, targetFile);
      await expect(editCard).toBeVisible();
      await expect(editCard).toContainText('Modifies state');
      await editCard.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(editCard.getByRole('status')).toHaveText('dreamwalk.edit finished');
      expect(readFileSync(targetFile, 'utf8')).toContain('AFTER_EDIT');

      // 4. Verify via dreamwalk.sh.
      const shCard = await turn(
        page,
        [
          '~~~text',
          `@@DW_CALL ${token} ${JSON.stringify({ id: 5, tool: 'dreamwalk.sh', timeout_ms: 15000 })}`,
          `cat '${targetFile}'`,
          `@@DW_END ${token} 5`,
          '~~~',
        ].join('\n'),
      );
      await expect(shCard).toBeVisible();
      await shCard.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(shCard.getByRole('status')).toHaveText('dreamwalk.sh finished');
      await shCard.getByRole('button', { name: 'Show details', exact: true }).click();
      await expect(shCard.locator('.result-pre')).toContainText('AFTER_EDIT');
      await expect(shCard.locator('.result-pre')).toContainText('echo "$HOME"');

      await expect(draft).toHaveValue('Keep this draft');
      expect(await page.evaluate(() => window.submissions)).toEqual([]);
      await page.screenshot({ path: info.outputPath('builtin-3tools-workflow.png') });

      const source = join(dir, 'app.ts');
      writeFileSync(source, 'export const label = "BEFORE_EDIT";');
      const codeEdit = await replace(6, source);
      await codeEdit.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(codeEdit.getByRole('status')).toHaveText('dreamwalk.edit finished');
      expect(readFileSync(source, 'utf8')).toContain('AFTER_EDIT');
      await expect(draft).toHaveValue('Keep this draft');
      await codeEdit.getByRole('button', { name: 'Insert', exact: true }).click();
      await page.locator('.chip').filter({ hasText: 'Tool result #6' }).click();
      const preview = await page.locator('.preview-body').innerText();
      expect(preview.split(NUDGES.edit)).toHaveLength(2);
      expect(preview).toContain('AFTER_EDIT');
      await expect(draft).toHaveValue('Keep this draft');
      expect(await page.evaluate(() => window.submissions)).toEqual([]);
      await page.screenshot({ path: info.outputPath('edit-guidance.png') });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('dreamwalk.read defaults to 250 lines with continuation hint and dreamwalk.sh scrubs proxy secrets', async ({
    lab,
  }, info) => {
    const { page, worker } = lab;
    const secret = 'brave-secret-token-999';
    const endpoint = await lab.startProxy('sse', secret);

    const options = await page.context().newPage();
    await options.goto(new URL('/options/index.html', worker.url()).href);
    const url = options.getByPlaceholder('http://localhost:3006/sse');
    await expect(url).not.toHaveValue('');
    await options.getByLabel('Transport', { exact: true }).selectOption('sse');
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
    await expect(pre).toContainText('dreamwalk.read');
    const text = (await pre.textContent()) ?? '';
    const token = text.match(/@@DW_CALL ([A-HJ-NP-Z2-9]{6}) /)![1]!;

    const dir = mkdtempSync(join(tmpdir(), 'dreamwalk-e2e-read-env-'));
    const file300 = join(dir, 'three-hundred.txt');
    writeFileSync(file300, Array.from({ length: 300 }, (_, i) => `row-${i + 1}`).join('\n') + '\n');

    try {
      const firstRead = await turn(
        page,
        [
          '~~~text',
          `@@DW_CALL ${token} ${JSON.stringify({ id: 1, tool: 'dreamwalk.read', path: file300 })}`,
          `@@DW_END ${token} 1`,
          '~~~',
        ].join('\n'),
      );
      await firstRead.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(firstRead.getByRole('status')).toHaveText('dreamwalk.read finished');
      await firstRead.getByRole('button', { name: 'Show details', exact: true }).click();
      const firstPre = firstRead.locator('.result-pre');
      await expect(firstPre).toContainText('lines 1-250 of 300');
      await expect(firstPre).toContainText('[truncated at 250 lines — continue with start: 251]');
      await expect(firstPre).not.toContainText('251:');

      const fullRead = await turn(
        page,
        [
          '~~~text',
          `@@DW_CALL ${token} ${JSON.stringify({ id: 2, tool: 'dreamwalk.read', path: file300, start: 1, end: 300 })}`,
          `@@DW_END ${token} 2`,
          '~~~',
        ].join('\n'),
      );
      await fullRead.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(fullRead.getByRole('status')).toHaveText('dreamwalk.read finished');
      await fullRead.getByRole('button', { name: 'Show details', exact: true }).click();
      const fullPre = fullRead.locator('.result-pre');
      await expect(fullPre).toContainText('lines 1-300 of 300');
      await expect(fullPre).toContainText('300:');

      const shCard = await turn(
        page,
        [
          '~~~text',
          `@@DW_CALL ${token} ${JSON.stringify({ id: 3, tool: 'dreamwalk.sh', timeout_ms: 15000 })}`,
          `printf 'TOKEN=[%s] HOME=[%s]\\n' "$DREAMWALK_TOKEN" "$HOME"`,
          `@@DW_END ${token} 3`,
          '~~~',
        ].join('\n'),
      );
      await shCard.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(shCard.getByRole('status')).toHaveText('dreamwalk.sh finished');
      await shCard.getByRole('button', { name: 'Show details', exact: true }).click();
      const shPre = shCard.locator('.result-pre');
      await expect(shPre).toContainText('TOKEN=[]');
      await expect(shPre).toContainText('HOME=[/');

      await page.screenshot({ path: info.outputPath('read-window-and-env-scrub.png') });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('supports Tier 3 indentation-preserving replace and renders actionable edit error diagnostics', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect();

    await page
      .getByRole('radio', { name: 'Instructions' })
      .or(page.getByRole('tab', { name: 'Instructions' }))
      .click();
    const pre = page.getByRole('tabpanel', { name: 'Instructions' }).locator('pre');
    await expect(pre).toContainText('dreamwalk.edit');
    const text = (await pre.textContent()) ?? '';
    const token = text.match(/@@DW_CALL ([A-HJ-NP-Z2-9]{6}) /)![1]!;

    const dir = mkdtempSync(join(tmpdir(), 'dreamwalk-e2e-edit-harness-'));
    const targetFile = join(dir, 'service.ts');
    writeFileSync(
      targetFile,
      [
        'class Service {',
        '    run() {',
        '        if (ready) {',
        '            return computeValue(input);',
        '        }',
        '    }',
        '}',
        'const marker = 1;',
        'const marker = 1;',
      ].join('\n') + '\n',
    );

    const draft = page.getByPlaceholder('Message');
    await draft.fill('Keep harness draft');

    const replaceCall = (id: number, oldText: string, newText: string) =>
      turn(
        page,
        [
          '~~~text',
          `@@DW_CALL ${token} ${JSON.stringify({ id, tool: 'dreamwalk.edit', path: targetFile })}`,
          `@@DW_PART ${token} old`,
          oldText,
          `@@DW_PART ${token} new`,
          newText,
          `@@DW_END ${token} ${id}`,
          '~~~',
        ].join('\n'),
      );

    try {
      // 1. Tier 3 indentation-preserving replace.
      const tier3 = await replaceCall(
        1,
        'if (ready) {\n  return computeValue(input);\n}',
        'if (ready) {\n  return computeValue(input) + 1;\n}',
      );
      await tier3.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(tier3.getByRole('status')).toHaveText('dreamwalk.edit finished');
      await tier3.getByRole('button', { name: 'Show details', exact: true }).click();
      await expect(tier3.locator('.result-pre')).toContainText('indentation-preserving');
      expect(readFileSync(targetFile, 'utf8')).toContain('            return computeValue(input) + 1;');

      // 2. EDIT_AMBIGUOUS_TARGET lists line numbers without schema hint.
      const ambiguous = await replaceCall(2, 'const marker = 1;', 'const marker = 2;');
      await ambiguous.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(ambiguous.getByRole('status')).toHaveText('dreamwalk.edit failed');
      await expect(ambiguous).toContainText('EDIT_AMBIGUOUS_TARGET');
      await expect(ambiguous).toContainText('8:');
      await expect(ambiguous).toContainText('9:');
      await expect(ambiguous).not.toContainText('Expected input_schema');

      // 3. EDIT_TARGET_NOT_FOUND shows closest match preview without schema hint.
      const notFound = await replaceCall(
        3,
        'if (ready) {\n  return computeOther(payload);\n}',
        'if (ready) {\n  return 0;\n}',
      );
      await notFound.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(notFound.getByRole('status')).toHaveText('dreamwalk.edit failed');
      await expect(notFound).toContainText('EDIT_TARGET_NOT_FOUND');
      await expect(notFound).toContainText('Closest match around lines');
      await expect(notFound).not.toContainText('Expected input_schema');

      await expect(draft).toHaveValue('Keep harness draft');
      expect(await page.evaluate(() => window.submissions)).toEqual([]);
      await page.screenshot({ path: info.outputPath('edit-harness-diagnostics.png') });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test.describe('edit retry limit pause', () => {
  test.use({ automation: { autoExecute: true, autoInsert: true, autoSubmit: true } });

  test('3 consecutive failed dreamwalk.edit calls on the same file pause automation and ask to re-read', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect();

    await page
      .getByRole('radio', { name: 'Instructions' })
      .or(page.getByRole('tab', { name: 'Instructions' }))
      .click();
    const pre = page.getByRole('tabpanel', { name: 'Instructions' }).locator('pre');
    await expect(pre).toContainText('dreamwalk.edit');
    const text = (await pre.textContent()) ?? '';
    const token = text.match(/@@DW_CALL ([A-HJ-NP-Z2-9]{6}) /)![1]!;

    const dir = mkdtempSync(join(tmpdir(), 'dreamwalk-e2e-edit-retry-'));
    const targetFile = join(dir, 'target.ts');
    writeFileSync(targetFile, 'export const x = 1;\n');

    const failEdit = (id: number, oldText: string) =>
      turn(
        page,
        [
          '~~~text',
          `@@DW_CALL ${token} ${JSON.stringify({ id, tool: 'dreamwalk.edit', path: targetFile })}`,
          `@@DW_PART ${token} old`,
          oldText,
          `@@DW_PART ${token} new`,
          'X',
          `@@DW_END ${token} ${id}`,
          '~~~',
        ].join('\n'),
      );

    try {
      // Arm automation via an initial manual Run on dreamwalk.read.
      const armCard = await turn(
        page,
        [
          '~~~text',
          `@@DW_CALL ${token} ${JSON.stringify({ id: 1, tool: 'dreamwalk.read', path: targetFile })}`,
          `@@DW_END ${token} 1`,
          '~~~',
        ].join('\n'),
      );
      await armCard.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(armCard.getByRole('status')).toHaveText('dreamwalk.read finished');
      await expect.poll(() => page.evaluate(() => window.submissions.length)).toBe(1);
      await page.evaluate(() => {
        window.submissions.length = 0;
        window.uploads.length = 0;
      });

      const fail1 = await failEdit(2, 'MISSING_ONE');
      await expect(fail1.getByRole('status')).toHaveText('dreamwalk.edit failed', { timeout: 10000 });
      await expect.poll(() => page.evaluate(() => window.submissions.length), { timeout: 10000 }).toBe(1);

      const fail2 = await failEdit(3, 'MISSING_TWO');
      await expect(fail2.getByRole('status')).toHaveText('dreamwalk.edit failed', { timeout: 10000 });
      await expect.poll(() => page.evaluate(() => window.submissions.length), { timeout: 10000 }).toBe(2);

      const fail3 = await failEdit(4, 'MISSING_THREE');
      await expect(fail3.getByRole('status')).toHaveText('dreamwalk.edit failed', { timeout: 10000 });

      await page.waitForTimeout(2000);
      expect(await page.evaluate(() => window.submissions.length)).toBe(2);

      const chip = page.locator('.chip').filter({ hasText: 'Tool result' }).last();
      await expect(chip).toBeVisible();
      await chip.click();
      await expect(page.locator('.preview-body')).toContainText('3 consecutive edits failed on this file');

      await expect(fail3.locator('.dw-lifecycle-pill')).toHaveText('Review needed');
      await expect(fail3.locator('.dw-action-strip')).toContainText('Paused after 3 consecutive failed edits');
      await page.screenshot({ path: info.outputPath('edit-retry-paused.png') });

      const afterPause = await turn(
        page,
        [
          '~~~text',
          `@@DW_CALL ${token} ${JSON.stringify({ id: 5, tool: 'dreamwalk.read', path: targetFile })}`,
          `@@DW_END ${token} 5`,
          '~~~',
        ].join('\n'),
      );
      await expect(afterPause.locator('.dw-lifecycle-pill')).toHaveText('Paused · Click Run');
      await expect(afterPause.getByRole('button', { name: 'Run', exact: true })).toBeVisible();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test.describe('built-in search workflow', () => {
  test.use({ automation: { autoExecute: false } });

  test('displays dreamwalk.search in instructions and executes bounded search with overflow truncation and draft preservation', async ({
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
    await expect(pre).toContainText('dreamwalk.read');
    await expect(pre).toContainText('dreamwalk.edit');
    await expect(pre).toContainText('dreamwalk.sh');
    await expect(pre).toContainText('dreamwalk.search');

    const text = (await pre.textContent()) ?? '';
    const token = text.match(/@@DW_CALL ([A-HJ-NP-Z2-9]{6}) /)![1]!;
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
        [
          '~~~text',
          `@@DW_CALL ${token} ${JSON.stringify({
            id: 1,
            tool: 'dreamwalk.search',
            query: 'needle$value "q"',
            path: dir,
            glob: '*.ts',
            fixed_strings: true,
          })}`,
          `@@DW_END ${token} 1`,
          '~~~',
        ].join('\n'),
      );
      await expect(searchCard).toBeVisible();
      await expect(searchCard).toContainText('Read-only');
      await searchCard.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(searchCard.getByRole('status')).toHaveText('dreamwalk.search finished');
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

  test('auto-runs dreamwalk.search containing $ and * while Command Guardrail is active', async ({ lab }, info) => {
    const { page } = lab;
    await lab.connect();

    await page
      .getByRole('radio', { name: 'Instructions' })
      .or(page.getByRole('tab', { name: 'Instructions' }))
      .click();
    const pre = page.getByRole('tabpanel', { name: 'Instructions' }).locator('pre');
    await expect(pre).toContainText('dreamwalk.search');
    const text = (await pre.textContent()) ?? '';
    const token = text.match(/@@DW_CALL ([A-HJ-NP-Z2-9]{6}) /)![1]!;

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
      // Arm automation via an initial manual Run on dreamwalk.read.
      const armCard = await turn(
        page,
        [
          '~~~text',
          `@@DW_CALL ${token} ${JSON.stringify({ id: 1, tool: 'dreamwalk.read', path: targetFile })}`,
          `@@DW_END ${token} 1`,
          '~~~',
        ].join('\n'),
      );
      await armCard.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(armCard.getByRole('status')).toHaveText('dreamwalk.read finished');

      const searchCard = await turn(
        page,
        [
          '~~~text',
          `@@DW_CALL ${token} ${JSON.stringify({
            id: 2,
            tool: 'dreamwalk.search',
            query: 'price$*total',
            path: dir,
            glob: '*.ts',
            fixed_strings: true,
          })}`,
          `@@DW_END ${token} 2`,
          '~~~',
        ].join('\n'),
      );
      await expect(searchCard.getByRole('status')).toHaveText('dreamwalk.search finished', { timeout: 10000 });
      await expect(searchCard).toContainText('Read-only');
      await searchCard.getByRole('button', { name: 'Show details', exact: true }).click();
      await expect(searchCard.locator('.result-pre')).toContainText('price$*total');
      await page.screenshot({ path: info.outputPath('search-guardrail-autorun.png') });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
