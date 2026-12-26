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
});
