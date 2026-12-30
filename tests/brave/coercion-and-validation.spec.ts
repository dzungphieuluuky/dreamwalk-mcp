import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, type Page } from '@playwright/test';
import { test, turn, turnAndRun } from './fixture';

async function readSessionToken(page: Page): Promise<string> {
  await page
    .getByRole('radio', { name: 'Instructions' })
    .or(page.getByRole('tab', { name: 'Instructions' }))
    .click();
  const pre = page.getByRole('tabpanel', { name: 'Instructions' }).locator('pre');
  await expect(pre).toBeVisible();
  await expect(pre).toContainText(/@@DW_CALL [A-HJ-NP-Z2-9]{6} /);
  const text = (await pre.textContent()) ?? '';
  const match = text.match(/@@DW_CALL ([A-HJ-NP-Z2-9]{6}) /);
  expect(match?.[1]).toBeTruthy();
  return match![1]!;
}

function jsonlCall(name: string, callId: number, params: Record<string, unknown>): string {
  return [
    '~~~text',
    `@@DW_CALL COERCE ${JSON.stringify({ id: callId, tool: name, ...params })}`,
    `@@DW_END COERCE ${callId}`,
    '~~~',
  ].join('\n');
}

test.describe('local argument coercion and shallow validation', () => {
  test.use({ automation: { autoExecute: false, autoInsert: false, autoSubmit: false } });

  test('coerces manual tool calls before approval token minting and proxy execution', async ({ lab }) => {
    const { page } = lab;
    await lab.connect();
    const token = await readSessionToken(page);

    const echoCard = await turn(
      page,
      [
        '~~~text',
        `@@DW_CALL ${token} ${JSON.stringify({
          id: 1,
          tool: 'sample.echo',
          message: 42,
          timeout_ms: '1500',
          command: null,
        })}`,
        `@@DW_END ${token} 1`,
        '~~~',
      ].join('\n'),
    );
    await expect(echoCard).toBeVisible();
    await echoCard.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(echoCard.getByRole('status')).toHaveText('sample.echo finished');
    await expect(echoCard).not.toContainText('invalid_manual_approval');

    const calls = lab.calls();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args).toEqual({ message: '42', timeout_ms: 1500 });
    expect('command' in calls[0]!.args).toBe(false);

    const dir = mkdtempSync(join(tmpdir(), 'dreamwalk-e2e-coerce-'));
    const tmpFile = join(dir, 'three-lines.txt');
    try {
      writeFileSync(tmpFile, 'LINE_ONE_ALPHA\nLINE_TWO_BETA\nLINE_THREE_GAMMA\n', 'utf8');

      const readCard = await turn(
        page,
        jsonlCall('dreamwalk.read', 2, {
          path: tmpFile,
          start: '1',
          end: '2',
          hashline: 'false',
          max_bytes: null,
        }),
      );
      await expect(readCard).toBeVisible();
      await readCard.getByRole('button', { name: 'Run', exact: true }).click();
      await expect(readCard.getByRole('status')).toHaveText('dreamwalk.read finished');
      await readCard.getByRole('button', { name: 'Show details', exact: true }).click();
      const resultPre = readCard.locator('.result-pre');
      await expect(resultPre).toContainText('LINE_ONE_ALPHA');
      await expect(resultPre).toContainText('LINE_TWO_BETA');
      await expect(resultPre).not.toContainText('LINE_THREE_GAMMA');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('rejects invalid arguments locally before proxy without echoing raw values', async ({ lab }, info) => {
    const { page } = lab;
    await lab.connect();

    const badEnumCard = await turnAndRun(
      page,
      jsonlCall('sample.validated_action', 1, { path: '/tmp/dw-val.txt', mode: 'SECRET_BAD_MODE_999' }),
    );
    await expect(badEnumCard.getByRole('status')).toHaveText('sample.validated_action failed');
    await badEnumCard.getByRole('button', { name: 'Show details', exact: true }).click();
    const badEnumPre = badEnumCard.locator('.function-result-error');
    await expect(badEnumPre).toContainText('Set "mode" to one of:');
    await expect(badEnumPre).toContainText('Expected signature: sample.validated_action(');
    await expect(badEnumPre).not.toContainText('SECRET_BAD_MODE_999');
    await expect(badEnumPre).not.toContainText('"properties": {');

    const missingPathCard = await turnAndRun(page, jsonlCall('sample.validated_action', 2, { mode: 'hashline' }));
    await expect(missingPathCard.getByRole('status')).toHaveText('sample.validated_action failed');
    await missingPathCard.getByRole('button', { name: 'Show details', exact: true }).click();
    const missingPathPre = missingPathCard.locator('.function-result-error');
    await expect(missingPathPre).toContainText('Provide required parameter "path".');
    await expect(missingPathPre).toContainText('Expected signature: sample.validated_action(');

    const wrongTypeCard = await turnAndRun(
      page,
      jsonlCall('sample.validated_action', 3, { path: { secret: 'SECRET_OBJ_999' } }),
    );
    await expect(wrongTypeCard.getByRole('status')).toHaveText('sample.validated_action failed');
    await wrongTypeCard.getByRole('button', { name: 'Show details', exact: true }).click();
    const wrongTypePre = wrongTypeCard.locator('.function-result-error');
    await expect(wrongTypePre).toContainText('Pass "path" as string (received object).');
    await expect(wrongTypePre).not.toContainText('SECRET_OBJ_999');
    await expect(wrongTypePre).not.toContainText('[object Object]');

    expect(lab.calls()).toEqual([]);

    await page.screenshot({ path: info.outputPath('coercion-and-validation.png') });
  });
});
