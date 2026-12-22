import { readFileSync } from 'node:fs';
import { expect } from '@playwright/test';
import { call, test, turn } from './fixture';

const TRANSPORTS = ['sse', 'streamable-http', 'websocket'] as const;

for (const transport of TRANSPORTS) {
  test(`owned proxy handles ${transport} discovery, execution, failure recovery, and log hygiene`, async ({
    lab,
  }, info) => {
    const { page, calls } = lab;
    const echoSecret = `dw-secret-${transport}-echo-987654`;
    const failSecret = `dw-secret-${transport}-fail-123456`;
    const recoverySecret = `dw-secret-${transport}-recovery-456789`;

    await lab.connect(transport);
    await page.screenshot({ path: info.outputPath(`${transport}-connected.png`) });

    const first = await turn(page, call('echo', 1, echoSecret));
    await first.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(first.getByRole('status')).toHaveText('sample.echo finished');

    const failed = await turn(page, call('fail', 2, failSecret));
    await failed.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(failed.getByRole('status')).toHaveText('sample.fail failed');
    await expect(failed).toContainText('Fixture rejected');

    const recovery = await turn(page, call('echo', 3, recoverySecret));
    await recovery.getByRole('button', { name: 'Run', exact: true }).click();
    await expect(recovery.getByRole('status')).toHaveText('sample.echo finished');

    expect(calls().map(c => c.name)).toEqual(['echo', 'fail', 'echo']);

    const log = readFileSync(info.outputPath('proxy.log'), 'utf8');
    expect(log).toContain('DREAMWALK MCP');
    expect(log).toMatch(/RUN +sample\.echo/);
    expect(log).toMatch(/RUN +sample\.fail/);
    expect(log).toMatch(/OK +sample\.echo +[\d.]+m?s/);
    expect(log).toMatch(/ERROR +sample\.fail/);
    expect(log).not.toMatch(/jsonrpc|mcp-superassistant-proxy|Fixture rejected|\x1b/);
    expect(log).not.toContain(echoSecret);
    expect(log).not.toContain(failSecret);
    expect(log).not.toContain(recoverySecret);
  });
}
