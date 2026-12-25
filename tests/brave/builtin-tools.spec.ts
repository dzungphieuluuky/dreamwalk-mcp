import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from '@playwright/test';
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

      // 3. Edit file via dreamwalk.edit (default replace mode) using @@DW_PART old / new.
      const editCard = await turn(
        page,
        [
          '~~~text',
          `@@DW_CALL ${token} ${JSON.stringify({ id: 3, tool: 'dreamwalk.edit', path: targetFile })}`,
          `@@DW_PART ${token} old`,
          'BEFORE_EDIT',
          `@@DW_PART ${token} new`,
          'AFTER_EDIT',
          `@@DW_END ${token} 3`,
          '~~~',
        ].join('\n'),
      );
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
          `@@DW_CALL ${token} ${JSON.stringify({ id: 4, tool: 'dreamwalk.sh', timeout_ms: 15000 })}`,
          `cat '${targetFile}'`,
          `@@DW_END ${token} 4`,
          '~~~',
        ].join('\n'),
      );
      await expect(shCard).toBeVisible();
      await shCard.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(shCard.getByRole('status')).toHaveText('dreamwalk.sh finished');
      await shCard.getByRole('button', { name: 'Show details', exact: true }).click();
      await expect(shCard.locator('.result-pre')).toContainText('AFTER_EDIT');
      await expect(shCard.locator('.result-pre')).toContainText('echo "$HOME"');

      await page.screenshot({ path: info.outputPath('builtin-3tools-workflow.png') });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
