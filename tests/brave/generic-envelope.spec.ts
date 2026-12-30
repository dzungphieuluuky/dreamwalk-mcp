import { expect } from '@playwright/test';
import { test, turn, turnAndRun } from './fixture';

const TOKEN = '7K2M9Q';

function envelope(header: Record<string, unknown>, body?: string) {
  const lines = [`@@DW_CALL ${TOKEN} ${JSON.stringify(header)}`];
  if (body !== undefined) lines.push(body);
  lines.push(`@@DW_END ${TOKEN} ${header.id}`);
  return ['~~~text', ...lines, '~~~'].join('\n');
}

test.describe('generic @@DW_CALL envelope', () => {
  test.use({ automation: { autoExecute: false } });

  test('executes meta-tools locally via inline header and dispatches zero proxy calls', async ({ lab }) => {
    const { page } = lab;
    await lab.connect();

    const lookupCard = await turnAndRun(page, envelope({ id: 1, tool: 'tool_lookup', query: 'echo' }));
    await expect(lookupCard.getByRole('status')).toHaveText('tool_lookup finished');
    await lookupCard.getByRole('button', { name: 'Show details', exact: true }).click();
    await expect(lookupCard.locator('.result-pre')).toContainText('Top matches for "echo"');
    await expect(lookupCard.locator('.result-pre')).toContainText('sample.echo');

    const schemaCard = await turnAndRun(page, envelope({ id: 2, tool: 'get_tool_schema', names: ['sample.echo'] }));
    await expect(schemaCard.getByRole('status')).toHaveText('get_tool_schema finished');
    await schemaCard.getByRole('button', { name: 'Show details', exact: true }).click();
    await expect(schemaCard.locator('.result-pre')).toContainText('"name": "sample.echo"');
    await expect(schemaCard.locator('.result-pre')).toContainText('"input_schema"');

    expect(lab.calls()).toEqual([]);
  });

  test('executes sample.echo via JSON body and base64 JSON body with exact proxy args', async ({ lab }, info) => {
    const { page } = lab;
    await lab.connect();

    const jsonPayload = {
      message: 'hello from json body',
      nested: { items: [1, 2], enabled: false, cursor: null },
    };
    const jsonCard = await turnAndRun(
      page,
      envelope({ id: 3, tool: 'sample.echo' }, JSON.stringify(jsonPayload, null, 2)),
    );
    await expect(jsonCard.getByRole('status')).toHaveText('sample.echo finished');
    await jsonCard.getByRole('button', { name: 'Show details', exact: true }).click();
    await expect(jsonCard.locator('.result-pre')).toContainText('hello from json body');

    const b64Payload = {
      message: 'payload with ~~~ fence and @@DW_END 7K2M9Q 4 and ```ts',
    };
    const encoded = Buffer.from(JSON.stringify(b64Payload), 'utf8').toString('base64');
    const b64Card = await turnAndRun(page, envelope({ id: 4, tool: 'sample.echo', encoding: 'base64' }, encoded));
    await expect(b64Card.getByRole('status')).toHaveText('sample.echo finished');
    await b64Card.getByRole('button', { name: 'Show details', exact: true }).click();
    await expect(b64Card.locator('.result-pre')).toContainText('payload with ~~~ fence and @@DW_END 7K2M9Q 4');

    await expect.poll(() => lab.calls().length).toBe(2);
    expect(lab.calls()[0]).toMatchObject({ name: 'echo', args: jsonPayload });
    expect(lab.calls()[1]).toMatchObject({ name: 'echo', args: b64Payload });
    expect('encoding' in (lab.calls()[1]?.args ?? {})).toBe(false);

    // Invalid generic call: arguments specified in both header and body.
    const invalidCard = await turn(
      page,
      envelope({ id: 5, tool: 'sample.echo', message: 'header' }, JSON.stringify({ message: 'body' })),
    );
    await expect(invalidCard).toBeVisible();
    await expect(invalidCard.locator('.literal-error')).toContainText(
      'Cannot specify tool arguments in both @@DW_CALL header and body.',
    );
    await expect(invalidCard.locator('.execute-button')).toHaveCount(0);
    expect(lab.calls()).toHaveLength(2);

    await page.screenshot({ path: info.outputPath('generic-envelope.png') });
  });
});
