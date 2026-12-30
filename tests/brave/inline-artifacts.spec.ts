import { expect } from '@playwright/test';
import { call, test, turnAndRun } from './fixture';

test.describe('inline artifact fallback and exact range paging', () => {
  test.use({ automation: { autoExecute: false, autoInsert: true, autoSubmit: false } });

  test('caps inline_fallback result, pages hidden middle lines via @@DW_CALL, and reports 10-result cap', async ({
    lab,
  }, info) => {
    const { page } = lab;
    await lab.connect();

    // Force attachFile to return false immediately while keeping <form><textarea> usable for insertText:
    // remove the file input and drop the #prompt-textarea id (matches dropZone) so chatInput falls back to `form textarea`.
    await page.evaluate(() => {
      document.querySelector('input[type="file"]')?.remove();
      document.querySelector('textarea')?.removeAttribute('id');
    });

    const lines = Array.from(
      { length: 1200 },
      (_, i) => `line-${String(i + 1).padStart(4, '0')} payload-padding-0123456789abcdef`,
    );
    const largePayload = lines.join('\n');
    expect(largePayload.length).toBeGreaterThan(45_000);

    const echoCards = await turnAndRun(page, call('echo', 801, largePayload));
    await expect(echoCards.first().getByRole('status')).toHaveText('sample.echo finished');

    // Large inline_fallback payloads are staged as a Dreamwalk input chip (rather than dumped into the textarea).
    const chip = page.locator('.chip').filter({ hasText: 'Tool result' }).first();
    await expect(chip).toBeVisible({ timeout: 10_000 });
    await chip.hover();
    await chip.locator('.chip-eye').click();
    const previewBody = page.locator('.preview-body');
    await expect(previewBody).toBeVisible({ timeout: 5_000 });
    const draft = (await previewBody.textContent()) ?? '';
    await page.locator('.preview-close').click({ timeout: 5_000 });
    expect(draft).toContain('chars truncated');
    expect(draft.length).toBeLessThan(35_000);
    expect(draft).toContain('line-0001');
    expect(draft).toContain('line-1200');
    expect(draft).not.toContain('line-0350');
    expect(draft).not.toContain('line-0600');
    expect(draft).not.toContain('start_line=N');
    expect(draft).toContain('@@DW_CALL');

    const rangeMatch = /get_tool_result_range\(call_id="([^"]+)", start_line=(\d+), end_line=(\d+)\)/.exec(draft);
    expect(rangeMatch).not.toBeNull();
    const callId = rangeMatch![1];
    const startLine = Number(rangeMatch![2]);
    const endLine = Number(rangeMatch![3]);

    const callsAfterEcho = lab.calls().length;

    // Resolve the active session token from the Instructions tab to invoke get_tool_result_range via @@DW_CALL.
    await page
      .getByRole('radio', { name: 'Instructions' })
      .or(page.getByRole('tab', { name: 'Instructions' }))
      .click();
    const instructionsPre = page.getByRole('tabpanel', { name: 'Instructions' }).locator('pre');
    await expect(instructionsPre).toBeVisible();
    const token = ((await instructionsPre.textContent()) ?? '').match(/@@DW_CALL ([A-HJ-NP-Z2-9]{6}) /)![1]!;

    const rangeTurn = [
      '~~~text',
      `@@DW_CALL ${token} ${JSON.stringify({ id: 1, tool: 'get_tool_result_range', call_id: callId, start_line: startLine, end_line: endLine })}`,
      `@@DW_END ${token} 1`,
      '~~~',
    ].join('\n');
    const rangeCards = await turnAndRun(page, rangeTurn);
    await expect(rangeCards.first().getByRole('status')).toContainText('get_tool_result_range');
    await expect(rangeCards.first()).toContainText('line-0350');
    await expect(rangeCards.first()).toContainText(
      /More below: call get_tool_result_range\(call_id="[^"]+", start_line=\d+, end_line=\d+\)\./,
    );
    expect(lab.calls().length).toBe(callsAfterEcho);

    // Unknown call_id reports the real 10-result retention cap (not 32).
    const missingTurn = [
      '~~~text',
      `@@DW_CALL ${token} ${JSON.stringify({ id: 2, tool: 'get_tool_result_range', call_id: 'does-not-exist' })}`,
      `@@DW_END ${token} 2`,
      '~~~',
    ].join('\n');
    const missingCards = await turnAndRun(page, missingTurn);
    await expect(missingCards.first()).toContainText('Only the last 10 truncated results');
    await expect(missingCards.first()).not.toContainText('32');

    await page.screenshot({ path: info.outputPath('inline-artifact-paging.png') });
  });
});
